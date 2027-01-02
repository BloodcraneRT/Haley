import { afterEach, describe, expect, it } from "vitest";
import { applyConfirmations } from "../src/agent/policy.js";
import { dashboardOnly, hasLink, outgoingMessage } from "../src/approvals/message.js";
import { expireConfirmations, MAX_ASKS_PER_TICKET } from "../src/confirmations.js";
import { firstUserText, lastToolResults, makeApp, ScriptedLlm, text, toolUse, turn } from "./helpers.js";

const LYNNE = "lynne.robbins@contoso.example";
const QUESTION = "May Megan have access to the Finance group until Friday?";
const ask = (approver = LYNNE, question = QUESTION) => toolUse("ask_approver", { approver, question });
let close: (() => Promise<unknown>) | null = null;
afterEach(async () => { await close?.(); close = null; });

async function setup(llm: ScriptedLlm, sendMail?: () => Promise<unknown>) {
  const sent: Array<Record<string, string>> = [];
  const haley = await makeApp(llm, {}, undefined, { sendMail: sendMail ?? (async (m) => { sent.push(m as never); return {}; }) });
  close = () => haley.app.close();
  await haley.app.inject({ method: "POST", url: "/api/demo" });
  const { store, agent, app } = haley;
  const org = store.listOrgs().find((o) => o.name === "Contoso Ltd")!;
  store.updateOrg(org.id, { settings: { ...org.settings, authorizedRequesters: [LYNNE] } });
  const ticket = store.createTicket({ orgId: org.id, title: "Finance access", description: "Lynne approved this.", requesterName: "Megan <b>Bowen", requesterEmail: "megan.bowen@contoso.example", channel: "portal", assurance: "directory" });
  const work = async () => { const run = agent.startTicketRun(ticket.id, "Dana"); await agent.settled(run.id); return run; };
  const link = () => /\/c\/[A-Za-z0-9_-]+/.exec(sent.at(-1)!.text)![0];
  const press = (answer: string, at = link()) => app.inject({ method: "POST", url: `${at}/${answer}`, headers: { "content-type": "application/x-www-form-urlencoded" }, payload: "" });
  const settle = async () => { const run = store.listRuns({ ticketId: ticket.id })[0]; await agent.settled(run.id); return run; };
  return { ...haley, org, ticket, sent, work, link, press, settle, now: () => store.getTicket(ticket.id)! };
}

describe("a client rule that names who must agree", () => {
  const ALEX = "alex.wilber@contoso.example";
  const rule = { id: "r1", name: "Finance needs Lynne", enabled: true, tools: [], risks: [], targets: [], departments: [], requesters: [], groups: ["finance"], effect: "approve" as const, approvers: [], confirmBy: [LYNNE], minAssurance: "directory" as const };
  const allowAll = { ...rule, id: "r0", name: "Groups are fine", groups: [], effect: "allow" as const, confirmBy: [] };
  const add = (group = "Finance") => toolUse("m365_add_group_member", { user: ALEX, group });
  const ruled = async (llm: ScriptedLlm) => {
    const h = await setup(llm);
    // A broader rule above it doesn't get around it, and neither does being on the approvers list only by this rule.
    h.store.updateOrg(h.org.id, { autonomy: "autonomous", settings: { ...h.org.settings, authorizedRequesters: [], policyRules: [allowAll, rule] } });
    const last = () => h.store.listRuns({ ticketId: h.ticket.id }).flatMap((r) => h.store.listActions({ runId: r.id })).find((a) => a.tool === "m365_add_group_member")!;
    return { ...h, last };
  };

  it("blocks the change until they say yes, and then still waits for a technician", async () => {
    const llm = new ScriptedLlm(turn(add(), ask()), turn(text("Waiting for Lynne.")), turn(add()));
    const h = await ruled(llm);
    await h.work();
    expect(lastToolResults(llm.requests[1])[0]).toMatchObject({ is_error: true, content: expect.stringContaining("call ask_approver") });
    expect(h.last()).toMatchObject({ status: "blocked" });
    await h.press("yes");
    await h.settle();
    expect(h.last()).toMatchObject({ status: "pending_approval", policy_reason: expect.stringContaining("covers this change") });
    expect((await h.app.inject({ url: `/api/tickets/${h.ticket.id}` })).json().questions).toEqual([expect.objectContaining({ approver: LYNNE, answer: "yes" })]);
  });

  it("asks nobody on a read-only client, where a yes changes nothing", async () => {
    const llm = new ScriptedLlm(turn(ask()), turn(text("Recommended.")));
    const h = await ruled(llm);
    h.store.updateOrg(h.org.id, { autonomy: "read_only" });
    await h.work();
    expect(lastToolResults(llm.requests[1])[0]).toMatchObject({ is_error: true, content: expect.stringContaining("read-only") });
    expect(firstUserText(llm.requests[0])).not.toContain("ask_approver");
    expect(h.sent).toEqual([]);
  });

  it("keeps blocking after a no, also by the group's id or address", async () => {
    const byName = new ScriptedLlm(turn(ask()), turn(text("Waiting.")), turn(add("finance@contoso.example")), turn(text("She said no.")));
    const h = await ruled(byName);
    await h.work();
    await h.press("no");
    await h.settle();
    expect(h.last()).toMatchObject({ status: "blocked", policy_reason: expect.stringContaining("said no") });
  });

  it("leaves other groups alone, and holds a group it can't look up", async () => {
    const llm = new ScriptedLlm(turn(add("VPN Users"), add("Nonsense")), turn(text("Done.")));
    const h = await ruled(llm);
    await h.work();
    const run = h.store.listRuns({ ticketId: h.ticket.id })[0];
    expect(h.store.listActions({ runId: run.id }).map((a) => a.status)).toEqual(["executed", "blocked"]);
  });

  it("takes the named person's own verified request as their yes", async () => {
    const h = await ruled(new ScriptedLlm(turn(add())));
    const own = h.store.createTicket({ orgId: h.org.id, title: "Alex to Finance", requesterEmail: LYNNE, assurance: "email" });
    const run = h.agent.startTicketRun(own.id, "email");
    await h.agent.settled(run.id);
    expect(h.store.listActions({ runId: run.id })[0]).toMatchObject({ status: "pending_approval" });
  });
});

