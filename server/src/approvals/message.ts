/** The words a call sends to someone outside the MSP, in full; null for calls that send none of Haley's words. */
export function outgoingMessage(tool: string, input: unknown): string | null {
  const i = (input ?? {}) as Record<string, unknown>;
  const words = (...keys: string[]) => keys.map((k) => i[k]).filter((v): v is string => typeof v === "string" && v.trim().length > 0).join("\n\n");
  if (tool === "reply_to_requester") return words("message");
  if (tool === "ask_approver") return words("question");
  if (tool === "psa_book_appointment" && i.emailCustomer === true) return words("summary", "location", "notes");
  return null;
}

/** A plain file name. Only endings that aren't also top-level domains, as .zip and .mov are. */
const FILE_NAME = /(?<![\p{L}\p{N}_./:@-])[\p{L}\p{N}_-]+\.(pdf|docx?|xlsx?|pptx?|csv|txt|jpe?g|png|exe|msi|log)(?![\p{L}\p{N}_/:@-]|\.[\p{L}\p{N}])/giu;

/** Links and bare web addresses, which mail apps make clickable. Email addresses and file names are fine. */
// Full-width letters and dots, and the ideographic full stop, work as a plain address in a browser. Between other letters a full stop just ends a sentence.
export const hasLink = (text: string): boolean => /:\/\/|\bwww\.|(?<![\d.])\d{1,3}(\.\d{1,3}){3}(?![\d.]*\d)|[\p{L}\p{N}-]+\.\p{L}{2,}/iu.test(text.normalize("NFKC").replace(/(?<=[a-z\d])\u3002(?=[a-z\d])/gi, ".").replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+(?![\w/:])/g, "").replace(FILE_NAME, ""));

/** Why this can't be decided from a Slack or Teams card, or null. */
export function dashboardOnly(action: { tool: string; input: unknown; risk: string }, maxRisk: "write" | "destructive"): string | null {
  // A card shows only the start of a message, and the part that matters may be further down.
  if (outgoingMessage(action.tool, action.input) !== null) return "Messages are approved in the Haley dashboard, where you can read all of it.";
  return action.risk === "destructive" && maxRisk === "write" ? "Changes this sensitive are approved in the Haley dashboard (workspace setting)." : null;
}
