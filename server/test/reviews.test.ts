import { afterEach, describe, expect, it } from "vitest";
import { sampled } from "../src/reviews.js";
import { makeApp, ScriptedLlm, text, toolUse, turn } from "./helpers.js";

const MEGAN = "megan.bowen@contoso.example";
const MINUTE = 60_000;
let close: (() => Promise<unknown>) | null = null;
afterEach(async () => { await close?.(); close = null; });

async function setup(llm = new ScriptedLlm()) {
  const h = await makeApp(llm);
  close = () => h.app.close();
  await h.app.inject({ method: "POST", url: "/api/demo" });
  const org = h.store.listOrgs().find((o) => o.name === "Contoso Ltd")!;
  h.store.updateOrg(org.id, { autonomy: "supervised", settings: { ...org.settings, policyRules: [] } });
  const ticket = (extra: object = {}) => h.store.createTicket({ orgId: org.id, title: "Help", requesterName: "Megan Bowen", requesterEmail: MEGAN, channel: "portal", ...extra });
  const resolved = (by = "haley", extra: object = {}) => {
    const t = ticket(extra);
    h.store.updateTicket(t.id, { status: "resolved" }, by);
    return t;
  };
  const get = async (url: string) => (await h.app.inject({ url })).json();
  const post = (url: string, payload: object = {}) => h.app.inject({ method: "POST", url, headers: { "x-haley-user": "Dana" }, payload });
  const percent = (reviewPercent: number) => h.store.setHelpdeskSettings({ ...h.store.getHelpdeskSettings(), reviewPercent });
  return { ...h, org, ticket, resolved, get, post, percent, tick: (min = 1) => h.scheduler.tick(Date.now() + min * MINUTE) };
}

describe("the sample", () => {
  it("is about the share asked for, and the same every time", () => {
    const all = Array.from({ length: 4000 }, (_, i) => ({ id: `tkt_${i}`, resolved_at: "2030-01-01T00:00:00.000Z" }));
    const picked = all.filter((t) => sampled(t, 5));
    expect(picked.length).toBeGreaterThan(130);
    expect(picked.length).toBeLessThan(270);
    expect(picked.every((t) => sampled(t, 5))).toBe(true);
    expect(all.some((t) => sampled(t, 0))).toBe(false);
    expect(all.every((t) => sampled(t, 100))).toBe(true);
  });

  it("holds only what Haley resolved alone since it was turned on", async () => {
    const h = await setup();
    h.percent(100);
    h.resolved();
    await h.tick(0);
    expect(await h.get("/api/reviews")).toEqual([]);
    h.store.setReviewCursor(new Date(Date.now() - MINUTE).toISOString());
    for (const r of h.store.listTickets({ orgId: h.org.id })) h.store.updateTicket(r.id, { status: "in_progress" }, "Dana");
    const alone = h.resolved();
    h.resolved("Dana");
    const escalated = h.ticket();
    h.store.updateTicket(escalated.id, { status: "escalated" }, "haley");
    h.store.updateTicket(escalated.id, { status: "resolved" }, "haley");
    h.resolved("haley", { channelRef: { simulated: "1" } });
    await h.tick();
    await h.tick(2);
    expect(await h.get("/api/reviews")).toMatchObject([{ ticket_id: alone.id, org_name: "Contoso Ltd", ticket: { number: alone.number } }]);
  });

  it("starts again from now after it was off", async () => {
    const h = await setup();
    h.percent(0);
    await h.tick(0);
    h.resolved();
    h.percent(100);
    await h.tick(1);
    await h.tick(2);
    expect(await h.get("/api/reviews")).toEqual([]);
  });
});

describe("checking a ticket", () => {
  it("takes one verdict, and needs a reason when it isn't right", async () => {
    const h = await setup();
    const t = h.resolved();
    h.store.addTicketReview(h.store.getTicket(t.id)!);
    const [{ id }] = await h.get("/api/reviews");
    expect((await h.post(`/api/reviews/${id}`, { verdict: "not_right", note: "Wrong mailbox was changed" })).statusCode).toBe(400);
    expect((await h.post(`/api/reviews/${id}`, { verdict: "not_right", reason: "wrong_fix", note: "no" })).statusCode).toBe(400);
    const ok = await h.post(`/api/reviews/${id}`, { verdict: "not_right", reason: "wrong_fix", note: "Wrong mailbox was changed" });
    expect(ok.json()).toMatchObject({ verdict: "not_right", reason: "wrong_fix", reviewer: "Dana" });
    expect((await h.post(`/api/reviews/${id}`, { verdict: "right" })).statusCode).toBe(409);
    expect((await h.post("/api/reviews/nope", { verdict: "right" })).statusCode).toBe(404);
    expect(await h.get("/api/reviews")).toEqual([]);
    expect(h.store.listTicketEvents(t.id).some((e) => e.author === "Dana" && e.body === "Checked Haley's work: not right (wrong fix). Wrong mailbox was changed")).toBe(true);
    expect((await h.get(`/api/orgs/${h.org.id}/track-record`)).reviews).toEqual({ checked: 1, right: 0 });
  });
});

