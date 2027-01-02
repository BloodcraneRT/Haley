import { textOf, toolCallsOf, type ChatMessage } from "../ai/types.js";
import { heldByPerson, type Store } from "../store.js";
import { readsLikeAway } from "../channels/email.js";
import { effectiveAssurance, type Ticket, type TicketEvent } from "../types.js";

export const sentences = (text: string) => text.replace(/[\u2018\u2019]/g, "'").split(/(?<=[.!?])\s+|\n+/);
/** A condition anywhere before the match, or a "not" in the same clause, means the text isn't saying it happened. */
const CONDITION = /\b(if|whether|until|till|once|when|after|before|unless|can be|could be|will be|would be|to be)\b/i;
const NEGATION = /\b(not|no|nothing|none|never|nobody|cannot|without)\b|n't\b/i;

/** Whether the text states something as a fact, rather than ruling it out or making it a condition. */
export function claims(text: string, pattern: RegExp): boolean {
  return sentences(text).some((sentence) =>
    [...sentence.matchAll(new RegExp(pattern.source, [...new Set(`${pattern.flags}gi`)].join("")))].some((m) => {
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
  const asked = store.listTicketEvents(ticketId).findLast((e) => e.kind === "reply" && e.meta.runId === runId && !e.meta.auto);
  if (ticket?.status === "in_progress" && asked && (asked.meta.delivery as { delivered?: boolean } | undefined)?.delivered && /\?\W*$/.test(asked.body) && !store.listConfirmations(ticketId).some((c) => c.state === "open")) {
    owed.push("You asked the requester a question, but the ticket isn't waiting for them. If you can't go on without their answer, set its status to waiting_on_customer.");
  }
  // True enough when a person has the ticket.
  if (!heldByPerson(ticket) && replies.some(saysHandedOver)) owed.push("You told the requester that someone on the team has this, but the ticket was never handed over, so nobody does. If a person should take it, call escalate_to_human.");
  const comesBack =
    store.listSchedules({ ticketId }).some((s) => s.enabled && s.created_by === "haley") ||
    store.listFixChecks({ ticketId }).some((c) => c.state === "pending") ||
    store.listConfirmations(ticketId).some((c) => c.state === "open");
  if (!comesBack && replies.some(promisesToWatch)) owed.push("You told the requester you'd check back, but nothing will bring you back to this ticket. Call schedule_follow_up if you meant to.");
  return owed.length ? `${REMINDER} ${owed.join(" ")} If you meant something else, change nothing. Don't send the requester another reply about this. Then write your full summary for the technicians again.` : null;
}

/**
 * For a run that ends with nothing said to someone who is waiting for an answer: since they last wrote, neither
 * Haley nor a technician has replied. Automatic messages don't count. Null when nobody is waiting, and for a ticket
 * opened in the dashboard when no email is set up, since a reply couldn't reach them.
 */
export function replyOwed(store: Store, runId: string, ticketId: string, reaches: (ticket: Ticket) => boolean): string | null {
  const ticket = store.getTicket(ticketId);
  if (!ticket || !ticket.requester_email || ticket.channel === "monitoring" || heldByPerson(ticket)) return null;
  if (ticket.channel === "portal" && !reaches(ticket)) return null;
  // Someone nobody has verified, on a ticket a person now looks at: what they're told is that person's call.
  if (ticket.status === "escalated" && effectiveAssurance(ticket) === "none") return null;
  const events = store.listTicketEvents(ticketId);
  const autoReply = events.some((e) => e.kind === "reply" && e.meta.auto === true);
  const wrote = events.findLastIndex((e) => e.kind === "comment" && e.meta.fromRequester === true && !e.meta.untrustedContinuation && !e.meta.automatic && !readsLikeAway(e.body));
  if (events.slice(wrote + 1).some(answered)) return null;
  const refused = store.listActions({ runId }).some((a) => a.tool === "reply_to_requester" && ["rejected", "changes_requested"].includes(a.status));
  return `${REMINDER} the requester hasn't had an answer from you, and they don't see your summary. ${autoReply ? "The automatic message they got isn't one. " : ""}${
    refused ? "A technician turned your reply down, so don't send it again: leave out what they objected to, and if that's all there was, say kindly that you can't share or do this." : "Tell them in a short reply where their request stands, and set the ticket's status to match."
  } Don't tell them about anything private or internal. If there's really nothing to tell them, change nothing. Then write your full summary for the technicians again.`;
}

/** A technician may also have answered in the PSA, or the requester just confirmed that it's fixed. */
const answered = (e: TicketEvent) => (e.kind === "reply" && !e.meta.auto) || (e.kind === "comment" && e.meta.fromTechnician === true && e.meta.internal === false) || e.meta.resolutionConfirmed === true;

/**
 * Whether a summary says that Haley told the requester something. Common wording only. Someone else may have done the
 * telling ("Megan told him to wait", "told by a caller"), so a verb counts only after "I", "and" or nothing at all.
 */
export function saysReplied(text: string, requesterName: string): boolean {
  const names = [requesterName.trim(), requesterName.trim().split(/\s+/)[0]].filter(Boolean).map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const named = `(?<![\\p{L}\\p{N}])(?:(?:the )?(?:requester|user|customer)${names.map((n) => `|${n}`).join("")})(?![\\p{L}\\p{N}])`;
  // "Her" is also in "her manager".
  const who = `(?:${named}(?!'s)|(?:them|him)(?!\\p{L})|her(?=\\s*(?:[.,;:!)]|$)| (?:that|the|how|it|about|what|when|to|with|he|she|his)\\b))`;
  const did = "(?:^[^\\p{L}\\p{N}]*|[;:(\u2013\u2014][^\\p{L}\\p{N}]*|\\b(?:and|then|haley|i|i've|i have) )(?:already |also |now )?";
  const answer = "(?:reply|response|answer|message|email|update)";
  const pattern = [
    `${did}(?:replied|responded|written|wrote)(?: back)? to (?:${who}|${named})`,
    `${did}(?:told|informed|notified|answered|messaged|emailed) ${who}`,
    // "Let them know" is also an instruction.
    `\\b(?:(?:i|i've|i have)(?: already| also)?|already) let ${who} know`,
    `${did}sent (?:${who} (?:an?|the|my) ${answer}|(?:an?|the|my) ${answer} to (?:${who}|${named}))`,
    `${named} (?:was|has been|is) (?:already |also |now )?(?:told|informed|notified|answered)\\b(?! by\\b)`,
    `^[^\\p{L}\\p{N}]*${named} (?:informed|notified)(?=\\s*(?:[.,;!]|$)| (?:of|that)\\b)`,
    `\\b(?:a|the|my) (?:reply|response|answer) (?:was|has been) (?:already )?sent\\b(?! (?:by|from)\\b| to (?!${who}))`,
    `\\bi(?:'ve| have)? (?:already )?(?:replied|responded)\\b(?! to\\b)`,
  ].join("|");
  // "After the reset, I told them" says it happened.
  return claims(text.replace(/\b(?:after|before|when|once) [^,.;\n]*, (?=i\b)/gi, ""), new RegExp(pattern, "iu"));
}

/** Whether a summary says the requester was told something on a ticket where nobody ever answered them. */
export function claimsUnsentReply(store: Store, ticketId: string, text: string): boolean {
  const ticket = store.getTicket(ticketId);
  return ticket !== null && ticket.channel !== "monitoring" && saysReplied(text, ticket.requester_name) && !store.listTicketEvents(ticketId).some(answered);
}

const CORRECTION = "Check your summary:";
export const isCorrection = (text: string) => text.startsWith(CORRECTION);

/** After a reminder that was answered with "I already replied". */
export const unsentReplyNote = (owed: string) =>
  `${CORRECTION} it says the requester was told, but no reply was ever sent on this ticket. Writing it in a summary or note doesn't send it. ${
    owed.includes("turned your reply down") ? "A technician turned your reply down, so don't send it again, and don't say it was sent." : "Call reply_to_requester now. If there's nothing to tell them, don't say that you did."
  } Then write your full summary for the technicians again.`;

const SECRET = String.raw`\b(?:password|passcode|access pass|sign-in details|credentials?)\b(?! (?:reset|change|policy)\b)`;
const GIVEN = "(?:emailed|sent|delivered|given|shared|provided|passed on)";
const SECRET_GIVEN = new RegExp(
  [
    String.raw`${SECRET}[^.;\n]{0,60}?\b(?:was|were|has been|have been) (?:\w+ly |already |also )*${GIVEN}\b`,
    String.raw`\b(?:emailed|sent|delivered|gave|shared|provided) (?:\S+ ){0,2}?(?:the|a|his|her|their) (?:new |temporary )*${SECRET}`,
  ].join("|"),
);
/** Whether a summary says that someone got a password or pass. */
export const saysSecretGiven = (text: string) => claims(text, SECRET_GIVEN);

/** For the technicians, under a summary that says credentials were passed on while nobody has them yet. */
export function heldSecretNote(store: Store, ticketId: string, summary: string): string | null {
  const unseen = store.listUndeliveredSecrets(ticketId);
  if (!unseen.length || !saysSecretGiven(summary)) return null;
  const events = store.listTicketEvents(ticketId);
  // The link exists before its email goes out, so the email has to have gone too.
  const linked = (id: string) => store.hasOpenSecretLink(id) && events.some((e) => e.meta.actionId === id && (e.meta.delivery as { delivered?: boolean } | undefined)?.delivered === true);
  const names = (list: typeof unseen) => `"${list.map((a) => a.description).join('", "')}"`;
  const [sent, held] = [unseen.filter((a) => linked(a.id)), unseen.filter((a) => !linked(a.id))];
  return [
    held.length ? `**Haley's server:** the credentials from ${names(held)} haven't reached their owner yet, so a technician still has to pass them on.` : "",
    sent.length ? `**Haley's server:** a one-time link with the credentials from ${names(sent)} was sent, and hadn't been opened when this was written. A technician only has to pass them on if it expires unopened.` : "",
  ].filter(Boolean).join("\n\n");
}

/** A reply written while changes wait for a technician, before anyone knows what happens to them. */
export const REPLY_TOO_EARLY = "Not sent: the requester hasn't seen this, because the changes you proposed haven't been decided yet. Send a reply once you have their results.";
export const REPLY_STILL_UNSENT = "The reply you wrote before this decision was never sent, so the requester hasn't seen it. Send one now that fits these results.";

/** For the technicians, under a summary that still says so. */
export const NO_REPLY_SENT = "**Haley's server:** no reply to the requester is on record since they last wrote, apart from any automatic message.";

export const isReminder = (text: string) => text.startsWith(REMINDER);

/** The run's summary. A short answer to the reminder, such as "OK.", doesn't replace the one written before it. */
export function summaryAfterReminder(messages: ChatMessage[], text: string): string {
  const at = messages.findIndex((m) => m.role === "user" && isReminder(textOf(m.parts)));
  const earlier = at > 0 ? textOf(messages[at - 1].parts).trim() : "";
  if (text.trim().length >= earlier.length) return text;
  const acted = messages.slice(at).some((m) => m.role === "assistant" && toolCallsOf(m.parts).length > 0);
  return acted && text.trim() ? `${earlier}\n\n${text}` : earlier;
}
