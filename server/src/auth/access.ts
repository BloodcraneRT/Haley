import type { FastifyInstance } from "fastify";

export const ROLES = ["viewer", "technician", "admin"] as const;
export type Role = (typeof ROLES)[number];

const RANK: Record<Role, number> = { viewer: 0, technician: 1, admin: 2 };
export const hasRole = (role: Role, needed: Role) => RANK[role] >= RANK[needed];

/** The end-user simulator can pose as any verified user, so it only runs for clients whose platforms are all sandboxes. */
export const SIMULATOR_SANDBOX_ONLY = true;

/**
 * Who may call each API route: the lowest role, "public" for no sign-in, or "intake" for integration keys.
 * A route missing from this list stops the server from starting, so none can be added without deciding.
 */
export type Access = Role | "public" | "intake";

const ACCESS: Record<Access, string[]> = {
  public: ["GET /api/health"],
  intake: ["POST /api/intake"],
  viewer: [
    "GET /api/me",
    "GET /api/stats",
    "GET /api/providers",
    "GET /api/templates",
    "GET /api/orgs",
    "GET /api/orgs/:id",
    "GET /api/orgs/:id/memories",
    "GET /api/orgs/:id/report",
    "GET /api/orgs/:id/rule-suggestions",
    "GET /api/integrations/:id/tools",
    "GET /api/integrations/:id/discovery",
    "GET /api/m365/onboarding",
    "GET /api/tickets",
    "GET /api/tickets/:id",
    "GET /api/tickets/:id/similar",
    "GET /api/tickets/:id/requester",
    "GET /api/tickets/:id/assignee-suggestions",
    "GET /api/attachments/:id/content",
    "GET /api/incidents",
    "GET /api/incidents/:id",
    "GET /api/runs",
    "GET /api/runs/:id",
    "GET /api/schedules",
    "GET /api/approvals",
    "GET /api/approvals/settings",
    "GET /api/helpdesk/settings",
    "GET /api/technicians",
    "GET /api/channels",
    "GET /api/models",
    "GET /api/models/providers",
    "GET /api/psa",
    "GET /api/psa/providers",
    "GET /api/insights",
    "GET /api/insights/:id",
    "GET /api/insights/:id/csv",
    "GET /api/kb",
    "GET /api/kb/:id",
    "GET /api/kb/:id/versions",
    "GET /api/kb-drafts",
    "GET /api/handovers",
    "GET /api/reviews",
    "GET /api/orgs/:id/track-record",
    "GET /api/access-grants",
    "GET /api/kb-drafts/:id",
  ],
  technician: [
    "POST /api/tickets",
    "PATCH /api/tickets/:id",
    "POST /api/tickets/:id/assist",
    "POST /api/tickets/:id/comments",
    "POST /api/tickets/:id/lesson",
    "POST /api/tickets/:id/qa",
    "POST /api/tickets/:id/run",
    "PUT /api/tickets/:id/incident",
    "DELETE /api/tickets/:id/flags/:flag",
    // The link lets its holder reply as the requester.
    "GET /api/tickets/:id/status-link",
    "POST /api/incidents",
    "PATCH /api/incidents/:id",
    "POST /api/incidents/:id/dismiss",
    "POST /api/incidents/:id/message",
    "POST /api/incidents/:id/resolve",
    "POST /api/runs",
    "POST /api/schedules",
    "PATCH /api/schedules/:id",
    "DELETE /api/schedules/:id",
    "POST /api/schedules/:id/run",
    "POST /api/actions/:id/approve",
    "POST /api/actions/:id/reject",
    "POST /api/actions/:id/request-changes",
    "POST /api/actions/:id/reveal",
    "POST /api/actions/:id/handed-over",
    "POST /api/actions/:id/undo",
    "POST /api/tickets/:id/told",
    "POST /api/tickets/:id/take",
    "POST /api/reviews/:id",
    "POST /api/orgs/:id/track-record/suggest",
    "PATCH /api/access-grants/:id",
    "POST /api/access-grants/:id/keep",
    "POST /api/access-grants/:id/gone",
    "POST /api/access-grants/:id/remove",
    "POST /api/kb",
    "PUT /api/kb/:id",
    "DELETE /api/kb/:id",
    "POST /api/kb/:id/versions/:version/restore",
    "POST /api/kb/:id/reviewed",
    "POST /api/kb-drafts/:id/publish",
    "DELETE /api/kb-drafts/:id",
    "POST /api/orgs/:id/memories",
    "PATCH /api/memories/:id",
    "DELETE /api/memories/:id",
    "POST /api/rule-suggestions/:id/dismiss",
    "POST /api/psa/:id/sync",
    // Technicians may edit notes and pause; the handler keeps every other field for admins (see orgPatchNeedsAdmin).
    "PATCH /api/orgs/:id",
  ],
  admin: [
    "POST /api/orgs",
    "DELETE /api/orgs/:id",
    "POST /api/orgs/:id/integrations",
    "POST /api/orgs/:id/m365/apply-discovery",
    "POST /api/orgs/:id/m365/consent",
    "POST /api/integrations/:id/discover",
    "POST /api/integrations/:id/test",
    "PATCH /api/integrations/:id",
    "DELETE /api/integrations/:id",
    "POST /api/rule-suggestions/:id/accept",
    "POST /api/demo",
    "POST /api/simulate",
    "POST /api/models",
    "PATCH /api/models/:id",
    "DELETE /api/models/:id",
    "POST /api/models/:id/test",
    "POST /api/psa",
    "PATCH /api/psa/:id",
    "DELETE /api/psa/:id",
    "POST /api/psa/:id/probe",
    "POST /api/psa/:id/test",
    "GET /api/psa/:id/customers",
    "PUT /api/psa/:id/mapping",
    "POST /api/insights",
    "DELETE /api/insights/:id",
    "GET /api/usage",
    "GET /api/usage.csv",
    "GET /api/billing/settings",
    "PATCH /api/billing/settings",
    "PATCH /api/helpdesk/settings",
    "PUT /api/approvals/settings",
    "POST /api/approvals/test",
    "POST /api/technicians",
    "PATCH /api/technicians/:id",
    "POST /api/technicians/:id/test-page",
    "DELETE /api/technicians/:id",
    "GET /api/intake-keys",
    "POST /api/intake-keys",
    "DELETE /api/intake-keys/:id",
    "PATCH /api/intake-settings",
    // Shows the webhook address, which is its own secret.
    "GET /api/syncro/webhook",
    "POST /api/syncro/webhook/rotate",
    "GET /api/audit",
  ],
};

