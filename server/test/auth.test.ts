import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { describe, expect, it, vi } from "vitest";
import { declaredRoutes, orgPatchNeedsAdmin, type Role } from "../src/auth/access.js";
import { loadConfig } from "../src/config.js";
import { MAX_ONCE_TRIES } from "../src/scheduler.js";
import { seedDemo } from "../src/demo.js";
import type { TicketEvent } from "../src/types.js";
import { HIDDEN } from "../src/viewerPrivacy.js";
import { fakeFetch, lastToolResults, makeApp, ScriptedLlm, text, toolUse, turn } from "./helpers.js";

const TENANT = "11111111-2222-3333-4444-555555555555";
const OTHER_TENANT = "99999999-2222-3333-4444-555555555555";
const CLIENT = "aaaaaaaa-2222-3333-4444-555555555555";
const OID = "bbbbbbbb-2222-4333-8444-555555555555";
const ORIGIN = "https://haley.example";
const base = loadConfig({ HALEY_SECRET_KEY: "0".repeat(64) });
const pair = await generateKeyPair("RS256");
const stranger = await generateKeyPair("RS256");
const jwk = { ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "RS256", use: "sig" };

type Claims = { tid?: string; oid?: string; iss?: string; aud?: string; nonce?: string; exp?: number; forged?: boolean };

async function setup(options: { claims?: Claims; recovery?: boolean; llm?: ScriptedLlm } = {}) {
  let nonce = "";
  const net = fakeFetch([
    [/\/discovery\/v2\.0\/keys$/, () => ({ keys: [jwk] })],
    [/\/oauth2\/v2\.0\/token$/, async () => {
      const c = options.claims ?? {};
      const now = Math.floor(Date.now() / 1000);
      const id_token = await new SignJWT({ tid: c.tid ?? TENANT, oid: c.oid ?? OID, nonce: c.nonce ?? nonce, name: "Jordan" })
        .setProtectedHeader({ alg: "RS256", kid: "k1" })
        .setIssuer(c.iss ?? `https://login.microsoftonline.com/${TENANT}/v2.0`)
        .setAudience(c.aud ?? CLIENT)
        .setIssuedAt(now)
        .setExpirationTime(c.exp ?? now + 600)
        .sign(c.forged ? stranger.privateKey : pair.privateKey);
      return { id_token };
    }],
  ]);
  const haley = await makeApp(options.llm ?? new ScriptedLlm(), {
    apiToken: "shared-secret",
    sso: { tenantId: TENANT, clientId: CLIENT, clientSecret: "s" },
    recovery: options.recovery ?? false,
    channels: { ...base.channels, publicUrl: ORIGIN },
  }, net.impl);
  const { app, store } = haley;

  const cookieFrom = (header: unknown, name: string) => [header].flat().map(String).find((c) => c.startsWith(`${name}=`) && !c.startsWith(`${name}=;`))?.split(";")[0] ?? "";
  const begin = async (to = "/") => {
    const res = await app.inject({ url: `/auth/login?to=${encodeURIComponent(to)}` });
    const url = new URL(res.headers.location!);
    nonce = url.searchParams.get("nonce")!;
    return { url, state: url.searchParams.get("state")!, cookie: cookieFrom(res.headers["set-cookie"], "__Host-haley_login") };
  };
  const signIn = async (to?: string) => {
    const { state, cookie } = await begin(to);
    const res = await app.inject({ url: `/auth/callback?code=abc&state=${state}`, headers: { cookie } });
    return { res, session: cookieFrom(res.headers["set-cookie"], "__Host-haley_session") };
  };
  const as = (session: string) => ({ cookie: session, origin: ORIGIN, "x-haley-request": "1" });
  const member = async (role: Role, name = "Jordan") => {
    const technician = store.createTechnician({ name, teamsAadId: OID, role });
    return { technician, headers: as((await signIn()).session) };
  };
  return { ...haley, net, begin, signIn, as, member };
}

