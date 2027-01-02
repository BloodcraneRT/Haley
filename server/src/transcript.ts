import type { ChatMessage } from "./ai/types.js";
import { WAITING } from "./agent/runner.js";
import type { Action } from "./types.js";

export type TranscriptStep =
  | { type: "context"; text: string }
  | { type: "text"; text: string }
  | { type: "tool_call"; toolUseId: string; tool: string; input: unknown; action: Action | null }
  | { type: "tool_result"; toolUseId: string; content: string; isError: boolean };

/** Flattens a stored conversation into display steps for the run viewer. Provider-internal reasoning is omitted. */
export function buildTranscript(messages: ChatMessage[], actions: Action[]): TranscriptStep[] {
  const byToolUse = new Map(actions.map((a) => [a.tool_use_id, a]));
  const steps: TranscriptStep[] = [];
  messages.forEach((message) => {
    for (const part of message.parts ?? []) {
      if (part.type === "text") {
        if (!part.text.trim()) continue;
        steps.push(message.role === "user" ? { type: "context", text: part.text } : { type: "text", text: part.text });
      } else if (part.type === "tool_call") {
        steps.push({ type: "tool_call", toolUseId: part.id, tool: part.name, input: part.input, action: byToolUse.get(part.id) ?? null });
      } else if (part.type === "image") {
        steps.push({ type: "context", text: `[Attached image: ${part.name}]` });
      } else if (part.content.startsWith(WAITING)) {
        // It was decided and carried out later, so what it came to is on the action.
        const action = byToolUse.get(part.toolCallId);
        if (action && ["executed", "failed", "blocked"].includes(action.status)) {
          const error = (action.result as { error?: string } | null)?.error;
          const isError = action.status !== "executed";
          steps.push({ type: "tool_result", toolUseId: part.toolCallId, content: isError ? `Error: ${error ?? "unknown"}` : JSON.stringify(action.result ?? { ok: true }), isError });
        }
      } else {
        steps.push({ type: "tool_result", toolUseId: part.toolCallId, content: part.content, isError: part.isError });
      }
    }
  });
  return steps;
}
