import { describe, expect, it } from "vitest";
import { promisesToWatch, replyOwed, saysHandedOver, saysReplied, saysSecretGiven } from "../src/agent/promises.js";
import { lastToolResults, makeApp, ScriptedLlm, text, toolUse, turn } from "./helpers.js";

const reply = (message: string) => toolUse("reply_to_requester", { message });
type Mail = Parameters<typeof makeApp>[3];
const handOff = toolUse("escalate_to_human", { reason: "Hardware", handoffNote: "Liquid in CON-LT-014" });

async function work(llm: ScriptedLlm) {
  const h = await makeApp(llm);
  const org = h.store.createOrg({ name: "Acme" });
  const ticket = h.store.createTicket({ orgId: org.id, title: "Coffee on laptop", requesterEmail: "sam@acme.example", channel: "portal", assurance: "technician" });
  const again = async () => { const run = h.agent.startTicketRun(ticket.id, "Dana"); await h.agent.settled(run.id); return h.store.getRun(run.id)!; };
  const run = await again();
  return { ...h, run, again, now: () => h.store.getTicket(ticket.id)!, asked: (n: number) => JSON.stringify(llm.requests[n].messages.at(-1)) };
}

it("keeps a ticket she handed over escalated, whatever status she sets next", async () => {
  const llm = new ScriptedLlm(
    turn(handOff), turn(toolUse("update_ticket", { status: "in_progress", priority: "high" })), turn(text("Handed over.")),
    // A technician gave it back, so a later run may move it on.
    turn(toolUse("update_ticket", { status: "in_progress" })), turn(text("Working on it.")),
  );
  const h = await work(llm);
  expect(h.now()).toMatchObject({ status: "escalated", assignee: "unassigned", priority: "high" });
  expect(lastToolResults(llm.requests[2])[0].content).toContain("stayed escalated");
  await new Promise((r) => setTimeout(r, 5));
  await h.again();
  expect(h.now().status).toBe("in_progress");
});

it("takes herself off a ticket whose status she sets to escalated", async () => {
  const h = await work(new ScriptedLlm(turn(toolUse("update_ticket", { status: "escalated" })), turn(text("Needs a person."))));
  expect(h.now()).toMatchObject({ status: "escalated", assignee: "unassigned" });
});

it("is reminded once when she said someone has it and nobody does", async () => {
  const llm = new ScriptedLlm(turn(reply("I've flagged this to our hardware team.")), turn(text("Done.")), turn(handOff), turn(text("Handed over, liquid damage.")));
  const h = await work(llm);
  expect(h.asked(2)).toContain("never handed over");
  expect(h.now()).toMatchObject({ status: "escalated", assignee: "unassigned" });
  expect(h.run).toMatchObject({ status: "completed", summary: "Handed over, liquid damage." });
});

it("leaves a ticket with the technician who has it", async () => {
  const llm = new ScriptedLlm(turn(text("Done.")), turn(reply("I've passed this to our hardware team.")), turn(text("Dana has it.")), turn(handOff), turn(text("Handed over.")));
  const h = await work(llm);
  h.store.updateTicket(h.now().id, { status: "in_progress", assignee: "Dana" }, "Dana");
  expect((await h.again()).summary).toBe("Dana has it.");
  expect(llm.requests).toHaveLength(3);
  await h.again();
  expect(h.now()).toMatchObject({ status: "escalated", assignee: "Dana" });
});

it.each([
  ["keeps her summary when she only says OK to the reminder", [turn(text("OK."))], "Cleaned the keyboard and tested it."],
  ["adds to it when she did something first", [turn(handOff), turn(text("Handed over."))], "Cleaned the keyboard and tested it.\n\nHanded over."],
  ["takes a fuller one", [turn(text("Cleaned the keyboard, tested it, and nothing else is needed."))], "Cleaned the keyboard, tested it, and nothing else is needed."],
])("%s", async (_, after, summary) => {
  const h = await work(new ScriptedLlm(turn(reply("I've flagged this to our hardware team.")), turn(text("Cleaned the keyboard and tested it.")), ...after));
  expect(h.run).toMatchObject({ status: "completed", summary });
});

