import { act } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { api, ApiError, type Action } from "../src/api";
import { UndoChange } from "../src/components/UndoChange";
import { renderView } from "./renderHook";

const user = { role: "technician" };
vi.mock("../src/lib/app-context", () => ({ useApp: () => ({ toast: vi.fn(), user: "Dana", role: user.role }) }));

const show = async (undo: Partial<NonNullable<Action["undo"]>> | null, onDone = vi.fn()) => {
  const action = { id: "a1", description: "Add Alex", undo: undo && { text: "Remove Alex from VPN.", limit: "", available: true, undone_by: null, undone_at: null, ...undo } } as Action;
  return (await renderView(() => <UndoChange action={action} onDone={onDone} />)).node;
};

beforeEach(() => {
  vi.restoreAllMocks();
  user.role = "technician";
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: { configurable: true, value(this: HTMLDialogElement) { this.open = true; } },
    close: { configurable: true, value(this: HTMLDialogElement) { this.open = false; } },
  });
});

it("says what it will do, and only does it once confirmed", async () => {
  const undo = vi.spyOn(api, "undoAction").mockResolvedValue({ ok: true });
  const done = vi.fn();
  const node = await show({ limit: "Roles don't come back." }, done);
  await act(async () => node.querySelector("button")!.click());
  const dialog = document.querySelector("dialog")!;
  expect(dialog.textContent).toContain("Remove Alex from VPN. Roles don't come back.");
  expect(undo.mock.calls).toEqual([["a1", { check: true }]]);
  await act(async () => [...dialog.querySelectorAll("button")].find((b) => b.textContent === "Undo")!.click());
  expect(undo).toHaveBeenLastCalledWith("a1", { agreed: false });
  expect(done).toHaveBeenCalled();
});

it("asks whether the person who has to agree did", async () => {
  const undo = vi.spyOn(api, "undoAction").mockRejectedValueOnce(new ApiError(428, "Megan has to agree to this.")).mockResolvedValue({ ok: true });
  const done = vi.fn();
  const node = await show({}, done);
  await act(async () => node.querySelector("button")!.click());
  const press = (words: string) => act(async () => [...node.querySelectorAll("dialog button")].find((b) => b.textContent === words)!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
  expect(node.querySelector("dialog")!.textContent).toContain("Megan has to agree");
  expect(done).not.toHaveBeenCalled();
  await press("They agreed, undo");
  expect(undo).toHaveBeenLastCalledWith("a1", { agreed: true });
});

it("doesn't ask when the server says they can't", async () => {
  vi.spyOn(api, "undoAction").mockRejectedValue(new ApiError(403, "Only Lee can undo this."));
  const node = await show({});
  await act(async () => node.querySelector("button")!.click());
  expect(node.querySelector("dialog")?.open ?? false).toBe(false);
});

it("shows who undid it, and no button to viewers or for other changes", async () => {
  expect((await show({ available: false, undone_by: "Lee", undone_at: "2030-01-01T10:00:00Z" })).textContent).toContain("Undone by Lee");
  expect((await show({ available: false })).textContent).toBe("");
  expect((await show(null)).textContent).toBe("");
  user.role = "viewer";
  expect((await show({})).querySelector("button")).toBeNull();
});
