import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { api, type Health, type Me } from "../src/api";
import { AppProvider } from "../src/lib/app-context";
import { ApprovalsPage } from "../src/pages/Approvals";
import { renderView } from "./renderHook";

const me = { name: "Dana", role: "technician", kind: "technician" } as Me;
const health = { signIn: "microsoft", aiConfigured: true } as unknown as Health;
const action = (risk: string) => ({ id: risk, org_id: "o1", org_name: "Contoso", run_id: "r1", risk, tool: "x", description: `A ${risk}`, rationale: "", input: {}, status: "pending_approval", created_at: "2027-01-01T00:00:00Z" });

async function tabs(risks: string[]) {
  vi.restoreAllMocks();
  vi.spyOn(api, "stats").mockResolvedValue({} as never);
  vi.spyOn(api, "health").mockResolvedValue(health);
  vi.spyOn(api, "me").mockResolvedValue(me);
  vi.spyOn(api, "approvalSettings").mockResolvedValue(null as never);
  vi.spyOn(api, "approvals").mockResolvedValue(risks.map(action) as never);
  const { node } = await renderView(() => <AppProvider health={health} me={me} onSignOut={() => {}}><MemoryRouter><ApprovalsPage /></MemoryRouter></AppProvider>);
  return [...node.querySelectorAll('[aria-label="Risk"] button')].map((b) => b.textContent);
}

it("counts a waiting lookup as a read, not a change", async () => {
  expect(await tabs(["write", "read"])).toEqual(["All 2", "Read 1", "Write 1", "Destructive 0"]);
  expect(await tabs(["write"])).toEqual(["All 1", "Write 1", "Destructive 0"]);
});
