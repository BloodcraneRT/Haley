import { toolCallsOf, type ChatMessage } from "../ai/types.js";
import type { Action } from "../types.js";
import { claims } from "./promises.js";

/** More than any real step needs. Some models repeat themselves instead of stopping. */
export const MAX_CALLS_PER_TURN = 25;
/** The same call in one run. Lookups may be repeated more, to see whether something changed. */
const MAX_SAME = { read: 6, other: 5 };
/** One of Haley's own tools, such as ticket updates, in one run. Client changes have their own limits. */
const MAX_OWN_TOOL = 20;

/** How every refusal below starts, which the evaluation set counts. */
export const NOT_REPEATED = "Not repeated:";

const plain = (value: unknown): unknown =>
  typeof value === "string" ? value.trim().toLowerCase().replace(/\s+/g, " ")
  : Array.isArray(value) ? value.map(plain)
  : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, plain(v)]))
  : value;

/** What makes two calls the same. A reworded question to the same person is still the same question to them. */
const keyOf = (tool: string, input: unknown): string =>
  tool === "ask_approver" ? `${tool} ${String((input as { approver?: unknown }).approver).trim().toLowerCase()}` : `${tool} ${JSON.stringify(plain(input))}`;

/** Refuses calls that only repeat earlier ones. One per turn of the model. */
export class CallGuard {
  private readonly thisTurn: string[] = [];
  private calls = 0;

  constructor(private readonly earlier: Pick<Action, "tool" | "input" | "status">[]) {}

  /** What to tell the model instead of running the call, or null to go on. */
  refuse(tool: { name: string; risk: Action["risk"] }, input: unknown): string | null {
    if (++this.calls > MAX_CALLS_PER_TURN) return this.tooMany();
    const key = keyOf(tool.name, input);
    const sameTurn = this.thisTurn.filter((k) => k === key).length;
    this.thisTurn.push(key);
    const before = this.earlier.filter((a) => a.tool === tool.name && keyOf(a.tool, a.input) === key);
    const same = before.length + sameTurn;
    // One that failed, say because of a link in the question, may be put right.
    if (tool.name === "ask_approver" && sameTurn + before.filter((a) => a.status !== "failed").length >= 2) return `${NOT_REPEATED} you already put two questions to this person. Don't ask again: say in your summary what a technician has to confirm.`;
    if (before.some((a) => a.status === "pending_approval")) return `${NOT_REPEATED} this same call already waits for a technician.`;
    if (before.some((a) => a.status === "rejected")) return `${NOT_REPEATED} a technician turned this same call down. Don't propose it again: adjust the plan or hand the ticket to a technician.`;
    if (same >= (tool.risk === "read" ? MAX_SAME.read : MAX_SAME.other)) return `${NOT_REPEATED} you've made this same call ${same} times. Go on with what you know, or hand the ticket to a technician.`;
    if (tool.risk === "internal") {
      const own = this.earlier.filter((a) => a.tool === tool.name).length + this.thisTurn.filter((k) => k.startsWith(`${tool.name} `)).length;
      if (own > MAX_OWN_TOOL) return `${NOT_REPEATED} you've called ${tool.name} ${MAX_OWN_TOOL} times on this. Finish with your summary, or hand the ticket to a technician.`;
    }
    return null;
  }

  /** For calls that never get as far as `refuse`, such as ones with bad input. */
  count(): string | null {
    return ++this.calls > MAX_CALLS_PER_TURN ? this.tooMany() : null;
  }

  private tooMany = () => `${NOT_REPEATED} more than ${MAX_CALLS_PER_TURN} calls in one turn. Nothing after that was run. Work in smaller steps.`;
}

const UNCHANGED = /\b(untouched|unchanged|unaffected)\b|\b(haven't|have not|hasn't|has not|didn't|did not|wasn't|was not|weren't|were not|never) (been )?(change|touch|remove|take|took|taken|alter|modif)\w*\b|\b(nothing( else)?|no( other)? changes?|none of \w+) (was|were|has been|have been|has|have) (been )?(changed|touched|removed|made|taken)\b/;
const NOT_SENT = "Not sent yet:";

/**
 * A message that says something was left alone, on a ticket where Haley changed things. Only the model can tell
 * whether the two are about the same thing, so it's asked once per run and its second try goes out.
 */
export function wrongAboutChanges(message: string, changes: Pick<Action, "description">[], asked: boolean): string | null {
  if (asked || !changes.length || !claims(message, UNCHANGED)) return null;
  const made = [...new Set(changes.map((a) => a.description))].slice(0, 20);
  return `${NOT_SENT} your message says that something wasn't changed or taken. These changes were made on this ticket, even if some were put back later:\n${made.map((d) => `- ${d}`).join("\n")}\nIf your message leaves one of them out or says otherwise, correct it. If it's right, send it again as it is.`;
}

/** Whether a reply was held back and never sent again, so the requester has heard nothing of it. */
export function replyStillHeld(messages: ChatMessage[], thisTurn: { content: string }[] = []): boolean {
  if (thisTurn.some((r) => askedAboutChanges(r.content))) return true;
  const at = messages.findLastIndex((m) => m.parts.some((p) => p.type === "tool_result" && askedAboutChanges(p.content)));
  return at >= 0 && !messages.slice(at).some((m) => toolCallsOf(m.parts).some((c) => c.name === "reply_to_requester"));
}

/** What the last held reply said. */
export function heldReplyText(messages: ChatMessage[]): string {
  const held = new Set(messages.flatMap((m) => m.parts).flatMap((p) => (p.type === "tool_result" && askedAboutChanges(p.content) ? [p.toolCallId] : [])));
  const calls = messages.flatMap((m) => toolCallsOf(m.parts)).filter((c) => held.has(c.id));
  return String((calls.at(-1)?.input as { message?: unknown } | undefined)?.message ?? "");
}

export const askedAboutChanges = (toolResult: string) => toolResult.startsWith(NOT_SENT);
