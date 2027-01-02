import { describe, expect, it } from "vitest";
import { MAX_ONCE_TRIES } from "../src/scheduler.js";
import { makeApp, ScriptedLlm, text, toolUse, turn } from "./helpers.js";

const DAY = 86_400_000;

describe("scheduled task overlap", () => {
  it("keeps a due task waiting through approval, blocks Run now, and retries once the prior run completes", async () => {
    const llm = new ScriptedLlm(
      turn(toolUse("m365_remove_group_member", { user: "alex.wilber@contoso.example", group: "Accounts Payable Mailbox" })),
      turn(text("Removed.")),
      turn(text("Next review done.")),
    );
    const { app, store, agent, scheduler } = await makeApp(llm);
    try {
      await app.inject({ method: "POST", url: "/api/demo" });
      const org = store.listOrgs().find((o) => o.name === "Contoso Ltd")!;
      const now = Date.now();
      const schedule = store.createSchedule({ orgId: org.id, title: "Review access", instruction: "Review and remove expired access", cadence: "daily", nextRunAt: new Date(now - 1000).toISOString(), createdBy: "tech" });
      const first = (await scheduler.tick(now)).started[0];
      await agent.settled(first.runId);
      expect(store.getRun(first.runId)!.status).toBe("awaiting_approval");
      const dueAt = store.getSchedule(schedule.id)!.next_run_at;
      const blocked = await scheduler.tick(now + DAY);
      expect(blocked.started).toHaveLength(0);
      expect(blocked.skipped).toContainEqual({ scheduleId: schedule.id, reason: "previous task run busy; retrying" });
      expect(store.getSchedule(schedule.id)).toMatchObject({ next_run_at: dueAt, last_run_id: first.runId });
      const runNow = await app.inject({ method: "POST", url: `/api/schedules/${schedule.id}/run` });
      expect(runNow.statusCode).toBe(409);
      expect(store.listActions({ runId: first.runId, status: "pending_approval" })).toHaveLength(1);
      await agent.decideAction(store.listActions({ runId: first.runId })[0].id, true, "tech");
      await agent.settled(first.runId);
      expect(store.getRun(first.runId)!.status).toBe("completed");
      const retried = await scheduler.tick(now + DAY + 30_000);
      expect(retried.started).toHaveLength(1);
      await agent.settled(retried.started[0].runId);
      expect(store.getRun(retried.started[0].runId)!.status).toBe("completed");
      expect(Date.parse(store.getSchedule(schedule.id)!.next_run_at!)).toBeGreaterThan(now + DAY + 30_000);
    } finally { await app.close(); }
  });

  it("keeps a one-time follow-up due while the client is paused, then runs it once", async () => {
    const { app, store, agent, scheduler } = await makeApp(new ScriptedLlm(turn(text("Access removed."))));
    try {
      const org = store.createOrg({ name: "Acme", settings: { paused: true } });
      const ticket = store.createTicket({ orgId: org.id, title: "Temporary access" });
      const now = Date.now();
      const schedule = store.createSchedule({ orgId: org.id, ticketId: ticket.id, title: "Remove access", instruction: "Remove it", cadence: "once", nextRunAt: new Date(now - 1000).toISOString(), createdBy: "haley" });
      expect((await scheduler.tick(now)).started).toHaveLength(0);
      expect(store.getSchedule(schedule.id)).toMatchObject({ enabled: true, next_run_at: schedule.next_run_at });
      store.updateOrg(org.id, { settings: { paused: false } });
      const { started } = await scheduler.tick(now + 1000);
      expect(started).toHaveLength(1);
      await agent.settled(started[0].runId);
      expect(store.getSchedule(schedule.id)!.enabled).toBe(false);
    } finally { await app.close(); }
  });

  it("retries a one-time follow-up that couldn't start and says so on the ticket once", async () => {
    const { app, store, agent, scheduler } = await makeApp(new ScriptedLlm(turn(text("Done."))));
    try {
      const org = store.createOrg({ name: "Acme" });
      const ticket = store.createTicket({ orgId: org.id, title: "Temporary access" });
      const now = Date.now();
      const schedule = store.createSchedule({ orgId: org.id, ticketId: ticket.id, title: "Remove access", instruction: "Remove it", cadence: "once", nextRunAt: new Date(now - 1000).toISOString(), createdBy: "haley" });
      const start = agent.startTicketRun.bind(agent);
      agent.startTicketRun = () => { throw new Error("No model configured."); };
      await scheduler.tick(now);
      await scheduler.tick(now + 60_000); // not due again yet
      await scheduler.tick(now + 3_700_000);
      expect(store.getSchedule(schedule.id)!.enabled).toBe(true);
      expect(store.listTicketEvents(ticket.id).filter((e) => e.meta.scheduleFailed)).toHaveLength(1);
      agent.startTicketRun = start;
      const { started } = await scheduler.tick(now + 7_400_000);
      expect(started).toHaveLength(1);
      await agent.settled(started[0].runId);
      expect(store.getSchedule(schedule.id)!.enabled).toBe(false);
    } finally { await app.close(); }
  });

  it("gives a one-time follow-up that never starts to a person after a day", async () => {
    const { app, store, agent, scheduler } = await makeApp(new ScriptedLlm());
    try {
      const org = store.createOrg({ name: "Acme" });
      const ticket = store.createTicket({ orgId: org.id, title: "Temporary access" });
      store.updateTicket(ticket.id, { status: "resolved" }, "haley");
      const now = Date.now();
      const schedule = store.createSchedule({ orgId: org.id, ticketId: ticket.id, title: "Remove access", instruction: "Remove it", cadence: "once", nextRunAt: new Date(now - 1000).toISOString(), createdBy: "haley" });
      agent.startTicketRun = () => { throw new Error("No model configured."); };
      const hours = async (from: number, to: number) => { for (let h = from; h < to; h++) await scheduler.tick(now + h * 3_600_001); };
      await hours(0, MAX_ONCE_TRIES - 1);
      expect(store.getSchedule(schedule.id)!.enabled).toBe(true);
      await hours(MAX_ONCE_TRIES - 1, MAX_ONCE_TRIES + 10);
      expect(store.getSchedule(schedule.id)!.enabled).toBe(false);
      expect(store.getTicket(ticket.id)).toMatchObject({ status: "escalated", assignee: "unassigned" });
      expect(store.listTicketEvents(ticket.id).filter((e) => e.meta.scheduleGaveUp)).toHaveLength(1);
      expect(store.listAudit().filter((a) => a.action === "schedule.start_failed")).toHaveLength(MAX_ONCE_TRIES);
    } finally { await app.close(); }
  });

  it("blocks another scheduled or manual launch while the previous task's model call is running", async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    const { app, store, agent, scheduler } = await makeApp(new ScriptedLlm(async () => { await pending; return { content: [text("Done.")] }; }));
    try {
      const org = store.createOrg({ name: "Acme" });
      const now = Date.now();
      const schedule = store.createSchedule({ orgId: org.id, title: "Audit", instruction: "Review", cadence: "daily", nextRunAt: new Date(now - 1000).toISOString(), createdBy: "tech" });
      const first = scheduler.runNow(schedule.id, now).started[0];
      expect(store.getRun(first.runId)!.status).toBe("queued");
      expect(scheduler.runNow(schedule.id, now).started).toHaveLength(0);
      await Promise.resolve();
      expect(store.getRun(first.runId)!.status).toBe("running");
      expect(scheduler.runNow(schedule.id, now).started).toHaveLength(0);
      expect((await scheduler.tick(now)).started).toHaveLength(0);
      finish();
      await agent.settled(first.runId);
    } finally { finish(); await app.close(); }
  });
});
