import type { Store } from "../store.js";

export const sentences = (text: string) => text.replace(/[\u2018\u2019]/g, "'").split(/(?<=[.!?])\s+|\n+/);
/** A condition anywhere before the match, or a "not" in the same clause, means the text isn't saying it happened. */
const CONDITION = /\b(if|whether|until|till|once|when|after|before|unless|can be|could be|will be|would be|to be)\b/i;
const NEGATION = /\b(not|no|nothing|none|never|nobody|cannot|without)\b|n't\b/i;

/** Whether the text states something as a fact, rather than ruling it out or making it a condition. */
export function claims(text: string, pattern: RegExp): boolean {
  return sentences(text).some((sentence) =>
    [...sentence.matchAll(new RegExp(pattern.source, "gi"))].some((m) => {
      const before = sentence.slice(0, m.index);
      return !CONDITION.test(before) && !NEGATION.test(before.split(/[,;:]| but /i).at(-1)!);
    }),
  );
}

const WATCHING = /\b(i'll|i will|i'm going to) (keep (an eye|watch|monitor|check)|watch|monitor|check (back|again|in)|follow up)/;
const HANDED_OVER = /\b(flagged|passed|sent|handed|forwarded|escalated|referred|raised|reported|assigned)\b[^.!?]{0,50}?\b(to|with|for)\b(?! your\b)[^.!?]{0,25}?\b(team|technicians?|engineers?|specialists?|colleagues?)\b/;

export const promisesToWatch = (reply: string) => claims(reply, WATCHING);
export const saysHandedOver = (reply: string) => claims(reply, HANDED_OVER);

/** Starts the note below, and shows that a run already had it. */
const REMINDER = "Before you finish:";

/**
 * What a run's replies told the requester that isn't so yet: that a person has the ticket, or that Haley will check
 * back. Null when everything holds. Matches common wording only, so the note leaves room for a harmless one.
 */
export function unkeptPromise(store: Store, runId: string, ticketId: string): string | null {
  if (store.getTicket(ticketId)?.status === "escalated") return null;
  const events = store.listTicketEvents(ticketId);
  // A person already took it on, or gave it back.
  if (events.some((e) => e.kind === "escalation" && e.meta.runId === runId)) return null;
  const replies = events.filter((e) => e.kind === "reply" && e.meta.runId === runId && !e.meta.auto).map((e) => e.body);
  const owed: string[] = [];
  if (replies.some(saysHandedOver)) owed.push("You told the requester that someone on the team has this, but the ticket was never handed over, so nobody does. If a person should take it, call escalate_to_human.");
  const comesBack =
    store.listSchedules({ ticketId }).some((s) => s.enabled && s.created_by === "haley") ||
    store.listFixChecks({ ticketId }).some((c) => c.state === "pending") ||
    store.listConfirmations(ticketId).some((c) => c.state === "open");
  if (!comesBack && replies.some(promisesToWatch)) owed.push("You told the requester you'd check back, but nothing will bring you back to this ticket. Call schedule_follow_up if you meant to.");
  return owed.length ? `${REMINDER} ${owed.join(" ")} If you meant something else, change nothing. Don't send the requester another reply about this. Then write your full summary for the technicians again.` : null;
}

export const isReminder = (text: string) => text.startsWith(REMINDER);
