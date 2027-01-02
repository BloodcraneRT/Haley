import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectorError } from "../src/connectors/types.js";
import { SandboxM365Api } from "../src/connectors/sandbox/m365.js";
import type { OrgSettings } from "../src/types.js";
import { makeApp, ScriptedLlm, text, toolUse, turn } from "./helpers.js";

const ALEX = "alex.wilber@contoso.example";
let close: (() => Promise<unknown>) | null = null;
afterEach(async () => { vi.restoreAllMocks(); vi.useRealTimers(); await close?.(); close = null; });

const add = (more = {}) => toolUse("m365_add_group_member", { user: ALEX, group: "VPN Users", ...more });
const take = () => toolUse("m365_remove_group_member", { user: ALEX, group: "VPN Users" });

async function setup(...calls: Array<ReturnType<typeof toolUse>>) {
  const h = await makeApp(new ScriptedLlm(...calls.map((c) => turn(c)), turn(text("Done."))));
  close = () => h.app.close();
  await h.app.inject({ method: "POST", url: "/api/demo" });
  const org = h.store.listOrgs().find((o) => o.name === "Contoso Ltd")!;
  const set = (more: Partial<OrgSettings>, autonomy: "autonomous" | "read_only" = "autonomous") => h.store.updateOrg(org.id, { autonomy, settings: { ...h.store.getOrg(org.id)!.settings, ...more } });
  set({ policyRules: [] });
  const ticket = h.store.createTicket({ orgId: org.id, title: "Alex", requesterName: "Megan", requesterEmail: "megan.bowen@contoso.example", channel: "email", assurance: "technician" });
  const run = h.agent.startTicketRun(ticket.id, "Dana");
  await h.agent.settled(run.id);
  for (const a of h.store.listActions({ status: "pending_approval" })) { await h.agent.decideAction(a.id, "approve", "Dana"); await h.agent.settled(run.id); }
  const actions = h.store.listActions({ runId: run.id });
  const undo = (i = 0, who = "Dana", payload = {}) => h.app.inject({ method: "POST", url: `/api/actions/${actions[i].id}/undo`, headers: { "x-haley-user": who }, payload });
  const user = async () => (await h.agent["toolsFor"](run).get("m365_get_user")!.run({ user: ALEX }, { orgId: org.id, runId: "", ticketId: null })) as { licenses: string[]; groups: Array<{ displayName: string }> };
  const inGroup = async () => (await user()).groups.some((g) => g.displayName === "VPN Users");
  return { ...h, org, set, ticket, actions, undo, user, inGroup, now: (i = 0) => h.store.getAction(actions[i].id)! };
}

const rule = (more: object) => ({ id: "r", name: "Rule", enabled: true, tools: ["m365_remove_group_member"], risks: [], targets: [], departments: [], requesters: [], effect: "deny" as const, approvers: [], minAssurance: "directory" as const, ...more });

describe("undoing a change", () => {
  it("takes someone back out of a group, once, and records who did", async () => {
    const h = await setup(add());
    expect(h.now().undo).toMatchObject({ text: `Remove ${ALEX} from "VPN Users".`, available: true, undone_by: null });
    expect((await h.undo(0, "Dana", { check: true })).statusCode).toBe(200);
    expect(await h.inGroup()).toBe(true);
    expect((await h.undo()).statusCode).toBe(200);
    expect(await h.inGroup()).toBe(false);
    expect(h.now().undo).toMatchObject({ available: false, undone_by: "Dana" });
    expect((await h.undo()).json().error).toContain("Dana already undid this");
    expect(h.store.listTicketEvents(h.ticket.id).at(-1)).toMatchObject({ author: "Dana", body: expect.stringMatching(/^Undid: Add /) });
    expect(h.store.ticketActivityForReport(h.org.id).get(h.ticket.id)!.technicianTouched).toBe(true);
    expect(h.store.toolRecords(h.org.id, "2020")).toMatchObject([{ tool: "m365_add_group_member", undone: 1 }]);
  });

  it("covers licences both ways", async () => {
    const h = await setup();
    const [had] = (await h.user()).licenses;
    const first = await setup(toolUse("m365_remove_license", { user: ALEX, sku: had }));
    expect((await first.user()).licenses).not.toContain(had);
    expect((await first.undo()).statusCode).toBe(200);
    expect((await first.user()).licenses).toContain(had);
    // They have it already, so nothing changed and there's nothing to take away.
    const again = await setup(toolUse("m365_assign_license", { user: ALEX, sku: had }));
    expect(again.now().undo).toBeNull();
  });

  it("puts earlier automatic replies back, but not over newer ones", async () => {
    const restore = vi.spyOn(SandboxM365Api.prototype, "restoreAutoReply");
    const reply = (words: string) => toolUse("m365_set_auto_reply", { user: ALEX, enabled: true, internalMessage: words });
    const h = await setup(reply("Skiing"), reply("Sick"));
    expect((await h.undo(0)).json().error).toContain("changed since");
    expect((await h.undo(1)).statusCode).toBe(200);
    expect(restore.mock.calls[0][1]).toMatchObject({ enabled: true, internalMessage: "Skiing" });
    expect((await h.undo(0)).statusCode).toBe(200);
    expect(restore.mock.calls[1][1]).toMatchObject({ enabled: false });
    expect(JSON.stringify(h.now(0).undo)).not.toContain("Skiing");
  });

  it("puts a Google member back, and says their role doesn't come back", async () => {
    const h = await makeApp(new ScriptedLlm());
    close = () => h.app.close();
    await h.app.inject({ method: "POST", url: "/api/demo" });
    const org = h.store.listOrgs().find((o) => h.store.listIntegrations(o.id).some((i) => i.provider === "google"))!;
    const run = h.store.createRun({ orgId: org.id, kind: "task", mode: "live", title: "x", instruction: "", createdBy: "Dana" });
    const tools = h.agent["toolsFor"](run);
    const ctx = { orgId: org.id, runId: "", ticketId: null };
    const users = (await tools.get("gws_list_users")!.run({}, ctx)) as Array<{ primaryEmail: string }>;
    const [group] = (await tools.get("gws_list_groups")!.run({}, ctx)) as Array<{ email: string }>;
    const input = { userEmail: users[0].primaryEmail, groupEmail: group.email, role: "MEMBER" };
    await tools.get("gws_add_group_member")!.run(input, ctx);
    const remove = tools.get("gws_remove_group_member")!;
    const plan = (await remove.undo!.plan(input))!;
    expect(plan.limit).toContain("manager or owner");
    await remove.run(input, ctx);
    await remove.undo!.run(plan.data);
    expect(await remove.undo!.plan(input)).not.toBeNull();
    await expect(remove.undo!.run(plan.data)).rejects.toThrow("already in this group");
  });
});

