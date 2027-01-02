import { pickForReview } from "./reviews.js";
import { expireConfirmations } from "./confirmations.js";
import type { AccessGrants } from "./accessGrants.js";
import type { FixChecks } from "./fixChecks.js";
import type { AgentService } from "./agent/runner.js";
import type { PsaSync } from "./psa/sync.js";
import type { Pages } from "./pages.js";
import { slaFor } from "./sla.js";
import type { AlertTickets } from "./monitoring/alerts.js";
import type { Store } from "./store.js";
import type { Cadence, Schedule } from "./types.js";

/** The next occurrence strictly after `now`, skipping any runs missed while the server was down. */
export function nextOccurrence(from: string, cadence: Cadence, nowMs: number): string | null {
  if (cadence === "once") return null;
  const d = new Date(from);
  do {
    if (cadence === "daily") d.setUTCDate(d.getUTCDate() + 1);
    else if (cadence === "weekly") d.setUTCDate(d.getUTCDate() + 7);
    else d.setUTCMonth(d.getUTCMonth() + 1);
  } while (d.getTime() <= nowMs);
  return d.toISOString();
}

/** How long a one-time schedule that couldn't start waits before the next try. */
const ONCE_RETRY_MS = 3_600_000;
/** About a day of hourly tries, then a person takes over. */
export const MAX_ONCE_TRIES = 24;

export interface TickResult {
  started: Array<{ scheduleId: string; runId: string }>;
  skipped: Array<{ scheduleId: string; reason: string }>;
  escalated: string[];
  closed: string[];
}

/**
 * Proactive work: fires due schedules (recurring audits, follow-ups Haley set on tickets) and escalates
 * tickets that blew their resolution SLA so a human picks them up.
 */
