import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { ROLES } from "../auth/access.js";
import type { SendPage } from "../pages.js";
import type { Store } from "../store.js";
import { SYSTEM_ACTORS, WEEKDAYS } from "../types.js";
import { isTime, isTimeZone, isWorking, nextOn } from "../workingHours.js";
import { inputError } from "../inputError.js";

class TechnicianRouteError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

// A person using one of these would be mistaken for Haley's own work, or for nobody.
const RESERVED = [...SYSTEM_ACTORS, "unassigned"];
const name = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .refine((n) => !RESERVED.includes(n.toLowerCase()) && !/^schedule:/i.test(n), "Haley uses that name herself. Choose another.");
const email = z.string().trim().toLowerCase().email().max(254);
const slackUserId = z.string().trim().regex(/^[UW][A-Z0-9]{2,20}$/, "Slack user ids look like U0123ABCD");
const teamsAadId = z.string().trim().uuid("Teams ids are Entra object ids (a GUID)");

const range = z.tuple([z.string().refine(isTime, "Times are HH:MM"), z.string().refine(isTime, "Times are HH:MM")]).refine(([a, b]) => a !== b, "A range can't start and end at the same time");
export const supportHours = z.object({
  tz: z.string().trim().refine(isTimeZone, "Unknown time zone"),
  days: z.object(Object.fromEntries(WEEKDAYS.map((d) => [d, z.array(range).max(4).optional()])) as Record<(typeof WEEKDAYS)[number], z.ZodOptional<z.ZodArray<typeof range>>>),
});
const workingHours = supportHours.extend({ awayUntil: z.iso.date().nullable().default(null) });
// PSA member/resource ids per connection; an empty value removes one.
const psaRefs = z.record(z.string().min(1).max(64), z.string().trim().max(64));

const SUGGESTION_DAYS = 90;
const isUnique = (err: unknown) => err instanceof Error && /UNIQUE constraint failed: technicians\.(\w+)/.exec(err.message)?.[1];

/**
 * The MSP's technicians: who they are, and their Slack and Teams identities so they can decide approvals
 * from chat. Names are the dashboard sign-in names, so renaming one also updates client policy rules that
 * name them as an approver.
 */
