import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_REMOVAL_TRIES } from "../src/accessGrants.js";
import { ConnectorError } from "../src/connectors/types.js";
import { SandboxGoogleApi } from "../src/connectors/sandbox/google.js";
import { SandboxM365Api } from "../src/connectors/sandbox/m365.js";
import { ViewerPrivacy } from "../src/viewerPrivacy.js";
import type { OrgSettings } from "../src/types.js";
import { lastToolResults, makeApp, ScriptedLlm, text, toolUse, turn } from "./helpers.js";

const ALEX = "alex.wilber@contoso.example";
const HOUR = 3_600_000;
let close: (() => Promise<unknown>) | null = null;
afterEach(async () => { vi.restoreAllMocks(); await close?.(); close = null; });

const at = (hours: number) => new Date(Date.now() + hours * HOUR).toISOString();
const add = (until?: string) => toolUse("m365_add_group_member", { user: ALEX, group: "VPN Users", ...(until ? { until } : {}) });
const take = () => toolUse("m365_remove_group_member", { user: ALEX, group: "vpn users" });

async function setup(llm: ScriptedLlm, autonomy: "autonomous" | "supervised" = "autonomous", settings: Partial<OrgSettings> = {}) {
  const h = await makeApp(llm);
  close = () => h.app.close();
  await h.app.inject({ method: "POST", url: "/api/demo" });
  const org = h.store.listOrgs().find((o) => o.name === "Contoso Ltd")!;
  const set = (more: Partial<OrgSettings>, mode: "autonomous" | "supervised" | "read_only" = autonomy) => h.store.updateOrg(org.id, { autonomy: mode, settings: { ...h.store.getOrg(org.id)!.settings, ...more } });
  set({ policyRules: [], ...settings });
  const ticket = h.store.createTicket({ orgId: org.id, title: "VPN for Alex", requesterName: "Megan", requesterEmail: "megan.bowen@contoso.example", channel: "email", assurance: "email" });
  const work = async () => { const run = h.agent.startTicketRun(ticket.id, "Dana"); await h.agent.settled(run.id); return run; };
  const grants = async (q = `ticketId=${ticket.id}`) => (await h.app.inject({ url: `/api/access-grants?${q}` })).json();
  const call = (method: "POST" | "PATCH", url: string, payload?: object, who = "Dana") => h.app.inject({ method, url: `/api/access-grants/${url}`, headers: { "x-haley-user": who }, payload });
  const inGroup = async () => {
    const res = await h.agent["toolsFor"](h.store.listRuns({ ticketId: ticket.id })[0]).get("m365_get_user")!.run({ user: ALEX }, { orgId: org.id, runId: "", ticketId: null });
    return JSON.stringify(res).includes("VPN Users");
  };
  const tick = (hours: number) => h.scheduler.tick(Date.now() + hours * HOUR);
  return { ...h, org, set, ticket, work, grants, call, inGroup, tick, now: () => h.store.getTicket(ticket.id)! };
}