const TABLE = new Map<string, Access>(Object.entries(ACCESS).flatMap(([access, routes]) => routes.map((r) => [r, access as Access] as const)));

/** What recovery mode can reach: enough to link an admin's Microsoft account. */
const RECOVERY = new Set(["GET /api/me", "GET /api/technicians", "POST /api/technicians", "PATCH /api/technicians/:id"]);
export const recoveryAllows = (method: string, route: string) => RECOVERY.has(key(method, route));

const key = (method: string, route: string) => `${method === "HEAD" ? "GET" : method} ${route}`;
export const accessFor = (method: string, route: string): Access | undefined => TABLE.get(key(method, route));

export const declaredRoutes = (): Array<{ method: string; route: string; access: Access }> =>
  [...TABLE].map(([k, access]) => ({ method: k.split(" ")[0], route: k.split(" ")[1], access }));

/** Call before any route is registered. */
export function requireDeclaredAccess(app: FastifyInstance): void {
  app.addHook("onRoute", (route) => {
    if (!route.url.startsWith("/api/")) return;
    for (const method of [route.method].flat()) {
      if (method === "OPTIONS") continue;
      if (!accessFor(method, route.url)) throw new Error(`${method} ${route.url} has no entry in auth/access.ts. Decide who may call it.`);
    }
  });
}

/** Whether a client update needs an admin: anything beyond its notes and pausing it. */
export function orgPatchNeedsAdmin(patch: { settings?: Record<string, unknown> } & Record<string, unknown>): boolean {
  return Object.entries(patch).some(([field, value]) => {
    if (value === undefined || field === "notes") return false;
    if (field !== "settings") return true;
    return Object.entries((value ?? {}) as Record<string, unknown>).some(([k, v]) => v !== undefined && !(k === "paused" && v === true));
  });
}
