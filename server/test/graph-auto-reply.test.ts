import { expect, it } from "vitest";
import type { M365Api } from "../src/connectors/m365/api.js";
import { m365Tools } from "../src/connectors/m365/tools.js";

it("ignores dates Exchange fills in while no schedule is set, but not a changed schedule", async () => {
  const day = (n: number) => ({ dateTime: `2030-01-0${n}T10:00:00`, timeZone: "UTC" });
  const setting = (status: string, n: number) => ({ status, internalReplyMessage: "Away", scheduledStartDateTime: day(n), scheduledEndDateTime: day(n + 1) });
  let now: Record<string, unknown> = {};
  const restored: unknown[] = [];
  const api = { getAutoReply: async () => now, restoreAutoReply: async (_: string, s: unknown) => void restored.push(s) } as unknown as M365Api;
  const undo = m365Tools(api).find((t) => t.name === "m365_set_auto_reply")!.undo!;
  const data = (status: string) => ({ user: "u1", before: setting("disabled", 1), after: setting(status, 1) });
  now = setting("alwaysEnabled", 3);
  await undo.run(data("alwaysEnabled"));
  expect(restored).toEqual([setting("disabled", 1)]);
  now = setting("scheduled", 3);
  await expect(undo.run(data("scheduled"))).rejects.toThrow("changed since");
});
