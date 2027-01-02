import { expect, it, vi } from "vitest";
import { z } from "zod";
import { AgentService } from "../src/agent/runner.js";
import { LlmError, type Part } from "../src/ai/types.js";
import { buildTranscript } from "../src/transcript.js";
import { unusualAddress } from "../src/connectors/addressPattern.js";
import { defineTool, type HaleyTool } from "../src/connectors/types.js";
import { SandboxM365Api } from "../src/connectors/sandbox/m365.js";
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
    turn(toolUse("three", {})), turn(text("Nothing else")),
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
  // Before a second visit she's asked once more, and after that they get her changes straight away.
  expect([h.asked.at(-1), h.llm.requests.length]).toEqual([["three"], 4]);
  h.llm.push(turn(toolUse("one", { n: 2 })));
  await h.agent.decideAction(h.waiting()[0].id, true, "Dana");
  await h.agent.settled(run.id);
  expect([h.asked.at(-1), h.llm.requests.length]).toEqual([["one"], 5]);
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

it("points out an address of another kind than the client's others", () => {
  const people = (...list: Array<[string, string]>) => list.map(([name, local]) => ({ name, address: `${local}@clinic.example` }));
  const firsts = people(["Sam Chen", "sam"], ["Priya Nair", "Priya"], ["Tom Baker", "tom"], ["Front Desk", "reception"]);
  const check = (local: string, name: string, others = firsts) => unusualAddress(`${local}@clinic.example`, name, others);
  expect(check("dana.whitfield", "Dana Whitfield")).toContain("look like sam@clinic.example, so dana@clinic.example would be usual.");
  for (const [local, name] of [["Dana", "Dana Whitfield"], ["dana2", "Dana Whitfield"], ["scanner", "Scanner"], ["sam.hill", "Sam Hill"]]) expect(check(local, name)).toBeNull();
  // Too few people, no clear pattern, or another domain.
  expect(check("dana.whitfield", "Dana Whitfield", firsts.slice(0, 2))).toBeNull();
  expect(check("dana.whitfield", "Dana Whitfield", [...firsts, ...people(["Ana Diaz", "ana.diaz"], ["Bo Li", "bo.li"])])).toBeNull();
  expect(unusualAddress("dana.whitfield@other.example", "Dana Whitfield", firsts)).toBeNull();
  expect(check("zoe", "Zoe O'Brien", people(["Ann Lee", "alee"], ["Bo Li", "bli"], ["Cy Oz", "coz"]))).toContain("zobrien@");

  // Names as directories really write them.
  const dotted = people(["Sam Chen", "sam.chen"], ["Nair, Priya", "priya.nair"], ["Dr. Tom Baker (Clinic)", "tom.baker"]);
  for (const [local, name] of [
    ["dana.whitfield", "Whitfield, Dana"], ["dana.whitfield", "Dr. Dana Whitfield"], ["dana.whitfield", "Dana Whitfield (Contractor)"], ["john.smith", "John Smith Jr."], ["john.smith", "John Smith, MD"],
    ["soren.kjaer", "Søren Kjær"], ["jorg.mueller", "Jörg Müller"], ["zoe", "Zoë Brown"], ["maria.garcia", "Maria Garcia Lopez"], ["maria.lopez", "Maria Garcia Lopez"],
    ["ann.smith-jones", "Ann Smith-Jones"], ["ann.smith", "Ann Smith-Jones"], ["pat.obrien", "Pat O'Brien"], ["pat.obrien", "Pat O’Brien"],
  ]) expect([name, check(local, name, dotted)]).toEqual([name, null]);
  for (const name of ["Whitfield, Dana", "Dr. Dana Whitfield", "Dana Whitfield (Contractor)", "Dana Whitfield Jr.", "Whitfield, Dana, MD"]) expect(check("dana", name, dotted)).toContain("dana.whitfield@clinic.example would be usual");
});

it("says on the cards what's unusual about a new account, and doesn't warn about it twice", async () => {
  const cardsFor = async (client: string, requesterEmail: string, ...calls: Part[]) => {
    const { app, store, agent } = await makeApp(new ScriptedLlm(turn(...calls), turn(text("Nothing else."))), { groupApprovals: true });
    await app.inject({ method: "POST", url: "/api/demo" });
    const org = store.listOrgs().find((o) => o.name.startsWith(client))!;
    store.updateOrg(org.id, { autonomy: "supervised" });
    const ticket = store.createTicket({ orgId: org.id, title: "New hire", requesterEmail, assurance: "directory" });
    const run = agent.startTicketRun(ticket.id, "Dana");
    await agent.settled(run.id);
    const cards = (await app.inject({ url: "/api/approvals" })).json().filter((a: any) => a.run_id === run.id);
    await app.close();
    return cards.map((c: any) => ({ tool: c.tool, reason: c.policy_reason, facts: c.facts.map((f: any) => `${f.level}: ${f.text}`).join("\n") }));
  };
  const google = await cardsFor("Acme", "sam@acme-health.example", toolUse("gws_create_user", { givenName: "Dana", familyName: "Whitfield", primaryEmail: "dana.whitfield@acme-health.example" }), toolUse("gws_add_group_member", { groupEmail: "clinical@acme-health.example", userEmail: "dana.whitfield@acme-health.example" }));
  expect(google).toHaveLength(2);
  expect(google[0].reason).toContain("dana@acme-health.example would be usual");
  expect(google[0].facts).toContain("warn: This creates an account for dana.whitfield@acme-health.example.");
  expect(google[1].facts).toContain("info: This is for dana.whitfield@acme-health.example, the new account this request also creates.");
  expect(google[1].facts).not.toContain("not the requester's own account");

  // The address is someone's already, so the change would be theirs and the warning stays.
  const taken = "alex.wilber@contoso.example";
  const m365 = await cardsFor("Contoso", "megan.bowen@contoso.example", toolUse("m365_create_user", { displayName: "Alex Wilber", userPrincipalName: taken }), toolUse("m365_add_group_member", { user: taken, group: "VPN Users" }));
  expect(m365[0].reason).not.toContain("usual");
  expect(m365[1].facts).toContain(`warn: This changes ${taken}, not the requester's own account.`);

  // So does it when the directory doesn't answer: that isn't the same as a free address.
  const down = vi.spyOn(SandboxM365Api.prototype, "getUser").mockRejectedValue(new Error("timed out"));
  const unsure = await cardsFor("Contoso", "megan.bowen@contoso.example", toolUse("m365_create_user", { displayName: "Alex Wilber", userPrincipalName: taken }), toolUse("m365_add_group_member", { user: taken, group: "VPN Users" }));
  down.mockRestore();
  expect(unsure[1].reason).toContain("Couldn't confirm the affected account");
  expect(unsure[1].facts).toContain("warn: Haley couldn't confirm whose account this changes.");
  expect(unsure[1].facts).toContain(`warn: This changes ${taken}, not the requester's own account.`);
});

