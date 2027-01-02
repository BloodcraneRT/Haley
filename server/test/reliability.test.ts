import { describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { LlmError } from "../src/ai/types.js";
import { AgentService } from "../src/agent/runner.js";
import { RunQueue } from "../src/agent/runQueue.js";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db.js";
import { withRetries } from "../src/connectors/http.js";
import { defineTool, type HaleyTool } from "../src/connectors/types.js";
import { Store } from "../src/store.js";
import { lastToolResults, makeApp, ScriptedLlm, text, toolUse, turn } from "./helpers.js";

const never = new Promise<never>(() => {});
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

function agentWith(store: Store, llm: ScriptedLlm, tools: HaleyTool[] = [], config: Partial<ConstructorParameters<typeof AgentService>[2]> = {}) {
  return new AgentService(store, () => llm, { maxAgentIterations: 30, ...config }, () => [{ integrationId: "test", provider: "test", label: "test", tools, test: async () => "ok" }]);
}

const tool = (name: string, risk: "read" | "write" | "destructive", run: () => Promise<unknown>) =>
  defineTool({ name, description: name, input: z.object({}), risk, describe: () => name, run });

async function setup() {
  const { app, store } = await makeApp();
  const org = store.createOrg({ name: "Contoso", autonomy: "autonomous" });
  const ticket = store.createTicket({ orgId: org.id, title: "Help", requesterEmail: "megan.bowen@contoso.example", assurance: "technician" });
  return { app, store, org, ticket };
}

describe("limit on simultaneous runs", () => {
  it("lets a client at its limit wait without holding up the others, and closes", async () => {
    const queue = new RunQueue(3, 2);
    const started: string[] = [];
    const take = (name: string, org: string, priority: 0 | 1 | 2 = 1, at = 0) =>
      queue.take(org, priority, at).then((release) => (started.push(release ? name : `${name} closed`), release));
    const a1 = take("a1", "a");
    void take("a2", "a");
    void take("a3", "a");
    void take("b1", "b");
    void take("b2", "b");
    await tick();
    expect(started).toEqual(["a1", "a2", "b1"]);
    const release = (await a1)!;
    release();
    release();
    await tick();
    expect(started).toEqual(["a1", "a2", "b1", "a3"]);
    queue.close();
    await tick();
    expect(started.at(-1)).toBe("b2 closed");
    expect(await queue.take("c", 0)).toBeNull();
  });

  it("starts decided approvals first, then people's tickets, but nothing waits forever", async () => {
    const queue = new RunQueue(1, 1);
    const started: string[] = [];
    const first = (await queue.take("x", 1, 0))!;
    const minute = 60_000;
    for (const [name, priority, at] of [["alert", 2, 0], ["ticket", 1, minute], ["approved", 0, 2 * minute], ["late ticket", 1, 6 * minute]] as const) {
      void queue.take("x", priority, at).then((release) => (started.push(name), release?.()));
    }
    first();
    await tick();
    expect(started).toEqual(["approved", "ticket", "alert", "late ticket"]);
  });

  it("keeps extra runs queued, and a run waiting for approval holds no place", async () => {
    const { app, store, org, ticket } = await setup();
    try {
      let ran = 0;
      const llm = new ScriptedLlm(turn(toolUse("wipe", {})), turn(text("Second.")), turn(text("First.")));
      const agent = agentWith(store, llm, [tool("wipe", "destructive", async () => { ran++; return {}; })], { maxRuns: 1 });
      store.updateOrg(org.id, { autonomy: "supervised" });
      const first = agent.startTicketRun(ticket.id, "Dana");
      const second = agent.startTaskRun(org.id, "Audit", "Look around", "Dana");
      await agent.settled(first.id);
      await agent.settled(second.id);
      expect(store.getRun(second.id)!.status).toBe("completed");
      expect(store.getRun(first.id)!.status).toBe("awaiting_approval");
      const [pending] = store.listActions({ runId: first.id, status: "pending_approval" });
      await agent.decideAction(pending.id, true, "Dana");
      expect(store.getRun(first.id)!.status).toBe("queued");
      await agent.settled(first.id);
      expect(store.getRun(first.id)).toMatchObject({ status: "completed", summary: "First." });
      expect(ran).toBe(1);
    } finally { await app.close(); }
  });

  it("refuses limits that would stop all work", () => {
    expect(() => loadConfig({ HALEY_SECRET_KEY: "a".repeat(64), HALEY_MAX_RUNS: "0" })).toThrow(/HALEY_MAX_RUNS/);
  });
});

describe("busy services", () => {
  const wrap = (...answers: Array<Response | Error>) => {
    const waits: number[] = [];
    let calls = 0;
    const impl = withRetries((async () => {
      const next = answers[Math.min(calls++, answers.length - 1)];
      if (next instanceof Error) throw next;
      return next;
    }) as typeof fetch, async (ms) => { waits.push(ms); });
    return { impl, waits, calls: () => calls };
  };
  const busy = (status: number, after?: string) => new Response("busy", { status, headers: after ? { "retry-after": after } : {} });
  const URL = "https://graph.microsoft.com/v1.0/users";
  const dropped = (code?: string) => Object.assign(new TypeError("fetch failed"), { cause: { code } });

  it("waits as long as the service asks, for lookups and changes", async () => {
    const get = wrap(busy(429, "7"), busy(429), busy(429, new Date(Date.now() + 30_000).toUTCString()), Response.json({ ok: true }));
    expect((await get.impl(URL)).status).toBe(200);
    expect(get.waits.slice(0, 2)).toEqual([7000, 4000]);
    expect(get.waits[2]).toBeGreaterThan(25_000);
    const post = wrap(busy(429, "1"), Response.json({}));
    expect((await post.impl(URL, { method: "POST" })).status).toBe(200);
  });

  it("gives up after three more tries, or when the wait is too long", async () => {
    const always = wrap(busy(429));
    expect((await always.impl(URL)).status).toBe(429);
    expect(always.calls()).toBe(4);
    const long = wrap(busy(429, "600"));
    expect(await (await long.impl(URL)).text()).toBe("busy");
    expect(long.calls()).toBe(1);
  });

  it("never repeats a change that may have gone through", async () => {
    const change = wrap(busy(503), Response.json({}));
    expect((await change.impl(URL, { method: "PATCH" })).status).toBe(503);
    expect(change.calls()).toBe(1);
    const lost = wrap(dropped("ECONNRESET"), Response.json({}));
    await expect(lost.impl(URL, { method: "POST" })).rejects.toThrow(/graph\.microsoft\.com.*may or may not have happened/);
    expect(lost.calls()).toBe(1);
  });

  it("repeats lookups, sign-ins and requests that never left", async () => {
    for (const [first, init] of [
      [busy(503), {}],
      [dropped("ECONNRESET"), {}],
      [dropped("ECONNREFUSED"), { method: "POST" }],
    ] as const) expect((await wrap(first, Response.json({})).impl(URL, init)).status).toBe(200);
    const signIn = wrap(dropped("ECONNRESET"), Response.json({}));
    expect((await signIn.impl("https://login.microsoftonline.com/t/oauth2/v2.0/token", { method: "POST", body: new URLSearchParams({ grant_type: "client_credentials" }) })).status).toBe(200);
    const down = wrap(dropped("ECONNRESET"));
    await expect(down.impl(URL)).rejects.toThrow("fetch failed");
    expect(down.calls()).toBe(2);
  });

  it("stops when the caller's own time limit runs out", async () => {
    const late = wrap(busy(429, "1"), Response.json({}));
    expect((await late.impl(URL, { signal: AbortSignal.abort() })).status).toBe(429);
    expect(late.calls()).toBe(1);
  });

  it("asks the AI model again when it's busy, and not when it refuses", async () => {
    const { app, store, org } = await setup();
    try {
      const fails = (retryable: boolean) => () => { throw new LlmError("Model said no", retryable); };
      const llm = new ScriptedLlm(fails(true), fails(true), turn(text("Done.")));
      const agent = agentWith(store, llm, [], { modelRetryMs: [1, 1] });
      const run = agent.startTaskRun(org.id, "Audit", "Look", "Dana");
      await agent.settled(run.id);
      expect(store.getRun(run.id)).toMatchObject({ status: "completed", iterations: 1 });
      llm.push(fails(false));
      const refused = agent.startTaskRun(org.id, "Audit", "Look", "Dana");
      await agent.settled(refused.id);
      expect(store.getRun(refused.id)!.status).toBe("failed");
      expect(llm.requests).toHaveLength(4);
    } finally { await app.close(); }
  });
});

describe("after a restart", () => {
  it("continues a run from its last saved turn", async () => {
    const { app, store, ticket } = await setup();
    try {
      const run = agentWith(store, new ScriptedLlm(() => never)).startTicketRun(ticket.id, "Dana");
      await tick();
      expect(store.getRun(run.id)!.status).toBe("running");
      const next = agentWith(store, new ScriptedLlm(turn(text("All good."))));
      next.recoverInterrupted();
      expect(store.getRun(run.id)!.status).toBe("queued");
      await next.settled(run.id);
      expect(store.getRun(run.id)).toMatchObject({ status: "completed", summary: "All good.", restarts: 1 });
    } finally { await app.close(); }
  });

  it("uses saved results, never repeats a started change, and skips what it didn't reach", async () => {
    const { app, store, ticket } = await setup();
    try {
      const ran: string[] = [];
      const tools = (hang: boolean) => [
        tool("look", "read", async () => { ran.push("look"); return { found: 7 }; }),
        tool("change", "write", async () => { ran.push("change"); return hang ? never : {}; }),
        tool("later", "write", async () => { ran.push("later"); return {}; }),
      ];
      const run = agentWith(store, new ScriptedLlm(turn(toolUse("look", {}), toolUse("change", {}), toolUse("later", {}))), tools(true)).startTicketRun(ticket.id, "Dana");
      await tick();
      const llm = new ScriptedLlm(turn(text("Checked.")));
      const next = agentWith(store, llm, tools(false));
      next.recoverInterrupted();
      await next.settled(run.id);
      expect(ran).toEqual(["look", "change"]);
      const [look, change, later] = lastToolResults(llm.requests[0]);
      expect(look.content).toContain("7");
      expect(change).toMatchObject({ is_error: true, content: expect.stringMatching(/may or may not have happened.*current state/) });
      expect(later.content).toContain("before this step");
      expect(store.listActions({ runId: run.id }).find((a) => a.tool === "change")!.status).toBe("failed");
      expect(store.listTicketEvents(ticket.id).some((e) => e.body.startsWith("Unknown outcome: change"))).toBe(true);
      expect(store.getRun(run.id)!.status).toBe("completed");
    } finally { await app.close(); }
  });

  it("carries out a change approved just before the stop, after checking policy again", async () => {
    for (const denied of [false, true]) {
      const { app, store, org, ticket } = await setup();
      try {
        store.updateOrg(org.id, { autonomy: "supervised" });
        let ran = 0;
        const tools = [tool("wipe", "destructive", async () => { ran++; return {}; })];
        const first = agentWith(store, new ScriptedLlm(turn(toolUse("wipe", {}))), tools);
        const run = first.startTicketRun(ticket.id, "Dana");
        await first.settled(run.id);
        const [pending] = store.listActions({ runId: run.id, status: "pending_approval" });
        // Nothing to pick up while it waits.
        agentWith(store, new ScriptedLlm(), tools).recoverInterrupted();
        expect(store.getRun(run.id)).toMatchObject({ status: "awaiting_approval", restarts: 0 });

        store.claimPendingAction(pending.id, "Dana", "", "approve");
        if (denied) store.updateOrg(org.id, { settings: { ...store.getOrg(org.id)!.settings, policyRules: [{ id: "r1", name: "No wipes", enabled: true, tools: ["wipe"], risks: [], targets: [], departments: [], requesters: [], effect: "deny", approvers: [], minAssurance: "email" }] } });
        const next = agentWith(store, new ScriptedLlm(turn(text("Done."))), tools);
        next.recoverInterrupted();
        await next.settled(run.id);
        expect(ran).toBe(denied ? 0 : 1);
        expect(store.getRun(run.id)).toMatchObject({ status: "completed", error: "" });
      } finally { await app.close(); }
    }
  });

  it("doesn't rerun a change an older version left without a result", async () => {
    const dir = mkdtempSync(join(tmpdir(), "haley-"));
    const dbPath = join(dir, "haley.db");
    const old = openDb(dbPath, 25);
    const at = new Date().toISOString();
    const call = JSON.stringify([{ role: "user", parts: [{ type: "text", text: "Work" }] }, { role: "assistant", parts: [{ type: "tool_call", id: "c1", name: "wipe", input: {} }] }]);
    old.prepare("INSERT INTO orgs (id, name, created_at) VALUES ('o1', 'Contoso', ?)").run(at);
    old.prepare("INSERT INTO runs (id, org_id, kind, title, instruction, status, messages, created_by, created_at, updated_at) VALUES ('r1', 'o1', 'task', 'Wipe', 'Wipe it', 'running', ?, 'Dana', ?, ?)").run(call, at, at);
    old.prepare("INSERT INTO actions (id, run_id, org_id, tool_use_id, tool, input, risk, description, status, decided_by, decided_at, created_at) VALUES ('a1', 'r1', 'o1', 'c1', 'wipe', '{}', 'destructive', 'Wipe', 'approved', 'Dana', ?, ?)").run(at, at);
    old.close();
    const upgraded = openDb(dbPath);
    try {
      const store = new Store(upgraded, randomBytes(32));
      let ran = 0;
      const llm = new ScriptedLlm(turn(text("Checked.")));
      const agent = agentWith(store, llm, [tool("wipe", "destructive", async () => { ran++; return {}; })]);
      agent.recoverInterrupted();
      await agent.settled("r1");
      expect(ran).toBe(0);
      expect(lastToolResults(llm.requests[0])[0].content).toContain("may or may not have happened");
      expect(store.getRun("r1")!.status).toBe("completed");
    } finally { upgraded.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("asks for an approval nobody was told about, without running the rest twice", async () => {
    const { app, store, org, ticket } = await setup();
    try {
      store.updateOrg(org.id, { autonomy: "supervised" });
      const tools = [tool("wipe", "destructive", async () => ({})), tool("look", "read", () => never)];
      const run = agentWith(store, new ScriptedLlm(turn(toolUse("wipe", {}), toolUse("look", {}))), tools).startTicketRun(ticket.id, "Dana");
      await tick();
      expect(store.getRun(run.id)!.status).toBe("running");
      const next = agentWith(store, new ScriptedLlm(turn(text("Done."))), tools);
      const asked: string[] = [];
      next.attachApprovalEvents({ pending: ({ actions }) => void asked.push(...actions.map((a) => a.tool)), decided: () => {} });
      next.recoverInterrupted();
      expect(asked).toEqual(["wipe"]);
      expect(store.getRun(run.id)!.status).toBe("awaiting_approval");
      await next.decideAction(store.listActions({ runId: run.id, status: "pending_approval" })[0].id, true, "Dana");
      await next.settled(run.id);
      expect(store.getRun(run.id)!.status).toBe("completed");
    } finally { await app.close(); }
  });

  it("hands a run to a person when it keeps being interrupted or is too old", async () => {
    for (const old of [false, true]) {
      const { app, store, ticket } = await setup();
      try {
        const run = agentWith(store, new ScriptedLlm(() => never)).startTicketRun(ticket.id, "Dana");
        await tick();
        if (old) {
          agentWith(store, new ScriptedLlm()).recoverInterrupted(Date.now() + 25 * 3_600_000);
        } else {
          for (let i = 0; i < 3; i++) {
            agentWith(store, new ScriptedLlm(() => never)).recoverInterrupted();
            await tick();
          }
        }
        expect(store.getRun(run.id)).toMatchObject({ status: "failed", error: expect.stringMatching(old ? /more than a day/ : /stopped 3 times/) });
        expect(store.getTicket(ticket.id)).toMatchObject({ status: "escalated", assignee: "unassigned" });
      } finally { await app.close(); }
    }
  });

  it("lets the current step finish when stopping, and starts nothing after it", async () => {
    const { app, store, ticket } = await setup();
    try {
      let finish!: () => void;
      const going = new Promise<void>((resolve) => { finish = resolve; });
      const ran: string[] = [];
      const tools = [tool("change", "write", async () => { await going; ran.push("change"); return {}; }), tool("later", "write", async () => { ran.push("later"); return {}; })];
      const agent = agentWith(store, new ScriptedLlm(turn(toolUse("change", {}), toolUse("later", {}))), tools);
      const run = agent.startTicketRun(ticket.id, "Dana");
      await tick();
      const stopped = agent.stop();
      finish();
      await stopped;
      await agent.settled(run.id);
      expect(ran).toEqual(["change"]);
      expect(store.getRun(run.id)!.status).toBe("running");
      expect(store.listActions({ runId: run.id }).map((a) => a.status)).toEqual(["executed"]);
      const next = agentWith(store, new ScriptedLlm(turn(text("Done."))), tools);
      next.recoverInterrupted();
      await next.settled(run.id);
      expect(ran).toEqual(["change"]);
      expect(store.getRun(run.id)!.status).toBe("completed");
    } finally { await app.close(); }
  });

  it("closes the app with a model answer still on its way, leaving the run to continue", async () => {
    let answer!: () => void;
    const waiting = new Promise<void>((resolve) => { answer = resolve; });
    const { app, store, agent } = await makeApp(new ScriptedLlm(async () => { await waiting; return { content: [text("Late.")] }; }));
    const org = store.createOrg({ name: "Contoso" });
    const run = agent.startTaskRun(org.id, "Audit", "Look", "Dana");
    await tick();
    const before = store.getRun(run.id)!.status;
    await app.close();
    answer();
    await agent.settled(run.id);
    expect(before).toBe("running");
  });
});
