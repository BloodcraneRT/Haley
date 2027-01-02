import { act } from "react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, expect, it, vi } from "vitest";
import { api, type OrgDetail } from "../src/api";
import { AfterHours, NightBanner, rotaWeeks } from "../src/components/AfterHours";
import { renderView } from "./renderHook";

const user = { role: "admin" };
const toast = vi.fn();
vi.mock("../src/lib/app-context", () => ({ useApp: () => ({ toast, user: "Dana", role: user.role }) }));

beforeEach(() => {
  vi.restoreAllMocks();
  user.role = "admin";
  vi.spyOn(api, "technicians").mockResolvedValue({ technicians: [{ id: "t1", name: "Dana", active: true, role: "technician" }, { id: "t2", name: "Vic", active: true, role: "viewer" }], suggestions: [] } as never);
});

const org = { id: "o1", settings: { afterHours: null } } as unknown as OrgDetail;
const show = async () => (await renderView(() => <MemoryRouter><AfterHours org={org} onSaved={vi.fn()} /></MemoryRouter>)).node;

it("saves a plan only once someone is on call", async () => {
  const save = vi.spyOn(api, "updateOrg").mockResolvedValue({} as never);
  const node = await show();
  await act(async () => node.querySelector<HTMLButtonElement>("[role=switch]")!.click());
  const submit = () => act(async () => node.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  await submit();
  expect(node.querySelector("[role=alert]")!.textContent).toContain("at least one person");
  const add = node.querySelector<HTMLSelectElement>("#ah-add")!;
  expect([...add.options].map((o) => o.text)).toEqual(["Add someone…", "Dana"]);
  await act(async () => { add.value = "t1"; add.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(node.textContent).toContain("Haley can't reach them");
  await submit();
  expect(save).toHaveBeenCalledWith("o1", { settings: { afterHours: expect.objectContaining({ enabled: true, onCall: ["t1"], wakePriorities: ["urgent"] }) } });
});

it("can only be changed by an admin", async () => {
  user.role = "technician";
  expect((await show()).querySelector<HTMLButtonElement>("[role=switch]")!.disabled).toBe(true);
});

it("lets a technician take the ticket, and a viewer only see it", async () => {
  const take = vi.spyOn(api, "takeTicket").mockResolvedValue({ ok: true });
  const changed = vi.fn();
  const banner = () => renderView(() => <NightBanner ticketId="k1" page={{ state: "asking", kind: "escalated" }} onChanged={changed} />);
  const { node } = await banner();
  await act(async () => node.querySelector("button")!.click());
  expect(take).toHaveBeenCalledWith("k1");
  expect(changed).toHaveBeenCalled();
  user.role = "viewer";
  expect((await banner()).node.querySelector("button")).toBeNull();
});

it("shows whose week it is, and saves who covers one", async () => {
  vi.spyOn(api, "technicians").mockResolvedValue({ technicians: ["Dana", "Lee", "Kim"].map((name) => ({ id: name.toLowerCase(), name, email: "x@msp.example", active: true, role: "technician" })), suggestions: [] } as never);
  const save = vi.spyOn(api, "updateOrg").mockResolvedValue({} as never);
  const plan = { enabled: true, hours: { tz: "UTC", days: { mon: [["08:00", "18:00"]] } }, holidays: [], onCall: ["dana", "lee"], wakePriorities: ["urgent"], wakeVip: false, waitMinutes: 15, phone: "", wakingText: "", waitingText: "" };
  const weeks = rotaWeeks({ ...plan, rota: { from: "2031-01-06", cover: { "2031-01-20": "kim" } } } as never, "2031-01-19");
  expect(weeks.slice(0, 3).map((w) => `${w.start} ${w.first}`)).toEqual(["2031-01-13 lee", "2031-01-20 kim", "2031-01-27 lee"]);

  const { node } = await renderView(() => <MemoryRouter><AfterHours org={{ id: "o1", settings: { afterHours: plan } } as never} onSaved={vi.fn()} /></MemoryRouter>);
  await act(async () => node.querySelector<HTMLButtonElement>("[role=switch][aria-label='Take weekly turns']")!.click());
  const picks = () => [...node.querySelectorAll<HTMLSelectElement>("select[id^=ah-week]")];
  expect(picks().slice(0, 3).map((s) => s.value)).toEqual(["dana", "lee", "dana"]);
  const second = picks()[1];
  await act(async () => { second.value = "kim"; second.dispatchEvent(new Event("change", { bubbles: true })); });
  await act(async () => node.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  expect(save).toHaveBeenCalledWith("o1", { settings: { afterHours: expect.objectContaining({ rota: { from: expect.any(String), cover: { [second.id.slice("ah-week-".length)]: "kim" } } }) } });
});
