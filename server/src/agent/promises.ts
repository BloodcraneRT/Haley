import { textOf, toolCallsOf, type ChatMessage } from "../ai/types.js";
import { heldByPerson, type Store } from "../store.js";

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
const PERSON = String.raw`\b(?:to|with)\b(?! your\b)[^.!?]{0,25}?\b(?:team|technicians?|engineers?|specialists?|colleagues?)\b`;
const MATTER = String.raw`\b(?:this|it|that|(?:request|ticket|issue|report|case|problem|concern|question)s?)\b`;
const HANDED_OVER = new RegExp(
  [
    String.raw`\b(?:flagged|handed|escalated|escalating|referred|raised|reported)\b[^.!?]{0,50}?${PERSON}`,
    // People are assigned to teams and files are sent to them too, so these count only for the request itself.
    String.raw`\b(?:passed|sent|forwarded|assigned)\b(?: on| over| along)? (?:(?:your|the) )?${MATTER}[^.!?]{0,20}?${PERSON}`,
    String.raw`${MATTER}(?: has| have)?(?: now)? (?:been|was|is)(?: now)? (?:(?:passed|sent|forwarded|assigned)\b[^.!?]{0,20}?)?${PERSON}`,
    String.raw`\b(?:technician|engineer|specialist) (?:has been|was|is) assigned\b`,
  ].join("|"),
);

export const promisesToWatch = (reply: string) => claims(reply, WATCHING);
export const saysHandedOver = (reply: string) => claims(reply, HANDED_OVER);

/** Starts the note below, and shows that a run already had it. */
const REMINDER = "Before you finish:";

/** For a reply that was held back (see callGuard.ts) and forgotten. */
export const HELD_REPLY_REMINDER = `${REMINDER} your reply to the requester was held back and never sent, so they've heard nothing. Correct it if it's wrong, and send it. Then write your full summary for the technicians again.`;

/**
 * What a run's replies told the requester that isn't so yet: that a person has the ticket, or that Haley will check
 * back. Null when everything holds. Matches common wording only, so the note leaves room for a harmless one.
 */
export function unkeptPromise(store: Store, runId: string, ticketId: string): string | null {
  const ticket = store.getTicket(ticketId);
  if (ticket?.status === "escalated") return null;
  const events = store.listTicketEvents(ticketId);
  // A person already took it on, or gave it back.
  if (events.some((e) => e.kind === "escalation" && e.meta.runId === runId)) return null;
  const replies = events.filter((e) => e.kind === "reply" && e.meta.runId === runId && !e.meta.auto).map((e) => e.body);
  const owed: string[] = [];
  // True enough when a person has the ticket.
  if (!heldByPerson(ticket) && replies.some(saysHandedOver)) owed.push("You told the requester that someone on the team has this, but the ticket was never handed over, so nobody does. If a person should take it, call escalate_to_human.");
  const comesBack =
    store.listSchedules({ ticketId }).some((s) => s.enabled && s.created_by === "haley") ||
    store.listFixChecks({ ticketId }).some((c) => c.state === "pending") ||
    store.listConfirmations(ticketId).some((c) => c.state === "open");
  if (!comesBack && replies.some(promisesToWatch)) owed.push("You told the requester you'd check back, but nothing will bring you back to this ticket. Call schedule_follow_up if you meant to.");
  return owed.length ? `${REMINDER} ${owed.join(" ")} If you meant something else, change nothing. Don't send the requester another reply about this. Then write your full summary for the technicians again.` : null;
}

export const isReminder = (text: string) => text.startsWith(REMINDER);

/** The run's summary. A short answer to the reminder, such as "OK.", doesn't replace the one written before it. */
export function summaryAfterReminder(messages: ChatMessage[], text: string): string {
  const at = messages.findIndex((m) => m.role === "user" && isReminder(textOf(m.parts)));
  const earlier = at > 0 ? textOf(messages[at - 1].parts).trim() : "";
  if (text.trim().length >= earlier.length) return text;
  const acted = messages.slice(at).some((m) => m.role === "assistant" && toolCallsOf(m.parts).length > 0);
  return acted && text.trim() ? `${earlier}\n\n${text}` : earlier;
}
