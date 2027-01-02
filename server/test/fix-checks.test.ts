import { describe, expect, it } from "vitest";
import { cleanOutput, MAX_FAILED_FIXES } from "../src/fixChecks.js";
import type { M365RemediationState } from "../src/connectors/m365/api.js";
import { GraphM365Api } from "../src/connectors/m365/graph.js";
import { fakeFetch, firstUserText, lastToolResults, makeApp, ScriptedLlm, text, toolUse, turn } from "./helpers.js";

const MIN = 60_000;
const TENANT = "11111111-1111-4111-8111-111111111111";
const resolve = () => toolUse("update_ticket", { status: "resolved" });
const clearCache = () => toolUse("m365_run_remediation", { device: "FAB-1", remediation: "Clear Teams cache" });

/** A live tenant with one device and one script whose run states the test sets. */
function tenant(state: { runs: Array<Record<string, unknown>>; readStatus?: number; afterRun?: () => void }) {
  return fakeFetch([
    [/oauth2\/v2\.0\/token/, () => ({ access_token: "t", expires_in: 3600 })],
    [/deviceRunStates/, () => (state.readStatus ? Response.json({ error: { message: "Forbidden" } }, { status: state.readStatus }) : { value: state.runs })],
    [/initiateOnDemandProactiveRemediation/, () => { state.afterRun?.(); return new Response(null, { status: 204 }); }],
    [/deviceHealthScripts/, () => ({ value: [{ id: "s1", displayName: "Clear Teams cache", description: "" }] })],
    [/managedDevices\/d1/, () => ({ id: "d1", deviceName: "FAB-1", userPrincipalName: "ann@fabrikam.com" })],
    [/managedDevices/, () => ({ value: [{ id: "d1", deviceName: "FAB-1", userPrincipalName: "ann@fabrikam.com" }] })],
  ]);
}
const runState = (at: string, over: Record<string, unknown> = {}) => ({ lastStateUpdateDateTime: at, detectionState: "success", remediationState: "success", managedDevice: { id: "d1" }, ...over });
const OLD = "2026-01-01T00:00:00Z";
const NEW = "2026-01-02T00:00:00Z";

async function setup(llm: ScriptedLlm, net: ReturnType<typeof fakeFetch>) {
  const made = await makeApp(llm, {}, net.impl);
  const org = made.store.createOrg({ name: "Fabrikam", domain: "fabrikam.com", autonomy: "autonomous" });
  made.store.createIntegration({ orgId: org.id, provider: "m365", label: "M365", mode: "live", config: { tenantId: TENANT, clientId: "c", clientSecret: "s" } });
  const ticket = made.store.createTicket({ orgId: org.id, title: "Teams crashes", description: "", requesterEmail: "ann@fabrikam.com", requesterName: "Ann", assurance: "directory" } as never);
  const work = async () => {
    const run = made.agent.startTicketRun(ticket.id, "test");
    await made.agent.settled(run.id);
    return run;
  };
  /** Ticks the scheduler this many minutes from now and waits for any run it starts. */
  const later = async (minutes: number) => {
    await made.scheduler.tick(Date.now() + minutes * MIN);
    for (const r of made.store.listRuns({ ticketId: ticket.id })) await made.agent.settled(r.id);
  };
  const check = () => made.store.listFixChecks({ ticketId: ticket.id }).at(-1)!;
  return { ...made, org, ticket, work, later, check, current: () => made.store.getTicket(ticket.id)! };
}

