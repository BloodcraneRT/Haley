import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { HaleyConfig } from "../config.js";
import { seal, unseal } from "../crypto.js";
import type { Store } from "../store.js";
import type { IntakeKey } from "../types.js";
import { accessFor, hasRole, recoveryAllows, type Role } from "./access.js";
import { MicrosoftSignIn, type LoginAttempt } from "./microsoft.js";

/** Who is calling. Only a signed-in technician's name is proven; "shared" is the old token plus a typed name. */
export type Principal =
  | { kind: "technician"; id: string; name: string; role: Role }
  | { kind: "shared"; name: string; role: "admin" }
  | { kind: "recovery"; name: string; role: "admin" }
  | { kind: "intake"; name: string; key: IntakeKey | null };

declare module "fastify" {
  interface FastifyRequest {
    principal?: Principal;
  }
}

const IDLE_MS = 8 * 3_600_000;
const MAX_MS = 24 * 3_600_000;
const LOGIN_MS = 10 * 60_000;
const INTAKE_KEY = /^Bearer (hik_[A-Za-z0-9_-]{43})$/;

const sameText = (a: string, b: string) => {
  const [x, y] = [a, b].map((v) => createHash("sha256").update(v).digest());
  return timingSafeEqual(x, y);
};

const cookies = (req: FastifyRequest) =>
  new Map(
    (req.headers.cookie ?? "").split(";").flatMap((part) => {
      const at = part.indexOf("=");
      return at < 0 ? [] : [[part.slice(0, at).trim(), part.slice(at + 1).trim()] as const];
    }),
  );

/** The name recorded for what this request does. */
export const actor = (req: FastifyRequest): string => req.principal?.name ?? "technician";

const typedName = (req: FastifyRequest) => {
  const raw = req.headers["x-haley-user"];
  const name = (Array.isArray(raw) ? raw[0] : raw)?.trim();
  return name ? name.slice(0, 80) : "technician";
};

const localPath = (value: unknown) => (typeof value === "string" && /^\/(?![/\\])[^\s\\]*$/.test(value) && value.length < 500 ? value : "/");

