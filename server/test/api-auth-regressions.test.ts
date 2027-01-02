import { expect, it } from "vitest";
import { makeApp, ScriptedLlm } from "./helpers.js";

it("requires the API token on every API route, however the path is written", async () => {
  const { app } = await makeApp(new ScriptedLlm(), { apiToken: "secret" });
  try {
    for (const url of ["/api/orgs", "/%61pi/orgs", "/ap%69/orgs", "/api/%6frgs", "/api/orgs?x=1", "/api/nope"]) {
      expect((await app.inject({ url })).statusCode, url).toBe(401);
    }
    expect((await app.inject({ method: "POST", url: "/%61pi/actions/x/approve" })).statusCode).toBe(401);
    expect((await app.inject({ url: "/api/health" })).statusCode).toBe(200);
    expect((await app.inject({ url: "/api/health?x=1" })).statusCode).toBe(200);
    expect((await app.inject({ url: "/%61pi/orgs", headers: { authorization: "Bearer secret" } })).statusCode).toBe(200);
  } finally {
    await app.close();
  }
});