describe("Microsoft sign-in", () => {
  it("signs in a linked technician with a locked-down cookie and returns to the page they wanted", async () => {
    const t = await setup();
    try {
      t.store.createTechnician({ name: "Jordan", teamsAadId: OID, role: "technician" });
      const { url } = await t.begin();
      expect(url.origin + url.pathname).toBe(`https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/authorize`);
      expect(url.searchParams.get("code_challenge_method")).toBe("S256");
      const { res, session } = await t.signIn("/approvals");
      expect(res.headers.location).toBe("/approvals");
      const set = [res.headers["set-cookie"]].flat().find((c) => c!.startsWith("__Host-haley_session="))!;
      for (const flag of ["HttpOnly", "Secure", "SameSite=Lax", "Path=/"]) expect(set).toContain(flag);
      expect((await t.app.inject({ url: "/api/me", headers: t.as(session) })).json()).toEqual({ name: "Jordan", role: "technician", kind: "technician" });
      // Only local return addresses are followed.
      for (const to of ["//evil.example", "https://evil.example", "/\\evil.example"]) expect((await t.signIn(to)).res.headers.location).toBe("/");
      await t.app.inject({ method: "POST", url: "/auth/logout", headers: t.as(session) });
      expect((await t.app.inject({ url: "/api/me", headers: t.as(session) })).statusCode).toBe(401);
    } finally { await t.app.close(); }
  });

  it.each<[string, Claims]>([
    ["another tenant", { tid: OTHER_TENANT }],
    ["another issuer", { iss: `https://login.microsoftonline.com/${OTHER_TENANT}/v2.0` }],
    ["another app", { aud: "someone-else" }],
    ["another request", { nonce: "replayed" }],
    ["the past", { exp: 1_000_000 }],
    ["a forger", { forged: true }],
  ])("refuses a token from %s", async (_what, claims) => {
    const t = await setup({ claims });
    try {
      t.store.createTechnician({ name: "Jordan", teamsAadId: OID, role: "admin" });
      const { res, session } = await t.signIn();
      expect(res.statusCode).toBe(403);
      expect(session).toBe("");
    } finally { await t.app.close(); }
  });

  it("refuses a mismatched or missing state, and accounts that aren't an active technician's", async () => {
    const t = await setup();
    try {
      const { cookie, state } = await t.begin();
      expect((await t.app.inject({ url: "/auth/callback?code=abc&state=nope", headers: { cookie } })).statusCode).toBe(400);
      // Without the browser's own login cookie, a link someone else started doesn't sign them in.
      expect((await t.app.inject({ url: `/auth/callback?code=abc&state=${state}` })).statusCode).toBe(400);
      const unknown = await t.signIn();
      expect(unknown.res.statusCode).toBe(403);
      expect(unknown.res.body).toContain(OID);
      const tech = t.store.createTechnician({ name: "Jordan", teamsAadId: OID });
      t.store.updateTechnician(tech.id, { active: false });
      expect((await t.signIn()).res.statusCode).toBe(403);
    } finally { await t.app.close(); }
  });

  it("ends a session when the technician is deactivated or unlinked, or it's idle too long", async () => {
    const t = await setup();
    try {
      const { technician, headers } = await t.member("technician");
      const me = async () => (await t.app.inject({ url: "/api/me", headers })).statusCode;
      expect(await me()).toBe(200);
      const token = t.store.createSession(technician, 86_400_000);
      expect(t.store.technicianForSession(token, 1000, Date.now() + 2000)).toBeNull();
      // Polling from a tab nobody touches doesn't extend it; real use does.
      const open = t.store.createSession(technician, 86_400_000);
      const hour = 3_600_000;
      expect(t.store.technicianForSession(open, 8 * hour, Date.now() + 7 * hour, false)).not.toBeNull();
      expect(t.store.technicianForSession(open, 8 * hour, Date.now() + 9 * hour, false)).toBeNull();
      const used = t.store.createSession(technician, 86_400_000);
      expect(t.store.technicianForSession(used, 8 * hour, Date.now() + 7 * hour)).not.toBeNull();
      expect(t.store.technicianForSession(used, 8 * hour, Date.now() + 9 * hour)).not.toBeNull();
      const long = t.store.createSession(technician, 1000);
      expect(t.store.technicianForSession(long, 86_400_000, Date.now() + 2000)).toBeNull();
      t.store.updateTechnician(technician.id, { teamsAadId: null });
      expect(await me()).toBe(401);
      t.store.updateTechnician(technician.id, { teamsAadId: OID });
      const again = t.as((await t.signIn()).session);
      t.store.updateTechnician(technician.id, { active: false });
      expect((await t.app.inject({ url: "/api/me", headers: again })).statusCode).toBe(401);
    } finally { await t.app.close(); }
  });

  it("ignores the shared token and typed names", async () => {
    const t = await setup();
    try {
      const bearer = { authorization: "Bearer shared-secret", "x-haley-user": "Dana" };
      expect((await t.app.inject({ url: "/api/orgs", headers: bearer })).statusCode).toBe(401);
      const { headers } = await t.member("admin");
      await t.app.inject({ method: "POST", url: "/api/orgs", headers: { ...headers, "x-haley-user": "Dana" }, payload: { name: "Acme" } });
      expect(t.store.listAudit().find((a) => a.action === "org.created")?.actor).toBe("Jordan");
    } finally { await t.app.close(); }
  });

  it("hides private details, and what Haley wrote about them, from viewers only", async () => {
    const t = await setup();
    try {
      const { technician, headers } = await t.member("viewer");
      const org = t.store.createOrg({ name: "Acme" });
      const ticket = t.store.createTicket({ orgId: org.id, title: "Mail is missing", requesterEmail: "sam@acme.example" });
      const other = t.store.createTicket({ orgId: org.id, title: "Mail is missing", requesterEmail: "sam@acme.example" });
      const act = (ticketId: string, tool: string, over: object = {}) => {
        const run = t.store.createRun({ orgId: org.id, ticketId, kind: "ticket", title: "Mail", instruction: "", createdBy: "email" });
        const action = t.store.createAction({ runId: run.id, orgId: org.id, toolUseId: "u", tool, input: { q: "SECRET" }, risk: "read", description: "SECRET", rationale: "SECRET", status: "approved", ...over });
        t.store.finishAction(action.id, { status: "executed", result: { found: "SECRET" } });
        t.store.saveRunProgress(run.id, { status: "completed", summary: "SECRET", messages: [{ role: "assistant", parts: [{ type: "text", text: "SECRET" }] }] });
        return run.id;
      };
      t.store.addTicketEvent(ticket.id, "agent_note", "haley", "Looking into it");
      await new Promise((r) => setTimeout(r, 5));
      const looked = act(ticket.id, "m365_list_inbox_rules", { private: true });
      const later = act(ticket.id, "m365_get_user");
      t.store.addTicketEvent(ticket.id, "agent_note", "haley", "SECRET");
      t.store.addTicketEvent(ticket.id, "comment", "Jordan", "Thanks");
      const pending = t.store.createAction({ runId: later, orgId: org.id, toolUseId: "p", tool: "m365_disable_inbox_rule", input: {}, risk: "write", description: "SECRET", rationale: "SECRET", status: "pending_approval" });
      const read = async (url: string) => (await t.app.inject({ url, headers })).body;
      const urls = [`/api/tickets/${ticket.id}`, `/api/runs/${looked}`, `/api/runs/${later}`, "/api/runs", "/api/approvals", `/api/tickets/${other.id}/similar`];
      for (const url of urls) expect([url, (await read(url)).includes("SECRET")]).toEqual([url, false]);
      expect(await read(`/api/tickets/${ticket.id}`)).toMatch(/Looking into it.*Thanks/);
      expect(await read("/api/approvals")).toContain(pending.id);
      const held = t.store.createAction({ runId: later, orgId: org.id, toolUseId: "m", tool: "reply_to_requester", input: { message: "SECRET" }, risk: "internal", description: "SECRET", rationale: "", status: "pending_approval" });
      const shown = JSON.parse(await read(`/api/runs/${later}`)).actions as Array<{ id: string; message?: string | null }>;
      expect(shown.find((a) => a.id === held.id)).toMatchObject({ description: "Message to someone at the client", message: HIDDEN });
      expect(shown.find((a) => a.id === pending.id)).toMatchObject({ description: "m365_disable_inbox_rule", message: null });

      // Work that looked up nothing private is still open to viewers, and technicians see everything.
      expect(await read(`/api/runs/${act(other.id, "m365_get_user")}`)).toContain("SECRET");
      t.store.updateTechnician(technician.id, { role: "technician" });
      for (const url of urls) expect([url, (await read(url)).includes("SECRET")]).toEqual([url, true]);
    } finally { await t.app.close(); }
  });

  it("keeps an inbox rule's name from viewers wherever a real run repeats it", async () => {
    const MEGAN = "megan.bowen@contoso.example";
    const SECRET = "Newsletters";
    const at = new Date(Date.now() + 3_600_000).toISOString();
    const llm = new ScriptedLlm(
      turn(toolUse("m365_list_inbox_rules", { user: MEGAN })),
      (request) => {
        const ruleId = JSON.parse(lastToolResults(request)[0].content).rules[0].id;
        return { content: [text(`Turning off ${SECRET}`), toolUse("m365_disable_inbox_rule", { user: MEGAN, ruleId, ruleName: SECRET })] };
      },
      turn(
        toolUse("update_ticket", { title: `Rule ${SECRET}`, category: `Rule ${SECRET}`, priority: "high" }),
        toolUse("update_ticket", { category: "email" }),
        toolUse("remember_for_client", { note: `Megan has a rule called ${SECRET}` }),
        toolUse("schedule_follow_up", { runAt: at, instruction: `Check that ${SECRET} is still off` }),
      ),
      turn(text(`${SECRET} is off`)),
      turn(text(`${SECRET} is still off`)),
    );
    const t = await setup({ llm });
    try {
      const { technician, headers } = await t.member("viewer");
      seedDemo(t.store);
      const org = t.store.listOrgs().find((o) => o.name === "Contoso Ltd")!;
      const ticket = t.store.createTicket({ orgId: org.id, title: "Mail is missing", requesterName: "Megan Bowen", requesterEmail: MEGAN, assurance: "directory" });
      const run = t.agent.startTicketRun(ticket.id, "email");
      await t.agent.settled(run.id);
      const read = async (url: string) => (await t.app.inject({ url, headers })).body;
      const urls = [`/api/tickets/${ticket.id}`, `/api/runs/${run.id}`, "/api/runs", "/api/schedules", "/api/approvals", "/api/tickets", `/api/tickets/${ticket.id}/requester`];
      const leaks = async () => {
        const found = [];
        for (const url of urls) if ((await read(url)).includes(SECRET)) found.push(url);
        return found;
      };
      const [waiting] = t.store.listActions({ status: "pending_approval" });
      expect(waiting.description).toContain(SECRET);
      expect(await leaks()).toEqual([]);

      await t.agent.decideAction(waiting.id, true, "Dana", `Yes, ${SECRET} can go`);
      await t.agent.settled(run.id);
      expect(t.store.listSchedules({ ticketId: ticket.id })).toHaveLength(1);
      expect(t.store.getAction(waiting.id)!.status).toBe("executed");
      expect(t.store.listMemories(org.id)).toEqual([]);
      // Everyone sees the title and category, so neither takes her words; the rest of the update still goes through.
      expect(t.store.getTicket(ticket.id)).toMatchObject({ title: "Mail is missing", category: "email", priority: "high" });
      const events = (await t.app.inject({ url: `/api/tickets/${ticket.id}`, headers })).json().events as TicketEvent[];
      expect(events.find((e) => e.meta.decision === "approved")).toMatchObject({ author: "Dana", body: HIDDEN });
      expect(events.some((e) => e.kind === "status_change" && e.meta.to === "awaiting_approval")).toBe(true);

      // When the follow-up can't start, the scheduler repeats it on the ticket; when it runs, its run does.
      const start = vi.spyOn(t.agent, "startTicketRun").mockImplementation(() => { throw new Error("The AI model isn't set up."); });
      for (let n = 1; n <= MAX_ONCE_TRIES + 1; n++) await t.scheduler.tick(Date.parse(at) + n * 3_600_000);
      start.mockRestore();
      expect(t.store.listTicketEvents(ticket.id).find((e) => e.meta.scheduleGaveUp)?.body).toContain(SECRET);
      const again = t.agent.startTicketRun(ticket.id, "schedule:haley", "live", `Check that ${SECRET} is still off`);
      await t.agent.settled(again.id);
      urls.push(`/api/runs/${again.id}`);
      expect(t.store.getRun(again.id)!).toMatchObject({ status: "completed", instruction: expect.stringContaining(SECRET) });
      expect(await leaks()).toEqual([]);

      t.store.updateTechnician(technician.id, { role: "technician" });
      expect(await leaks()).toEqual(expect.arrayContaining([urls[0], urls[1], "/api/runs", "/api/schedules", `/api/runs/${again.id}`]));
    } finally { await t.app.close(); }
  });

  it("posts comments as the signed-in person, whatever name the request gives", async () => {
    const t = await setup();
    try {
      const { headers } = await t.member("technician");
      const org = t.store.createOrg({ name: "Acme", settings: { paused: true } });
      const ticket = t.store.createTicket({ orgId: org.id, title: "Printer" });
      t.store.setTicketStatus(ticket.id, "waiting_on_customer", "system");
      const res = await t.app.inject({ method: "POST", url: `/api/tickets/${ticket.id}/comments`, headers, payload: { body: "Approved by me", author: "Dana" } });
      expect(res.json().event.author).toBe("Jordan");
      expect(t.store.getTicket(ticket.id)!.status).toBe("waiting_on_customer");
    } finally { await t.app.close(); }
  });

  it("lets recovery put right the last admin's wrong Microsoft id", async () => {
    const t = await setup({ recovery: true });
    try {
      const admin = t.store.createTechnician({ name: "Jordan", teamsAadId: OTHER_TENANT, role: "admin" });
      const res = await t.app.inject({ method: "PATCH", url: `/api/technicians/${admin.id}`, headers: { authorization: "Bearer shared-secret" }, payload: { teamsAadId: OID } });
      expect(res.statusCode).toBe(200);
      expect((await t.signIn("/")).session).not.toBe("");
    } finally { await t.app.close(); }
  });

  it("refuses changes that another site could have triggered", async () => {
    const t = await setup();
    try {
      const { headers } = await t.member("admin");
      const post = (h: Record<string, string>) => t.app.inject({ method: "POST", url: "/api/orgs", headers: h, payload: { name: "Acme" } });
      expect((await post({ cookie: headers.cookie })).statusCode).toBe(403);
      expect((await post({ ...headers, origin: "https://evil.example" })).statusCode).toBe(403);
      expect((await post(headers)).statusCode).toBe(200);
    } finally { await t.app.close(); }
  });

  it("only opens the Technicians page in recovery mode", async () => {
    const t = await setup({ recovery: true });
    try {
      const headers = { authorization: "Bearer shared-secret" };
      expect((await t.app.inject({ url: "/api/technicians", headers })).statusCode).toBe(200);
      const made = await t.app.inject({ method: "POST", url: "/api/technicians", headers, payload: { name: "Jordan", role: "admin", teamsAadId: OID } });
      expect(made.statusCode).toBe(200);
      expect(t.store.listAudit()[0]).toMatchObject({ actor: "recovery", action: "technician.created" });
      for (const url of ["/api/orgs", "/api/tickets", "/api/audit"]) expect((await t.app.inject({ url, headers })).statusCode).toBe(403);
      expect((await t.app.inject({ url: "/api/technicians", headers: { authorization: "Bearer wrong" } })).statusCode).toBe(401);
    } finally { await t.app.close(); }
  });
});