describe("when it can't be undone", () => {
  it("offers nothing for a change that did nothing, for temporary access, or when the state can't be read", async () => {
    const h = await setup(add(), add());
    expect(h.now(1).undo).toBeNull();
    const until = new Date(Date.now() + 86_400_000).toISOString();
    const temporary = await setup(add({ until }), take());
    expect([temporary.now(0).undo, temporary.now(1).undo]).toEqual([null, null]);
    vi.spyOn(SandboxM365Api.prototype, "getUserGroups").mockRejectedValue(new Error("throttled"));
    const unread = await setup(add());
    expect(unread.now()).toMatchObject({ status: "executed", undo: null });
  });

  it("stops when someone changed it since", async () => {
    const h = await setup(add(), take());
    for (const payload of [{ check: true }, {}]) {
      const res = await h.undo(0, "Dana", payload);
      expect([res.statusCode, res.json().error]).toEqual([409, "Not undone: They're no longer in this group."]);
    }
    expect(h.now(0).undo).toMatchObject({ available: true });
  });

  it("leaves temporary access that was given after the change", async () => {
    const h = await setup(add(), take(), add({ until: new Date(Date.now() + 86_400_000).toISOString() }));
    const [grant] = h.store.listAccessGrants({});
    const db = h.store["db"];
    for (const state of ["active", "granting", "ending", "check"]) {
      db.prepare("UPDATE access_grants SET state = ?").run(state);
      for (const payload of [{ check: true }, {}]) {
        const res = await h.undo(0, "Dana", payload);
        expect([res.statusCode, res.json().error]).toEqual([409, expect.stringContaining("Temporary access list")]);
      }
    }
    expect(await h.inGroup()).toBe(true);
    db.prepare("UPDATE access_grants SET state = 'ended' WHERE id = ?").run(grant.id);
    expect((await h.undo()).statusCode).toBe(200);
  });

  it("can be tried again after the platform fails", async () => {
    const h = await setup(add());
    vi.spyOn(SandboxM365Api.prototype, "removeGroupMember").mockRejectedValueOnce(new ConnectorError("Bad value: my private words", 400));
    const res = await h.undo();
    expect([res.statusCode, res.json().error]).toEqual([502, expect.stringContaining("(400)")]);
    expect(res.body + JSON.stringify(h.store.listAudit({ limit: 50 }))).not.toContain("private words");
    expect((await h.undo()).statusCode).toBe(200);
  });

  it("runs once when two people press it together", async () => {
    const h = await setup(add());
    const codes = (await Promise.all([h.undo(), h.undo(0, "Lee")])).map((r) => r.statusCode).sort();
    expect(codes).toEqual([200, 409]);
  });

  it("ends after 30 days, and with the integration that made the change", async () => {
    const h = await setup(add());
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 31 * 86_400_000 });
    expect(h.now().undo!.available).toBe(false);
    expect((await h.undo()).json().error).toContain("too old");
    vi.useRealTimers();
    for (const i of h.store.listIntegrations(h.org.id)) await h.app.inject({ method: "DELETE", url: `/api/integrations/${i.id}` });
    expect((await h.undo()).json().error).toContain("isn't connected anymore");
  });

  it("follows the client's rules, but works while the client is paused", async () => {
    const h = await setup(add());
    h.set({ policyRules: [rule({})] });
    expect((await h.undo()).statusCode).toBe(409);
    h.set({ policyRules: [rule({ groups: ["vpn users"], effect: "approve", approvers: ["Lee"] })] });
    expect((await h.undo()).json().error).toContain("Only Lee can undo this");
    h.set({}, "read_only");
    expect((await h.undo(0, "Lee")).json().error).toContain("read-only");
    h.set({ paused: true });
    expect((await h.undo(0, "Lee")).statusCode).toBe(200);
  });

  it("asks the approver of a rule that an allow rule comes before, and who has to agree when it gives access", async () => {
    const both = [rule({ tools: [], effect: "allow" }), rule({ id: "r2", tools: [], groups: ["vpn users"], effect: "approve", approvers: ["Lee"], confirmBy: ["megan.bowen@contoso.example"] })];
    const added = await setup(add());
    added.set({ policyRules: both });
    expect((await added.undo()).json().error).toContain("Only Lee can undo this");
    expect((await added.undo(0, "Lee")).statusCode).toBe(200);
    const removed = await setup(add(), take());
    removed.set({ policyRules: both });
    const res = await removed.undo(1, "Lee");
    expect([res.statusCode, res.json().error]).toEqual([428, expect.stringContaining("megan.bowen@contoso.example has to agree")]);
    expect(await removed.inGroup()).toBe(false);
    expect((await removed.undo(1, "Lee", { agreed: true })).statusCode).toBe(200);
    expect(await removed.inGroup()).toBe(true);
  });
});

