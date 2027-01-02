import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_REMOVAL_TRIES } from "../src/accessGrants.js";
import { ConnectorError } from "../src/connectors/types.js";
import { SandboxM365Api } from "../src/connectors/sandbox/m365.js";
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
    expect(held.description).toMatch(/^Add alex.wilber@contoso.example to group "VPN Users" until \d+ \w+ \d{4}, \d\d:\d\d UTC, then remove them$/);
    expect(await h.grants()).toEqual([]);
    await h.agent.decideAction(held.id, "approve", "Dana");
    await h.agent.settled(run.id);
    expect(lastToolResults(llm.requests[1])[0].content).toContain("accessEnds");
    expect(await h.grants()).toMatchObject([{ state: "active", account: ALEX, resource: "VPN Users", approved_by: "Dana" }]);
    await h.tick(47);
    expect(await h.inGroup()).toBe(true);
    const calls = llm.requests.length;
    await h.tick(49);
    expect(await h.inGroup()).toBe(false);
    expect(llm.requests).toHaveLength(calls);
    expect(await h.grants()).toMatchObject([{ state: "ended", end_reason: "removed", ended_by: "haley" }]);
    expect(h.store.listTicketEvents(h.ticket.id).at(-1)!.body).toContain("their access ended as planned");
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
    await h.work();
    expect(await h.grants()).toMatchObject([{ state: "ended", end_reason: "removed" }]);
    await h.tick(3);
    expect(await h.inGroup()).toBe(true);
  });

  it.each([[new Date(Date.now() - HOUR).toISOString()], [at(0.1)], [at(24 * 400)]])("refuses the end date %s without giving access", async (until) => {
    const llm = new ScriptedLlm(turn(add(until)), turn(text("Done.")));
    const h = await setup(llm);
    await h.work();
    expect(lastToolResults(llm.requests[1])[0]).toMatchObject({ is_error: true, content: expect.stringContaining("end date") });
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
    const id = h.store.createAccessGrant({ org_id: h.org.id, ticket_id: h.ticket.id, action_id: "a", tool: "m365_add_group_member", ids: {}, names: [], account: ALEX, resource: "VPN Users", ends_at: at(1), approved_by: null });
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
