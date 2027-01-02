import { applyRules } from "./agent/policy.js";
import type { AgentService } from "./agent/runner.js";
import { UndoRefused, type Connector } from "./connectors/types.js";
import type { Store } from "./store.js";
import type { Action } from "./types.js";

/** `status` is the HTTP answer: who may, whether it still makes sense, or whether the platform failed. */
export class UndoError extends Error {
  constructor(
    readonly status: 403 | 404 | 409 | 502,
    message: string,
  ) {
    super(message);
  }
}

/** Puts a simple change back for a technician. Never called for Haley, and no model is involved. */
export async function undoAction(store: Store, agent: Pick<AgentService, "departmentsOf">, connectorsFor: (orgId: string) => Connector[], action: Action, who: string): Promise<void> {
  const saved = store.getUndo(action.id);
  if (!saved || !action.undo) throw new UndoError(404, "This change can't be undone.");
  if (action.undo.undone_at) throw new UndoError(409, `${action.undo.undone_by} already undid this.`);
  if (!action.undo.available) throw new UndoError(409, "This change is too old to undo here. Use the admin center.");
  // Only the integration that made the change: another one may reach another tenant.
  const connector = connectorsFor(action.org_id).find((c) => c.integrationId === saved.integrationId);
  const tools = new Map(connector?.tools.map((t) => [t.name, t]));
  const undo = tools.get(action.tool)?.undo;
  if (!undo) throw new UndoError(409, "The integration that made this change isn't connected anymore.");

  const org = store.getOrg(action.org_id)!;
  if (org.autonomy === "read_only") throw new UndoError(409, "This client is read-only, so Haley can't change it.");
  const rules = org.settings.policyRules ?? [];
  const needsDepartment = rules.some((r) => r.enabled && r.departments.length);
  const departments = needsDepartment ? await agent.departmentsOf([saved.account], tools).catch(() => []) : [];
  const decision = applyRules({ outcome: "run", reason: "" }, rules, {
    tool: undo.tool,
    risk: tools.get(undo.tool)?.risk ?? "write",
    targets: [saved.account],
    departments: needsDepartment && !departments.length ? null : departments,
    groups: saved.groups.map((g) => g.toLowerCase()),
    requester: { email: null, assurance: "technician", authorized: false },
  });
  if (decision.outcome === "block") throw new UndoError(409, decision.reason);
  for (const named of [action.approvers, decision.approvers ?? []]) {
    if (named.length && !named.some((a) => a.toLowerCase() === who.toLowerCase())) throw new UndoError(403, `Only ${named.join(", ")} can undo this (client policy).`);
  }

  if (!store.claimUndo(action.id)) throw new UndoError(409, "Someone is undoing this right now.");
  try {
    await undo.run(saved.data);
  } catch (err) {
    store.settleUndo(action.id, null);
    const reason = err instanceof Error ? err.message : String(err);
    if (err instanceof UndoRefused) throw new UndoError(409, `Not undone: ${reason}`);
    store.audit({ orgId: org.id, actor: who, action: "action.undo_failed", target: action.id, detail: { tool: action.tool, error: reason } });
    throw new UndoError(502, `Not undone: ${reason}`);
  }
  store.settleUndo(action.id, who);
  store.audit({ orgId: org.id, actor: who, action: "action.undone", target: action.id, detail: { tool: action.tool } });
  const ticketId = store.getRun(action.run_id)?.ticket_id;
  if (ticketId) store.addTicketEvent(ticketId, "action", who, `Undid: ${action.description}`, { actionId: action.id, undone: true });
}