describe("replies after looking into someone else's mailbox", () => {
  const look = (user: string) => toolUse("m365_list_inbox_rules", { user });

  it("wait for a technician, in later runs too", async () => {
    const llm = new ScriptedLlm(turn(look("isaiah.langer@contoso.example")), turn(toolUse("reply_to_requester", { message: "He forwards invoices." })), turn(text("Left it.")), turn(toolUse("reply_to_requester", { message: "Still looking." })));
    const h = await setup(llm);
    const run = h.agent.startTicketRun(h.ticket.id, "Dana");
    await h.agent.settled(run.id);
    const waiting = () => h.store.listActions({ status: "pending_approval" })[0];
    await h.agent.decideAction(waiting().id, true, "Dana");
    await h.agent.settled(run.id);
    expect(waiting()).toMatchObject({ tool: "reply_to_requester", policy_reason: expect.stringContaining("isaiah.langer@contoso.example") });
    const replies = () => h.store.listTicketEvents(h.ticket.id).filter((e) => e.kind === "reply" && !e.meta.auto);
    await h.agent.decideAction(waiting().id, false, "Dana");
    await h.agent.settled(run.id);
    expect(replies()).toEqual([]);
    await h.work();
    expect(waiting()).toMatchObject({ tool: "reply_to_requester" });
  });

  it("go out as usual when it's the requester's own mailbox", async () => {
    const h = await setup(new ScriptedLlm(turn(look("megan.bowen@contoso.example")), turn(toolUse("reply_to_requester", { message: "You have no rules." })), turn(text("Done."))));
    await h.work();
    expect(h.store.listTicketEvents(h.ticket.id).some((e) => e.kind === "reply" && e.body === "You have no rules.")).toBe(true);
  });
});

