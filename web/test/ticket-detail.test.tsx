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