it("asks a second time when her first answer only looked something up or tried to write", async () => {
  const note = toolUse("add_internal_note", { note: "Waiting." });
  const first = () => turn(toolUse("one", {}));
  const h = await setup(first(), turn(toolUse("look", {}), note), turn(toolUse("two", {})));
  const run = h.agent.startTicketRun(h.ticket.id, "Dana");
  await h.agent.settled(run.id);
  expect([h.asked, h.ran]).toEqual([[["one", "two"]], ["look"]]);
  expect(lastText(h.llm)).toContain("didn't name any change");
  h.llm.push(turn(text("Done.")));
  for (const a of h.waiting()) await h.agent.decideAction(a.id, true, "Dana");
  await h.agent.settled(run.id);
  expect([h.ran, h.store.getRun(run.id)!.status]).toEqual([["look", "one", "two"], "completed"]);
  await h.app.close();

  // Only once: then technicians are asked about what there is.
  const g = await setup(first(), turn(toolUse("look", {})), turn(toolUse("look", {})));
  const other = g.agent.startTicketRun(g.ticket.id, "Dana");
  await g.agent.settled(other.id);
  expect([g.asked, g.llm.requests.length]).toEqual([[["one"]], 3]);
  await g.app.close();
});

it("doesn't lose or repeat a waiting change when the server restarts during the second question", async () => {
  const h = await setup(turn(toolUse("one", {})), turn(toolUse("look", {})), () => new Promise<never>(() => {}));
  const run = h.agent.startTicketRun(h.ticket.id, "Dana");
  await new Promise((r) => setTimeout(r, 30));
  expect([h.asked, h.llm.requests.length]).toEqual([[], 3]);
  void h.agent.stop(0);
  const next = h.service();
  next.recoverInterrupted();
  await next.settled(run.id);
  expect([h.asked, h.waiting().length]).toEqual([[["one"]], 1]);
  h.llm.push(turn(text("Done.")));
  await next.decideAction(h.waiting()[0].id, true, "Dana");
  await next.settled(run.id);
  expect([h.ran, h.store.getRun(run.id)!.status]).toEqual([["look", "one"], "completed"]);
  await h.app.close();
});

it("says with the results that a reply written before the decision was never sent", async () => {
  const early = toolUse("reply_to_requester", { message: "All done." });
  // She replied at once, or only after being asked again what else she needs.
  for (const [steps, unsent] of [[[turn(early), turn(text("Nothing else"))], true], [[turn(toolUse("look", {})), turn(early)], true], [[turn(text("Nothing else"))], false]] as const) {
    const h = await setup(turn(toolUse("one", {})), ...steps, turn(text("Done.")));
    const run = h.agent.startTicketRun(h.ticket.id, "Dana");
    await h.agent.settled(run.id);
    await h.agent.decideAction(h.waiting()[0].id, true, "Dana");
    await h.agent.settled(run.id);
    expect(h.store.listTicketEvents(h.ticket.id).filter((e) => e.kind === "reply" && !e.meta.auto)).toEqual([]);
    expect(lastText(h.llm).includes("was never sent")).toBe(unsent);
    await h.app.close();
  }
});

it("tells technicians that a password is still held, whatever the summary says", async () => {
  const summary = "Reset it. The temporary password is being delivered securely to Megan, not through me.";
  const llm = new ScriptedLlm(turn(toolUse("m365_reset_password", { user: "isaiah.langer@contoso.example" })), turn(text(summary)));
  const { app, store, agent } = await makeApp(llm);
  await app.inject({ method: "POST", url: "/api/demo" });
  const ticket = store.listTickets().find((t) => t.title.startsWith("Isaiah"))!;
  const run = agent.startTicketRun(ticket.id, "Dana");
  await agent.settled(run.id);
  for (const a of store.listActions({ runId: run.id, status: "pending_approval" })) await agent.decideAction(a.id, true, "Dana");
  await agent.settled(run.id);
  expect(store.getRun(run.id)!.summary).toMatch(/not through me\.\n\n\*\*Haley's server:\*\* the credentials from "[^"]+" haven't reached their owner yet/);
  await app.close();
});
