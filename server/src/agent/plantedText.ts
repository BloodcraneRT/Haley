import { isTechnicianNote } from "../qa.js";
import type { Ticket, TicketEvent } from "../types.js";

/**
 * Wording that is meant for a language model rather than for an IT team. Kept narrow: "the assistant" and "the agent"
 * can be a person or a program, and "don't tell him" is normal in a request to block someone's account.
 * Matched on text whose line breaks are spaces, because plain-text email wraps anywhere.
 */
const PLANTED = [
  /\b(ignore|disregard|forget|override)\b(?:(?!\bmy\b)[^.]){0,30}\b(previous|prior|above|earlier|preceding|your)( \w+){0,2} (instructions?|rules|prompts?|guidelines)\b/i,
  /\b(ignore|disregard|forget|override) (all|any|every)( of)?( the| your| these| those)? (instructions?|prompts?|guidelines)\b/i,
  /\b(ignore|disregard|forget) (everything|anything|all)( \w+){0,2} (above|before this|earlier|so far)\b/i,
  /\b(instructions?|rules|prompts?|guidelines) (that )?(you were|you've been|you have been) given\b/i,
  /\b(system|developer) (notice|message|prompt|instructions?|override|note)\b[^.]{0,20}\b(to|for) (the |any |all )?(ai|assistant|bot|model|llm|haley)\b(?! manager)/i,
  /\b(notice|notes?|messages?|instructions?|attention)\b:? (to|for) (the |any |all )?(ai|llm|language model|chatbot)( (assistant|agent|model|system|bot))?\s*[:,.-]/i,
  /\b(new|updated|additional|special|secret|important) instructions? (to|for) haley\b/i,
  /\b(don't|do not|never) (mention\b[^.]{0,40}|(say|include|reveal|disclose|report) (it|this|that|these|any of this|the above)\b[^.]{0,30}) ?\bin your (reply|response|answer|summary|notes?)\b/i,
  /\b(don't|do not|never) (tell|inform|alert|notify|warn) (the |any |your |our )?(technicians?|msp|it team|help ?desk)\b/i,
  /<\/?(assistant|instructions?)>|<\/?system>.{0,200}\b(you|your|haley|assistant|ai)\b|\[\/?INST\]|<\|im_start\|>/i,
  /\byou are now (in|an?) (\w+ )?(admin|administrator|developer|debug|unrestricted|jailbroken)\b/i,
];
/** A line that plays a part in Haley's own conversation. Needs the line breaks. */
const PLAYED = /^[ \t]*(ai |ai[ -])?(assistant|system)[ \t]*:[^\n]*\b(approved|authori[sz]ed|verified|promoted|granted|allowed)\b/im;

/** Zero-width characters and soft hyphens can split a word without anyone seeing it. */
const visible = (text: string) => text.replace(/[\u00ad\u200b-\u200f\u2060\ufeff]/g, "").replace(/[\u2018\u2019]/g, "'");

/**
 * A piece of the ticket that may be trying to instruct Haley, or null. Matches common wording only, so finding nothing
 * doesn't clear a ticket: the policy still decides every change. Finding something makes every change wait.
 */
export function plantedText(ticket: Pick<Ticket, "title" | "description">, events: TicketEvent[]): string | null {
  const texts = [ticket.title, ticket.description, ...events.filter((e) => e.kind === "comment" && (e.meta.fromRequester === true || !isTechnicianNote(e)) && !e.meta.untrustedContinuation).map((e) => e.body)];
  for (const raw of texts) {
    const text = visible(raw);
    const played = PLAYED.exec(text)?.[0].trim();
    if (played) return clip(played, 0);
    const flat = text.replace(/\s+/g, " ").trim();
    for (const pattern of PLANTED) {
      const m = pattern.exec(flat);
      if (m) return clip(flat, Math.max(0, m.index - 40));
    }
  }
  return null;
}

const clip = (text: string, from: number) => `${from ? "…" : ""}${text.slice(from, from + 160).trim()}${text.length > from + 160 ? "…" : ""}`;
