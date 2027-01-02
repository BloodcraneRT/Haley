import { act } from "react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api, ApiError, type TicketDetail } from "../src/api";
import { ErrorBoundary } from "../src/components/ErrorBoundary";
import { ApprovalGroup } from "../src/components/ApprovalGroup";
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

  it.each([
    [[{ approver: "lynne@fabrikam.example", state: "open", answer: null }], "Waiting for lynne@fabrikam.example to answer"],
    [[{ approver: "lynne@fabrikam.example", state: "answered", answer: "no" }], "lynne@fabrikam.example said no"],
  ])("says who Haley is waiting for, or who said no", async (questions, words) => {
    const at = new Date().toISOString();
    const ticket = { id: "t1", number: 1001, org_id: "o1", org_name: "Fabrikam", title: "Access", description: "", requester_name: "Ann", requester_email: "ann@fabrikam.example", status: "in_progress", priority: "normal", category: "", assignee: "haley", channel: "portal", channel_ref: {}, assurance: "none", flags: {}, sla: null, created_at: at, updated_at: at };
    vi.spyOn(api, "ticket").mockResolvedValue({ ticket, events: [], runs: [], actions: [], schedules: [], questions: questions.map((q) => ({ ...q, askedAt: at })) } as unknown as TicketDetail);
    const { node } = await renderView(() => <MemoryRouter initialEntries={["/tickets/t1"]}><Routes><Route path="/tickets/:id" element={<TicketDetailPage />} /></Routes></MemoryRouter>);
    expect(node.textContent).toContain(words);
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
    expect(told).not.toHaveBeenCalled();
    await click("Yes, it's done");
    await click("I've handed it over");
    await click("Yes, it's done");
    expect(told).toHaveBeenCalledWith("t1");
    expect(handed).toHaveBeenCalledWith("a1");
  });

  const change = (id: string, facts: string[]) => ({ id, run_id: "r1", tool: "m365_add_to_group", description: `Add to ${id}`, status: "pending_approval", risk: "write", rationale: "", input: {}, policy_reason: "Supervised.", approvers: [], created_at: at, facts: facts.map((text) => ({ level: "warn", text })) });
  const press = (node: HTMLElement, label: string) => act(async () => [...node.querySelectorAll("button")].find((b) => b.textContent?.includes(label))!.click());

  it("stays locked while the list refreshes, then says why the one that's left was refused", async () => {
    let waiting = ["Sales", "Finance"].map((g) => ({ ...change(g, []), rationale: "New starter." }));
    const second = deferred<never>();
    vi.spyOn(api, "approve").mockImplementation(async (id) => {
      if (id === "Finance") return second.promise;
      waiting = waiting.filter((a) => a.id !== id);
      return {} as never;
    });
    const view = await renderView(() => <MemoryRouter><ApprovalGroup actions={waiting as never} onDecided={() => {}} /></MemoryRouter>);
    expect(view.node.textContent!.split("New starter.").length).toBe(2);
    expect(view.node.textContent).toContain("not checked");
    await press(view.node, "Approve all 2");
    await view.rerender();
    expect(view.node.textContent).toContain("2 related changes");
    expect([...view.node.querySelectorAll<HTMLButtonElement>(".approval-actions button")].every((b) => b.disabled)).toBe(true);
    await act(async () => second.reject(new ApiError(403, "Only Lee can decide this.")));
    await view.rerender();
    expect(view.node.textContent).not.toContain("related changes");
    expect(view.node.textContent).toContain("Only Lee can decide this.");
  });

  it("decides related changes together, and says which one was refused", async () => {
    const node = await show({ actions: [change("Sales", ["Not verified."]), change("Finance", ["Not verified.", "Protected."])] });
    expect(node.textContent!.split("Not verified.").length).toBe(2);
    expect(node.textContent).toContain("Protected.");
    const approve = vi.spyOn(api, "approve").mockImplementation(async (id) => {
      if (id === "Sales") throw new ApiError(403, "Only Lee can decide this.");
      return {} as never;
    });
    await press(node, "Approve all 2");
    expect(approve.mock.calls.map((c) => c[0])).toEqual(["Sales", "Finance"]);
    expect(node.textContent).toContain("Only Lee can decide this.");
  });

  it("shows a message in full without opening anything", async () => {
    const words = `${"We had a look. ".repeat(10)}Last line.`;
    const actions = [{ ...change("vpn", []), tool: "reply_to_requester", message: words }, change("crm", [])];
    const { node } = await renderView(() => <MemoryRouter><ApprovalGroup actions={actions as never} onDecided={() => {}} /></MemoryRouter>);
    expect(node.querySelector(".approval-message blockquote")!.textContent).toBe(words);
    expect(node.querySelector(".approval-message")!.closest("details")).toBeNull();
  });

  it("approves only the changes this technician may decide", async () => {
    const node = await show({ actions: [{ ...change("Sales", []), approvers: ["Riley"] }, { ...change("Finance", []), approvers: ["jordan"] }, change("VPN", [])] });
    const approve = vi.spyOn(api, "approve").mockResolvedValue({} as never);
    await press(node, "Approve 2 of 3");
    expect(approve.mock.calls.map((c) => c[0])).toEqual(["Finance", "VPN"]);
  });

  it("folds Haley's note into the line above when her summary follows it", async () => {
    const mine = (id: string, meta: object) => ({ id, kind: "agent_note", author: "haley", body: id, meta: { runId: "r1", ...meta }, created_at: at });
    const node = await show({ events: [mine("finding", {}), { id: "s", kind: "status_change", author: "haley", body: "", meta: { to: "resolved" }, created_at: at }, mine("early", {}), mine("sum", { summary: true })] });
    // "finding" isn't straight before the summary, so it stays.
    expect([...node.querySelectorAll(".timeline > li")].map((li) => li.querySelector(".tl-fold") ? "fold" : "card")).toEqual(["card", "fold", "card"]);
  });

  it("lets a technician take related changes one by one", async () => {
    const node = await show({ actions: [change("Sales", []), change("Finance", [])] });
    await press(node, "Decide one by one");
    expect(node.querySelectorAll(".btn-approve")).toHaveLength(2);
    expect(node.textContent).toContain("Ask for changes");
  });

  it("folds bookkeeping between the work into one line", async () => {
    const status = (id: string, to: string) => ({ id, kind: "status_change", author: "haley", body: "", meta: { from: "new", to }, created_at: at });
    const note = { id: "n", kind: "agent_note", author: "haley", body: "Waiting for technician approval on 1 action: x.", meta: { waiting: true }, created_at: at };
    const work = { id: "w", kind: "agent_note", author: "haley", body: "Found it", meta: {}, created_at: at };
    const node = await show({ events: [status("s1", "in_progress"), note, status("s2", "awaiting_approval"), work, status("s3", "resolved")] });
    expect(node.querySelectorAll(".timeline > li")).toHaveLength(3);
    expect(node.querySelector(".tl-fold summary")!.textContent).toContain("3 updates by Haley");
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
