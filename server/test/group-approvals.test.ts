import { expect, it, vi } from "vitest";
import { z } from "zod";
import { AgentService } from "../src/agent/runner.js";
import { LlmError, type Part } from "../src/ai/types.js";
import { buildTranscript } from "../src/transcript.js";
import { defineTool, type HaleyTool } from "../src/connectors/types.js";
import { lastToolResults, makeApp, ScriptedLlm, text, toolUse, turn } from "./helpers.js";

async function setup(...steps: ConstructorParameters<typeof ScriptedLlm>) {
  const { app, store } = await makeApp();
  const org = store.createOrg({ name: "Contoso", autonomy: "supervised" });
  const ticket = store.createTicket({ orgId: org.id, title: "Help", requesterEmail: "megan.bowen@contoso.example", assurance: "technician" });
  const ran: string[] = [];
  const tool = (name: string, risk: "read" | "write"): HaleyTool => defineTool({ name, description: name, input: z.object({}), risk, describe: () => name, run: async () => { ran.push(name); return { did: name }; } });
  const llm = new ScriptedLlm(...steps);
  const service = () => {
    const agent = new AgentService(store, () => llm, { maxAgentIterations: 30, groupApprovals: true }, () => [{ integrationId: "t", provider: "t", label: "t", tools: [tool("one", "write"), tool("two", "write"), tool("three", "write"), tool("look", "read")], test: async () => "ok" }]);
    agent.attachApprovalEvents({ pending: ({ actions }) => asked.push(actions.map((a) => a.tool).sort()), decided: () => {} });
    return agent;
  };
  const asked: string[][] = [];
  const waiting = () => store.listActions({ status: "pending_approval" });
  return { app, store, org, ticket, llm, ran, asked, waiting, service, agent: service() };
}
const lastText = (llm: ScriptedLlm) => JSON.stringify(llm.requests.at(-1)!.messages.at(-1));

