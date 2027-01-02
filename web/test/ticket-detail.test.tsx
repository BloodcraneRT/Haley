import { act } from "react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api, type TicketDetail } from "../src/api";
import { ErrorBoundary } from "../src/components/ErrorBoundary";
import { TicketDetailPage } from "../src/pages/TicketDetail";
import { deferred, renderView } from "./renderHook";

vi.mock("../src/lib/app-context", () => ({ useApp: () => ({ toast: vi.fn(), refreshStats: vi.fn(), user: "Jordan", role: "admin", health: { signIn: "shared" } }), aiReady: () => true }));

beforeEach(() => {
  vi.restoreAllMocks();
  // The side cards load data this test doesn't look at.
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 503, headers: { "content-type": "application/json" } })));
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: { configurable: true, value(this: HTMLDialogElement) { this.open = true; } },
    close: { configurable: true, value(this: HTMLDialogElement) { this.open = false; } },
  });
});

describe("ticket page", () => {
  it("goes from loading to the ticket", async () => {
    const loading = deferred<TicketDetail>();
    vi.spyOn(api, "ticket").mockReturnValue(loading.promise);
    const { node } = await renderView(() => (
      <MemoryRouter initialEntries={["/tickets/t1"]}>
        <Routes>
          <Route path="/tickets/:id" element={<TicketDetailPage />} />
        </Routes>
      </MemoryRouter>
    ));
    const at = "2026-10-01T00:00:00Z";
    const ticket = { id: "t1", number: 1001, org_id: "o1", org_name: "Fabrikam", title: "Outlook won't open", description: "It crashes", requester_name: "Ann", requester_email: "ann@fabrikam.example", status: "open", priority: "normal", category: "", assignee: "haley", channel: "portal", channel_ref: {}, assurance: "none", flags: {}, sla: null, created_at: at, updated_at: at };
    await act(async () => loading.resolve({ ticket, events: [], runs: [], actions: [], schedules: [] } as unknown as TicketDetail));
    expect(node.textContent).toContain("Outlook won't open");
  });

  it("doesn't show a change as done while its outcome is unknown", async () => {
    const at = "2026-10-01T00:00:00Z";
    const ticket = { id: "t1", number: 1001, org_id: "o1", org_name: "Fabrikam", title: "Teams crashes", description: "", requester_name: "Ann", requester_email: "", status: "open", priority: "normal", category: "", assignee: "haley", channel: "portal", channel_ref: {}, assurance: "none", flags: {}, sla: null, created_at: at, updated_at: at };
    const events = [{ id: "e1", kind: "action", author: "haley", body: "Done: Run script", meta: { actionId: "a1" }, created_at: at }];
    const actions = [{ id: "a1", run_id: "r1", description: "Run script", status: "executed", check: { state: "pending", detail: "", output: "", settled_at: null } }];
    const runs = [{ id: "r1", status: "completed", mode: "live", created_by: "fix-check", created_at: at }];
    vi.spyOn(api, "ticket").mockResolvedValue({ ticket, events, runs, actions, schedules: [] } as unknown as TicketDetail);
    const { node } = await renderView(() => (
      <MemoryRouter initialEntries={["/tickets/t1"]}>
        <Routes>
          <Route path="/tickets/:id" element={<TicketDetailPage />} />
        </Routes>
      </MemoryRouter>
    ));
    expect(node.textContent).toContain("Checking result");
    expect(node.querySelector(".tl-icon.tone-green")).toBeNull();
    expect(node.textContent).toContain("Haley (outcome check)");
  });

  const at = "2026-10-01T00:00:00Z";
  async function show(extra: Record<string, unknown>) {
    const ticket = { id: "t1", number: 1001, org_id: "o1", org_name: "Fabrikam", title: "New hire", description: "", requester_name: "Ann", requester_email: "", status: "in_progress", priority: "normal", category: "", assignee: "haley", channel: "portal", channel_ref: {}, assurance: "none", flags: {}, sla: null, created_at: at, updated_at: at };
    vi.spyOn(api, "ticket").mockResolvedValue({ ticket, events: [], runs: [], actions: [], schedules: [], ...extra } as unknown as TicketDetail);
    return (await renderView(() => (
      <MemoryRouter initialEntries={["/tickets/t1"]}>
        <Routes>
          <Route path="/tickets/:id" element={<TicketDetailPage />} />
        </Routes>
      </MemoryRouter>
    ))).node;
  }

  it("says a reply wasn't sent, and lists what a person has to pass on", async () => {
    const node = await show({
      events: [{ id: "e1", kind: "reply", author: "haley", body: "All set", meta: { delivery: { delivered: false, detail: "no channel" } }, created_at: at }],
      handover: { ticketId: "t1", replySince: at, credentials: [{ actionId: "a1", description: "Create Dana" }] },
    });
    expect(node.textContent).toContain("Reply not sent");
    expect(node.textContent).not.toContain("Replied to requester");
    const told = vi.spyOn(api, "markTold").mockResolvedValue({ ok: true });
    const handed = vi.spyOn(api, "markHandedOver").mockResolvedValue({ ok: true });
    const click = (label: string) => act(async () => [...node.querySelectorAll("button")].find((b) => b.textContent?.includes(label))!.click());
    await click("I've told them");
    await click("I've handed it over");
    expect(told).toHaveBeenCalledWith("t1");
    expect(handed).toHaveBeenCalledWith("a1");
  });

  it("shows the step Haley is on, and the recorded facts above her explanation", async () => {
    const run = { id: "r1", status: "running", mode: "live", created_by: "Ann", created_at: at };
    const step = { id: "a1", run_id: "r1", tool: "m365_get_user", description: "m365_get_user", status: "approved", started_at: at, created_at: at };
    expect((await show({ runs: [run], actions: [step] })).textContent).toContain("Now: Get user.");
    expect((await show({ runs: [run], actions: [{ ...step, status: "executed" }] })).textContent).toContain("Thinking. Last step: Get user.");

    const waiting = { ...step, risk: "destructive", description: "Reset password", status: "pending_approval", rationale: "Request verified.", input: {}, policy_reason: "", facts: [{ level: "warn", text: "Nobody has verified that Ann sent this request." }] };
    const words = (await show({ runs: [{ ...run, status: "awaiting_approval" }], actions: [waiting] })).textContent!;
    expect(words.indexOf("Nobody has verified")).toBeLessThan(words.indexOf("Request verified."));
    expect(words).toContain("not checked");
  });
});

describe("a page that crashes", () => {
  it("leaves the rest of the dashboard working, and clears on the next page", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    let page = "/broken";
    const Page = () => {
      if (page === "/broken") throw new Error("boom");
      return <p>Fine</p>;
    };
    const { node, rerender } = await renderView(() => (
      <>
        <nav>Menu</nav>
        <ErrorBoundary resetKey={page}>
          <Page />
        </ErrorBoundary>
      </>
    ));
    expect(node.textContent).toContain("Menu");
    expect(node.textContent).toContain("This page stopped working");
    page = "/fine";
    await rerender();
    expect(node.textContent).toBe("MenuFine");
  });
});
