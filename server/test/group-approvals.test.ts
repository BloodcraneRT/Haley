import { expect, it } from "vitest";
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

it("handles a decision made while she's still answering", async () => {
  for (const more of [true, false]) {
    let decide = async () => {};
    const h = await setup(
      turn(toolUse("one", {})),
      async (req) => { await decide(); return (more ? turn(toolUse("two", {})) : turn(text("Nothing else")))(req); },
      turn(text("Done.")),
    );
    decide = async () => {
      if (more) h.store.updateTicket(h.ticket.id, { status: "closed" }, "Dana");
      await h.agent.decideAction(h.waiting()[0].id, true, "Dana");
    };
    const run = h.agent.startTicketRun(h.ticket.id, "Dana");
    await h.agent.settled(run.id);
    if (more) {
      expect([h.ran, h.asked, h.store.getRun(run.id)!.status]).toEqual([[], [["two"]], "awaiting_approval"]);
      expect(h.store.getTicket(h.ticket.id)!.status).toBe("closed");
      await h.agent.decideAction(h.waiting()[0].id, true, "Dana");
      await h.agent.settled(run.id);
    }
    expect([h.ran, h.store.getRun(run.id)!.status]).toEqual([more ? ["one", "two"] : ["one"], "completed"]);
    await h.app.close();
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