describe("roles", () => {
  it("checks every route against every role", async () => {
    const t = await setup();
    try {
      const rank = { viewer: 0, technician: 1, admin: 2 } as const;
      const { technician, headers } = await t.member("viewer");
      for (const role of ["viewer", "technician", "admin"] as const) {
        t.store.updateTechnician(technician.id, { role });
        for (const { method, route, access } of declaredRoutes()) {
          if (access === "public" || access === "intake") continue;
          const url = route.replace(/:\w+/g, "missing");
          const res = await t.app.inject({ method: method as "GET", url, headers, ...(method === "GET" || method === "DELETE" ? {} : { payload: {} }) });
          expect(res.statusCode === 403, `${role} ${method} ${route}: ${res.statusCode}`).toBe(rank[role] < rank[access]);
          // Nothing opens without signing in.
          if (role === "viewer") expect((await t.app.inject({ method: method as "GET", url })).statusCode, url).toBe(401);
        }
      }
    } finally { await t.app.close(); }
  });

  it("won't register a route nobody decided on", async () => {
    const Fastify = (await import("fastify")).default;
    const { requireDeclaredAccess } = await import("../src/auth/access.js");
    const app = Fastify();
    requireDeclaredAccess(app);
    expect(() => app.get("/api/brand-new", async () => ({}))).toThrow(/Decide who may call it/);
    await app.close();
  });

  it("lets a technician pause a client and edit notes, but nothing that loosens it", async () => {
    expect(orgPatchNeedsAdmin({ notes: "x", settings: { paused: true } })).toBe(false);
    for (const patch of [{ autonomy: "unattended" }, { name: "x" }, { settings: { paused: false } }, { settings: { policyRules: [] } }, { settings: { paused: true, protectedAccounts: [] } }]) {
      expect(orgPatchNeedsAdmin(patch), JSON.stringify(patch)).toBe(true);
    }
    const t = await setup();
    try {
      const org = t.store.createOrg({ name: "Acme" });
      const { headers } = await t.member("technician");
      const patch = (payload: object) => t.app.inject({ method: "PATCH", url: `/api/orgs/${org.id}`, headers, payload });
      expect((await patch({ settings: { paused: true } })).statusCode).toBe(200);
      expect((await patch({ settings: { paused: false } })).statusCode).toBe(403);
      expect((await patch({ autonomy: "unattended" })).statusCode).toBe(403);
      expect(t.store.getOrg(org.id)).toMatchObject({ autonomy: "supervised", settings: { paused: true } });
    } finally { await t.app.close(); }
  });

  it("holds named approvals to the signed-in person, through a rename, and refuses viewers in chat too", async () => {
    const llm = new ScriptedLlm(turn(toolUse("m365_add_group_member", { user: "alex.wilber@contoso.example", group: "Finance" })), turn(text("Done.")));
    const t = await setup({ llm });
    try {
      const org = t.store.createOrg({ name: "Contoso", domain: "contoso.example", settings: { policyRules: [{ id: "r", name: "Dana decides", enabled: true, tools: ["*"], risks: [], targets: [], departments: [], requesters: [], effect: "approve", approvers: ["Dana"], minAssurance: "directory" }] } });
      t.store.createIntegration({ orgId: org.id, provider: "m365", label: "M365", mode: "sandbox", config: {} });
      const run = t.agent.startTaskRun(org.id, "Add Alex", "Add Alex to Finance", "tech");
      await t.agent.settled(run.id);
      const [action] = t.store.listActions({ runId: run.id });
      const dana = t.store.createTechnician({ name: "Dana", role: "viewer" });
      const { headers } = await t.member("admin");
      const approve = () => t.app.inject({ method: "POST", url: `/api/actions/${action.id}/approve`, headers: { ...headers, "x-haley-user": "Dana" }, payload: {} });
      expect((await approve()).statusCode).toBe(403);
      // Chat approvals reach decideAction with the technician's name.
      await expect(t.agent.decideAction(action.id, true, "Dana")).rejects.toThrow(/can view changes/);
      t.store.updateTechnician(dana.id, { role: "technician" });
      expect((await t.app.inject({ method: "PATCH", url: `/api/technicians/${dana.id}`, headers, payload: { name: "Dana Fox" } })).statusCode).toBe(200);
      await t.agent.decideAction(action.id, true, "Dana Fox");
      await t.agent.settled(run.id);
      expect(t.store.getAction(action.id)!.status).toBe("executed");
    } finally { await t.app.close(); }
  });

  it("keeps one admin who can sign in, and keeps Haley's own names for her", async () => {
    const t = await setup();
    try {
      const { technician, headers } = await t.member("admin");
      const patch = (payload: object) => t.app.inject({ method: "PATCH", url: `/api/technicians/${technician.id}`, headers, payload });
      for (const change of [{ role: "viewer" }, { active: false }, { teamsAadId: null }, { teamsAadId: "cccccccc-2222-4333-8444-555555555555" }]) expect((await patch(change)).statusCode).toBe(409);
      expect((await t.app.inject({ method: "DELETE", url: `/api/technicians/${technician.id}`, headers })).statusCode).toBe(409);
      expect((await patch({ name: "Haley" })).statusCode).toBe(400);
    } finally { await t.app.close(); }
  });
});