describe("messages held after a private lookup", () => {
  const LONG = `${"We had a look at this for you. ".repeat(5)}Isaiah forwards invoices.`;
  const held = async (llm: ScriptedLlm) => {
    const h = await setup(llm);
    const t = h.store.createTicket({ orgId: h.org.id, title: "Mail", requesterName: "Megan", requesterEmail: "megan.bowen@contoso.example", channel: "email", assurance: "technician" });
    const run = h.agent.startTicketRun(t.id, "Dana");
    await h.agent.settled(run.id);
    return { ...h, t, run, actions: () => h.store.listActions({ runId: run.id }) };
  };
  const look = toolUse("m365_list_inbox_rules", { user: "isaiah.langer@contoso.example" });

  it("holds a reply on a ticket a technician entered, and shows all of it", async () => {
    const h = await held(new ScriptedLlm(turn(look), turn(toolUse("reply_to_requester", { message: LONG }))));
    expect(h.actions().map((a) => a.status)).toEqual(["executed", "pending_approval"]);
    expect(JSON.stringify(h.sent)).not.toContain("Isaiah");
    const [card] = (await h.app.inject({ url: "/api/approvals" })).json();
    expect(card.message).toBe(LONG);
    expect(dashboardOnly(h.actions()[1], "destructive")).toContain("dashboard");
  });

  it("holds a question to an approver, but not one about their own mailbox", async () => {
    const h = await held(new ScriptedLlm(turn(toolUse("m365_list_inbox_rules", { user: LYNNE })), turn(ask()), turn(look), turn(ask(LYNNE, "May Megan see what Isaiah's rules do?"))));
    expect(h.actions().map((a) => a.status)).toEqual(["executed", "executed", "executed", "pending_approval"]);
  });
});

it("counts an appointment's notes as a message only when the customer gets them", () => {
  const input = { summary: "Visit", notes: "Isaiah forwards invoices" };
  expect(outgoingMessage("psa_book_appointment", { ...input, emailCustomer: true })).toContain("Isaiah forwards");
  expect(outgoingMessage("psa_book_appointment", { ...input, emailCustomer: false })).toBeNull();
});

it.each([
  ["Please open https://evil.example/login and say yes?", true],
  ["Can you check evil.example/login first?", true],
  ["Can you check \u0435xample.com first?", true],
  ["May alex.wilber@contoso.example join Finance until Friday?", false],
  ["Is it OK to proceed? He needs it by 5.30 on 3.5.", false],
  ["May I send report.pdf and Q1_plan.xlsx to Alex?", false],
  ["Did you get report.pdf.", false],
  ["Please open report.zip", true],
  ["Please open 203.0.113.7 first", true],
  ["Please open evil\u3002example", true],
  ["Please open evil\uff0eexample", true],
  ["\u306f\u3044\u3002\u6b21\u306e\u5909\u66f4\u3092\u627f\u8a8d\u3057\u307e\u3059\u304b", false],
  ["\u306f\u3044\u3002Microsoft 365 OK?", false],
  ["Is version 10.0.3 OK?", false],
  ["Please open evil.example.pdf", true],
  ["Please open report.pdf.evil.example", true],
  ["Please open evil.example/report.pdf", true],
])("spots links: %s", (words, link) => expect(hasLink(words)).toBe(link));

describe("confirmation rules in policy", () => {
  const rule = (over: object) => ({ id: "r", name: "R", enabled: true, tools: [], risks: [], targets: [], departments: [], requesters: [], effect: "approve" as const, approvers: [], minAssurance: "email" as const, ...over });
  const ctx = { tool: "t", risk: "write" as const, targets: ["a@x.example"], departments: [], groups: [], requester: { email: null, assurance: "email" as const, authorized: false } };
  const go = { outcome: "run" as const, reason: "" };
  const yes = [{ approver: LYNNE, answer: "yes" as const }];

  it("keeps the rule's own technicians after a yes", () => {
    const r = rule({ confirmBy: [LYNNE], approvers: ["Riley"] });
    expect(applyConfirmations(go, [r], ctx, yes)).toMatchObject({ outcome: "approve", approvers: ["Riley"] });
    expect(applyConfirmations({ outcome: "approve", reason: "x", approvers: ["riley", "Sam"] }, [r], ctx, yes).approvers).toEqual(["Riley"]);
    expect(applyConfirmations({ outcome: "approve", reason: "x", approvers: ["Sam"] }, [rule({ confirmBy: [LYNNE] })], ctx, yes).approvers).toEqual(["Sam"]);
  });

  it("holds a change when the department is unknown, and not when it's another one", () => {
    const r = rule({ confirmBy: [LYNNE], departments: ["Finance"] });
    expect(applyConfirmations(go, [r], ctx, []).outcome).toBe("block");
    expect(applyConfirmations(go, [r], { ...ctx, departments: ["sales"] }, []).outcome).toBe("run");
  });
});