describe("the track record", () => {
  /** Runs with one proposed change each, decided by Dana. */
  async function history(h: Awaited<ReturnType<typeof setup>>, count: number, tool: string, decision: "executed" | "rejected" = "executed", mode: "live" | "plan" = "live") {
    let last = "";
    for (let i = 0; i < count; i++) {
      const t = h.ticket();
      last = t.id;
      const run = h.store.createRun({ orgId: h.org.id, ticketId: t.id, kind: "ticket", mode, title: "x", instruction: "", createdBy: "Dana" });
      const a = h.store.createAction({ runId: run.id, orgId: h.org.id, toolUseId: `u${i}`, tool, risk: "write", description: "x", rationale: "", input: {}, status: "pending_approval" });
      h.store.finishAction(a.id, { status: decision, decidedBy: "Dana" });
    }
    return last;
  }
  const record = async (h: Awaited<ReturnType<typeof setup>>, tool: string) => (await h.get(`/api/orgs/${h.org.id}/track-record`)).tools.find((t: any) => t.tool === tool);

  it("counts what was decided on live runs and suggests a rule only for a clean record", async () => {
    const h = await setup();
    const tools = [...h.agent["toolsFor"](h.store.createRun({ orgId: h.org.id, ticketId: null, kind: "ticket", mode: "live", title: "x", instruction: "", createdBy: "Dana" })).values()];
    const routine = tools.find((t) => t.risk === "write" && t.name.startsWith("m365_") && !t.rail && !t.grantsAccess)!.name;
    const access = tools.find((t) => t.risk === "write" && t.name.startsWith("m365_") && t.grantsAccess)!.name;
    await history(h, 9, routine);
    await history(h, 5, routine, "executed", "plan");
    expect(await record(h, routine)).toMatchObject({ approved: 9, suggest: false });
    await history(h, 1, routine);
    await history(h, 12, access);
    expect(await record(h, routine)).toMatchObject({ approved: 10, approvedRuns: 10, turnedDown: 0, suggest: true });
    expect(await record(h, access)).toMatchObject({ approved: 12, suggest: false });

    expect((await h.post(`/api/orgs/${h.org.id}/track-record/suggest`, { tool: access })).statusCode).toBe(409);
    const made = await h.post(`/api/orgs/${h.org.id}/track-record/suggest`, { tool: routine });
    expect(made.json()).toMatchObject({ rule: { effect: "allow", tools: [routine], minAssurance: "directory" } });
    // Nothing changed yet: it's only a suggestion, and it isn't offered twice.
    expect(h.store.getOrg(h.org.id)!.settings.policyRules).toEqual([]);
    expect((await h.post(`/api/orgs/${h.org.id}/track-record/suggest`, { tool: routine })).statusCode).toBe(409);
    expect((await h.post(`/api/rule-suggestions/${made.json().id}/accept`)).statusCode).toBe(200);
    expect(await record(h, routine)).toMatchObject({ suggest: false });
  });

  it("offers nothing after one rejection, one bad review, or off Supervised", async () => {
    const h = await setup();
    const tools = [...h.agent["toolsFor"](h.store.createRun({ orgId: h.org.id, ticketId: null, kind: "ticket", mode: "live", title: "x", instruction: "", createdBy: "Dana" })).values()];
    const [a, b] = tools.filter((t) => t.risk === "write" && t.name.startsWith("m365_") && !t.rail && !t.grantsAccess).map((t) => t.name);
    await history(h, 12, a);
    const last = await history(h, 12, b);
    expect((await record(h, b)).suggest).toBe(true);
    h.store.updateTicket(last, { status: "resolved" }, "haley");
    h.store.addTicketReview(h.store.getTicket(last)!);
    const [r] = h.store.listTicketReviews({ ticketId: last });
    h.store.decideTicketReview(r.id, { verdict: "not_right", reason: "not_fixed", note: "Still broken", reviewer: "Dana" });
    expect(await record(h, b)).toMatchObject({ inBadReview: 1, suggest: false });
    h.store.updateOrg(h.org.id, { autonomy: "autonomous" });
    expect((await record(h, a)).suggest).toBe(false);
    h.store.updateOrg(h.org.id, { autonomy: "supervised" });
    await history(h, 1, a, "rejected");
    expect(await record(h, a)).toMatchObject({ turnedDown: 1, suggest: false });
  });

  it("matches a real approval", async () => {
    const h = await setup(new ScriptedLlm(turn(toolUse("m365_reset_password", { user: MEGAN })), turn(text("Done."))));
    const t = h.ticket();
    const run = h.agent.startTicketRun(t.id, "Dana");
    await h.agent.settled(run.id);
    const [held] = h.store.listActions({ status: "pending_approval" });
    await h.agent.decideAction(held.id, "approve", "Dana");
    await h.agent.settled(run.id);
    expect(await record(h, "m365_reset_password")).toMatchObject({ approved: 1, automatic: 0, suggest: false });
  });
});