/** Authenticates and authorizes every /api request, and serves the Microsoft sign-in routes. */
export function registerAuth(app: FastifyInstance, deps: { config: HaleyConfig; store: Store; fetchImpl: typeof fetch }): void {
  const { config, store } = deps;
  const sso = config.sso;
  const origin = sso ? new URL(config.channels.publicUrl).origin : "";
  const secure = origin.startsWith("https:");
  const SESSION = secure ? "__Host-haley_session" : "haley_session";
  const LOGIN = secure ? "__Host-haley_login" : "haley_login";
  const cookie = (name: string, value: string, maxAgeMs: number) =>
    `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(maxAgeMs / 1000)}${secure ? "; Secure" : ""}`;

  const sharedToken = (req: FastifyRequest) => Boolean(config.apiToken) && sameText(req.headers.authorization ?? "", `Bearer ${config.apiToken}`);

  // An open dashboard keeps polling. It says when nobody is using it, so those requests don't extend the session.
  const signedIn = (req: FastifyRequest): Principal | null => {
    const token = cookies(req).get(SESSION);
    const technician = token ? store.technicianForSession(token, IDLE_MS, Date.now(), req.headers["x-haley-idle"] !== "1") : null;
    return technician ? { kind: "technician", id: technician.id, name: technician.name, role: technician.role } : null;
  };

  const identify = (req: FastifyRequest, route: string): Principal | null => {
    if (accessFor(req.method, route) === "intake") {
      const presented = INTAKE_KEY.exec(req.headers.authorization ?? "")?.[1];
      if (presented) {
        const key = store.useIntakeKey(presented);
        return key ? { kind: "intake", name: "intake", key } : null;
      }
      const open = !sso && !config.apiToken;
      if (!open && !(sharedToken(req) && store.getIntakeSettings().sharedToken)) return null;
      store.noteSharedIntake();
      return { kind: "intake", name: "intake", key: null };
    }
    if (!sso) return !config.apiToken || sharedToken(req) ? { kind: "shared", name: typedName(req), role: "admin" } : null;
    if (config.recovery && req.headers.authorization) return sharedToken(req) ? { kind: "recovery", name: "recovery", role: "admin" } : null;
    return signedIn(req);
  };

  app.addHook("onRequest", async (req, reply) => {
    // Decide on the route that will run: the router decodes the path, so the raw URL can be spelled differently.
    const route = req.routeOptions.url ?? "";
    if (!route.startsWith("/api/") && !req.url.startsWith("/api/")) return;
    const access = accessFor(req.method, route);
    if (access === "public") return;
    const principal = identify(req, route);
    if (!principal) return reply.status(401).send({ error: "Unauthorized" });
    req.principal = principal;
    if (!access) return; // no such route: the 404 handler answers
    if (principal.kind === "intake") return;
    if (principal.kind === "recovery" && !recoveryAllows(req.method, route)) {
      return reply.status(403).send({ error: "Recovery mode only opens the Technicians page." });
    }
    // A cookie is sent by the browser on its own, so changes must also show they came from the dashboard.
    if (principal.kind === "technician" && req.method !== "GET" && req.method !== "HEAD") {
      if (req.headers["x-haley-request"] !== "1" || req.headers.origin !== origin) {
        return reply.status(403).send({ error: "This request didn't come from the Haley dashboard. Check that HALEY_PUBLIC_URL is the address you use." });
      }
    }
    if (access !== "intake" && !hasRole(principal.role, access)) {
      return reply.status(403).send({ error: access === "admin" ? "Only an admin can do this." : "Your role can view this but not change it." });
    }
  });

  app.get("/api/me", async (req) => {
    const p = req.principal!;
    return { name: p.name, role: p.kind === "intake" ? null : p.role, kind: p.kind };
  });

  if (!sso) return;
  const microsoft = new MicrosoftSignIn(sso, `${origin}/auth/callback`, deps.fetchImpl);

  const message = (reply: FastifyReply, status: number, text: string) =>
    reply
      .status(status)
      .header("set-cookie", cookie(LOGIN, "", 0))
      .header("content-type", "text/html; charset=utf-8")
      .header("cache-control", "no-store")
      .header("referrer-policy", "no-referrer")
      .header("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'")
      .send(
        `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Sign in to Haley</title>` +
          `<body style="font:16px/1.55 system-ui,sans-serif;max-width:520px;margin:15vh auto;padding:0 16px"><h1 style="font-size:20px">You're not signed in</h1><p>${text}</p><p><a href="/">Back to sign-in</a></p></body></html>`,
      );

  app.get<{ Querystring: { to?: string } }>("/auth/login", async (req, reply) => {
    const { url, attempt } = microsoft.start();
    const sealed = seal(config.secretKey, JSON.stringify({ ...attempt, to: localPath(req.query.to), exp: Date.now() + LOGIN_MS }));
    return reply.header("set-cookie", cookie(LOGIN, encodeURIComponent(sealed), LOGIN_MS)).header("cache-control", "no-store").redirect(url);
  });

  app.get<{ Querystring: { code?: string; state?: string; error?: string } }>("/auth/callback", async (req, reply) => {
    let attempt: LoginAttempt & { to: string; exp: number };
    try {
      attempt = JSON.parse(unseal(config.secretKey, decodeURIComponent(cookies(req).get(LOGIN) ?? "")));
    } catch {
      return message(reply, 400, "This sign-in has expired. Please try again.");
    }
    const { code, state } = req.query;
    if (typeof state !== "string" || !sameText(state, attempt.state) || attempt.exp < Date.now()) {
      return message(reply, 400, "This sign-in has expired. Please try again.");
    }
    if (typeof code !== "string" || !code) return message(reply, 403, "Microsoft didn't complete the sign-in. Please try again.");
    let account: { oid: string; name: string };
    try {
      account = await microsoft.finish(code, attempt);
    } catch (err) {
      app.log.warn({ err }, "sign-in refused");
      return message(reply, 403, "Haley couldn't confirm your Microsoft account. Please try again, or ask an admin to check the sign-in settings.");
    }
    const technician = store.findTechnician({ teamsAadId: account.oid });
    if (!technician) {
      store.audit({ actor: "system", action: "signin.refused", target: account.oid, detail: { reason: "not in the technician directory", name: account.name } });
      const id = /^[0-9a-f-]{36}$/.test(account.oid) ? account.oid : "unknown";
      return message(reply, 403, `Your Microsoft account isn't linked to an active technician. Ask an admin to add this id to you on the Technicians page:<br><code>${id}</code>`);
    }
    const token = store.createSession(technician, MAX_MS);
    store.audit({ actor: technician.name, action: "signin.succeeded", target: technician.id });
    return reply
      .header("set-cookie", [cookie(SESSION, token, MAX_MS), cookie(LOGIN, "", 0)])
      .header("cache-control", "no-store")
      .redirect(localPath(attempt.to));
  });

  app.post("/auth/logout", async (req, reply) => {
    if (req.headers["x-haley-request"] !== "1" || req.headers.origin !== origin) return reply.status(403).send({ error: "Forbidden" });
    const token = cookies(req).get(SESSION);
    if (token) store.deleteSession(token);
    return reply.header("set-cookie", cookie(SESSION, "", 0)).send({ ok: true });
  });
}