describe("checking that a fix worked", () => {
  it("stops Haley resolving early, then brings her back with the result", async () => {
    const state = { runs: [runState(OLD)] };
    const llm = new ScriptedLlm(
      turn(clearCache()),
      turn(resolve()),
      turn(text("Checking.")),
      turn(resolve()),
      turn(text("Fixed.")),
    );
    const t = await setup(llm, tenant(state));
    await t.work();
    expect(lastToolResults(llm.requests[1])[0].content).toContain("isn't known yet");
    expect(lastToolResults(llm.requests[2])[0]).toMatchObject({ is_error: true, content: expect.stringContaining("Not resolved") });
    expect(t.check()).toMatchObject({ state: "pending", before_state: { deviceId: "d1", scriptId: "s1", at: OLD } });

    // The old run's result is still there: that isn't this run's outcome.
    await t.later(3);
    expect(t.check().state).toBe("pending");
    expect(llm.requests).toHaveLength(3);

    state.runs = [runState(NEW, { postRemediationDetectionScriptOutput: "Cache is clean\nadmin password: hunter2" })];
    await t.later(10);
    expect(t.check()).toMatchObject({ state: "fixed", output: expect.stringContaining("Cache is clean") });
    const context = firstUserText(llm.requests[3]);
    expect(context).toContain('Checked "Run remediation "Clear Teams cache" on FAB-1". Fixed');
    expect(context).not.toContain("hunter2");
    // Device output is history, never part of the instruction.
    expect(context.slice(context.indexOf("Do this now:"))).not.toContain("Cache is clean");
    expect(t.current().status).toBe("resolved");
    const action = t.store.listActions({ orgId: t.org.id }).find((a) => a.tool === "m365_run_remediation")!;
    expect(action.check).toMatchObject({ state: "fixed" });

    // Settled outcomes aren't looked up or reported again.
    await t.later(60);
    expect(llm.requests).toHaveLength(5);
  });

  it("lets Haley resolve when the requester wrote after the change", async () => {
    const llm = new ScriptedLlm(turn(clearCache()), turn(text("Checking.")), turn(resolve()), turn(text("Done.")));
    const t = await setup(llm, tenant({ runs: [] }));
    await t.work();
    await new Promise((r) => setTimeout(r, 5));
    t.store.addTicketEvent(t.ticket.id, "comment", "Ann", "Works now, thanks!", { channel: "teams", fromRequester: true });
    await t.work();
    expect(t.current().status).toBe("resolved");
  });

  it("escalates after too many failures instead of retrying forever", async () => {
    const state: Parameters<typeof tenant>[0] = { runs: [] };
    let n = 0;
    state.afterRun = () => { state.runs = [runState(new Date(Date.parse(NEW) + ++n * 1000).toISOString(), { remediationState: "remediationFailed" })]; };
    const llm = new ScriptedLlm(...Array.from({ length: MAX_FAILED_FIXES }, () => [turn(clearCache()), turn(text("Trying."))]).flat());
    const t = await setup(llm, tenant(state));
    await t.work();
    for (let i = 1; i <= MAX_FAILED_FIXES; i++) await t.later(i * 5);
    expect(t.store.listFixChecks({ ticketId: t.ticket.id }).map((c) => c.state)).toEqual(Array(MAX_FAILED_FIXES).fill("failed"));
    expect(t.current()).toMatchObject({ status: "escalated", assignee: "unassigned" });
    expect(llm.requests).toHaveLength(MAX_FAILED_FIXES * 2);
  });

  it("gives up after the limit, and waits while Haley is paused", async () => {
    const llm = new ScriptedLlm(turn(clearCache()), turn(text("Checking.")), turn(text("Couldn't tell.")));
    const net = tenant({ runs: [] });
    const t = await setup(llm, net);
    await t.work();
    t.store.updateOrg(t.org.id, { settings: { ...t.org.settings, paused: true } } as never);
    const before = net.calls.length;
    await t.later(200);
    expect(net.calls).toHaveLength(before);
    expect(t.check().state).toBe("pending");
    t.store.updateOrg(t.org.id, { settings: { ...t.org.settings, paused: false } } as never);
    await t.later(200);
    expect(t.check()).toMatchObject({ state: "unclear", detail: expect.stringContaining("No result after 2 hours") });
  });

  it("still makes the change when the state before it can't be read, and says so", async () => {
    const llm = new ScriptedLlm(turn(clearCache()), turn(text("Done what I can.")));
    const net = tenant({ runs: [], readStatus: 403 });
    const t = await setup(llm, net);
    await t.work();
    expect(net.calls.some((c) => c.url.includes("initiateOnDemand"))).toBe(true);
    expect(t.check()).toMatchObject({ state: "unclear", detail: expect.stringContaining("couldn't read the state before") });
    expect(lastToolResults(llm.requests[1])[0].content).toContain("can't be checked");
  });

  it("only notes the outcome when a person has the ticket", async () => {
    const state = { runs: [] as Array<Record<string, unknown>> };
    const llm = new ScriptedLlm(turn(clearCache()), turn(text("Checking.")));
    const t = await setup(llm, tenant(state));
    await t.work();
    t.store.updateTicket(t.ticket.id, { assignee: "Dana" }, "Dana");
    state.runs = [runState(NEW)];
    await t.later(5);
    expect(t.check().state).toBe("fixed");
    expect(llm.requests).toHaveLength(2);
    expect(t.store.listTicketEvents(t.ticket.id).some((e) => e.meta.fixCheck === "fixed")).toBe(true);
  });

  it("check_fixes looks now, and that outcome doesn't wake her again", async () => {
    const state: Parameters<typeof tenant>[0] = { runs: [] };
    state.afterRun = () => { state.runs = [runState(NEW, { remediationState: "skipped" })]; };
    const llm = new ScriptedLlm(turn(clearCache()), turn(toolUse("check_fixes", {})), turn(text("Something else is wrong.")));
    const t = await setup(llm, tenant(state));
    await t.work();
    expect(JSON.parse(lastToolResults(llm.requests[2])[0].content).changes).toEqual([expect.objectContaining({ outcome: "unclear", detail: expect.stringContaining("changed nothing") })]);
    await t.later(5);
    expect(llm.requests).toHaveLength(3);
  });

  it("records nothing for a dry run", async () => {
    const llm = new ScriptedLlm(turn(clearCache()), turn(text("Plan.")));
    const t = await setup(llm, tenant({ runs: [] }));
    const run = t.agent.startTicketRun(t.ticket.id, "test", "plan");
    await t.agent.settled(run.id);
    expect(t.store.listFixChecks({ ticketId: t.ticket.id })).toEqual([]);
  });

  it("matches run states to the device, whatever else the script ran on", async () => {
    const net = tenant({ runs: [runState(NEW, { managedDevice: { id: "other" }, remediationState: "scriptError" }), runState(OLD)] });
    const api = new GraphM365Api({ tenantId: TENANT, clientId: "c", clientSecret: "s" }, net.impl);
    expect(await api.remediationState("d1", "s1")).toMatchObject({ updatedAt: OLD, remediation: "success" } satisfies Partial<M365RemediationState>);
    expect(await api.remediationState("d2", "s1")).toBeNull();
  });
});

describe("script output", () => {
  it("drops lines that look like credentials and cuts the rest short", () => {
    expect(cleanOutput("Spooler restarted\nAPI key: abc\nclientSecret=xyz\ntoken eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9")).toBe(
      ["Spooler restarted", ...Array(3).fill("[line removed: looks like a credential]")].join("\n"),
    );
    expect(cleanOutput("x ".repeat(1000)).length).toBeLessThan(450);
    expect(cleanOutput(null)).toBe("");
  });
});