describe("access with an end date", () => {
  it("is approved with its removal, then removed by the server with no model call", async () => {
    const llm = new ScriptedLlm(turn(add(at(48))), turn(text("Alex has the VPN until then.")));
    const h = await setup(llm, "supervised");
    const run = await h.work();
    const [held] = h.store.listActions({ status: "pending_approval" });
    expect(held.description).toMatch(/^Add alex.wilber@contoso.example to group "VPN Users" until \w{3}, \d+ \w+ \d{4}, \d\d:\d\d UTC, then remove them$/);
    expect(await h.grants()).toEqual([]);
    await h.agent.decideAction(held.id, "approve", "Dana");
    await h.agent.settled(run.id);
    expect(lastToolResults(llm.requests[1])[0].content).toContain("accessEnds");
    expect(await h.grants()).toMatchObject([{ state: "active", account: ALEX, resource: "VPN Users", approved_by: "Dana" }]);
    await h.tick(47);
    expect(await h.inGroup()).toBe(true);
    const calls = llm.requests.length;
    await h.tick(48.1);
    expect(await h.inGroup()).toBe(false);
    expect(llm.requests).toHaveLength(calls);
    expect(await h.grants()).toMatchObject([{ state: "ended", end_reason: "removed", ended_by: "haley" }]);
    expect(h.store.listTicketEvents(h.ticket.id).at(-1)!.body).toContain("their access ended as planned");
  });

  it("says so when it was removed late", async () => {
    const h = await setup(new ScriptedLlm(turn(add(at(2))), turn(text("Done."))));
    await h.work();
    await h.tick(5);
    expect(h.store.listTicketEvents(h.ticket.id).at(-1)!.body).toMatch(/That was late: it should have ended \w{3}, /);
  });

  it("never touches access they already had", async () => {
    const llm = new ScriptedLlm(turn(add()), turn(add(at(2))), turn(text("Done.")));
    const h = await setup(llm);
    await h.work();
    expect(lastToolResults(llm.requests[2])[0].content).toContain("nothing will be removed");
    expect(await h.grants()).toEqual([]);
    await h.tick(3);
    expect(await h.inGroup()).toBe(true);
  });

  it("moves the date when asked again, and doesn't become permanent without one", async () => {
    const llm = new ScriptedLlm(turn(add(at(2))), turn(add(at(20))), turn(add()), turn(text("Done.")));
    const h = await setup(llm);
    await h.work();
    expect(lastToolResults(llm.requests[3])[0].content).toContain("Only a technician can make it permanent");
    expect(await h.grants()).toHaveLength(1);
    await h.tick(3);
    expect(await h.inGroup()).toBe(true);
    await h.tick(21);
    expect(await h.inGroup()).toBe(false);
  });

  it("forgets the end date once Haley removed them, so access given later stays", async () => {
    const h = await setup(new ScriptedLlm(turn(add(at(2))), turn(take()), turn(add()), turn(text("Done."))));
    const run = await h.work();
    const [removal] = h.store.listActions({ status: "pending_approval" });
    expect(removal.policy_reason).toContain("access away");
    await h.agent.decideAction(removal.id, "approve", "Dana");
    await h.agent.settled(run.id);
    expect(await h.grants()).toMatchObject([{ state: "ended", end_reason: "removed" }]);
    await h.tick(3);
    expect(await h.inGroup()).toBe(true);
  });

  it.each([[new Date(Date.now() - HOUR).toISOString()], [at(0.1)], [at(24 * 400)]])("refuses the end date %s without giving access", async (until) => {
    const llm = new ScriptedLlm(turn(add(until)), turn(text("Done.")));
    const h = await setup(llm);
    await h.work();
    expect(lastToolResults(llm.requests[1])[0]).toMatchObject({ is_error: true, content: expect.stringContaining("end date") });
    expect(h.store.listActions({ runId: h.store.listRuns({ ticketId: h.ticket.id })[0].id })).toEqual([]);
    expect(await h.inGroup()).toBe(false);
  });

  it("asks a person when nobody knows whether the change worked, but not after a refusal", async () => {
    const h = await setup(new ScriptedLlm(turn(add(at(2))), turn(add(at(2))), turn(text("Done."))));
    vi.spyOn(SandboxM365Api.prototype, "addGroupMember").mockRejectedValueOnce(new ConnectorError("no", 403)).mockRejectedValueOnce(new ConnectorError("gateway", 504));
    await h.work();
    const [only, ...rest] = await h.grants();
    expect(rest).toEqual([]);
    expect(only.state).toBe("check");
    await h.tick(3);
    expect((await h.grants())[0].state).toBe("check");
    expect((await h.call("PATCH", only.id, { endsAt: at(5) })).statusCode).toBe(409);
    expect((await h.call("POST", `${only.id}/remove`)).statusCode).toBe(200);
  });

  it("marks a grant the server was stopped in the middle of", async () => {
    const h = await setup(new ScriptedLlm());
    const id = h.store.createAccessGrant({ org_id: h.org.id, ticket_id: h.ticket.id, action_id: "a", integration_id: "i", tool: "m365_add_group_member", ids: {}, names: [], account: ALEX, resource: "VPN Users", ends_at: at(1), approved_by: null });
    h.agent.recoverInterrupted();
    expect(h.store.getAccessGrant(id)).toMatchObject({ state: "check", last_error: expect.stringContaining("stopped") });
  });

  it("keeps trying when the removal fails, and after a day a technician gets the ticket", async () => {
    const h = await setup(new ScriptedLlm(turn(add(at(1))), turn(toolUse("update_ticket", { status: "resolved" })), turn(text("Done."))));
    await h.work();
    const broken = vi.spyOn(SandboxM365Api.prototype, "removeGroupMember").mockRejectedValue(new ConnectorError("throttled", 503));
    await h.tick(2);
    await h.tick(2.5);
    expect(broken).toHaveBeenCalledTimes(1);
    expect((await h.grants())[0]).toMatchObject({ state: "active", last_error: "throttled" });
    for (let i = 1; i < MAX_REMOVAL_TRIES; i++) await h.tick(2.1 + i * 1.1);
    expect(h.now()).toMatchObject({ status: "escalated", assignee: "unassigned" });
    broken.mockRejectedValue(new ConnectorError("not found", 404));
    await h.tick(60);
    expect((await h.grants())[0]).toMatchObject({ state: "ended", end_reason: "already_gone" });
  });

  it("waits while the client is paused, and respects read-only and a rule against it", async () => {
    const h = await setup(new ScriptedLlm(turn(add(at(1))), turn(text("Done."))));
    await h.work();
    const ban = (groups: string[]) => ({ id: "r", name: "Hands off", enabled: true, tools: ["*_remove_group_member"], risks: [], targets: [], departments: [], groups, requesters: [], effect: "deny" as const, approvers: [], minAssurance: "email" as const });
    h.set({ paused: true });
    await h.tick(2);
    expect((await h.grants())[0]).toMatchObject({ state: "active", last_error: null, paused: true });
    h.set({ paused: false }, "read_only");
    await h.tick(2);
    expect((await h.grants())[0].last_error).toContain("read-only");
    h.set({ policyRules: [ban(["vpn*"])] });
    await h.tick(4);
    expect((await h.grants())[0].last_error).toContain("Hands off");
    h.set({ policyRules: [ban(["Finance"])] });
    await h.tick(6);
    expect((await h.grants())[0].state).toBe("ended");
  });

  it("lets technicians move, keep or remove it, but only the named ones give more time", async () => {
    const rule = { id: "r", name: "VPN", enabled: true, tools: [], risks: [], targets: [], departments: [], requesters: [], effect: "approve" as const, approvers: ["Riley"], minAssurance: "email" as const };
    const h = await setup(new ScriptedLlm(turn(add(at(10))), turn(text("Done."))), "autonomous", { policyRules: [rule] });
    const run = await h.work();
    await h.agent.decideAction(h.store.listActions({ status: "pending_approval" })[0].id, "approve", "Riley");
    await h.agent.settled(run.id);
    const [{ id, ids }] = await h.grants(`orgId=${h.org.id}`);
    expect(ids).toBeUndefined();
    const askedOf = async (who: string) => (await h.app.inject({ url: `/api/access-grants?orgId=${h.org.id}`, headers: { "x-haley-user": who } })).json()[0].more_time_from;
    expect([await askedOf("Dana"), await askedOf("riley")]).toEqual([["Riley"], []]);
    expect((await h.call("PATCH", id, { endsAt: at(20) })).statusCode).toBe(403);
    expect((await h.call("POST", `${id}/keep`)).statusCode).toBe(403);
    expect((await h.call("PATCH", id, { endsAt: at(5) })).statusCode).toBe(200);
    expect((await h.call("PATCH", id, { endsAt: at(-5) })).statusCode).toBe(400);
    expect((await h.call("POST", `${id}/keep`, undefined, "Riley")).statusCode).toBe(200);
    await h.tick(30);
    expect(await h.inGroup()).toBe(true);
    expect((await h.call("POST", `${id}/remove`)).statusCode).toBe(409);
    expect(await h.grants(`orgId=${h.org.id}`)).toEqual([]);
  });

  it("leaves access alone that was kept or moved while another removal ran", async () => {
    const megan = toolUse("m365_add_group_member", { user: "grady.archie@contoso.example", group: "VPN Users", until: at(1) });
    const h = await setup(new ScriptedLlm(turn(add(at(0.9)), megan), turn(text("Done."))));
    await h.work();
    const [first, second] = await h.grants();
    const real = SandboxM365Api.prototype.removeGroupMember;
    const removed = vi.spyOn(SandboxM365Api.prototype, "removeGroupMember").mockImplementation(async function (this: SandboxM365Api, ...args) {
      expect((await h.call("POST", `${first.id}/keep`)).statusCode).toBe(409);
      expect((await h.call("PATCH", first.id, { endsAt: at(9) })).statusCode).toBe(409);
      expect((await h.call("POST", `${second.id}/keep`)).statusCode).toBe(200);
      return real.apply(this, args);
    });
    await h.tick(2);
    expect(removed).toHaveBeenCalledTimes(1);
    expect((await h.grants()).map((g: any) => g.end_reason)).toEqual(["removed", "kept"]);
  });

  it("leaves it to a technician when a retry finds the access there", async () => {
    const llm = new ScriptedLlm(turn(add(at(2))), turn(add(at(2))), turn(text("Done.")));
    const h = await setup(llm);
    const real = SandboxM365Api.prototype.addGroupMember;
    vi.spyOn(SandboxM365Api.prototype, "addGroupMember").mockImplementationOnce(async function (this: SandboxM365Api, ...args) {
      await real.apply(this, args);
      throw new ConnectorError("gateway timeout", 504);
    });
    await h.work();
    expect(lastToolResults(llm.requests[2])[0]).toMatchObject({ is_error: true, content: expect.stringContaining("A technician has to check") });
    const all = await h.grants();
    expect(all).toMatchObject([{ state: "check", last_error: expect.stringContaining("gateway timeout") }]);
    expect((await h.call("POST", `${all[0].id}/gone`)).statusCode).toBe(200);
    expect((await h.grants())[0]).toMatchObject({ state: "ended", end_reason: "already_gone", ended_by: "Dana" });
  });

  it("becomes permanent when a technician approves that, and the card says so", async () => {
    const h = await setup(new ScriptedLlm(turn(add(at(2))), turn(add()), turn(text("Done."))), "supervised");
    const run = await h.work();
    const approve = async () => {
      const [held] = (await h.app.inject({ url: "/api/approvals" })).json();
      await h.agent.decideAction(held.id, "approve", "Dana");
      await h.agent.settled(run.id);
      return JSON.stringify(held.facts);
    };
    expect(await approve()).not.toContain("permanent");
    expect(await approve()).toContain("Approving this makes it permanent");
    expect(await h.grants()).toMatchObject([{ state: "ended", end_reason: "kept", ended_by: "Dana" }]);
    await h.tick(3);
    expect(await h.inGroup()).toBe(true);
  });

  it("doesn't look in another tenant after the integration was replaced", async () => {
    const h = await setup(new ScriptedLlm(turn(add(at(1))), turn(text("Done."))));
    await h.work();
    for (const i of h.store.listIntegrations(h.org.id).filter((x) => x.provider === "m365")) await h.app.inject({ method: "DELETE", url: `/api/integrations/${i.id}` });
    h.store.createIntegration({ orgId: h.org.id, provider: "m365", label: "New", mode: "sandbox", config: { domain: "contoso.example" } });
    const removed = vi.spyOn(SandboxM365Api.prototype, "removeGroupMember");
    await h.tick(2);
    expect(removed).not.toHaveBeenCalled();
    expect((await h.grants())[0]).toMatchObject({ state: "check", last_error: expect.stringContaining("integration") });
    expect(h.now().status).toBe("escalated");
  });

  it("hides from viewers who got what after a private lookup", async () => {
    const h = await setup(new ScriptedLlm(turn(toolUse("m365_list_inbox_rules", { user: "megan.bowen@contoso.example" })), turn(add(at(1))), turn(text("Done."))));
    await h.work();
    const [grant] = h.store.listAccessGrants({ ticketId: h.ticket.id });
    expect(grant.account).toBe(ALEX);
    await h.tick(2);
    const privacy = new ViewerPrivacy(h.store);
    expect(JSON.stringify([privacy.accessGrant(grant).account, privacy.accessGrant(grant).resource, privacy.events(h.ticket.id, h.store.listTicketEvents(h.ticket.id).filter((e) => e.meta.accessGrant))])).not.toMatch(/alex|vpn/i);
  });

  describe("with Google", () => {
    const KEVIN = "kevin@acme-health.example";
    const BILLING = "billing@acme-health.example";
    const google = async () => {
      const h = await setup(new ScriptedLlm(turn(toolUse("gws_add_group_member", { groupEmail: BILLING, userEmail: KEVIN, until: at(1) })), turn(text("Done."))));
      const org = h.store.listOrgs().find((o) => h.store.listIntegrations(o.id).some((i) => i.provider === "google"))!;
      h.store.updateOrg(org.id, { autonomy: "autonomous", settings: { ...org.settings, policyRules: [] } });
      const ticket = h.store.createTicket({ orgId: org.id, title: "Billing", requesterEmail: KEVIN, channel: "email", assurance: "email" });
      const run = h.agent.startTicketRun(ticket.id, "Dana");
      await h.agent.settled(run.id);
      const api = (await listSandbox(h, org.id)) as any;
      return { h, state: api.state, grant: () => h.store.listAccessGrants({ ticketId: ticket.id })[0] };
    };
    // The sandbox's own state, to rename things in it as an admin would.
    const listSandbox = async (h: Awaited<ReturnType<typeof setup>>, orgId: string) => {
      let found: unknown;
      const real = SandboxGoogleApi.prototype.listUsers;
      const spy = vi.spyOn(SandboxGoogleApi.prototype, "listUsers").mockImplementation(function (this: SandboxGoogleApi, q?: string) { found = this; return real.call(this, q); });
      await h.agent["toolsFor"]({ org_id: orgId, ticket_id: null } as never).get("gws_list_users")!.run({}, {} as never);
      spy.mockRestore();
      return found;
    };

    it.each(["person", "group", "address given to someone else"])("removes the right person after a rename: %s", async (what) => {
      const { h, state, grant } = await google();
      const kevin = state.users.find((u: any) => u.primaryEmail === KEVIN);
      const tom = state.users.find((u: any) => u.primaryEmail.startsWith("tom@"));
      expect(kevin.groups.map((g: any) => g.email)).toContain(BILLING);
      if (what === "group") {
        state.groups.find((g: any) => g.email === BILLING).email = "money@acme-health.example";
        for (const u of state.users) for (const g of u.groups) if (g.email === BILLING) g.email = "money@acme-health.example";
      } else kevin.primaryEmail = "kevin.walsh@acme-health.example";
      if (what.startsWith("address")) tom.aliases.push(KEVIN);
      await h.tick(2);
      expect(grant()).toMatchObject({ state: "ended", end_reason: "removed" });
      expect(kevin.groups).toHaveLength(1);
      expect(tom.groups).toHaveLength(2);
    });

    it("knows a group by its alias, and closes the record when they're taken out by it", async () => {
      const { h, state, grant } = await google();
      const org = h.store.getOrg(grant().org_id)!;
      const alias = "payments@acme-health.example";
      state.groups.find((g: any) => g.email === BILLING).aliases = [alias];
      const tool = h.agent["toolsFor"]({ org_id: org.id, ticket_id: null } as never).get("gws_remove_group_member")!;
      const input = { groupEmail: alias, userEmail: KEVIN };
      expect(await tool.groupNames!(input)).toEqual(expect.arrayContaining([BILLING, alias]));
      const timing = await h.agent["prepareTiming"]({ org_id: org.id, ticket_id: null } as never, { id: "x" } as never, tool, input);
      timing!.done(await tool.run(input, {} as never));
      expect(grant()).toMatchObject({ state: "ended", end_reason: "removed" });
    });
  });

  it("says which date holds when two runs give the same access at once", async () => {
    const llm = new ScriptedLlm(turn(add(at(48))), turn(text("Done.")));
    const h = await setup(llm);
    const other = h.store.createTicket({ orgId: h.org.id, title: "Same", requesterEmail: "megan.bowen@contoso.example", channel: "email", assurance: "email" });
    const real = SandboxM365Api.prototype.addGroupMember;
    vi.spyOn(SandboxM365Api.prototype, "addGroupMember").mockImplementationOnce(async function (this: SandboxM365Api, ...args) {
      const tool = h.agent["toolsFor"]({ org_id: h.org.id, ticket_id: null } as never).get("m365_add_group_member")!;
      await expect(h.agent["prepareTiming"]({ org_id: h.org.id, ticket_id: other.id } as never, { id: "x" } as never, tool, { user: ALEX, group: "VPN Users", until: at(2) })).rejects.toThrow(/another run is giving this same access until \w{3}, .* that date holds/);
      return real.apply(this, args);
    });
    await h.work();
    expect(await h.grants()).toMatchObject([{ state: "active" }]);
    expect(h.store.listAccessGrants({ ticketId: other.id })).toEqual([]);
  });

  it("opens a ticket when access without one can't be taken back", async () => {
    const h = await setup(new ScriptedLlm(turn(add(at(1))), turn(text("Done."))));
    const run = h.agent.startTaskRun(h.org.id, "Task", "Add Alex", "Dana");
    await h.agent.settled(run.id);
    vi.spyOn(SandboxM365Api.prototype, "removeGroupMember").mockRejectedValue(new ConnectorError("down", 503));
    for (let i = 0; i < MAX_REMOVAL_TRIES; i++) await h.tick(2 + i * 1.1);
    const [grant] = h.store.listAccessGrants({ orgId: h.org.id });
    expect(h.store.getTicket(grant.ticket_id!)).toMatchObject({ status: "escalated", assignee: "unassigned", title: `Remove ${ALEX} from VPN Users` });
  });

  it("works for Google groups too", async () => {
    const h = await setup(new ScriptedLlm());
    const google = h.store.listOrgs().find((o) => h.store.listIntegrations(o.id).some((i) => i.provider === "google"))!;
    h.store.updateOrg(google.id, { autonomy: "autonomous", settings: { ...google.settings, policyRules: [] } });
    const tools = h.agent["toolsFor"]({ org_id: google.id, ticket_id: null } as never);
    const groups = (await tools.get("gws_list_groups")!.run({}, {} as never)) as Array<{ email: string }>;
    const users = (await tools.get("gws_list_users")!.run({}, {} as never)) as Array<{ primaryEmail: string }>;
    const { timed, run } = tools.get("gws_add_group_member")!;
    for (const [group, u] of groups.flatMap((g) => users.map((x) => [g.email, x] as const))) {
      const input = { groupEmail: group, userEmail: u.primaryEmail, role: "MEMBER" };
      if (((await run(input, {} as never)) as { changed?: boolean }).changed === false) continue;
      const key = await timed!.key(input);
      await timed!.end(key.ids);
      const left = (await tools.get("gws_list_groups")!.run({ userEmail: u.primaryEmail }, {} as never)) as Array<{ email: string }>;
      return expect(left.map((g) => g.email)).not.toContain(group);
    }
    throw new Error("Everyone was already in the group");
  });
});