export function registerTechnicianRoutes(app: FastifyInstance, store: Store, actor: (req: FastifyRequest) => string, sendPage: SendPage): void {
  const tested = new Map<string, number>();
  const parse = <S extends z.ZodType>(schema: S, value: unknown): z.infer<S> => {
    const parsed = schema.safeParse(value ?? {});
    if (!parsed.success) throw new TechnicianRouteError(400, inputError(parsed.error));
    return parsed.data;
  };
  const conflict = (err: unknown): never => {
    const column = isUnique(err);
    if (column) {
      const what = column === "name" ? "name" : column === "email" ? "email" : column === "slack_user_id" ? "Slack account" : "Microsoft account";
      throw new TechnicianRouteError(409, `Another technician already has that ${what}.`);
    }
    throw err;
  };

  /** Someone must always be able to sign in and manage the others. */
  const keepAnAdmin = (id: string) => {
    const admins = store.linkedAdmins();
    if (admins.length === 1 && admins[0].id === id) {
      throw new TechnicianRouteError(409, `${admins[0].name} is the only admin who can sign in. Make someone else an admin and link their Microsoft account first.`);
    }
  };

  /** Names seen as dashboard actors or as rule approvers that aren't in the directory yet. */
  const suggestions = (): string[] => {
    const known = new Set(store.listTechnicians().map((t) => t.name.toLowerCase()));
    const to = new Date();
    const from = new Date(to.getTime() - SUGGESTION_DAYS * 86_400_000);
    const names = new Map<string, string>();
    const add = (n: string) => {
      const key = n.trim().toLowerCase();
      if (key && !known.has(key) && !names.has(key)) names.set(key, n.trim());
    };
    store.activeTechnicians(from.toISOString(), to.toISOString()).forEach(add);
    for (const org of store.listOrgs()) for (const rule of org.settings.policyRules) rule.approvers.forEach(add);
    return [...names.values()].sort((a, b) => a.localeCompare(b));
  };

  app.get("/api/technicians", async () => {
    const now = Date.now();
    const technicians = store.listTechnicians().map((t) => {
      const working = isWorking(t.working_hours, now);
      return { ...t, working, nextOn: working ? null : nextOn(t.working_hours, now) };
    });
    return { technicians, suggestions: suggestions() };
  });

  app.post("/api/technicians", async (req) => {
    const input = parse(z.object({ name, email: email.optional(), role: z.enum(ROLES).optional(), teamsAadId: teamsAadId.optional() }), req.body);
    const existing = store.listTechnicians().find((t) => t.name.toLowerCase() === input.name.toLowerCase());
    if (existing && !existing.active) {
      throw new TechnicianRouteError(409, `${existing.name} is in the directory but inactive. Reactivate them instead.`);
    }
    let created;
    try {
      created = store.createTechnician(input);
    } catch (err) {
      conflict(err);
    }
    store.audit({ orgId: null, actor: actor(req), action: "technician.created", target: created!.id, detail: { name: created!.name, role: created!.role } });
    return created!;
  });

  app.patch<{ Params: { id: string } }>("/api/technicians/:id", async (req) => {
    const current = store.getTechnician(req.params.id);
    if (!current) throw new TechnicianRouteError(404, "Technician not found");
    const patch = parse(
      z.object({
        name: name.optional(),
        email: email.nullable().optional(),
        slackUserId: slackUserId.nullable().optional(),
        teamsAadId: teamsAadId.nullable().optional(),
        active: z.boolean().optional(),
        role: z.enum(ROLES).optional(),
        workingHours: workingHours.nullable().optional(),
        pagerEmail: email.nullable().optional(),
        psaRefs: psaRefs.optional(),
      }),
      req.body,
    );
    if (patch.psaRefs) {
      for (const id of Object.keys(patch.psaRefs)) if (!store.getPsaConnection(id)) throw new TechnicianRouteError(400, `Unknown PSA connection ${id}`);
      patch.psaRefs = Object.fromEntries(Object.entries({ ...current.psa_refs, ...patch.psaRefs }).filter(([, v]) => v !== ""));
      for (const [connectionId, ref] of Object.entries(patch.psaRefs)) {
        const other = store.listTechnicians().find((t) => t.id !== current.id && t.psa_refs[connectionId] === ref);
        if (other) throw new TechnicianRouteError(409, `${other.name} already has that PSA id.`);
      }
    }
    if (patch.active === false || (patch.role && patch.role !== "admin") || patch.teamsAadId === null) keepAnAdmin(current.id);
    // A mistyped id would lock out the last admin too. Setup and recovery may change it: that's how a wrong one is put right.
    const relinked = patch.teamsAadId && current.teams_aad_id && patch.teamsAadId.toLowerCase() !== current.teams_aad_id;
    if (relinked && req.principal?.kind === "technician") keepAnAdmin(current.id);
    let updated;
    try {
      updated = store.updateTechnician(current.id, patch)!;
    } catch (err) {
      conflict(err);
    }
    const who = actor(req);
    const renamed = patch.name !== undefined && patch.name !== current.name;
    const rulesUpdated = renamed ? renameApprover(store, current.name, updated!.name) : 0;
    if (renamed) store.renamePendingApprover(current.name, updated!.name);
    store.audit({
      orgId: null,
      actor: who,
      action: patch.active === false && current.active ? "technician.deactivated" : patch.active && !current.active ? "technician.reactivated" : "technician.updated",
      target: current.id,
      detail: { fields: Object.keys(patch), ...(renamed ? { from: current.name, to: updated!.name, rulesUpdated } : {}), ...(updated!.role !== current.role ? { fromRole: current.role, toRole: updated!.role } : {}) },
    });
    return updated!;
  });

  /** Lets an admin hear whether a message outside support hours makes a sound. */
  app.post<{ Params: { id: string } }>("/api/technicians/:id/test-page", async (req) => {
    const technician = store.getTechnician(req.params.id);
    if (!technician?.active) throw new TechnicianRouteError(404, "Technician not found");
    if (Date.now() - (tested.get(technician.id) ?? 0) < 60_000) throw new TechnicianRouteError(429, "A test was just sent. Try again in a minute.");
    tested.set(technician.id, Date.now());
    const ways = await sendPage(technician, "Haley: test", "This is a test from Haley. If this made a sound, she can reach you outside support hours.");
    store.audit({ orgId: null, actor: actor(req), action: "technician.test_page", target: technician.id, detail: { ways } });
    // Nothing was sent, so they can try again as soon as it's fixed.
    if (!ways.length) tested.delete(technician.id);
    if (!ways.length) throw new TechnicianRouteError(409, `Nothing could reach ${technician.name}. Add an email or pager address, or link their Slack or Teams account.`);
    return { ways };
  });

  /** Technicians are deactivated, never deleted, so audit entries and past approvals keep their names. */
  app.delete<{ Params: { id: string } }>("/api/technicians/:id", async (req) => {
    const current = store.getTechnician(req.params.id);
    if (!current) throw new TechnicianRouteError(404, "Technician not found");
    keepAnAdmin(current.id);
    const updated = store.updateTechnician(current.id, { active: false })!;
    if (current.active) store.audit({ orgId: null, actor: actor(req), action: "technician.deactivated", target: current.id, detail: { name: current.name } });
    return updated;
  });
}

/** Rewrites an approver name in every client's policy rules. Returns how many rules changed. */
function renameApprover(store: Store, from: string, to: string): number {
  let changed = 0;
  for (const org of store.listOrgs()) {
    let touched = false;
    const policyRules = org.settings.policyRules.map((rule) => {
      if (!rule.approvers.some((a) => a.toLowerCase() === from.toLowerCase())) return rule;
      touched = true;
      changed++;
      return { ...rule, approvers: rule.approvers.map((a) => (a.toLowerCase() === from.toLowerCase() ? to : a)) };
    });
    if (touched) store.updateOrg(org.id, { settings: { policyRules } });
  }
  return changed;
}
