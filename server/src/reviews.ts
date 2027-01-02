import { createHash } from "node:crypto";
import type { Store } from "./store.js";
import type { Ticket } from "./types.js";

/** Whether a ticket is in the sample: decided by its id and when it was resolved, never by what's in it. */
export function sampled(ticket: Pick<Ticket, "id" | "resolved_at">, percent: number): boolean {
  const n = createHash("sha256").update(`${ticket.id}:${ticket.resolved_at}`).digest().readUInt32BE(0);
  return n / 2 ** 32 < percent / 100;
}

/** Puts a share of the tickets Haley resolved alone on the list for a technician to check. Runs on the scheduler tick. */
export function pickForReview(store: Store, nowMs = Date.now()): void {
  const percent = store.getHelpdeskSettings().reviewPercent;
  const cursor = store.getReviewCursor();
  if (!percent) {
    // Turning it back on starts from then, not with everything resolved meanwhile.
    if (cursor) store.setReviewCursor(null);
    return;
  }
  const now = new Date(nowMs).toISOString();
  if (!cursor) return store.setReviewCursor(now);
  if (now <= cursor) return;
  const activity = new Map<string, ReturnType<Store["ticketActivityForReport"]>>();
  for (const ticket of store.ticketsResolvedBetween(cursor, now)) {
    if (!sampled(ticket, percent)) continue;
    if (!activity.has(ticket.org_id)) activity.set(ticket.org_id, store.ticketActivityForReport(ticket.org_id));
    const a = activity.get(ticket.org_id)!.get(ticket.id);
    if (a?.resolvedByHaley && !a.escalated && !a.technicianTouched) store.addTicketReview(ticket);
  }
  store.setReviewCursor(now);
}