export class Scheduler {
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly store: Store,
    private readonly agent: AgentService,
    private readonly psa: PsaSync | null = null,
    private readonly alerts: AlertTickets | null = null,
    /** Sends the one reminder for approvals left waiting (when the workspace turns reminders on). */
    private readonly reminders: { remind(nowMs: number): void } | null = null,
    /** Finds out whether scripts and device actions worked. */
    private readonly fixChecks: FixChecks | null = null,
    /** Takes back access that was given until a date. */
    private readonly accessGrants: AccessGrants | null = null,
    /** Wakes the person on call outside support hours. */
    private readonly pages: Pages | null = null,
  ) {}

  start(intervalMs = 30_000): void {
    this.timer = setInterval(() => void this.tick().catch(() => {}), intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async tick(nowMs = Date.now()): Promise<TickResult> {
    const result: TickResult = { started: [], skipped: [], escalated: [], closed: [] };
    if (this.running) return result;
    this.running = true;
    try {
      for (const schedule of this.store.dueSchedules(new Date(nowMs).toISOString())) this.fire(schedule, nowMs, result);
      this.sweepSla(nowMs, result);
      result.escalated.push(...expireConfirmations(this.store, nowMs));
      this.reminders?.remind(nowMs);
      this.closeUnconfirmed(nowMs, result);
      pickForReview(this.store, nowMs);
      // Attachment retention (a cheap delete; 0 keeps them forever).
      const keepDays = this.store.getHelpdeskSettings().attachmentRetentionDays;
      if (keepDays > 0) this.store.purgeAttachmentsBefore(new Date(nowMs - keepDays * 86_400_000).toISOString());
      if (this.pages) await this.pages.poll(nowMs);
      if (this.accessGrants) result.escalated.push(...(await this.accessGrants.poll(nowMs)));
      if (this.fixChecks) await this.fixChecks.poll(nowMs);
      if (this.psa) await this.psa.syncAll();
      if (this.alerts) await this.alerts.poll(nowMs);
    } finally {
      this.running = false;
    }
    return result;
  }

  /** Tickets Haley resolved that nobody replied to for the workspace's auto-close period are closed, unconfirmed. */
  private closeUnconfirmed(nowMs: number, result: TickResult) {
    const days = this.store.getBillingSettings().autoCloseResolvedDays;
    if (!days) return;
    for (const ticket of this.store.listResolvedAwaitingClose(new Date(nowMs - days * 86_400_000).toISOString())) {
      if (this.agent.activeRun(ticket.id)) continue;
      // Nobody can reply to an answer that never reached them.
      if (ticket.untold_since || this.store.listUndeliveredSecrets(ticket.id).length) continue;
      this.store.updateTicket(ticket.id, { status: "closed" }, "system");
      this.store.addTicketEvent(ticket.id, "agent_note", "system", `Closed automatically: no reply from the requester ${days} day${days === 1 ? "" : "s"} after Haley resolved it.`, {
        autoClosed: true,
      });
      result.closed.push(ticket.id);
    }
  }

  /** Starts a schedule now (from the tick or the "Run now" button). */
  runNow(scheduleId: string, nowMs = Date.now()): TickResult {
    const result: TickResult = { started: [], skipped: [], escalated: [], closed: [] };
    const schedule = this.store.getSchedule(scheduleId);
    if (schedule) this.fire(schedule, nowMs, result, false);
    return result;
  }

  private fire(schedule: Schedule, nowMs: number, result: TickResult, advance = true) {
    const org = this.store.getOrg(schedule.org_id);
    const nowIso = new Date(nowMs).toISOString();
    const reschedule = () => {
      if (!advance) return;
      const next = nextOccurrence(schedule.next_run_at ?? nowIso, schedule.cadence, nowMs);
      this.store.updateSchedule(schedule.id, { next_run_at: next, enabled: next !== null });
    };
    if (!org || org.settings.paused) {
      result.skipped.push({ scheduleId: schedule.id, reason: "Haley is paused for this client" });
      // A one-time follow-up ("remove this access Friday") stays due and runs once the client is unpaused.
      if (!org || schedule.cadence !== "once") reschedule();
      return;
    }
    try {
      let runId: string;
      if (schedule.ticket_id) {
        // A follow-up on a busy ticket waits for the next tick instead of being dropped.
        if (this.agent.activeRun(schedule.ticket_id)) {
          result.skipped.push({ scheduleId: schedule.id, reason: "ticket busy; retrying" });
          return;
        }
        runId = this.agent.startTicketRun(schedule.ticket_id, `schedule:${schedule.created_by}`, schedule.mode, schedule.instruction).id;
      } else {
        const previous = schedule.last_run_id ? this.store.getRun(schedule.last_run_id) : null;
        if (previous && ["queued", "running", "awaiting_approval"].includes(previous.status)) {
          result.skipped.push({ scheduleId: schedule.id, reason: "previous task run busy; retrying" });
          return;
        }
        runId = this.agent.startTaskRun(schedule.org_id, schedule.title, schedule.instruction, `schedule:${schedule.created_by}`, schedule.mode, schedule.template_id).id;
      }
      this.store.updateSchedule(schedule.id, { last_run_at: nowIso, last_run_id: runId });
      this.store.audit({ orgId: schedule.org_id, actor: "scheduler", action: "schedule.fired", target: schedule.id, detail: { runId, title: schedule.title } });
      result.started.push({ scheduleId: schedule.id, runId });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      result.skipped.push({ scheduleId: schedule.id, reason });
      if (advance && schedule.cadence === "once") {
        this.retryOnce(schedule, nowMs, reason);
        return;
      }
    }
    reschedule();
  }

  /** A one-time follow-up that couldn't start is tried again later, and its ticket says so once. After a day it goes to a person. */
  private retryOnce(schedule: Schedule, nowMs: number, reason: string) {
    this.store.updateSchedule(schedule.id, { next_run_at: new Date(nowMs + ONCE_RETRY_MS).toISOString() });
    this.store.audit({ orgId: schedule.org_id, actor: "scheduler", action: "schedule.start_failed", target: schedule.id, detail: { title: schedule.title, error: reason } });
    const tries = this.store.failedStarts(schedule.id);
    const ticket = schedule.ticket_id ? this.store.getTicket(schedule.ticket_id) : null;
    if (tries >= MAX_ONCE_TRIES) {
      this.store.updateSchedule(schedule.id, { next_run_at: null, enabled: false });
      this.store.audit({ orgId: schedule.org_id, actor: "scheduler", action: "schedule.gave_up", target: schedule.id, detail: { title: schedule.title, tries, error: reason } });
      if (!ticket) return;
      // The work was promised, so even a resolved ticket goes back to a person. One a person already has stays theirs.
      this.store.escalateTicket(ticket.id, "scheduler");
      this.store.addTicketEvent(ticket.id, "escalation", "scheduler", `The scheduled follow-up "${schedule.title}" couldn't start after ${tries} tries, so Haley stopped trying. It still needs doing: ${schedule.instruction} Last error: ${reason}`, { scheduleGaveUp: schedule.id, error: true });
      return;
    }
    if (!schedule.ticket_id || !ticket) return;
    const noted = this.store.listTicketEvents(schedule.ticket_id).some((e) => e.meta.scheduleFailed === schedule.id);
    if (noted) return;
    this.store.addTicketEvent(
      schedule.ticket_id,
      "agent_note",
      "scheduler",
      `The scheduled follow-up "${schedule.title}" couldn't start: ${reason} Haley will try every hour for a day. Check it if it's time-sensitive.`,
      { scheduleFailed: schedule.id, error: true },
    );
  }

  private sweepSla(nowMs: number, result: TickResult) {
    const orgs = new Map(this.store.listOrgs().map((o) => [o.id, o]));
    for (const ticket of this.store.openTicketsForSla()) {
      if (ticket.sla_escalated || ticket.status === "escalated" || ticket.assignee !== "haley") continue;
      const org = orgs.get(ticket.org_id);
      if (!org) continue;
      const sla = slaFor(ticket, org.settings.sla, nowMs);
      if (sla.resolution !== "breached") continue;
      const active = this.agent.activeRun(ticket.id);
      // A run waiting on approval still counts as stuck; one that's actively working gets to finish.
      if (active && active.status !== "awaiting_approval") continue;
      this.store.markSlaEscalated(ticket.id);
      this.store.updateTicket(ticket.id, { status: "escalated", assignee: "unassigned" }, "scheduler");
      this.store.addTicketEvent(
        ticket.id,
        "escalation",
        "scheduler",
        `Resolution SLA for ${ticket.priority} priority (${org.settings.sla[ticket.priority].resolutionMinutes} min) passed at ${sla.resolutionDue}. Escalated to a technician.`,
        { sla: true },
      );
      this.store.audit({ orgId: org.id, actor: "scheduler", action: "ticket.sla_escalated", target: ticket.id, detail: { number: ticket.number } });
      result.escalated.push(ticket.id);
    }
  }
}
