import { act } from "react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { api, ApiError, session, type Health, type IntakeKeys } from "../src/api";
import { IntakeKeysCard } from "../src/components/IntakeKeys";
import { AppProvider } from "../src/lib/app-context";
import { renderView } from "./renderHook";

const health = (over: Partial<Health> = {}) => ({ ok: true, authRequired: true, signIn: "microsoft", recovery: false, ...over }) as Health;

beforeEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  session.setRecoveryToken("");
  // Pages behind the sign-in load data these tests don't look at.
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 503, headers: { "content-type": "application/json" } })));
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: { configurable: true, value(this: HTMLDialogElement) { this.open = true; } },
    close: { configurable: true, value(this: HTMLDialogElement) { this.open = false; } },
  });
});

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
const button = (node: Element, text: string) => [...node.querySelectorAll("button")].find((b) => b.textContent?.includes(text))!;
async function type(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const submit = (form: Element) => act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });

describe("signing in", () => {
  it("offers Microsoft, forgets a stored shared token, and asks for no name or token", async () => {
    session.setToken("old-shared-token");
    vi.spyOn(api, "health").mockResolvedValue(health());
    vi.spyOn(api, "me").mockRejectedValue(new ApiError(401, "Unauthorized"));
    const { node } = await renderView(() => <App />);
    await settle();
    expect(node.querySelector("a.btn")!.getAttribute("href")).toMatch(/^\/auth\/login\?to=/);
    expect(node.querySelector("input")).toBeNull();
    expect(session.token).toBe("");
    expect(JSON.stringify({ ...localStorage })).not.toContain("old-shared-token");
  });

  it("recovery opens only the technicians page and never stores the token", async () => {
    vi.spyOn(api, "health").mockResolvedValue(health({ recovery: true }));
    vi.spyOn(api, "me").mockRejectedValueOnce(new ApiError(401, "Unauthorized")).mockResolvedValue({ name: "Recovery", role: "admin", kind: "recovery" });
    vi.spyOn(api, "technicians").mockResolvedValue({ technicians: [], suggestions: [] });
    const { node } = await renderView(() => <App />);
    await settle();
    await type(node.querySelector<HTMLInputElement>("#signin-recovery")!, "recovery-token");
    await submit(node.querySelector("form")!);
    await vi.waitFor(async () => { await settle(); expect(node.textContent).toContain("Recovery mode."); expect(button(node, "Add technician")).toBeTruthy(); });
    expect(node.querySelector("nav")).toBeNull();
    expect(JSON.stringify({ ...localStorage })).not.toContain("recovery-token");
  });

  it.each([["technician", false], ["admin", true]] as const)("shows a %s the pages they can use", async (role, seesAudit) => {
    vi.spyOn(api, "health").mockResolvedValue(health());
    vi.spyOn(api, "me").mockResolvedValue({ name: "Dana Reyes", role, kind: "technician" });
    const { node } = await renderView(() => <App />);
    await settle();
    expect(node.textContent).toContain("Dana Reyes");
    for (const path of ["/audit", "/usage", "/simulate"]) expect(Boolean(node.querySelector(`nav a[href="${path}"]`)), path).toBe(seesAudit);
  });
});

describe("integration keys", () => {
  it("shows a new key once, and revokes after confirming", async () => {
    const key = { id: "ik_1", name: "Alerts", org_id: null, may_vouch: false, created_by: "Dana", created_at: "2026-10-01T00:00:00Z", last_used_at: null, revoked_at: null } as IntakeKeys["keys"][number];
    vi.spyOn(api, "orgs").mockResolvedValue([]);
    vi.spyOn(api, "intakeKeys").mockResolvedValue({ keys: [key], sharedToken: true, sharedTokenLastUsedAt: null });
    const create = vi.spyOn(api, "createIntakeKey").mockResolvedValue({ ...key, key: "hik_example" });
    const revoke = vi.spyOn(api, "revokeIntakeKey").mockResolvedValue(key);
    const { node } = await renderView(() => <MemoryRouter><AppProvider health={health()} onSignOut={() => undefined}><IntakeKeysCard /></AppProvider></MemoryRouter>);
    await settle();
    await act(async () => button(node, "New key").click());
    await type(document.querySelector<HTMLInputElement>("#ik-name")!, "Alerts");
    await submit(document.querySelector("#intake-form")!);
    expect(create).toHaveBeenCalledWith({ name: "Alerts", orgId: null, mayVouch: false });
    expect(document.body.textContent).toContain("hik_example");
    await act(async () => button(document.body, "Done").click());
    expect(document.body.textContent).not.toContain("hik_example");
    await act(async () => document.querySelector<HTMLElement>('[aria-label="Revoke Alerts"]')!.click());
    expect(revoke).not.toHaveBeenCalled();
    await act(async () => [...document.querySelectorAll<HTMLElement>("dialog[open] button")].find((b) => b.textContent === "Revoke")!.click());
    expect(revoke).toHaveBeenCalledWith("ik_1");
  });
});