it("asks once what else is needed, and technicians get it all together", async () => {
  const h = await setup(
    turn(toolUse("one", {})),
    turn(text("Also this."), toolUse("two", {}), toolUse("one", {}), toolUse("look", {}), toolUse("update_ticket", { status: "resolved" })),
    turn(toolUse("three", {})),
  );
  const run = h.agent.startTicketRun(h.ticket.id, "Dana");
  await h.agent.settled(run.id);
  expect([h.asked, h.ran]).toEqual([[["one", "two"]], ["look"]]);
  expect(h.store.getTicket(h.ticket.id)!.status).toBe("awaiting_approval");
  const [a, b] = h.waiting();
  await h.agent.decideAction(a.id, true, "Dana");
  await h.agent.settled(run.id);
  expect(h.ran).toEqual(["look"]);
  await h.agent.decideAction(b.id, false, "Dana", "Not this one");
  await h.agent.settled(run.id);
  const results = lastToolResults(h.llm.requests[2]);
  expect(JSON.stringify(results)).toMatch(/already waits for a technician.*did.*haven't been decided yet/);
  expect(JSON.stringify(h.llm.requests[2].messages.at(-1))).toContain("What became of the changes you proposed first");
  expect(h.store.listActions({ runId: run.id }).filter((x) => x.tool === "one")).toHaveLength(1);
  // A later change in the same run goes straight to them.
  expect([h.asked.at(-1), h.llm.requests.length]).toEqual([["three"], 3]);
  await h.app.close();
});

it("goes on with the one change when there's nothing else, or the model can't say", async () => {
  const cut = (stop_reason: "refusal" | "max_tokens" | "end_turn", ...content: Part[]) => () => ({ content, stop_reason });
  for (const answer of [turn(text("Nothing else")), async () => { throw new LlmError("refused", false); }, cut("refusal"), cut("end_turn"), cut("max_tokens", toolUse("two", {})), cut("max_tokens", text("I also"))]) {
    const h = await setup(turn(toolUse("one", {})), answer as never, turn(text("Done.")));
    const run = h.agent.startTicketRun(h.ticket.id, "Dana");
    await h.agent.settled(run.id);
    expect(h.asked).toEqual([["one"]]);
    await h.agent.decideAction(h.waiting()[0].id, true, "Dana");
    await h.agent.settled(run.id);
    expect([h.ran, h.store.getRun(run.id)!.status]).toEqual([["one"], "completed"]);
    expect(lastText(h.llm)).toContain("did");
    // Nothing a real provider would refuse: an empty answer, or a call without a result.
    const sent = h.llm.requests.at(-1)!.messages;
    expect(sent.every((m) => m.parts.length)).toBe(true);
    const ids = (type: string) => sent.flatMap((m) => m.parts).flatMap((p) => (p.type === type ? [p.type === "tool_call" ? p.id : (p as { toolCallId: string }).toolCallId] : []));
    expect(ids("tool_result")).toEqual(ids("tool_call"));
    // The run page shows what it came to, and what Haley was told as context.
    const steps = buildTranscript(h.store.getRunMessages(run.id), h.store.listActions({ runId: run.id }));
    expect(steps.find((s) => s.type === "tool_result")).toMatchObject({ content: '{"did":"one"}', isError: false });
    expect(steps.find((s) => "text" in s && s.text.startsWith("What became"))).toMatchObject({ type: "context" });
    await h.app.close();
  }
});

it("doesn't ask when several were proposed together", async () => {
  const h = await setup(turn(toolUse("one", {}), toolUse("two", {})));
  const run = h.agent.startTicketRun(h.ticket.id, "Dana");
  await h.agent.settled(run.id);
  expect([h.asked, h.llm.requests.length]).toEqual([[["one", "two"]], 1]);
  await h.app.close();
});

it("lets nobody decide, and wakes nobody, while she's still answering", async () => {
  const seen: unknown[] = [];
  let look = async () => {};
  const h = await setup(
    turn(toolUse("one", {})),
    async (req) => { await look(); return turn(toolUse("two", {}))(req); },
    turn(text("Done.")),
  );
  look = async () => {
    const [one] = h.waiting();
    seen.push(
      await h.agent.decideAction(one.id, true, "Dana").catch((e: Error) => e.message),
      (await h.app.inject({ url: "/api/approvals" })).json().length,
      (await h.app.inject({ url: `/api/tickets/${h.ticket.id}` })).json().actions[0].status,
      h.store.pendingForTicket(h.ticket.id).length,
      h.store.stats().awaitingApproval,
    );
    // A technician closes the ticket meanwhile, and it stays closed.
    h.store.updateTicket(h.ticket.id, { status: "closed" }, "Dana");
  };
  const run = h.agent.startTicketRun(h.ticket.id, "Dana");
  await h.agent.settled(run.id);
  expect(seen).toEqual([expect.stringContaining("still checking"), 0, "collecting", 0, 0]);
  expect([h.asked, h.store.pendingForTicket(h.ticket.id).length, h.store.getTicket(h.ticket.id)!.status]).toEqual([[["one", "two"]], 2, "closed"]);
  for (const a of h.waiting()) await h.agent.decideAction(a.id, true, "Dana");
  await h.agent.settled(run.id);
  expect(h.ran).toEqual(["one", "two"]);
  await h.app.close();
});

it("doesn't keep technicians waiting for a model that hangs", async () => {
  const h = await setup(turn(toolUse("one", {})), () => new Promise<never>(() => {}));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const run = h.agent.startTicketRun(h.ticket.id, "Dana");
    await vi.advanceTimersByTimeAsync(59_000);
    expect(h.asked).toEqual([]);
    await vi.advanceTimersByTimeAsync(2_000);
    await h.agent.settled(run.id);
    expect(h.asked).toEqual([["one"]]);
  } finally { vi.useRealTimers(); }
  await h.app.close();
});

it("puts a new account and its group on one card, and adds nobody when the account wasn't made", async () => {
  const email = "nina.park@contoso.example";
  for (const make of [true, false]) {
    const llm = new ScriptedLlm(
      turn(toolUse("m365_create_user", { displayName: "Nina Park", userPrincipalName: email })),
      turn(toolUse("m365_add_group_member", { user: email, group: "VPN Users" })),
      turn(text("Done.")),
    );
    const { app, store, agent } = await makeApp(llm, { groupApprovals: true });
    await app.inject({ method: "POST", url: "/api/demo" });
    const org = store.listOrgs().find((o) => o.name === "Contoso Ltd")!;
    store.updateOrg(org.id, { autonomy: "supervised" });
    const ticket = store.createTicket({ orgId: org.id, title: "New hire", requesterEmail: "megan.bowen@contoso.example", assurance: "technician" });
    const run = agent.startTicketRun(ticket.id, "Dana");
    await agent.settled(run.id);
    const [create, group] = store.listActions({ runId: run.id });
    const card = (await app.inject({ url: "/api/approvals" })).json().find((a: { id: string }) => a.id === group.id);
    expect(card.policy_reason).toContain("an earlier change on this request creates it");
    expect(JSON.stringify(card.facts)).not.toContain("couldn't confirm whose account");
    await agent.decideAction(group.id, true, "Dana");
    await agent.decideAction(create.id, make, "Dana");
    await agent.settled(run.id);
    expect(store.listActions({ runId: run.id }).map((a) => a.status)).toEqual(make ? ["executed", "executed"] : ["rejected", "blocked"]);
    expect(store.listTicketEvents(ticket.id).some((e) => e.body.includes("wasn't created, and this was approved"))).toBe(!make);
    await app.close();
  }
});

