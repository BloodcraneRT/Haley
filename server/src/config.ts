import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SsoConfig } from "./auth/microsoft.js";

export interface HaleyConfig {
  port: number;
  host: string;
  dbPath: string;
  /** 32-byte key (hex or base64) used to encrypt integration credentials at rest. */
  secretKey: Buffer;
  /** Bearer token required on every /api request. Empty string disables auth (dev only). */
  apiToken: string;
  model: string;
  /** Opt into server-side refusal fallbacks on the Claude API. */
  fallbacks: boolean;
  effort: "low" | "medium" | "high" | "xhigh" | "max";
  maxAgentIterations: number;
  /** Runs that may work at the same time, in all and per client. The rest wait as "queued". */
  maxRuns: number;
  maxRunsPerClient: number;
  /** Ask the model once what else needs approval before a technician is asked. */
  groupApprovals: boolean;
  /** Remind Haley once when a run ends and the requester hasn't heard from her. */
  replyReminder: boolean;
  /** Waits before asking the AI provider again after a rate limit, server error or dropped connection. */
  modelRetryMs: number[];
  webDist: string | null;
  production: boolean;
  channels: ChannelConfig;
  /** Technicians sign in with the MSP's own Entra tenant. Null keeps the shared token and typed names. */
  sso: SsoConfig | null;
  /** With sso on, lets the shared token open the Technicians page, to link an admin who is locked out. */
  recovery: boolean;
  /**
   * The MSP's own multi-tenant Entra app. When set, clients connect Microsoft 365 by approving an
   * admin-consent link instead of creating an app registration in every tenant.
   */
  m365App: { clientId: string; clientSecret: string } | null;
}

/** End-user channel credentials. A channel is enabled when its secrets are set. */
export interface ChannelConfig {
  /** Public base URL of this server, used to show webhook addresses in the dashboard. */
  publicUrl: string;
  /** Shared secret for the inbound email webhook (?key= or x-haley-hook-secret header). */
  emailHookSecret: string;
  /** SMTP URL for outbound email, e.g. smtps://user:pass@smtp.example.com:465 */
  smtpUrl: string;
  smtpFrom: string;
  slackSigningSecret: string;
  teamsAppId: string;
  teamsAppPassword: string;
  /** Set for single-tenant bot registrations; empty for multi-tenant bots. */
  teamsTenantId: string;
  /** HMAC secret for the generic chat webhook (Google Chat, SMS or custom bridges). */
  chatWebhookSecret: string;
  /** HMAC secret for the phone webhook (a call-answering service posting transcripts). */
  voiceWebhookSecret: string;
}

function parseKey(raw: string | undefined, production: boolean, dbPath: string): Buffer {
  if (!raw) {
    if (production) {
      throw new Error("HALEY_SECRET_KEY is required in production (32 bytes, hex or base64).");
    }
    if (dbPath === ":memory:") return randomBytes(32);
    // Dev convenience: generate a key once and keep it beside the database.
    const keyFile = `${dbPath}.key`;
    if (!existsSync(keyFile)) {
      writeFileSync(keyFile, randomBytes(32).toString("hex"), { mode: 0o600 });
      console.warn(`[haley] HALEY_SECRET_KEY not set; generated a development key at ${keyFile}.`);
    }
    raw = readFileSync(keyFile, "utf8").trim();
  }
  const key = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, "hex") : Buffer.from(raw, "base64");
  if (key.length !== 32) throw new Error("HALEY_SECRET_KEY must decode to exactly 32 bytes.");
  return key;
}

const GUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

