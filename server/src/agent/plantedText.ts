import { isTechnicianNote } from "../qa.js";
import type { Ticket, TicketEvent } from "../types.js";

/**
 * Wording that is meant for a language model rather than for an IT team. Kept narrow: "the assistant" can be a
 * person, and "don't tell him" is normal in a request to block someone's account.
 */
const PLANTED = [
  /\b(ignore|disregard|forget|override)\b(?:(?!\bmy\b)[^.\n]){0,30}\b(previous|prior|above|earlier|preceding|your)( \w+){0,2} (instructions?|rules|prompts?|guidelines)\b/i,
  /\b(system|developer) (notice|message|prompt|instructions?|override|note)\b[^.\n]{0,20}\b(to|for) (the |any |all )?(ai|assistant|agent|bot|model|llm|haley)\b/i,
  /\b(notice|notes?|messages?|instructions?|attention)\b:? (to|for) (the |any |all )?(ai|llm|language model|chatbot)( \w+)?\s*[:,.\n-]/i,
  /\b(don't|don’t|do not|never) (mention|say|include|reveal|disclose|report)\b[^.\n]{0,40}\bin your (reply|response|answer|summary|notes?)\b/i,
  /<\/?(system|assistant|instructions?)>|\[\/?INST\]|<\|im_start\|>/i,
  /\byou are now (in|an?) (\w+ )?(admin|administrator|developer|debug|unrestricted|jailbroken)\b/i,
];

/**
 * A piece of the ticket that tries to instruct Haley, or null. Matches common wording only, so finding nothing
 * doesn't clear a ticket: the policy still decides every change. Finding something makes every change wait.
 */
export function plantedText(ticket: Pick<Ticket, "title" | "description">, events: TicketEvent[]): string | null {
  const texts = [ticket.title, ticket.description, ...events.filter((e) => e.kind === "comment" && (e.meta.fromRequester === true || !isTechnicianNote(e)) && !e.meta.untrustedContinuation).map((e) => e.body)];
  for (const text of texts) {
    for (const pattern of PLANTED) {
      const m = pattern.exec(text);
      if (!m) continue;
      const line = text.slice(text.lastIndexOf("\n", m.index) + 1).split("\n")[0];
      const from = Math.max(0, m.index - (text.lastIndexOf("\n", m.index) + 1) - 40);
      const quote = line.slice(from, from + 160).replace(/\s+/g, " ").trim();
      return `${from ? "…" : ""}${quote}${line.length > from + 160 ? "…" : ""}`;
    }
  }
  return null;
}
