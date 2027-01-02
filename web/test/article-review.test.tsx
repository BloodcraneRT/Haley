import { act } from "react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api, ApiError, type KbDraftDetail } from "../src/api";
import { diffLines } from "../src/lib/diff";
import { KbDraftPage } from "../src/pages/KbDraft";
import { renderView } from "./renderHook";

let role = "technician";
vi.mock("../src/lib/app-context", () => ({ useApp: () => ({ toast: vi.fn(), refreshStats: vi.fn(), role }) }));

const article = (version: number, body: string) => ({ id: "kb_1", title: "VPN", body, tags: [], version });
const draft = (over: object = {}) =>
  ({ id: "kbd_1", article_id: "kb_1", org_id: "org_1", org_name: "Fabrikam", title: "VPN", body: "Step one\nStep two", tags: [], run_id: "run_1", ticket: { id: "t1", number: 7, title: "VPN" }, created_at: "2026-10-01T00:00:00Z", updated_at: "2026-10-01T00:00:00Z", article: article(1, "Step one"), possibleSecrets: [], ...over }) as unknown as KbDraftDetail;
const show = () =>
  renderView(() => (
    <MemoryRouter initialEntries={["/kb/drafts/kbd_1"]}>
      <Routes>
        <Route path="/kb/drafts/:id" element={<KbDraftPage />} />
        <Route path="*" element={<p>Published page</p>} />
      </Routes>
    </MemoryRouter>
  ));
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
const button = (node: Element, text: string) => [...node.querySelectorAll("button")].find((b) => b.textContent?.includes(text));

beforeEach(() => {
  vi.restoreAllMocks();
  role = "technician";
});

describe("comparing two versions", () => {
  it("keeps what's the same and marks the rest", () => {
    expect(diffLines("a\nb\nc\nd", "a\nc\nx\nd").map((l) => `${l.kind[0]}${l.text}`)).toEqual(["sa", "rb", "sc", "ax", "sd"]);
    expect(diffLines("a", "a").map((l) => l.kind)).toEqual(["same"]);
  });
});

describe("reviewing a draft", () => {
  it("shows the changes, and compares again when the article moved on", async () => {
    vi.spyOn(api, "kbDraft").mockResolvedValueOnce(draft()).mockResolvedValue(draft({ article: article(2, "Step zero") }));
    const publish = vi.spyOn(api, "publishDraft").mockRejectedValueOnce(new ApiError(409, "The article changed since you opened this draft.")).mockResolvedValue({ id: "kb_1" } as never);
    const { node } = await show();
    await settle();
    expect(node.querySelector(".is-added")!.textContent).toContain("Step two");
    await act(async () => button(node, "Publish")!.click());
    await settle();
    expect(publish).toHaveBeenLastCalledWith("kbd_1", { title: "VPN", body: "Step one\nStep two", tags: [], articleVersion: 1 });
    expect(node.textContent).toContain("The article changed");
    expect(node.querySelector(".is-removed")!.textContent).toContain("Step zero");
    await act(async () => button(node, "Publish")!.click());
    await settle();
    expect(publish.mock.lastCall![1].articleVersion).toBe(2);
    expect(node.textContent).toContain("Published page");
  });

  it("warns about a possible password, and lets viewers only look", async () => {
    role = "viewer";
    vi.spyOn(api, "kbDraft").mockResolvedValue(draft({ article: null, article_id: null, possibleSecrets: ["password: hunter2"] }));
    const { node } = await show();
    await settle();
    expect(node.textContent).toContain("password: hunter2");
    expect(button(node, "Publish")).toBeUndefined();
    expect(button(node, "Discard")).toBeUndefined();
  });
});