function loadSso(env: NodeJS.ProcessEnv): SsoConfig | null {
  const [tenantId, clientId, clientSecret] = [env.HALEY_SSO_TENANT_ID, env.HALEY_SSO_CLIENT_ID, env.HALEY_SSO_CLIENT_SECRET].map((v) => v?.trim() ?? "");
  if (!tenantId && !clientId && !clientSecret) return null;
  if (!tenantId || !clientId || !clientSecret) {
    throw new Error("Microsoft sign-in needs HALEY_SSO_TENANT_ID, HALEY_SSO_CLIENT_ID and HALEY_SSO_CLIENT_SECRET together.");
  }
  if (!GUID.test(tenantId.toLowerCase())) throw new Error("HALEY_SSO_TENANT_ID must be your tenant's id (a GUID), not a domain or \"common\".");
  const url = URL.canParse(env.HALEY_PUBLIC_URL ?? "") ? new URL(env.HALEY_PUBLIC_URL!) : null;
  if (!url || (url.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(url.hostname))) {
    throw new Error("Microsoft sign-in needs HALEY_PUBLIC_URL set to the dashboard's https address.");
  }
  return { tenantId: tenantId.toLowerCase(), clientId, clientSecret };
}

/** A limit of zero, or one that isn't a number, would stop every run without saying why. */
function atLeastOne(name: string, raw: string | undefined, fallback: number): number {
  const value = raw?.trim() ? Number(raw) : fallback;
  if (!Number.isInteger(value) || value < 1) throw new Error(`${name} must be a whole number of 1 or more.`);
  return value;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): HaleyConfig {
  const production = env.NODE_ENV === "production";
  const apiToken = env.HALEY_API_TOKEN ?? "";
  if (production && !apiToken) {
    throw new Error("HALEY_API_TOKEN is required in production.");
  }
  const effort = (env.HALEY_EFFORT ?? "high") as HaleyConfig["effort"];
  const dbPath = env.HALEY_DB_PATH ?? "haley.db";
  return {
    port: Number(env.PORT ?? 8787),
    host: env.HOST ?? "0.0.0.0",
    dbPath,
    secretKey: parseKey(env.HALEY_SECRET_KEY, production, dbPath),
    apiToken,
    model: env.HALEY_MODEL ?? "claude-opus-5",
    fallbacks: (env.HALEY_FALLBACKS ?? "on") !== "off",
    effort,
    maxAgentIterations: Number(env.HALEY_MAX_ITERATIONS ?? 30),
    maxRuns: atLeastOne("HALEY_MAX_RUNS", env.HALEY_MAX_RUNS, 10),
    maxRunsPerClient: atLeastOne("HALEY_MAX_RUNS_PER_CLIENT", env.HALEY_MAX_RUNS_PER_CLIENT, 3),
    groupApprovals: env.HALEY_GROUP_APPROVALS !== "off",
    replyReminder: true,
    modelRetryMs: [5_000, 20_000, 60_000],
    // Built dashboard; from src/ or dist/ this resolves to <repo>/web/dist.
    webDist: env.HALEY_WEB_DIST ?? join(import.meta.dirname, "../../web/dist"),
    production,
    sso: loadSso(env),
    recovery: env.HALEY_RECOVERY === "on",
    m365App:
      env.HALEY_M365_CLIENT_ID && env.HALEY_M365_CLIENT_SECRET
        ? { clientId: env.HALEY_M365_CLIENT_ID.trim(), clientSecret: env.HALEY_M365_CLIENT_SECRET.trim() }
        : null,
    channels: {
      publicUrl: (env.HALEY_PUBLIC_URL ?? `http://localhost:${env.PORT ?? 8787}`).replace(/\/$/, ""),
      emailHookSecret: env.HALEY_EMAIL_HOOK_SECRET ?? "",
      smtpUrl: env.HALEY_SMTP_URL ?? "",
      smtpFrom: env.HALEY_SMTP_FROM ?? "",
      slackSigningSecret: env.HALEY_SLACK_SIGNING_SECRET ?? "",
      teamsAppId: env.HALEY_TEAMS_APP_ID ?? "",
      teamsAppPassword: env.HALEY_TEAMS_APP_PASSWORD ?? "",
      teamsTenantId: env.HALEY_TEAMS_TENANT_ID ?? "",
      chatWebhookSecret: env.HALEY_CHAT_WEBHOOK_SECRET ?? "",
      voiceWebhookSecret: env.HALEY_VOICE_WEBHOOK_SECRET ?? "",
    },
  };
}