describe("intake keys", () => {
  const ticket = (from = "pat@acme.example", extra = {}) => ({ from, subject: "Printer", autoRun: false, ...extra });

  it("open tickets and nothing else, for their own client, without vouching unless allowed", async () => {
    const t = await setup();
    try {
      const acme = t.store.createOrg({ name: "Acme", domain: "acme.example" });
      t.store.createOrg({ name: "Other", domain: "other.example" });
      const { headers } = await t.member("admin");
      const make = async (payload: object) => (await t.app.inject({ method: "POST", url: "/api/intake-keys", headers, payload })).json();
      const plain = await make({ name: "RMM", orgId: acme.id });
      const trusted = await make({ name: "PSA", mayVouch: true });
      const send = (key: string, payload: object) => t.app.inject({ method: "POST", url: "/api/intake", headers: { authorization: `Bearer ${key}` }, payload });

      expect((await send(plain.key, ticket())).json()).toMatchObject({ org_id: acme.id, assurance: "none" });
      expect((await send(plain.key, ticket("pat@other.example"))).statusCode).toBe(403);
      expect((await send(plain.key, ticket("pat@acme.example", { verified: true }))).statusCode).toBe(403);
      expect((await send(trusted.key, ticket("pat@other.example", { verified: true }))).json()).toMatchObject({ assurance: "email" });
      for (const url of ["/api/orgs", "/api/me", "/api/approvals"]) expect((await t.app.inject({ url, headers: { authorization: `Bearer ${trusted.key}` } })).statusCode).toBe(401);

      const listed = (await t.app.inject({ url: "/api/intake-keys", headers })).body;
      expect(listed).not.toContain(plain.key);
      expect(listed).not.toContain("key_hash");
      await t.app.inject({ method: "DELETE", url: `/api/intake-keys/${plain.id}`, headers });
      expect((await send(plain.key, ticket())).statusCode).toBe(401);
    } finally { await t.app.close(); }
  });

  it("lets the shared token open tickets until an admin turns that off", async () => {
    const t = await setup();
    try {
      t.store.createOrg({ name: "Acme", domain: "acme.example" });
      const { headers } = await t.member("admin");
      const send = () => t.app.inject({ method: "POST", url: "/api/intake", headers: { authorization: "Bearer shared-secret" }, payload: ticket() });
      expect((await send()).statusCode).toBe(200);
      expect((await t.app.inject({ url: "/api/intake-keys", headers })).json().sharedTokenLastUsedAt).toBeTruthy();
      await t.app.inject({ method: "PATCH", url: "/api/intake-settings", headers, payload: { sharedToken: false } });
      expect((await send()).statusCode).toBe(401);
    } finally { await t.app.close(); }
  });
});

