import type { z } from "zod";

/** zod's own wording, which only makes sense next to the field's name. */
const GENERIC = /^(Invalid|Too (small|big)|Unrecognized|Expected|Required)/;

/** What's wrong with a request, in words the dashboard can show as they are. */
export function inputError(error: z.ZodError): string {
  const lines = error.issues.map((i) => (i.path.length && GENERIC.test(i.message) ? `${i.path.join(".")}: ${i.message}` : i.message));
  return [...new Set(lines)].join("\n");
}
