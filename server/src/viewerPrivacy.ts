import type { Store } from "./store.js";
import type { Action, Run, TicketEvent } from "./types.js";

/** Shown to viewers in place of text that may hold someone's private details. */
export const HIDDEN = "Hidden: this may include someone's private details, such as their inbox rules. A technician can see it.";

/**
 * What a viewer gets instead of private details. Haley's own words repeat what she read, so once she has looked
 * something private up, everything she wrote in that run and later on that ticket is hidden, not only the result.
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
    return this.hides(run.id) && run.summary ? { ...run, summary: HIDDEN } : run;
  }

  action<A extends Action>(a: A): A {
    if (!this.hides(a.run_id)) return a;
    return { ...a, input: {}, description: a.tool, rationale: "", result: null, decision_note: null, check: a.check && { ...a.check, output: "" } };
  }

  events(ticketId: string, events: TicketEvent[]): TicketEvent[] {
    const since = this.store.privateSince(ticketId);
    return since ? events.map((e) => (e.author === "haley" && e.created_at >= since ? { ...e, body: HIDDEN } : e)) : events;
  }
}