describe("settings", () => {
  const env = { HALEY_SSO_TENANT_ID: TENANT, HALEY_SSO_CLIENT_ID: CLIENT, HALEY_SSO_CLIENT_SECRET: "s", HALEY_PUBLIC_URL: ORIGIN, HALEY_SECRET_KEY: "0".repeat(64) };
  it("refuses half-set or unsafe sign-in settings", () => {
    expect(loadConfig(env).sso).toMatchObject({ tenantId: TENANT });
    expect(loadConfig({ HALEY_SECRET_KEY: env.HALEY_SECRET_KEY }).sso).toBeNull();
    expect(() => loadConfig({ ...env, HALEY_SSO_CLIENT_SECRET: "" })).toThrow(/together/);
    expect(() => loadConfig({ ...env, HALEY_SSO_TENANT_ID: "common" })).toThrow(/GUID/);
    expect(() => loadConfig({ ...env, HALEY_PUBLIC_URL: "http://haley.example" })).toThrow(/https/);
  });

  it("won't let the simulator pose as users of a client with live connections", async () => {
    const { app, store } = await makeApp();
    try {
      const org = store.createOrg({ name: "Acme", settings: { paused: true } });
      const simulate = () => app.inject({ method: "POST", url: "/api/simulate", payload: { orgId: org.id, email: "pat@acme.example", text: "Hi" } });
      expect((await simulate()).statusCode).toBe(200);
      store.createIntegration({ orgId: org.id, provider: "hudu", label: "Hudu", mode: "live", config: {} });
      expect((await simulate()).statusCode).toBe(409);
    } finally { await app.close(); }
  });
});
