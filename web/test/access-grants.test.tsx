import { act } from "react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, expect, it, vi } from "vitest";
import { api, type AccessGrant } from "../src/api";
import { AccessGrants } from "../src/components/AccessGrants";
import { renderView } from "./renderHook";

const user = { role: "technician" };
vi.mock("../src/lib/app-context", () => ({ useApp: () => ({ toast: vi.fn(), refreshStats: vi.fn(), user: "Dana", role: user.role, health: { signIn: "shared" } }) }));

const at = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
const grant = (id: string, more: Partial<AccessGrant>) => ({ id, org_id: "o1", org_name: "Fabrikam", paused: false, ticket: null, account: `${id}@fabrikam.example`, resource: "VPN", state: "active", ends_at: at(1), approved_by: null, last_error: null, more_time_from: [], ended_at: null, ended_by: null, end_reason: null, ...more }) as AccessGrant;
const show = async (grants: AccessGrant[], soonOnly = false, onChanged?: () => void) => {
  vi.spyOn(api, "accessGrants").mockResolvedValue(grants);
  return (await renderView(() => <MemoryRouter><AccessGrants soonOnly={soonOnly} onChanged={onChanged} /></MemoryRouter>)).node;
};

beforeEach(() => {
  vi.restoreAllMocks();
  user.role = "technician";
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: { configurable: true, value(this: HTMLDialogElement) { this.open = true; } },
    close: { configurable: true, value(this: HTMLDialogElement) { this.open = false; } },
  });
});

it("says what's overdue and why, and leaves far-off dates off the dashboard", async () => {
  const node = await show([grant("late", { ends_at: at(-2), last_error: "throttled" }), grant("soon", {}), grant("far", { ends_at: at(24 * 30) })], true);
  expect(node.textContent).toContain("Overdue");
  expect(node.textContent).toContain("Haley couldn't remove it: throttled");
  expect(node.textContent).toContain("soon@fabrikam.example");
  expect(node.textContent).not.toContain("far@fabrikam.example");
});

it("removes only after a confirmation", async () => {
  const remove = vi.spyOn(api, "removeAccessGrant").mockResolvedValue({ ok: true });
  const changed = vi.fn();
  const node = await show([grant("ann", {})], false, changed);
  const click = (words: string) => act(async () => [...document.querySelectorAll("button")].find((b) => b.textContent === words)!.click());
  await click("Remove now");
  expect(remove).not.toHaveBeenCalled();
  expect(node.textContent).toContain("ann@fabrikam.example loses access to VPN.");
  await click("Remove access");
  expect(remove).toHaveBeenCalledWith("ann");
  expect(changed).toHaveBeenCalled();
});

it("gives viewers no buttons, and shows nothing when there is nothing", async () => {
  user.role = "viewer";
  expect([...(await show([grant("ann", {})])).querySelectorAll("li button")]).toEqual([]);
  expect((await show([])).textContent).toBe("");
});

it("says who can give more time instead of offering what the server would refuse", async () => {
  const node = await show([grant("ann", { more_time_from: ["Riley", "Sam"] }), grant("late", { ends_at: at(-1), more_time_from: ["Riley"] })]);
  const off = [...node.querySelectorAll<HTMLButtonElement>("li button")].filter((b) => b.disabled).map((b) => b.textContent);
  expect(off).toEqual(["Keep", "Change date", "Keep"]);
  expect(node.textContent).toContain("Only Riley or Sam can give more time (client policy).");
  await act(async () => [...node.querySelectorAll("button")].find((b) => b.textContent === "Change date")!.click());
  expect(node.textContent).toContain(`${Intl.DateTimeFormat().resolvedOptions().timeZone}. Only an earlier date`);
});

it("doesn't say someone took away access that was already gone", async () => {
  const node = await show([grant("ann", { state: "ended", end_reason: "already_gone", ended_by: "Tess Tech", ended_at: at(-1) })]);
  expect(node.textContent).toContain("They didn't have it, checked by Tess Tech");
});