it("is reminded of a check she promised, and may leave it at that", async () => {
  const llm = new ScriptedLlm(turn(reply("I'll keep an eye on it.")), turn(text("Done.")), turn(text("Nothing to add.")));
  const h = await work(llm);
  expect(h.asked(2)).toContain("schedule_follow_up");
  expect(llm.requests).toHaveLength(3);
  expect(h.run).toMatchObject({ status: "completed", summary: "Nothing to add." });
});

it("isn't reminded of a promise she kept", async () => {
  const runAt = new Date(Date.now() + 3_600_000).toISOString();
  const llm = new ScriptedLlm(turn(reply("I'll check back tomorrow."), toolUse("schedule_follow_up", { runAt, instruction: "Check the laptop" })), turn(text("Done.")));
  await work(llm);
  expect(llm.requests).toHaveLength(2);
});

it.each([
  ["I've passed this to our team.", true],
  ["Your laptop has been flagged to the hardware team.", true],
  ["I've escalated it to a technician.", true],
  ["If that doesn't help, I'll have it escalated to a technician.", false],
  ["I haven't passed this to our team yet.", false],
  ["I've sent the file to your colleague.", false],
  ["The print job was sent again.", false],
  ["I've passed your thanks to the team.", false],
  ["I've assigned Megan to the Engineering team.", false],
  ["I sent an email to the sales team group as a test.", false],
  ["I've assigned the license to you, and the team can use it.", false],
  ["I've passed your concern on to our security team.", true],
  ["I've forwarded the report to a specialist.", true],
  ["Your request has been sent to our hardware team.", true],
  ["Your request is with our team now.", true],
  ["A technician has been assigned.", true],
  ["I'm escalating this to a technician.", true],
  ["Is it working with the sales team's calendar?", false],
])("handed over: %s", (words, says) => expect(saysHandedOver(words)).toBe(says));

it("doesn't take a check that depends on the requester for a promise", () => {
  expect(promisesToWatch("Once you've restarted, I'll check again.")).toBe(false);
  expect(promisesToWatch("I'll check again in an hour.")).toBe(true);
});

