import type { AgentService } from "./agent/runner.js";
import { applyRules } from "./agent/policy.js";
import { ConnectorError, type Connector, type HaleyTool } from "./connectors/types.js";
import type { AccessGrant, Store } from "./store.js";
import type { Ticket } from "./types.js";

/** The shortest and longest time access can be given for. */
export const MIN_ACCESS_MS = 15 * 60_000;
export const MAX_ACCESS_MS = 366 * 86_400_000;
const LOST = "The integration that gave this access was removed from Haley, so a technician has to take it away in the admin center.";
/** A removal within this long of the end date is on time. */
const LATE_MS = 10 * 60_000;
const RETRY_MS = 3_600_000;
/** About a day of hourly tries, then a person takes over. */
export const MAX_REMOVAL_TRIES = 24;

/** Why access can't end at this time, or null. */
export function endDateProblem(iso: string, nowMs = Date.now()): string | null {
  const wait = Date.parse(iso) - nowMs;
  if (!(wait >= MIN_ACCESS_MS)) return "The end date has to be at least 15 minutes away.";
  return wait > MAX_ACCESS_MS ? "The end date can be at most a year away." : null;
}

/** With the weekday, since "until Friday" is the usual request and a model can get the date wrong. The same words on the approval, the ticket and the list. In UTC, because technicians and clients may not share a time zone. */
export const endDateText = (iso: string) => `${new Date(iso).toLocaleString("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "UTC" })} UTC`;

/** For a tool's one-line description, since approving it approves the removal too. */
export const untilText = (until: string | undefined) => (until ? ` until ${endDateText(until)}, then remove them` : "");

/** Takes back access that was given until a date. The server does it, not the model. Runs on the scheduler tick. */
export class AccessGrants {
  constructor(
    private readonly store: Store,
    private readonly agent: Pick<AgentService, "departmentsOf">,
    private readonly connectorsFor: (orgId: string) => Connector[],
  ) {}

  /** Returns the tickets that went to a person. */
  async poll(nowMs = Date.now()): Promise<string[]> {
    const escalated: string[] = [];
    const at = new Date(nowMs).toISOString();
    for (const grant of this.store.dueAccessGrants(at)) {
      // A paused client keeps it until they're resumed; the list shows it as overdue meanwhile.
      if (this.store.getOrg(grant.org_id)?.settings.paused) continue;
      if (!this.store.getIntegration(grant.integration_id)) {
        escalated.push(this.lost(grant));
        continue;
      }
      try {
        const refused = await this.refusal(grant);
        if (refused) throw new Error(refused);
        await this.remove(grant, "haley", at);
      } catch (err) {
        const ticketId = this.failed(grant, err instanceof Error ? err.message : String(err), nowMs);
        if (ticketId) escalated.push(ticketId);
      }
    }
    return escalated;
  }

  /** Takes the access away now; with `dueAt`, only if it's still due. Throws with the reason when it can't. */
  async remove({ id }: AccessGrant, who: string, dueAt: string | null = null): Promise<void> {
    const grant = this.store.claimAccessGrant(id, dueAt);
    if (!grant) {
      // Kept, moved or removed since the list was read. That's fine for the scheduler, but a person should know.
      if (dueAt) return;
      throw new Error("It has already ended, or is being removed right now.");
    }
    try {
      await this.takeAway(grant, who, dueAt);
    } catch (err) {
      this.store.releaseAccessGrant(grant);
      throw err;
    }
  }

  private async takeAway(grant: AccessGrant, who: string, dueAt: string | null): Promise<void> {
    const timed = this.tools(grant).get(grant.tool)?.timed;
    if (!timed) throw new Error(this.store.getIntegration(grant.integration_id) ? "The integration isn't working." : LOST);
    let gone = false;
    try {
      await timed.end(grant.ids);
    } catch (err) {
      // The person or the group no longer exists, or they aren't in it: there's nothing left to take away.
      if (!(err instanceof ConnectorError && err.status === 404)) throw err;
      gone = true;
    }
    this.store.endAccessGrant(grant.id, who, gone ? "already_gone" : "removed", true);
    this.store.audit({ orgId: grant.org_id, actor: who, action: "access.removed", target: grant.id, detail: { account: grant.account, resource: grant.resource, gone } });
    const late = dueAt !== null && Date.parse(dueAt) - Date.parse(grant.ends_at) > LATE_MS;
    const planned = late ? `. That was late: it should have ended ${endDateText(grant.ends_at)}` : ": their access ended as planned";
    const text = gone ? `${grant.account} was no longer in "${grant.resource}" when their access ended.` : `Removed ${grant.account} from "${grant.resource}"${who === "haley" ? planned : ""}.`;
    if (grant.ticket_id) this.store.addTicketEvent(grant.ticket_id, "action", who, text, { accessGrant: grant.id });
  }