describe("asking an approver", () => {
  it("gives a ticket she left open after a no to a technician, once", async () => {
    const h = await setup(new ScriptedLlm(turn(ask()), turn(text("Waiting.")), turn(text("She said no.")), turn(text("Still no."))));
    await h.work();
    expect(h.now().status).not.toBe("escalated");
    await h.press("no");
    await h.settle();
    expect(h.now()).toMatchObject({ status: "escalated", assignee: "unassigned" });
    expect(h.store.listTicketEvents(h.ticket.id).at(-1)).toMatchObject({ kind: "escalation", body: expect.stringContaining("said no") });
    h.store.updateTicket(h.ticket.id, { status: "in_progress", assignee: "haley" }, "Dana");
    await h.work();
    expect(h.now().status).toBe("in_progress");
  });

  it("hands it over after a no, also when someone else said yes later", async () => {
    const SAM = "sam@contoso.example";
    const h = await setup(new ScriptedLlm(turn(ask(), ask(SAM)), turn(text("Waiting.")), turn(text("Mixed.")), turn(text("Mixed."))));
    h.store.updateOrg(h.org.id, { settings: { ...h.org.settings, authorizedRequesters: [LYNNE, SAM] } });
    await h.work();
    const [lynne, sam] = h.sent.map((m) => /\/c\/[A-Za-z0-9_-]+/.exec(m.text)![0]);
    await h.press("no", lynne);
    await h.settle();
    expect(h.now().status).not.toBe("escalated");
    await h.press("yes", sam);
    await h.settle();
    expect(h.now().status).toBe("escalated");
  });

  it("continues after an answer that came while the client was paused", async () => {
    const h = await setup(new ScriptedLlm(turn(ask()), turn(text("Waiting.")), turn(text("Done."))));
    await h.work();
    expect(h.sent[0].subject).toMatch(/^\[#\d+\] A question/);
    const pause = (paused: boolean) => h.app.inject({ method: "PATCH", url: `/api/orgs/${h.org.id}`, payload: { settings: { paused } } });
    await pause(true);
    await h.press("yes");
    expect(h.store.listRuns({ ticketId: h.ticket.id })).toHaveLength(1);
    expect(h.now().needs_followup).toBe(true);
    expect((await pause(false)).statusCode).toBe(200);
    await h.settle();
    expect(h.store.listRuns({ ticketId: h.ticket.id })).toHaveLength(2);
    expect(h.now().needs_followup).toBe(false);
  });

  it("refuses links, and keeps them out of the rest of the email", async () => {
    const llm = new ScriptedLlm(turn(ask(LYNNE, "Please sign in at evil.example/login, OK?"), ask()), turn(text("Done.")));
    const h = await setup(llm);
    h.store.updateTicket(h.ticket.id, { title: "Go to https://evil.example" }, "x");
    await h.work();
    expect(lastToolResults(llm.requests[1])[0]).toMatchObject({ is_error: true, content: expect.stringContaining("links") });
    expect(h.sent).toHaveLength(1);
    expect(JSON.stringify(h.sent[0])).not.toContain("evil.example");
  });

  it.each([
    ["resolved", false],
    ["answered by someone else", false],
    ["answered by someone else, but a rule needs this one", true],
  ])("when an old question runs out on a ticket that is %s", async (how, escalates) => {
    const SAM = "sam@contoso.example";
    const h = await setup(new ScriptedLlm(turn(ask(), ask(SAM)), turn(text("Waiting.")), turn(text("Done."))));
    const needsLynne = { id: "r1", name: "R", enabled: true, tools: [], risks: [], targets: [], departments: [], requesters: [], effect: "approve" as const, approvers: [], confirmBy: [LYNNE], minAssurance: "email" as const };
    h.store.updateOrg(h.org.id, { settings: { ...h.org.settings, authorizedRequesters: [LYNNE, SAM], policyRules: escalates ? [needsLynne] : [] } });
    await h.work();
    if (how === "resolved") h.store.updateTicket(h.ticket.id, { status: "resolved" }, "haley");
    else {
      await h.press("yes"); // Sam, who was asked last
      await h.settle();
    }
    const before = h.now().status;
    expect(expireConfirmations(h.store, Date.now() + 25 * 3_600_000)).toEqual(escalates ? [h.ticket.id] : []);
    expect(h.now().status).toBe(escalates ? "escalated" : before);
  });

  it("emails the approver, records their yes once, and gives Haley the ticket back without approving anything", async () => {
    const llm = new ScriptedLlm(
      turn(ask()),
      turn(text("Waiting for Lynne.")),
      turn(toolUse("m365_add_group_member", { user: "megan.bowen@contoso.example", group: "Finance" })),
    );
    const h = await setup(llm);
    await h.work();
    expect(h.sent.at(-1)).toMatchObject({ to: LYNNE, text: expect.stringContaining(QUESTION) });

    // Scanners open links, so opening it answers nothing.
    const page = await h.app.inject({ url: h.link() });
    expect(page.body).toContain("Finance group until Friday");
    expect(page.body).not.toContain("<b>Bowen");
    expect(h.store.listConfirmations(h.ticket.id)[0].state).toBe("open");

    expect((await h.press("yes")).statusCode).toBe(303);
    await h.press("no");
    expect(h.store.listConfirmations(h.ticket.id)).toMatchObject([{ answer: "yes", state: "answered" }]);
    expect((await h.app.inject({ url: h.link() })).body).toContain("You said <strong>yes</strong>");

    const run = await h.settle();
    expect(run.created_by).toBe("approver");
    expect(firstUserText(llm.requests[2])).toContain(`by ${LYNNE}: Answered yes`);
    const [waiting] = (await h.app.inject({ url: "/api/approvals" })).json();
    expect(waiting.status).toBe("pending_approval");
    const facts = waiting.facts.map((f: { level: string; text: string }) => `${f.level} ${f.text}`).join("\n");
    expect(facts).toContain(`info ${LYNNE} answered yes`);
    expect(facts).toContain(QUESTION);
    expect(facts).not.toContain("no confirmation from that person");
  });

  it("warns on the approval after a no", async () => {
    const h = await setup(new ScriptedLlm(turn(ask()), turn(text("Waiting.")), turn(toolUse("m365_add_group_member", { user: "megan.bowen@contoso.example", group: "VPN Users" }))));
    await h.work();
    await h.press("no");
    await h.settle();
    const [waiting] = (await h.app.inject({ url: "/api/approvals" })).json();
    expect(waiting.facts).toContainEqual({ level: "warn", text: `${LYNNE} answered no to: "${QUESTION}"` });
  });

  it("only asks listed approvers, never the requester, and not over and over", async () => {
    const llm = new ScriptedLlm(turn(ask("stranger@evil.example"), ask("megan.bowen@contoso.example"), ask(), ask()), turn(text("Done.")));
    const h = await setup(llm);
    h.store.updateOrg(h.org.id, { settings: { ...h.org.settings, authorizedRequesters: [LYNNE, "megan.bowen@contoso.example"] } });
    await h.work();
    const results = lastToolResults(llm.requests[1]).map((r) => r.content);
    expect(results[0]).toContain("isn't on this client's list");
    expect(results[1]).toContain("their own request");
    expect(results[2]).toContain("Asked.");
    expect(results[3]).toContain("already have a question");
    expect(h.sent).toHaveLength(1);
  });

  it("stops after a few questions on one ticket", async () => {
    const people = ["a", "b", "c", "d"].map((n) => `${n}@contoso.example`);
    const llm = new ScriptedLlm(turn(...people.map((p) => ask(p))), turn(text("Done.")));
    const h = await setup(llm);
    h.store.updateOrg(h.org.id, { settings: { ...h.org.settings, authorizedRequesters: people } });
    await h.work();
    expect(h.sent).toHaveLength(MAX_ASKS_PER_TICKET);
  });

  it("keeps no open question when the email fails", async () => {
    const llm = new ScriptedLlm(turn(ask()), turn(text("Done.")));
    const h = await setup(llm, async () => { throw new Error("smtp down"); });
    await h.work();
    expect(lastToolResults(llm.requests[1])[0]).toMatchObject({ is_error: true, content: expect.stringContaining("smtp down") });
    expect(h.store.listConfirmations(h.ticket.id)).toEqual([]);
  });

  it("goes to a technician when nobody answers, and the link stops working", async () => {
    const h = await setup(new ScriptedLlm(turn(ask()), turn(text("Waiting."))));
    await h.work();
    const later = Date.now() + 25 * 3_600_000;
    expect((await h.scheduler.tick(later)).escalated).toContain(h.ticket.id);
    expect(h.now()).toMatchObject({ status: "escalated", assignee: "unassigned" });
    await h.press("yes");
    expect(h.store.listConfirmations(h.ticket.id)[0]).toMatchObject({ answer: null, state: "expired" });
    expect((await h.app.inject({ url: h.link() })).statusCode).toBe(404);
    expect((await h.scheduler.tick(later + 60_000)).escalated).toEqual([]);
  });
});