describe("when a run ends and the requester has heard nothing", () => {
  const end = (...steps: ConstructorParameters<typeof ScriptedLlm>) => new ScriptedLlm(turn(text("You have a rule for that, Sam.")), ...steps);
  async function ticketOn(llm: ScriptedLlm, patch: { channel?: "chat" | "portal" | "monitoring"; assurance?: "directory" | "none"; email?: string; name?: string; mail?: Mail } = {}) {
    const h = await makeApp(llm, { replyReminder: true }, undefined, patch.mail);
    const org = h.store.createOrg({ name: "Acme", autonomy: "autonomous" });
    const ticket = h.store.createTicket({
      orgId: org.id, title: "Newsletters", requesterName: patch.name ?? "", requesterEmail: patch.email ?? "sam@acme.example", channel: patch.channel ?? "chat", assurance: patch.assurance ?? "directory",
      channelRef: { threadId: "t", simulated: "1", private: "1" },
    });
    const again = async () => { const run = h.agent.startTicketRun(ticket.id, "Dana"); await h.agent.settled(run.id); return h.store.getRun(run.id)!; };
    return { ...h, ticket, again, last: () => JSON.stringify(llm.requests.at(-1)!.messages.at(-1)) };
  }

  it("is reminded once, and not again once they've heard from her", async () => {
    const llm = end(turn(reply("A rule moves them.")), turn(text("Told Sam about the rule.")), turn(text("Nothing new.")));
    const h = await ticketOn(llm);
    expect(await h.again()).toMatchObject({ status: "completed" });
    expect(JSON.stringify(llm.requests[1].messages.at(-1))).toContain("they don't see your summary");
    expect(h.store.listTicketEvents(h.ticket.id).filter((e) => e.kind === "reply").map((e) => e.body)).toEqual(["A rule moves them."]);
    await h.again();
    expect(llm.requests).toHaveLength(4);
    // They wrote again, so they're waiting again. She may still decide there's nothing to say.
    h.store.addTicketEvent(h.ticket.id, "comment", "Sam", "Thanks, and now?", { channel: "chat", fromRequester: true });
    llm.push(turn(text("Done.")), turn(text("Still nothing.")));
    expect((await h.again()).status).toBe("completed");
    expect(llm.requests).toHaveLength(6);
    await h.app.close();
  });

  it("counts a technician's answer in the PSA and a confirmed fix, and skips what wasn't written to her", async () => {
    const said = { channel: "chat", fromRequester: true };
    const cases: Array<[string, Array<[string, Record<string, unknown>]>, boolean]> = [
      ["their new message", [["And now?", said]], true],
      ["a technician's public reply", [["And now?", said], ["Fixed it.", { channel: "connectwise", fromTechnician: true, internal: false }]], false],
      ["a technician's internal note", [["And now?", said], ["Odd one.", { channel: "connectwise", fromTechnician: true, internal: true }]], true],
      ["someone she can't trust", [["And now?", { ...said, untrustedContinuation: true }]], false],
      ["an automatic reply", [["Away until Monday.", { ...said, automatic: true }]], false],
      ["an away message without headers", [["Hi Haley,\nThank you for your email. I am currently out of the office until Monday.", said]], false],
      ["a confirmed fix", [["Works, thanks!", said], ["Confirmed", { resolutionConfirmed: true }]], false],
    ];
    for (const [name, events, owed] of cases) {
      const h = await ticketOn(end());
      h.store.addTicketEvent(h.ticket.id, "reply", "haley", "A rule moves them.");
      for (const [body, meta] of events) h.store.addTicketEvent(h.ticket.id, meta.resolutionConfirmed ? "action" : "comment", "Sam", body, meta);
      expect([name, replyOwed(h.store, "run", h.ticket.id, () => true) !== null]).toEqual([name, owed]);
      await h.app.close();
    }
  });

  it("is reminded on a ticket opened in the dashboard if email can reach them", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const llm = end(turn(reply("A rule moves them.")), turn(text("Told Sam about the rule.")));
    await (await ticketOn(llm, { channel: "portal", mail: { sendMail: async (m) => { sent.push(m); return {}; } } })).again();
    expect(JSON.stringify(llm.requests[1].messages.at(-1))).toContain("they don't see your summary");
    expect(sent).toHaveLength(1);
  });

  it("is corrected once when she says she already replied, and the technicians are told if she insists", async () => {
    const insists = "Reset the password. I've already replied to Grady letting him know the reset is done.";
    const sends = new ScriptedLlm(turn(text("Reset the password.")), turn(text(insists)), turn(reply("It's been reset.")), turn(text("Reset the password and told Grady. A technician has to hand it over.")));
    const h = await ticketOn(sends, { name: "Grady Archie" });
    const run = await h.again();
    expect(JSON.stringify(sends.requests[2].messages.at(-1))).toContain("no reply was ever sent on this ticket");
    expect(run.summary).toBe("Reset the password and told Grady. A technician has to hand it over.");

    const stubborn = new ScriptedLlm(turn(text("Reset the password.")), turn(text(insists)), turn(text("As I said, I've replied to Grady. The password was reset, and a technician has to hand it over.")));
    const s = await ticketOn(stubborn, { name: "Grady Archie" });
    expect((await s.again()).summary).toMatch(/hand it over\.\n\n\*\*Haley's server:\*\* no reply to the requester is on record/);
    expect(stubborn.requests).toHaveLength(3);
    // The first summary may be kept over a short last answer, with its claim.
    const short = new ScriptedLlm(turn(text(insists)), turn(text("OK.")));
    expect((await (await ticketOn(short, { name: "Grady Archie" })).again()).summary).toContain("no reply to the requester is on record");
  });

  it("tells the technicians when she was reminded and still sent nothing", async () => {
    const h = await ticketOn(end(turn(text("You have a rule for that, and there's nothing more to do here."))));
    expect((await h.again()).summary).toContain("no reply to the requester is on record");
    const answered = await ticketOn(end(turn(reply("A rule moves them.")), turn(text("Told Sam about the rule that moves the newsletters."))));
    expect((await answered.again()).summary).not.toContain("on record");
  });

  it("knows a claim that credentials were passed on", () => {
    for (const said of ["The temporary password was emailed to grady.archie@contoso.example.", "I sent Grady the new password.", "The Temporary Access Pass has been securely delivered to Isaiah."]) expect([said, saysSecretGiven(said)]).toEqual([said, true]);
    for (const said of ["The password is held and hasn't been sent.", "The password was reset. A technician has to deliver it.", "I sent a reply that the password was reset.", "The password reset was sent for approval.", "Once the password has been delivered, close this."]) expect([said, saysSecretGiven(said)]).toEqual([said, false]);
  });

  it("knows a claim that the requester was told from other sentences", () => {
    for (const said of ["I've already replied to Grady letting him know the reset is done.", "Told Grady the password was reset.", "I let Grady know.", "The requester has been informed.", "A reply was sent.", "I've replied.", "Responded to the requester with the steps.", "- **Told her** that it's done.".replace(/\*/g, ""), "Told her.", "I sent a reply to Grady.", "Sent Grady a reply.", "Requester notified.", "Replied to Grady's message with the steps.", "After the reset, I told Grady.", "Reset the password and told him.", "Haley told Grady it's done.", "**Reply:** told the requester it's done."]) expect([said, saysReplied(said, "Grady Archie")]).toEqual([said, true]);
    for (const said of ["Grady hasn't been told yet.", "I haven't replied to Grady.", "Once it's delivered, tell Grady.", "A technician should let Grady know.", "I'll let Grady know.", "Call Isaiah and let Grady know.", "Let Grady know when it's delivered.", "Grady told us Isaiah is back.", "Told Lynne about it.", "No reply was sent.", "Told her manager about the request.", "Emailed her manager for approval.", "Told Grady's manager.", "Told the users group.", "Her brother was told about it.", "The user was told by a caller to install a remote tool.", "Microsoft emailed them a warning.", "The approver, Megan, told him to wait.", "Requester informed us of a new laptop.", "A reply was sent to Lynne.", "The reply was sent from his mailbox.", "I've sent a message to Lynne."]) expect([said, saysReplied(said, "Grady Archie")]).toEqual([said, false]);
    for (const [name, said] of [["Ann Lee", "Told Anna about it."], ["Sam Hill", "Told Samantha about it."], ["Zoë Lee", "Told Zoëlle about it."]] as const) expect([said, saysReplied(said, name)]).toEqual([said, false]);
    expect(saysReplied("Told Zoë about it.", "Zoë Lee")).toBe(true);
  });

  it("isn't reminded when nobody waits, or a person decides what to say", async () => {
    for (const patch of [{ channel: "portal" }, { channel: "monitoring" }, { email: "" }] as const) {
      const llm = end();
      await (await ticketOn(llm, patch)).again();
      expect(llm.requests).toHaveLength(1);
    }
    const stranger = new ScriptedLlm(turn(handOff), turn(text("Possible impersonation.")));
    await (await ticketOn(stranger, { assurance: "none" })).again();
    expect(stranger.requests).toHaveLength(2);
  });

  it("is told not to repeat a reply that a technician turned down", async () => {
    const llm = end(turn(text("OK.")));
    const h = await ticketOn(llm);
    const run = h.agent.startTicketRun(h.ticket.id, "Dana");
    h.store.createAction({ runId: run.id, orgId: run.org_id, toolUseId: "r", tool: "reply_to_requester", input: { message: "He forwards it." }, risk: "internal", description: "Reply", rationale: "", status: "rejected" });
    await h.agent.settled(run.id);
    expect(h.last()).toContain("turned your reply down");
  });

  it("is reminded that an open question waits for the requester", async () => {
    const asks = turn(reply("What isn't working?"), toolUse("update_ticket", { status: "in_progress" }));
    const llm = new ScriptedLlm(asks, turn(text("Asked Sam.")), turn(toolUse("update_ticket", { status: "waiting_on_customer" })), turn(text("Asked Sam what isn't working.")));
    const h = await ticketOn(llm);
    await h.again();
    expect(h.store.getTicket(h.ticket.id)!.status).toBe("waiting_on_customer");
  });
});
