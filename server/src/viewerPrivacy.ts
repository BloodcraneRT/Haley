import { FOLLOW_UP_PREFIX } from "./agent/runner.js";
import { outgoingMessage } from "./approvals/message.js";
import type { AccessGrant, Store } from "./store.js";
import type { Action, Run, Schedule, TicketEvent } from "./types.js";

/** Shown to viewers in place of text that may hold someone's private details. */
export const HIDDEN = "Hidden: this may include someone's private details, such as their inbox rules. A technician can see it.";

const SAFE_META = ["runId", "actionId", "scheduleId", "decision", "auto"];

/**
 * What a viewer gets instead of private details. Haley's own words repeat what she read, so once she has looked
 * something private up, everything she wrote in that run and later on that ticket is hidden, not only the result.
 * That includes her words quoted under another name: an approval repeats the change it decides, and the scheduler
 * repeats the follow-up it couldn't start. Status changes stay visible, since they only ever hold a status.
 *
 * Titles and categories show in every list and report, so update_ticket keeps them as they were from then on.
 */
export class ViewerPrivacy {
  private readonly runs: Set<string>;

  constructor(private readonly store: Store) {
    this.runs = store.privateRunIds();
  }

  hides(runId: string): boolean {
    return this.runs.has(runId);
  }

  run<R extends Run>(run: R): R {
    if (!this.hides(run.id)) return run;
    // A follow-up's instruction is Haley's own; the others say only "Work this ticket" or what a technician typed.
    const followUp = run.ticket_id !== null && run.instruction.startsWith(FOLLOW_UP_PREFIX);
    return { ...run, summary: run.summary && HIDDEN, error: run.error && HIDDEN, instruction: followUp ? HIDDEN : run.instruction };
  }

  action<A extends Action>(a: A): A {
    if (!this.hides(a.run_id)) return a;
    return { ...a, input: {}, targets: null, description: outgoingMessage(a.tool, a.input) === null ? a.tool : "Message to someone at the client", rationale: "", result: null, decision_note: null, check: a.check && { ...a.check, output: "" }, undo: null };
  }

  events(ticketId: string, events: TicketEvent[]): TicketEvent[] {
    const since = this.store.privateSince(ticketId);
    if (!since) return events;
    return events.map((e) => {
      const repeatsHaley = e.author === "haley" || typeof e.meta.actionId === "string" || Boolean(e.meta.scheduleGaveUp ?? e.meta.scheduleFailed ?? e.meta.accessGrant);
      if (!repeatsHaley || e.created_at < since || e.kind === "status_change") return e;
      // The rest of an entry's meta can repeat its text, so only what the timeline needs to draw it is kept.
      const meta = Object.fromEntries(SAFE_META.filter((key) => key in e.meta).map((key) => [key, e.meta[key]]));
      return { ...e, body: HIDDEN, meta };
    });
  }

  /** Who got access to what is in the change Haley proposed, so it's hidden where that is. */
  accessGrant<G extends AccessGrant>(g: G): G {
    const since = g.ticket_id ? this.store.privateSince(g.ticket_id) : null;
    const run = this.store.getAction(g.action_id)?.run_id;
    if (!(since && g.created_at >= since) && !(run && this.hides(run))) return g;
    return { ...g, account: HIDDEN, resource: "", last_error: g.last_error && HIDDEN };
  }

  schedules<S extends Schedule>(schedules: S[]): S[] {
    return schedules.map((s) => {
      const since = s.ticket_id && s.created_by === "haley" ? this.store.privateSince(s.ticket_id) : null;
      return since && s.created_at >= since ? { ...s, instruction: HIDDEN } : s;
    });
  }
}
