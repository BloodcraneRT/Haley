import { act } from "react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, expect, it, vi } from "vitest";
import { api, type Integration } from "../src/api";
import { IntegrationCard } from "../src/pages/ClientDetail";
import { renderView } from "./renderHook";

const user = { role: "admin" };
vi.mock("../src/lib/app-context", () => ({ useApp: () => ({ toast: vi.fn(), refreshStats: vi.fn(), user: "Dana", role: user.role, health: { signIn: "shared" } }) }));

const show = async (more: Partial<Integration>) => {
  const integration = { id: "i1", org_id: "o1", provider: "ninjaone", label: "NinjaOne", mode: "live", status: "connected", status_detail: "", created_at: new Date().toISOString(), ...more } as Integration;
  return (await renderView(() => <MemoryRouter><IntegrationCard integration={integration} kind="directory" onChanged={vi.fn()} /></MemoryRouter>)).node;
};
const switchIn = (node: Element) => node.querySelector<HTMLButtonElement>("[role=switch]");

beforeEach(() => { vi.restoreAllMocks(); user.role = "admin"; });

it("turns alert tickets off for a connected product", async () => {
  const set = vi.spyOn(api, "setAlertTickets").mockResolvedValue({} as Integration);
  const button = switchIn(await show({ alert_tickets: true }))!;
  expect(button.getAttribute("aria-checked")).toBe("true");
  await act(async () => button.click());
  expect(set).toHaveBeenCalledWith("i1", false);
});

it("is for admins only, and only on products with alerts", async () => {
  expect(switchIn(await show({ provider: "hudu" }))).toBeNull();
  user.role = "technician";
  expect(switchIn(await show({ alert_tickets: false }))!.disabled).toBe(true);
});