describe("while the change runs", () => {
  it("leaves no half-made access record when the client is paused", async () => {
    const h = await setup();
    const original = SandboxM365Api.prototype.getUserGroups;
    vi.spyOn(SandboxM365Api.prototype, "getUserGroups").mockImplementationOnce(async function (this: SandboxM365Api, id: string) {
      h.set({ paused: true });
      return original.call(this, id);
    });
    const run = h.store.createRun({ orgId: h.org.id, ticketId: h.ticket.id, kind: "ticket", mode: "live", title: "x", instruction: "", createdBy: "Dana" });
    const input = { user: ALEX, group: "VPN Users", until: new Date(Date.now() + 86_400_000).toISOString() };
    const action = h.store.createAction({ runId: run.id, orgId: h.org.id, toolUseId: "u", tool: "m365_add_group_member", input, risk: "write", description: "x", rationale: "", status: "approved" });
    const result = await h.agent["execute"](run, action, h.agent["toolsFor"](run).get(action.tool)!, input);
    expect(result).toMatchObject({ is_error: true, content: expect.stringContaining("paused") });
    expect(h.store.listAccessGrants({})).toEqual([]);
    expect(await h.inGroup()).toBe(false);
  });

  it("closes an approved change that the pause stopped during its safety checks", async () => {
    const h = await setup();
    const run = h.store.createRun({ orgId: h.org.id, ticketId: h.ticket.id, kind: "ticket", mode: "live", title: "x", instruction: "", createdBy: "Dana" });
    const make = (id: string) => h.store.createAction({ runId: run.id, orgId: h.org.id, toolUseId: id, tool: "m365_add_group_member", input: { user: ALEX, group: "VPN Users" }, risk: "write", description: "x", rationale: "", status: "approved" });
    const [waiting, started] = [make("u1"), make("u2")];
    h.store.markActionStarted(started.id);
    h.agent["fail"](run.id, "Haley is paused.");
    expect(h.store.getAction(waiting.id)).toMatchObject({ status: "blocked", result: { error: "Not done: Haley is paused." } });
    expect(h.store.getAction(started.id)!.status).toBe("approved");
  });

  it("still reports the change as done when its undo can't be saved", async () => {
    const h = await setup();
    vi.spyOn(h.store, "saveUndo").mockImplementation(() => { throw new Error("disk full"); });
    const run = h.store.createRun({ orgId: h.org.id, ticketId: h.ticket.id, kind: "ticket", mode: "live", title: "x", instruction: "", createdBy: "Dana" });
    const input = { user: ALEX, group: "VPN Users" };
    const action = h.store.createAction({ runId: run.id, orgId: h.org.id, toolUseId: "u", tool: "m365_add_group_member", input, risk: "write", description: "x", rationale: "", status: "approved" });
    await h.agent["execute"](run, action, h.agent["toolsFor"](run).get(action.tool)!, input);
    expect(h.store.getAction(action.id)).toMatchObject({ status: "executed", undo: null });
  });
});
