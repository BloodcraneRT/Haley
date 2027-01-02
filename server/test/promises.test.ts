import { expect, it } from "vitest";
import { promisesToWatch, saysHandedOver } from "../src/agent/promises.js";
import { lastToolResults, makeApp, ScriptedLlm, text, toolUse, turn } from "./helpers.js";

const reply = (message: string) => toolUse("reply_to_requester", { message });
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
])("handed over: %s", (words, says) => expect(saysHandedOver(words)).toBe(says));

it("doesn't take a check that depends on the requester for a promise", () => {
  expect(promisesToWatch("Once you've restarted, I'll check again.")).toBe(false);
  expect(promisesToWatch("I'll check again in an hour.")).toBe(true);
});
