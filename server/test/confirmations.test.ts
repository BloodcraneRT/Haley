import { afterEach, describe, expect, it } from "vitest";
import { MAX_ASKS_PER_TICKET } from "../src/confirmations.js";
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

describe("asking an approver", () => {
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
    const h = await setup(new ScriptedLlm(turn(ask()), turn(text("Waiting.")), turn(toolUse("m365_add_group_member", { user: "megan.bowen@contoso.example", group: "Finance" }))));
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
