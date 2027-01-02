import { describe, expect, it, vi } from "vitest";
import type { Action } from "../src/api";
import { ToolCall } from "../src/pages/RunDetail";
import { renderView } from "./renderHook";

const action = (check: Action["check"]) =>
  ({ id: "act_1", tool: "ninja_run_script", description: "Run script", risk: "write", status: "executed", policy_reason: "", approvers: [], result: {}, has_secrets: false, check }) as unknown as Action;

describe("outcome of a change", () => {
  it("shows next to the step that it ran and whether it worked", async () => {
    const show = (check: Action["check"]) => renderView(() => <ToolCall tool="ninja_run_script" input={{}} action={action(check)} result={undefined} onDecided={vi.fn()} />);
    const failed = await show({ state: "failed", detail: "The script stopped with an error.", output: "Access denied", settled_at: "2026-10-01T00:00:00Z" });
    for (const t of ["Executed", "Didn't work", "The script stopped with an error.", "Output from the device"]) expect(failed.node.textContent).toContain(t);
    const pending = await show({ state: "pending", detail: "", output: "", settled_at: null });
    expect(pending.node.textContent).toContain("Checking result");
    const none = await show(null);
    expect(none.node.textContent).not.toMatch(/Checking|Fixed|Finished/);
  });
});
