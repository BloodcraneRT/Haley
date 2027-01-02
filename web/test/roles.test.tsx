import { act } from "react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api, FORBIDDEN_EVENT, type Action, type Health, type Me, type Role } from "../src/api";
import { Allow, Locked, RolePage } from "../src/components/Access";
import { ApprovalCard } from "../src/components/ApprovalCard";
import { AppProvider, useApp } from "../src/lib/app-context";
import { renderView } from "./renderHook";

const health = { signIn: "microsoft", aiConfigured: true } as unknown as Health;
const me = (role: Role): Me => ({ name: "Dana", role, kind: "technician" });
const action = { id: "a1", org_id: "o1", run_id: "r1", risk: "write", tool: "x", description: "Reset a password", rationale: "", input: {}, status: "pending", created_at: "2027-01-01T00:00:00Z" } as unknown as Action;

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(api, "stats").mockResolvedValue({} as never);
  vi.spyOn(api, "health").mockResolvedValue(health);
});

const page = (role: Role) => (
  <AppProvider health={health} me={me(role)} onSignOut={() => {}}>
    <MemoryRouter>
      <ApprovalCard action={action} />
      <Allow role="admin"><button>Add client</button></Allow>
      <Locked role="admin"><input aria-label="Domain" /></Locked>
      <RolePage role="admin"><p>Audit entries</p></RolePage>
      <Who />
    </MemoryRouter>
  </AppProvider>
);
function Who() {
  const { user, role } = useApp();
  return <p id="who">{`${user} ${role}`}</p>;
}
const buttons = (node: Element) => [...node.querySelectorAll("button")].map((b) => b.textContent?.trim());

describe("what each role sees", () => {
  it.each([
    ["viewer", false, false],
    ["technician", true, false],
    ["admin", true, true],
  ] as const)("%s", async (role, decides, administers) => {
    vi.spyOn(api, "me").mockResolvedValue(me(role));
    const { node } = await renderView(() => page(role));
    expect(buttons(node).includes("Approve")).toBe(decides);
    expect(node.textContent!.includes("A technician decides this.")).toBe(!decides);
    expect(buttons(node).includes("Add client")).toBe(administers);
    expect(node.querySelector("input[aria-label=Domain]")!.matches(":disabled")).toBe(!administers);
    expect(node.textContent!.includes("Audit entries")).toBe(administers);
  });

  it("follows a role change without a reload", async () => {
    const read = vi.spyOn(api, "me").mockResolvedValue(me("technician"));
    const { node } = await renderView(() => page("technician"));
    expect(buttons(node)).toContain("Approve");
    read.mockResolvedValue({ ...me("viewer"), name: "Dana Reyes" });
    await act(async () => void window.dispatchEvent(new Event(FORBIDDEN_EVENT)));
    expect(buttons(node)).not.toContain("Approve");
    expect(node.querySelector("#who")!.textContent).toBe("Dana Reyes viewer");
  });
});
