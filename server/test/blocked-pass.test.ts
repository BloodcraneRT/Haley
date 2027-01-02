import { expect, it, vi } from "vitest";
import { SandboxM365Api } from "../src/connectors/sandbox/m365.js";
import { lastToolResults, makeApp, ScriptedLlm, text, toolUse, turn } from "./helpers.js";

it("doesn't ask anyone to approve a sign-in pass for an account that's blocked", async () => {
  const user = "isaiah.langer@contoso.example";
  const pass = () => turn(toolUse("m365_issue_temporary_access_pass", { user }));
  const llm = new ScriptedLlm(pass(), turn(toolUse("m365_set_account_enabled", { user, enabled: false })), pass(), turn(text("Blocked. A technician decides when it's safe.")));
  const { app, store, agent } = await makeApp(llm);
  await app.inject({ method: "POST", url: "/api/demo" });
  const org = store.listOrgs().find((o) => o.name === "Contoso Ltd")!;
  store.updateOrg(org.id, { autonomy: "supervised" });
  const run = agent.startTaskRun(org.id, "Compromised", "Lock it down", "Dana");
  const names = () => store.listActions({ runId: run.id }).map((a) => `${a.tool} ${a.status}`);
  await agent.settled(run.id);
  // While the account works, a pass can be asked for.
  expect(names()).toEqual(["m365_issue_temporary_access_pass pending_approval"]);
  for (let i = 0; i < 2; i++) {
    await agent.decideAction(store.listActions({ runId: run.id, status: "pending_approval" })[0].id, i === 1, "Dana");
    await agent.settled(run.id);
  }
  expect(names()).toEqual(["m365_issue_temporary_access_pass rejected", "m365_set_account_enabled executed"]);
  expect(lastToolResults(llm.requests.at(-1)!)[0]).toMatchObject({ is_error: true });
  expect(store.getRun(run.id)!.status).toBe("completed");
  await app.close();
});

it("lets the policy decide when the account can't be looked up", async () => {
  const user = "isaiah.langer@contoso.example";
  const { app, store, agent } = await makeApp(new ScriptedLlm(turn(toolUse("m365_issue_temporary_access_pass", { user }))));
  await app.inject({ method: "POST", url: "/api/demo" });
  const org = store.listOrgs().find((o) => o.name === "Contoso Ltd")!;
  const down = vi.spyOn(SandboxM365Api.prototype, "getUser").mockRejectedValue(new Error("timed out"));
  const run = agent.startTaskRun(org.id, "Pass", "New phone", "Dana");
  await agent.settled(run.id);
  down.mockRestore();
  expect(store.listActions({ runId: run.id }).map((a) => a.status)).toEqual(["pending_approval"]);
  await app.close();
});

it("doesn't issue a pass that was approved together with the block", async () => {
  const user = "isaiah.langer@contoso.example";
  const llm = new ScriptedLlm(turn(toolUse("m365_set_account_enabled", { user, enabled: false }), toolUse("m365_issue_temporary_access_pass", { user })), turn(text("Blocked.")));
  const { app, store, agent } = await makeApp(llm);
  await app.inject({ method: "POST", url: "/api/demo" });
  const org = store.listOrgs().find((o) => o.name === "Contoso Ltd")!;
  store.updateOrg(org.id, { autonomy: "supervised" });
  const run = agent.startTaskRun(org.id, "Compromised", "Lock it down", "Dana");
  await agent.settled(run.id);
  for (const a of store.listActions({ runId: run.id, status: "pending_approval" })) await agent.decideAction(a.id, true, "Dana");
  await agent.settled(run.id);
  expect(store.listActions({ runId: run.id }).map((a) => a.status)).toEqual(["executed", "blocked"]);
  expect(lastToolResults(llm.requests.at(-1)!)[1]).toMatchObject({ is_error: true });
  await app.close();
});
