import { afterEach, describe, expect, it } from "vitest";
import { CallGuard, MAX_CALLS_PER_TURN, NOT_REPEATED, wrongAboutChanges } from "../src/agent/callGuard.js";
import type { PolicyRule } from "../src/types.js";
import { lastToolResults, makeApp, ScriptedLlm, text, toolUse, turn } from "./helpers.js";

const ALEX = "alex.wilber@contoso.example";
let close: (() => Promise<unknown>) | null = null;
afterEach(async () => { await close?.(); close = null; });

async function setup(llm: ScriptedLlm, policyRules: PolicyRule[] = []) {
  const h = await makeApp(llm);
  close = () => h.app.close();
  await h.app.inject({ method: "POST", url: "/api/demo" });
  const org = h.store.listOrgs().find((o) => o.name === "Contoso Ltd")!;
  h.store.updateOrg(org.id, { autonomy: "autonomous", settings: { policyRules } });
  const ticket = h.store.createTicket({ orgId: org.id, title: "x", requesterName: "Grady", requesterEmail: "grady.archie@contoso.example", channel: "email", assurance: "email" });
  const run = h.agent.startTicketRun(ticket.id, "Dana");
  await h.agent.settled(run.id);
  return { ...h, ticket, run, actions: () => h.store.listActions({ runId: run.id }), results: (n: number) => lastToolResults(llm.requests[n]).map((r) => r.content) };
}

describe("repeated calls", () => {
  const read = { name: "m365_get_user", risk: "read" as const };
  const own = { name: "update_ticket", risk: "internal" as const };

  it("limits one turn, the same call, and Haley's own tools", () => {
    const turnOf = new CallGuard([]);
    for (let i = 0; i < MAX_CALLS_PER_TURN; i++) expect(turnOf.refuse(read, { user: `u${i}` })).toBeNull();
    expect(turnOf.refuse(read, { user: "one more" })).toContain("more than 25 calls");

    const same = new CallGuard(Array.from({ length: 6 }, () => ({ tool: read.name, input: { user: "Alex " }, status: "executed" as const })));
    expect(same.refuse(read, { user: "alex" })).toContain("same call 6 times");
    expect(same.refuse(read, { user: "megan" })).toBeNull();

    const mine = new CallGuard(Array.from({ length: 20 }, (_, i) => ({ tool: own.name, input: { title: `t${i}` }, status: "executed" as const })));
    expect(mine.refuse(own, { title: "again" })).toContain("20 times");
    expect(mine.refuse({ name: "add_internal_note", risk: "internal" }, { note: "x" })).toBeNull();
  });

  it("answers every call of a flood, and runs only the first ones", async () => {
    const llm = new ScriptedLlm(turn(...Array.from({ length: 55 }, (_, i) => toolUse("ask_approver", { approver: "lynne.robbins@contoso.example", question: `May Alex join Finance, please? (${i})` }))), turn(text("Done.")));
    const h = await setup(llm);
    expect(h.results(1)).toHaveLength(55);
    expect(h.results(1).filter((r) => r.startsWith(NOT_REPEATED))).toHaveLength(53);
    expect(h.actions()).toHaveLength(2);
  });

  it("books no more than five follow-ups on a ticket", async () => {
    const later = (n: number) => toolUse("schedule_follow_up", { runAt: new Date(Date.now() + n * 86_400_000).toISOString(), instruction: `Check again ${n}` });
    const h = await setup(new ScriptedLlm(turn(...[1, 2, 3, 4, 5, 6, 7].map(later)), turn(text("Done."))));
    expect(h.store.listSchedules({ ticketId: h.ticket.id })).toHaveLength(5);
    expect(h.results(1)[6]).toContain("already has 5 follow-ups");
  });
});

describe("taking something away", () => {
  const take = toolUse("m365_remove_group_member", { user: ALEX, group: "Sales" });
  const allow: PolicyRule = { id: "r", name: "R", enabled: true, tools: ["m365_remove_group_member"], risks: [], targets: [], departments: [], requesters: [], effect: "allow", approvers: [], minAssurance: "email" };

  it("waits for a technician on an autonomous client, unless a rule allows it", async () => {
    const held = await setup(new ScriptedLlm(turn(take), turn(text("Done."))));
    expect(held.actions()).toMatchObject([{ status: "pending_approval", policy_reason: "Takes a license or access away from someone." }]);
    await held.app.close();
    expect((await setup(new ScriptedLlm(turn(take), turn(text("Done."))), [allow])).actions()[0].status).toBe("executed");
  });
});

describe("a reply that denies a change", () => {
  const made = [{ description: "Remove license SPB from Alex" }];

  it("is questioned only when something was changed", () => {
    for (const said of ["His Business Premium licence is untouched.", "I haven't removed anything from Alex.", "Nothing was changed on his account.", "I didn\u2019t take his licence."]) {
      expect(wrongAboutChanges(said, made, false)).toContain("Remove license SPB from Alex");
      expect(wrongAboutChanges(said, [], false)).toBeNull();
      expect(wrongAboutChanges(said, made, true)).toBeNull();
    }
    for (const said of ["I've removed his licence.", "If you haven't changed it, tell me.", "Alex now has E3."]) expect(wrongAboutChanges(said, made, false)).toBeNull();
  });

  it("goes back to the model once, before it's sent", async () => {
    const reply = () => toolUse("reply_to_requester", { message: "His mail settings are untouched." });
    const llm = new ScriptedLlm(turn(toolUse("m365_set_auto_reply", { user: ALEX, enabled: true, internalMessage: "Away" })), turn(reply()), turn(reply()), turn(text("Done.")));
    const h = await setup(llm);
    expect(h.results(2)[0]).toMatch(/^Not sent yet:.*Enable automatic replies for alex/s);
    expect(h.store.listTicketEvents(h.ticket.id).filter((e) => e.kind === "reply" && !e.meta.auto)).toHaveLength(1);
  });
});