it("sends what was proposed to the technicians after a restart in between", async () => {
  const h = await setup(turn(toolUse("one", {})), () => new Promise<never>(() => {}));
  const run = h.agent.startTicketRun(h.ticket.id, "Dana");
  await new Promise((r) => setTimeout(r, 20));
  expect([h.asked, h.llm.requests.length]).toEqual([[], 2]);
  void h.agent.stop(0);
  const next = h.service();
  next.recoverInterrupted();
  await next.settled(run.id);
  expect([h.asked, h.store.getRun(run.id)!.status]).toEqual([[["one"]], "awaiting_approval"]);
  h.llm.push(turn(text("Done.")));
  await next.decideAction(h.waiting()[0].id, true, "Dana");
  await next.settled(run.id);
  expect([h.ran, h.store.getRun(run.id)!.status]).toEqual([["one"], "completed"]);
  await h.app.close();
});

it("never changes whoever already has a new account's address", async () => {
  const email = "alex.wilber@contoso.example";
  const create = () => toolUse("m365_create_user", { displayName: "Alex Wilber", userPrincipalName: email });
  const unnamed = () => toolUse("m365_create_user", { userPrincipalName: email });
  const add = () => toolUse("m365_add_group_member", { user: email, group: "VPN Users" });
  const rule = { name: "r", enabled: true, risks: [], targets: [], departments: [], requesters: [], approvers: [], minAssurance: "directory" as const };
  const waits = { ...rule, id: "r1", tools: ["m365_create_user"], effect: "approve" as const };
  const allow = { ...rule, id: "r2", tools: ["m365_add_group_member"], effect: "allow" as const };
  for (const [policyRules, steps, expected] of [
    [[waits, allow], [turn(create()), turn(add())], ["pending_approval", "pending_approval"]],
    [[waits, allow], [turn(create(), add())], ["pending_approval", "pending_approval"]],
    // Making it runs by itself and fails.
    [[], [turn(create(), add()), turn(text("Done."))], ["failed"]],
    [[], [turn(add(), create()), turn(text("Done."))], ["failed"]],
    // Its input is wrong, so it never gets as far as running.
    [[], [turn(add(), unnamed()), turn(text("Done."))], []],
    [[], [turn(unnamed(), add()), turn(text("Done."))], []],
  ] as const) {
    const { app, store, agent } = await makeApp(new ScriptedLlm(...steps, turn(text("Done."))), { groupApprovals: true });
    await app.inject({ method: "POST", url: "/api/demo" });
    const org = store.listOrgs().find((o) => o.name === "Contoso Ltd")!;
    store.updateOrg(org.id, { autonomy: "autonomous", settings: { ...org.settings, policyRules: [...policyRules] } });
    const run = agent.startTaskRun(org.id, "New hire", "Set up Alex", "Dana");
    await agent.settled(run.id);
    const actions = store.listActions({ runId: run.id });
    expect(actions.map((a) => a.status)).toEqual(expected);
    if (actions[1]) expect(actions[1].policy_reason).toContain("already in use");
    for (const a of actions.filter((x) => x.status === "pending_approval")) await agent.decideAction(a.id, true, "Dana");
    await agent.settled(run.id);
    expect(store.listActions({ runId: run.id }).some((a) => a.status === "executed")).toBe(false);
    await app.close();
  }
});

it("takes a new account's department from the change that makes it", async () => {
  const email = "nina.park@contoso.example";
  for (const department of ["Finance", undefined]) {
    const llm = new ScriptedLlm(turn(toolUse("m365_create_user", { displayName: "Nina Park", userPrincipalName: email, department }), toolUse("m365_add_group_member", { user: email, group: "VPN Users" })));
    const { app, store, agent } = await makeApp(llm);
    await app.inject({ method: "POST", url: "/api/demo" });
    const org = store.listOrgs().find((o) => o.name === "Contoso Ltd")!;
    const rule = { id: "r", name: "Finance needs Lee", enabled: true, tools: [], risks: [], targets: [], departments: ["Finance"], requesters: [], approvers: ["Lee"], effect: "approve" as const, minAssurance: "directory" as const };
    store.updateOrg(org.id, { autonomy: "autonomous", settings: { ...org.settings, policyRules: [rule] } });
    const run = agent.startTaskRun(org.id, "New hire", "Set up Nina", "Dana");
    await agent.settled(run.id);
    const actions = store.listActions({ runId: run.id });
    expect(actions.map((a) => [a.status, a.approvers])).toEqual(Array(2).fill(["pending_approval", department ? ["Lee"] : []]));
    expect(actions.map((a) => a.policy_reason).join()).not.toContain("404");
    await app.close();
  }
});