  /** Only those of the integration that gave it: another one may reach another tenant. */
  private tools(grant: AccessGrant): Map<string, HaleyTool> {
    const connector = this.connectorsFor(grant.org_id).find((c) => c.integrationId === grant.integration_id);
    return new Map(connector?.tools.map((t) => [t.name, t]));
  }

  /** The integration was removed, so Haley will never be able to take this back. */
  private lost(grant: AccessGrant): string {
    this.store.checkAccessGrant(grant.id, LOST);
    this.store.audit({ orgId: grant.org_id, actor: "scheduler", action: "access.removal_failed", target: grant.id, detail: { account: grant.account, resource: grant.resource, error: LOST } });
    return this.handOver(grant, `${grant.account} should no longer be in "${grant.resource}" (their access ended ${endDateText(grant.ends_at)}). ${LOST}`);
  }

  /** It was promised, so even a resolved ticket goes back to a person. One a person already has stays theirs. */
  private handOver(grant: AccessGrant, text: string): string {
    const ticket = (grant.ticket_id && this.store.getTicket(grant.ticket_id)) || this.ownTicket(grant);
    const withPerson = ticket.assignee !== "haley" && ticket.assignee !== "unassigned";
    this.store.updateTicket(ticket.id, { status: "escalated", ...(withPerson ? {} : { assignee: "unassigned" }) }, "scheduler");
    this.store.addTicketEvent(ticket.id, "escalation", "scheduler", text, { accessGrant: grant.id, error: true });
    return ticket.id;
  }

  /** Access from a task, or whose ticket was deleted, has nobody following it. */
  private ownTicket(grant: AccessGrant): Ticket {
    const ticket = this.store.createTicket({
      orgId: grant.org_id,
      title: `Remove ${grant.account} from ${grant.resource}`,
      description: "Haley gave this access until a date and couldn't take it back.",
      requesterName: "Haley",
      author: "haley",
      verification: "Opened by Haley's server",
    });
    this.store.setAccessGrantTicket(grant.id, ticket.id);
    this.store.audit({ orgId: grant.org_id, actor: "scheduler", action: "ticket.created", target: ticket.id, detail: { number: ticket.number, accessGrant: grant.id } });
    return ticket;
  }

  /** What the client's settings say about it today. Approving the grant approved the removal, so only a ban counts. */
  private async refusal(grant: AccessGrant): Promise<string | null> {
    const org = this.store.getOrg(grant.org_id)!;
    if (org.autonomy === "read_only") return "This client is read-only, so Haley can't remove it.";
    const rules = org.settings.policyRules ?? [];
    const tools = this.tools(grant);
    const timed = tools.get(grant.tool)?.timed;
    if (!timed || !rules.some((r) => r.enabled && r.effect === "deny")) return null;
    const needsDepartment = rules.some((r) => r.enabled && r.departments.length);
    const found = needsDepartment ? await this.agent.departmentsOf([grant.account], tools).catch(() => []) : [];
    const decision = applyRules({ outcome: "run", reason: "" }, rules, {
      tool: timed.endTool,
      risk: "write",
      targets: [grant.account],
      departments: needsDepartment && !found.length ? null : found,
      groups: grant.names.map((n) => n.toLowerCase()),
      requester: { email: null, assurance: "technician", authorized: false },
    });
    return decision.outcome === "block" ? decision.reason : null;
  }

  /** Records a failed try. Returns the ticket if that sent it to a person. */
  private failed(grant: AccessGrant, reason: string, nowMs: number): string | null {
    const tries = this.store.failAccessRemoval(grant.id, reason, new Date(nowMs + RETRY_MS).toISOString());
    this.store.audit({ orgId: grant.org_id, actor: "scheduler", action: "access.removal_failed", target: grant.id, detail: { account: grant.account, resource: grant.resource, error: reason } });
    const ticket = grant.ticket_id ? this.store.getTicket(grant.ticket_id) : null;
    const what = `${grant.account} should no longer be in "${grant.resource}" (their access ended ${endDateText(grant.ends_at)}), but Haley couldn't remove them: ${reason}`;
    if (ticket && tries === 1) this.store.addTicketEvent(ticket.id, "agent_note", "scheduler", `${what} She'll try again every hour.`, { accessGrant: grant.id, error: true });
    if (tries !== MAX_REMOVAL_TRIES) return null;
    return this.handOver(grant, `${what} She has tried for a day, so a technician has to do it.`);
  }
}
