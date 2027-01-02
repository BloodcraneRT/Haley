import { afterEach, describe, expect, it } from "vitest";
import { googleTools } from "../src/connectors/google/tools.js";
import { huduTools } from "../src/connectors/hudu/tools.js";
import { itGlueTools } from "../src/connectors/itglue/tools.js";
import { m365Tools } from "../src/connectors/m365/tools.js";
import { ninjaOneTools } from "../src/connectors/ninjaone/tools.js";
import { restTools } from "../src/connectors/rest/tools.js";
import { sentinelOneTools } from "../src/connectors/sentinelone/tools.js";
import { syncroRmmTools } from "../src/connectors/syncro/tools.js";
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

  it("leaves out a ticket whose change was sent back, and keeps one the requester confirmed themselves", async () => {
    const h = await setup(new ScriptedLlm(turn(toolUse("m365_reset_password", { user: MEGAN })), turn(toolUse("update_ticket", { status: "resolved" })), turn(text("Done."))));
    h.percent(100);
    await h.tick(-1);
    const t = h.ticket();
    const run = h.agent.startTicketRun(t.id, "Dana");
    await h.agent.settled(run.id);
    await h.agent.decideAction(h.store.listActions({ status: "pending_approval" })[0].id, "changes", "Dana", "Ask first");
    await h.agent.settled(run.id);
    expect(h.store.getTicket(t.id)!.status).toBe("resolved");
    const confirmed = h.resolved();
    h.store.updateTicket(confirmed.id, { status: "closed" }, "Megan Bowen");
    await h.tick();
    expect((await h.get("/api/reviews")).map((r: any) => r.ticket_id)).toEqual([confirmed.id]);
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
  it("leaves the list when the ticket is reopened", async () => {
    const h = await setup();
    const t = h.resolved();
    h.store.addTicketReview(h.store.getTicket(t.id)!);
    expect(await h.get("/api/reviews")).toHaveLength(1);
    const [{ id }] = await h.get("/api/reviews");
    h.store.updateTicket(t.id, { status: "in_progress" }, "Dana");
    expect(await h.get("/api/reviews")).toEqual([]);
    expect((await h.post(`/api/reviews/${id}`, { verdict: "right" })).statusCode).toBe(409);
  });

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
    const [routine, access] = ["m365_sync_device", "m365_add_group_member"];
    await history(h, 9, routine);
    await history(h, 5, routine, "executed", "plan");
    expect(await record(h, routine)).toMatchObject({ approved: 9, suggest: false });
    await history(h, 1, routine);
    await history(h, 12, access);
    expect(await record(h, routine)).toMatchObject({ approved: 10, approvedRuns: 10, turnedDown: 0, suggest: true });
    expect(await record(h, access)).toMatchObject({ approved: 12, suggest: false });

    expect((await h.post(`/api/orgs/${h.org.id}/track-record/suggest`, { tool: access })).statusCode).toBe(409);
    const made = await h.post(`/api/orgs/${h.org.id}/track-record/suggest`, { tool: routine });
    expect(made.json()).toMatchObject({ rule: { name: "Sync device (Microsoft 365): run without approval", effect: "allow", tools: [routine], minAssurance: "directory" } });
    // Nothing changed yet: it's only a suggestion, and it isn't offered twice.
    expect(h.store.getOrg(h.org.id)!.settings.policyRules).toEqual([]);
    expect((await h.post(`/api/orgs/${h.org.id}/track-record/suggest`, { tool: routine })).statusCode).toBe(409);
    expect((await h.post(`/api/rule-suggestions/${made.json().id}/accept`)).statusCode).toBe(200);
    expect(await record(h, routine)).toMatchObject({ suggest: false });
  });

  it("offers nothing after one rejection, one bad review, or off Supervised", async () => {
    const h = await setup();
    const [a, b] = ["syncro_mute_alert", "m365_sync_device"];
    await history(h, 12, a);
    const last = await history(h, 12, b);
    expect((await record(h, b)).suggest).toBe(true);
    h.store.updateTicket(last, { status: "resolved" }, "haley");
    h.store.addTicketReview(h.store.getTicket(last)!);
    const [r] = h.store.listTicketReviews({ ticketId: last });
    h.store.decideTicketReview(r.id, { verdict: "not_right", reason: "not_fixed", note: "Still broken", reviewer: "Dana" });
    expect(await record(h, b)).toMatchObject({ inBadReview: 1, suggest: false });
    // No Syncro is connected here.
    expect(await record(h, a)).toMatchObject({ approved: 12, suggest: false });
  });

  it("is offered for these changes only, whatever their record", () => {
    const api = new Proxy({ config: { name: "crm", description: "", allowedPaths: [], allowWrites: true, baseUrl: new URL("https://api.example") } } as Record<string, unknown>, { get: (t, k) => t[k as string] ?? "x" }) as never;
    const tools = [...m365Tools(api), ...googleTools(api), ...ninjaOneTools(api, 1), ...syncroRmmTools(api, 1, []), ...sentinelOneTools(api), ...restTools(api), ...huduTools(api, 1), ...itGlueTools(api, "1")];
    expect(tools.some((t) => t.name === "api_crm_write")).toBe(true);
    expect(tools.filter((t) => t.routine).map((t) => t.name).sort()).toEqual(["m365_sync_device", "syncro_clear_alert", "syncro_mute_alert"]);
  });

  it("isn't offered when a rule already covers every change of that risk, but is beside a narrower one", async () => {
    const h = await setup();
    await history(h, 10, "m365_sync_device");
    const rule = { id: "r1", name: "Ask", enabled: true, tools: [], risks: ["write" as const], targets: [], departments: [], requesters: [], effect: "approve" as const, approvers: [], minAssurance: "directory" as const };
    const withRule = (more: object) => h.store.updateOrg(h.org.id, { settings: { ...h.store.getOrg(h.org.id)!.settings, policyRules: [{ ...rule, ...more }] } });
    withRule({});
    expect((await record(h, "m365_sync_device")).suggest).toBe(false);
    withRule({ risks: ["destructive"] });
    expect((await record(h, "m365_sync_device")).suggest).toBe(true);
    withRule({ targets: ["ceo@contoso.example"] });
    expect((await record(h, "m365_sync_device")).suggest).toBe(true);
  });

  const SYNC = "m365_sync_device";
  const suggestion = async (h: Awaited<ReturnType<typeof setup>>) => {
    await history(h, 10, SYNC);
    return (await h.post(`/api/orgs/${h.org.id}/track-record/suggest`, { tool: SYNC })).json().id as string;
  };

  it("is checked again when an admin accepts", async () => {
    const h = await setup();
    const id = await suggestion(h);
    const accept = () => h.post(`/api/rule-suggestions/${id}/accept`);
    const refused = async (why: string) => {
      const res = await accept();
      expect([res.statusCode, res.json().error]).toEqual([409, expect.stringContaining(why)]);
    };
    h.store.updateOrg(h.org.id, { autonomy: "autonomous" });
    await refused("isn't on Supervised");
    h.store.updateOrg(h.org.id, { autonomy: "supervised" });
    await history(h, 1, SYNC, "rejected");
    await refused("turned one down");
    for (const i of h.store.listIntegrations(h.org.id)) await h.app.inject({ method: "DELETE", url: `/api/integrations/${i.id}` });
    await refused("No connected product");
    expect(h.store.getOrg(h.org.id)!.settings.policyRules).toEqual([]);
    // One from technicians' feedback has no record to check.
    const own = h.store.createRuleSuggestion({ orgId: h.org.id, rule: h.store.getRuleSuggestion(id)!.rule, why: "", ticketId: null, runId: null });
    expect((await h.post(`/api/rule-suggestions/${own.id}/accept`)).statusCode).toBe(200);
  });

  it("isn't offered again once dismissed, or while the client is paused", async () => {
    const h = await setup();
    const id = await suggestion(h);
    await h.post(`/api/rule-suggestions/${id}/dismiss`);
    expect((await record(h, SYNC)).suggest).toBe(false);
    const other = await setup();
    await history(other, 10, SYNC);
    other.store.updateOrg(other.org.id, { settings: { ...other.store.getOrg(other.org.id)!.settings, paused: true } });
    expect((await record(other, SYNC)).suggest).toBe(false);
  });

  it("leads to a rule that stops at the hourly limit, also on Supervised", async () => {
    const reply = (n: number) => toolUse("m365_set_auto_reply", { user: MEGAN, enabled: true, message: `Away ${n}` });
    const h = await setup(new ScriptedLlm(turn(reply(1)), turn(text("Done.")), turn(reply(2))));
    const rule = { id: "r1", name: "Replies", enabled: true, tools: ["m365_set_auto_reply"], risks: [], targets: [], departments: [], requesters: [], effect: "allow" as const, approvers: [], minAssurance: "directory" as const };
    h.store.updateOrg(h.org.id, { settings: { ...h.store.getOrg(h.org.id)!.settings, maxAutoChangesPerHour: 1, policyRules: [rule] } });
    for (let i = 0; i < 2; i++) {
      const run = h.agent.startTicketRun(h.ticket({ assurance: "directory" }).id, "Dana");
      await h.agent.settled(run.id);
    }
    const done = h.store.listActions({}).filter((a) => a.tool === "m365_set_auto_reply");
    expect(done.map((a) => a.status).sort()).toEqual(["executed", "pending_approval"]);
    expect(done.find((a) => a.status === "pending_approval")!.policy_reason).toContain("Hourly limit of 1");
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
