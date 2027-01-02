import { act } from "react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, expect, it, vi } from "vitest";
import { api, type RuleSuggestion, type TicketReview, type TrackRecord } from "../src/api";
import { Reviews } from "../src/components/Reviews";
import { TrackRecordCard } from "../src/components/TrackRecord";
import { renderView } from "./renderHook";

const user = { role: "technician" };
vi.mock("../src/lib/app-context", () => ({ useApp: () => ({ toast: vi.fn(), refreshStats: vi.fn(), user: "Dana", role: user.role, health: { signIn: "shared" } }) }));

const review = (n: number): TicketReview => ({ id: `r${n}`, org_id: "o1", org_name: "Fabrikam", ticket_id: `t${n}`, resolved_at: new Date().toISOString(), ticket: { id: `t${n}`, number: n, title: `Ticket ${n}` } });
const button = (words: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === words);
const click = (words: string) => act(async () => button(words)!.click());
const type = (el: HTMLTextAreaElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
});

beforeEach(() => {
  vi.restoreAllMocks();
  user.role = "technician";
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: { configurable: true, value(this: HTMLDialogElement) { this.open = true; } },
    close: { configurable: true, value(this: HTMLDialogElement) { this.open = false; } },
  });
});

it("takes a verdict, and asks what was wrong before saving a bad one", async () => {
  vi.spyOn(api, "reviews").mockResolvedValue([review(7)]);
  const decide = vi.spyOn(api, "decideReview").mockResolvedValue({});
  const { node } = await renderView(() => <MemoryRouter><Reviews /></MemoryRouter>);
  expect(node.textContent).toContain("#7 Ticket 7");
  await click("Looks right");
  expect(decide).toHaveBeenLastCalledWith("r7", { verdict: "right" });
  await click("Not right");
  expect(button("Save")!.disabled).toBe(true);
  await type(document.querySelector("textarea")!, "The wrong mailbox was changed");
  await click("Save");
  expect(decide).toHaveBeenLastCalledWith("r7", { verdict: "not_right", reason: "wrong_fix", note: "The wrong mailbox was changed" });
});

it("shows a ticket only its own check, and viewers no buttons", async () => {
  user.role = "viewer";
  vi.spyOn(api, "reviews").mockResolvedValue([review(7), review(8)]);
  const { node } = await renderView(() => <MemoryRouter><Reviews ticketId="t8" /></MemoryRouter>);
  expect(node.querySelectorAll("li")).toHaveLength(1);
  expect(node.querySelector(".list button")).toBeNull();
  const other = await renderView(() => <MemoryRouter><Reviews ticketId="t9" /></MemoryRouter>);
  expect(other.node.textContent).toBe("");
});

it("offers a rule only where the record supports it", async () => {
  const row = { approved: 12, turnedDown: 0, automatic: 0, failed: 0, didNotHold: 0, undone: 0 };
  const record: TrackRecord = { days: 90, reviews: { checked: 4, right: 3 }, tools: [{ tool: "m365_a", ...row, suggest: true }, { tool: "m365_b", ...row, suggest: false }] };
  vi.spyOn(api, "trackRecord").mockResolvedValue(record);
  const suggest = vi.spyOn(api, "suggestFromRecord").mockResolvedValue({} as RuleSuggestion);
  const done = vi.fn();
  const { node } = await renderView(() => <TrackRecordCard orgId="o1" version="" onSuggested={done} />);
  expect(node.textContent).toContain("3 of 4 sampled tickets looked right");
  expect(node.textContent).toContain("12 approved");
  expect(node.textContent).not.toContain("failed");
  expect(node.querySelectorAll("button")).toHaveLength(1);
  await click("Suggest letting it run");
  expect(suggest).toHaveBeenCalledWith("o1", "m365_a");
  expect(done).toHaveBeenCalled();
});
