import { afterEach, describe, expect, it } from "vitest";
import { onEscalated } from "../src/dispatch.js";
import type { AfterHoursPlan } from "../src/types.js";
import { onCallOrder } from "../src/pages.js";
import { supportState } from "../src/workingHours.js";
import { makeApp, ScriptedLlm } from "./helpers.js";

const WEEK = { tz: "America/New_York", days: Object.fromEntries(["mon", "tue", "wed", "thu", "fri"].map((d) => [d, [["08:00", "18:00"]]])) as AfterHoursPlan["hours"]["days"] };
const NIGHT = Date.parse("2031-01-07T04:00:00Z"); // Monday 23:00 in New York
const MIN = 60_000;

// Closed every day but one far off, so that it's night whenever this runs.
const closed = () => ({ hours: { tz: "UTC", days: { [["sun", "mon", "tue", "wed", "thu", "fri", "sat"][(new Date().getUTCDay() + 3) % 7]]: [["08:00", "09:00"]] } } }) as Partial<AfterHoursPlan>;

let close: (() => Promise<unknown>) | null = null;
afterEach(async () => { await close?.(); close = null; });

async function setup(plan: Partial<AfterHoursPlan> = {}) {
  const mails: Array<{ to: string; subject: string; text: string }> = [];
  const broken = new Set<string>();
  const h = await makeApp(new ScriptedLlm(), {}, undefined, { sendMail: async (m) => { if (broken.has(String(m.to))) throw new Error("refused"); mails.push(m as never); } });
  close = () => h.app.close();
  const org = h.store.createOrg({ name: "Contoso", domain: "contoso.example" });
  const dana = h.store.createTechnician({ name: "Dana", email: "dana@msp.example" });
  const lee = h.store.createTechnician({ name: "Lee", email: "lee@msp.example" });
  h.store.updateTechnician(lee.id, { pagerEmail: "lee@pager.example" });
  const full: AfterHoursPlan = { enabled: true, hours: WEEK, holidays: [], onCall: [dana.id, lee.id], wakePriorities: ["urgent"], wakeVip: false, waitMinutes: 15, phone: "", wakingText: "", waitingText: "", ...plan };
  h.store.updateOrg(org.id, { settings: { afterHours: full } });
  const db = h.store["db"];
  const at = (ms: number) => new Date(ms).toISOString();
  const ticket = (from = "megan", priority = "urgent", when = NIGHT - MIN, channel = "email") => {
    const t = h.store.createTicket({ orgId: org.id, title: "Secret title", requesterName: from, requesterEmail: `${from}@contoso.example`, channel: channel as never, assurance: "email" });
    h.store.updateTicket(t.id, { priority: priority as never }, "haley");
    h.store.escalateTicket(t.id, "haley");
    db.prepare("UPDATE ticket_events SET created_at = ? WHERE ticket_id = ?").run(at(when), t.id);
    return t;
  };
  const poll = (ms = NIGHT) => h.scheduler["pages"]!.poll(ms);
  const woken = () => mails.filter((m) => m.to.endsWith("msp.example") || m.to.endsWith("pager.example")).map((m) => m.to.split("@")[0]);
  const told = (who = "megan") => mails.filter((m) => m.to.includes(`${who}@contoso`)).map((m) => m.text);
  const page = (id: string) => h.store.getPage(id, "2031-01-07 08:00");
  return { ...h, org, dana, lee, full, mails, broken, ticket, poll, woken, told, page, db };
}

describe("support hours", () => {
  const state = (iso: string, holidays: string[] = []) => supportState({ hours: WEEK, holidays }, Date.parse(iso));
  it("counts a weekend, a holiday and a clock change as one night", () => {
    expect(state("2031-01-07T15:00:00Z")).toEqual({ open: true });
    expect(state("2031-01-07T04:00:00Z")).toMatchObject({ open: false, night: "2031-01-07 08:00" });
    expect(state("2031-01-07T12:00:00Z")).toMatchObject({ night: "2031-01-07 08:00", opens: "Tuesday, January 7 at 08:00 (America/New_York)" });
    // Friday evening and Sunday, and the clocks change in between.
    for (const t of ["2031-03-08T02:00:00Z", "2031-03-09T04:30:00Z", "2031-03-09T20:00:00Z"]) expect(state(t)).toMatchObject({ night: "2031-03-10 08:00" });
    expect(state("2031-01-07T15:00:00Z", ["2031-01-07"])).toMatchObject({ open: false, night: "2031-01-08 08:00" });
    expect(supportState({ hours: { ...WEEK, days: {} }, holidays: [] })).toMatchObject({ open: false, night: "none" });
  });
});

describe("weekly turns", () => {
  const plan = (rota: AfterHoursPlan["rota"], onCall = ["a", "b", "c"]) => ({ hours: WEEK, holidays: [], onCall, rota }) as unknown as AfterHoursPlan;
  const order = (p: AfterHoursPlan, iso: string) => onCallOrder(p, Date.parse(iso)).join("");

  it("moves on each week, and never in the middle of a night or weekend", () => {
    const p = plan({ from: "2031-01-06", cover: {} }); // a Monday
    expect(order(plan(null), "2031-01-20T04:00:00Z")).toBe("abc");
    for (const [when, who] of [
      ["2030-12-20T04:00:00Z", "abc"], // before the first week
      ["2031-01-07T04:00:00Z", "abc"], // Monday night
      ["2031-01-11T04:00:00Z", "abc"], // Friday night
      ["2031-01-13T12:30:00Z", "abc"], // Monday 07:30, still the weekend's person
      ["2031-01-13T15:00:00Z", "bca"], // support is open again
      ["2031-01-14T04:00:00Z", "bca"],
      ["2031-01-21T04:00:00Z", "cab"],
      ["2031-01-28T04:00:00Z", "abc"],
      ["2031-03-10T04:00:00Z", "cab"], // the clocks changed the day before
    ]) expect([when, order(p, when)]).toEqual([when, who]);
    // Starting on a Friday, a weekend is the new person's from the first evening.
    const friday = plan({ from: "2031-01-10", cover: {} });
    expect([order(friday, "2031-01-17T04:00:00Z"), order(friday, "2031-01-18T04:00:00Z"), order(friday, "2031-01-20T04:00:00Z")]).toEqual(["abc", "bca", "bca"]);
  });

  it("gives a gap within one day to that day's person", () => {
    const rota = { from: "2031-01-06", cover: {} };
    const split: AfterHoursPlan["hours"] = { ...WEEK, days: Object.fromEntries(Object.keys(WEEK.days).map((d) => [d, [["08:00", "12:00"], ["13:00", "18:00"]]])) };
    const nights: AfterHoursPlan["hours"] = { ...WEEK, days: Object.fromEntries(["mon", "tue", "wed", "thu", "fri", "sat", "sun"].map((d) => [d, [["18:00", "08:00"]]])) };
    // Monday the 13th, New York time: 07:30, 10:00, 12:30, 19:00.
    const at = ["12:30", "15:00", "17:30"].map((t) => `2031-01-13T${t}:00Z`).concat("2031-01-14T00:00:00Z");
    expect(at.map((t) => order({ ...plan(rota), hours: split }, t))).toEqual(["abc", "bca", "bca", "bca"]);
    // Support works nights: Sunday 12:00 is last week's, Monday 12:00 is this week's.
    expect(["2031-01-12T17:00:00Z", "2031-01-13T17:00:00Z"].map((t) => order({ ...plan(rota), hours: nights }, t))).toEqual(["abc", "bca"]);
    // After a holiday on Sunday the gap began before Monday.
    const sunday: AfterHoursPlan["hours"] = { ...WEEK, days: { sun: [["08:00", "23:59"]], mon: [["08:00", "18:00"]] } };
    expect(order({ ...plan(rota), hours: sunday, holidays: ["2031-01-12"] }, "2031-01-13T12:30:00Z")).toBe("abc");
  });

  it("lets someone cover a week, and keeps the others behind them", () => {
    const p = plan({ from: "2031-01-06", cover: { "2031-01-13": "x", "2031-01-20": "a", "2031-01-14": "y" } });
    expect(["2031-01-07", "2031-01-14", "2031-01-21"].map((d) => order(p, `${d}T04:00:00Z`))).toEqual(["abc", "xbca", "acb"]);
  });

  it("wakes whoever's week it is, and skips them while they're away", async () => {
    const h = await setup({ rota: { from: "2030-12-30", cover: {} } });
    h.ticket();
    await h.poll();
    expect(h.woken()).toEqual(["lee"]);
    h.store.updateTechnician(h.lee.id, { workingHours: { ...WEEK, awayUntil: "2031-01-10" } });
    h.ticket("grady");
    await h.poll(NIGHT + MIN);
    expect(h.woken()).toEqual(["lee", "dana"]);
  });
});

describe("waking the person on call", () => {
  it("asks each in turn for two rounds, tells the requester, and then stops", async () => {
    const h = await setup({ phone: "+1 425 555 0100" });
    const t = h.ticket();
    await h.poll();
    await h.poll(NIGHT + MIN);
    expect(h.woken()).toEqual(["dana"]);
    expect(h.mails[0].text).toContain("needs someone outside support hours");
    expect(h.mails[0].subject + h.mails[0].text).not.toContain("Secret title");
    expect(h.told()).toEqual([expect.stringContaining("alerted the person on call")]);
    for (let i = 1; i <= 6; i++) await h.poll(NIGHT + i * 15 * MIN);
    expect(h.woken()).toEqual(["dana", "lee", "dana", "lee"]);
    expect(h.mails.some((m) => m.to === "lee@pager.example")).toBe(true);
    expect(h.page(t.id)).toMatchObject({ state: "unanswered" });
    expect(h.told()).toHaveLength(2);
    expect(h.told()[1]).toMatch(/haven't been able to reach.*January 7 at 08:00.*555 0100/);
  });

  it("wakes nobody for a normal ticket until its priority rises", async () => {
    const h = await setup();
    const t = h.ticket("megan", "normal");
    await h.poll();
    expect([h.woken(), h.told().length, h.page(t.id)!.state]).toEqual([[], 1, "waiting"]);
    h.store.updateTicket(t.id, { priority: "urgent" }, "haley");
    await h.poll(NIGHT + MIN);
    expect(h.woken()).toEqual(["dana"]);
  });

  it("does nothing in support hours, for what already waited in the day, or when it's off", async () => {
    const h = await setup();
    h.ticket("megan", "urgent", Date.parse("2031-01-06T20:00:00Z"));
    await h.poll();
    h.ticket("alex", "urgent", Date.parse("2031-01-07T15:00:00Z"));
    await h.poll(Date.parse("2031-01-07T15:01:00Z"));
    h.store.updateOrg(h.org.id, { settings: { afterHours: { ...h.full, enabled: false } } });
    h.ticket("lynne");
    await h.poll();
    expect(h.mails).toEqual([]);
  });

  it("stops when someone has it, and starts again when they let go", async () => {
    const h = await setup();
    const t = h.ticket();
    await h.poll();
    h.store.updateTicket(t.id, { assignee: "Dana" }, "Dana");
    await h.poll(NIGHT + 20 * MIN);
    expect([h.woken(), h.page(t.id)]).toEqual([["dana"], expect.objectContaining({ state: "taken", taken_by: "Dana" })]);
    h.store.updateTicket(t.id, { assignee: "unassigned" }, "Dana");
    await h.poll(NIGHT + 30 * MIN);
    expect(h.woken()).toEqual(["dana", "dana"]);
    h.store.updateTicket(t.id, { status: "resolved" }, "Dana");
    await h.poll(NIGHT + 60 * MIN);
    expect([h.woken().length, h.page(t.id)!.state]).toEqual([2, "ended"]);
  });

  it("moves on at once when someone can't be reached or is away, and says when nobody can", async () => {
    const h = await setup();
    h.broken.add("dana@msp.example");
    const t = h.ticket();
    await h.poll();
    expect(h.woken()).toEqual(["lee"]);
    expect(h.store.listTicketEvents(t.id).map((e) => e.body)).toContain("Outside support hours: couldn't reach Dana. Check their chat account and pager address.");
    h.store.updateTechnician(h.lee.id, { workingHours: { ...WEEK, awayUntil: "2031-02-01" } });
    const other = h.ticket("alex");
    await h.poll(NIGHT + MIN);
    expect(h.store.listTicketEvents(other.id).filter((e) => e.body.includes("couldn't reach Dana"))).toHaveLength(1);
    expect(h.page(other.id)!.state).toBe("asking");
    await h.poll(NIGHT + 16 * MIN);
    expect(h.page(other.id)!.state).toBe("unanswered");
    expect(h.told("alex")).toEqual([expect.stringContaining("will pick this up")]);
  });

  it("tries again after an outage, and one ticket that fails doesn't stop the next", async () => {
    const h = await setup();
    h.broken.add("dana@msp.example").add("lee@pager.example");
    h.ticket();
    await h.poll();
    expect([h.woken(), h.told()]).toEqual([[], [expect.stringContaining("will pick this up")]]);
    h.ticket("megan");
    await h.poll(NIGHT + MIN);
    h.broken.clear();
    // Neither ticket has woken anyone yet, so a third from Megan isn't held back.
    h.ticket("megan");
    await h.poll(NIGHT + 2 * MIN);
    expect(h.woken()).toEqual(["dana"]);
    h.mails.length = 0;
    await h.poll(NIGHT + 15 * MIN);
    expect([h.woken(), h.told().length]).toEqual([["dana"], 1]);
    // Megan's two are used up now, so the one that was still trying waits after all.
    await h.poll(NIGHT + 16 * MIN);
    expect(h.mails.filter((m) => m.subject.includes("needs you"))).toHaveLength(1);
    h.mails.length = 0;

    const bad = h.ticket("alex");
    h.ticket("lynne");
    const pages = h.scheduler["pages"]! as never as { handle: (...a: never[]) => Promise<void> };
    const real = pages.handle.bind(pages);
    pages.handle = (async (...a: never[]) => { if ((a[2] as { id: string }).id === bad.id) throw new Error("boom"); return real(...a); }) as never;
    await h.poll(NIGHT + 17 * MIN);
    expect(h.woken()).toEqual(["lee", "dana"]);
  });

  it("wakes someone for what came up in the last hour of support", async () => {
    const h = await setup();
    const t = h.ticket("megan", "urgent", Date.parse("2031-01-06T22:58:00Z"));
    h.ticket("alex", "urgent", Date.parse("2031-01-06T21:58:00Z"));
    await h.poll();
    expect([h.woken(), h.page(t.id)!.state]).toEqual([["dana"], "asking"]);
  });

  it("tells someone whose ticket a technician typed in, and says when nobody could be reached", async () => {
    const h = await setup({ ...closed(), waitMinutes: 15 });
    h.broken.add("dana@msp.example").add("lee@pager.example");
    const t = h.ticket("megan", "urgent", Date.now(), "portal");
    await h.poll(Date.now());
    await h.poll(Date.now() + 15 * MIN);
    expect(h.told()).toHaveLength(1);
    expect((await h.app.inject({ url: `/api/tickets/${t.id}` })).json().page.state).toBe("unreached");
    const test = () => h.app.inject({ method: "POST", url: `/api/technicians/${h.lee.id}/test-page` });
    expect((await test()).statusCode).toBe(409);
    h.broken.clear();
    expect((await test()).statusCode).toBe(200);
  });

  it("stops waking people again and again for one ticket", async () => {
    const h = await setup();
    const t = h.ticket();
    for (let i = 0; i < 12; i++) {
      h.store.updateTicket(t.id, { assignee: "unassigned" }, "Dana");
      await h.poll(NIGHT + 2 * i * MIN);
      h.store.updateTicket(t.id, { assignee: "Dana" }, "Dana");
      await h.poll(NIGHT + (2 * i + 1) * MIN);
    }
    expect(h.mails.filter((m) => m.subject.includes("needs you"))).toHaveLength(4);
    expect(h.mails.filter((m) => m.subject.includes("more tickets are waiting"))).toHaveLength(1);
  });

  it("limits how many tickets wake someone, and counts alerts apart", async () => {
    const h = await setup();
    for (let i = 0; i < 3; i++) h.ticket("megan");
    await h.poll();
    expect(h.woken()).toHaveLength(3); // two tickets, and one message about the limit
    expect(h.mails.filter((m) => m.subject.includes("more tickets are waiting"))).toHaveLength(1);
    for (let i = 0; i < 4; i++) h.ticket(`user${i}`);
    h.ticket("", "urgent", NIGHT - MIN, "monitoring");
    await h.poll(NIGHT + MIN);
    expect(h.woken()).toHaveLength(3 + 3 + 1);
  });

  it("hands over to the channel when support opens, and doesn't wake anyone for an older night", async () => {
    const h = await setup();
    const t = h.ticket();
    await h.poll();
    const seen: string[] = [];
    h.scheduler["pages"]!["remindChannel" as never] = ((ticket: { id: string }) => seen.push(ticket.id)) as never;
    await h.poll(Date.parse("2031-01-07T13:01:00Z"));
    await h.poll(Date.parse("2031-01-08T02:00:00Z"));
    expect([seen, h.woken(), h.page(t.id)!.state]).toEqual([[t.id], ["dana"], "ended"]);
  });

  it("lists once what waited, if the client wants that", async () => {
    for (const morningList of [true, false]) {
      const h = await setup({ morningList });
      const [woke, low, gone] = [h.ticket(), h.ticket("grady", "low"), h.ticket("lynne", "normal")];
      await h.poll();
      h.store.updateTicket(gone.id, { status: "resolved" }, "Dana");
      const [single, lists]: [string[], string[][]] = [[], []];
      const pages = h.scheduler["pages"]! as unknown as Record<string, unknown>;
      pages.remindChannel = (t: { id: string }) => single.push(t.id);
      pages.morningList = (_: unknown, tickets: Array<{ id: string }>) => lists.push(tickets.map((t) => t.id));
      for (const t of ["13:01", "13:02"]) await h.poll(Date.parse(`2031-01-07T${t}:00Z`));
      expect([single, lists]).toEqual([[woke.id], morningList ? [[low.id]] : []]);
      await h.app.close();
      close = null;
    }
  });

  it("asks for a change that waits for approval, and for new tickets while Haley is paused", async () => {
    const h = await setup();
    const t = h.store.createTicket({ orgId: h.org.id, title: "x", requesterName: "Megan", requesterEmail: "megan@contoso.example", channel: "email", assurance: "email" });
    h.store.updateTicket(t.id, { priority: "urgent" }, "haley");
    const run = h.store.createRun({ orgId: h.org.id, ticketId: t.id, kind: "ticket", mode: "live", title: "x", instruction: "", createdBy: "haley" });
    const propose = (id: string, when: number) => {
      const a = h.store.createAction({ runId: run.id, orgId: h.org.id, toolUseId: id, tool: "x", input: {}, risk: "write", description: "x", rationale: "", status: "pending_approval", approvers: ["Lee"] });
      h.db.prepare("UPDATE actions SET created_at = ? WHERE id = ?").run(new Date(when).toISOString(), a.id);
      return a;
    };
    const first = propose("a", NIGHT - MIN);
    await h.poll();
    expect(h.mails[0].text).toContain("Only Lee can approve it.");
    // Lee takes it, decides, and the next change goes to Lee first.
    expect(h.store.takePage(h.page(t.id)!.id, "Lee", "approval")).toBe(true);
    h.db.prepare("UPDATE pages SET taken_at = ?").run(new Date(NIGHT + MIN).toISOString());
    await h.poll(NIGHT + 20 * MIN);
    expect(h.woken()).toEqual(["dana"]);
    h.store.finishAction(first.id, { status: "executed" });
    propose("b", NIGHT + 25 * MIN);
    await h.poll(NIGHT + 26 * MIN);
    expect(h.woken()).toEqual(["dana", "lee"]);

    h.store.updateOrg(h.org.id, { settings: { paused: true } });
    const paused = h.store.createTicket({ orgId: h.org.id, title: "y", requesterName: "Alex", requesterEmail: "alex@contoso.example", channel: "email", assurance: "email" });
    h.store.updateTicket(paused.id, { priority: "urgent", assignee: "unassigned" }, "system");
    h.db.prepare("UPDATE tickets SET created_at = ? WHERE id = ?").run(new Date(NIGHT).toISOString(), paused.id);
    await h.poll(NIGHT + 30 * MIN);
    expect(h.page(paused.id)!.state).toBe("asking");
  });
});

describe("the routes", () => {
  const as = (who: string) => ({ "x-haley-user": who });

  it("gives the ticket to the first who presses, and a suggestion doesn't count as having it", async () => {
    const h = await setup(closed());
    h.store.setHelpdeskSettings({ autoAssignOnEscalation: "suggested" });
    const t = h.ticket("megan", "urgent", Date.now());
    onEscalated(h.store, h.store.getTicket(t.id)!, "in_progress", "haley");
    expect(h.store.getTicket(t.id)!.assignee).toBe("unassigned");
    await h.poll(Date.now());
    const get = async () => (await h.app.inject({ url: `/api/tickets/${t.id}` })).json().page;
    expect(await get()).toEqual({ state: "asking", kind: "escalated" });
    const take = (who: string) => h.app.inject({ method: "POST", url: `/api/tickets/${t.id}/take`, headers: as(who) });
    expect((await take("Lee")).statusCode).toBe(200);
    expect(h.store.getTicket(t.id)!.assignee).toBe("Lee");
    expect((await take("Dana")).json().error).toBe("Lee already has this.");
    expect(await get()).toBeNull();
  });

  it("gives the ticket over when a change that waited was escalated before someone pressed", async () => {
    const h = await setup(closed());
    const t = h.ticket("megan", "urgent", Date.now());
    h.store.updateTicket(t.id, { status: "in_progress" }, "haley");
    const run = h.store.createRun({ orgId: h.org.id, ticketId: t.id, kind: "ticket", mode: "live", title: "x", instruction: "", createdBy: "haley" });
    const propose = () => h.store.createAction({ runId: run.id, orgId: h.org.id, toolUseId: "a", tool: "x", input: {}, risk: "write", description: "x", rationale: "", status: "pending_approval", approvers: [] });
    propose();
    await h.poll(Date.now());
    const shown = async () => (await h.app.inject({ url: `/api/tickets/${t.id}` })).json().page;
    expect(await shown()).toEqual({ state: "asking", kind: "approval" });
    h.store.escalateTicket(t.id, "system");
    expect(await shown()).toEqual({ state: "asking", kind: "escalated" });
    expect((await h.app.inject({ method: "POST", url: `/api/tickets/${t.id}/take`, headers: as("Dana") })).statusCode).toBe(200);
    expect(h.store.getTicket(t.id)!.assignee).toBe("Dana");
    await h.poll(Date.now() + 20 * MIN);
    expect(h.woken()).toEqual(["dana"]);

    // Pressed first and escalated afterwards: Dana is still deciding, so nobody is woken again.
    const late = h.ticket("alex", "urgent", Date.now());
    h.store.updateTicket(late.id, { status: "in_progress" }, "haley");
    const run2 = h.store.createRun({ orgId: h.org.id, ticketId: late.id, kind: "ticket", mode: "live", title: "x", instruction: "", createdBy: "haley" });
    h.store.createAction({ runId: run2.id, orgId: h.org.id, toolUseId: "b", tool: "x", input: {}, risk: "write", description: "x", rationale: "", status: "pending_approval", approvers: [] });
    await h.poll(Date.now());
    await h.app.inject({ method: "POST", url: `/api/tickets/${late.id}/take`, headers: as("Dana") });
    h.store.escalateTicket(late.id, "system");
    await h.poll(Date.now() + MIN);
    expect(h.woken()).toEqual(["dana", "dana"]);
    expect(h.store.getTicket(late.id)!.assignee).toBe("Dana");
  });

  it("checks the plan, and limits test messages", async () => {
    const h = await setup();
    const save = (more: object) => h.app.inject({ method: "PATCH", url: `/api/orgs/${h.org.id}`, payload: { settings: { afterHours: { ...h.full, ...more } } } });
    expect((await save({})).statusCode).toBe(200);
    expect((await save({ morningList: true, rota: { from: "2031-01-06", cover: { "2031-01-13": h.lee.id } } })).json().settings.afterHours).toMatchObject({ morningList: true, rota: { cover: { "2031-01-13": h.lee.id } } });
    for (const bad of [{ onCall: [] }, { onCall: ["nobody"] }, { hours: { tz: "UTC", days: {} } }, { waitMinutes: 1 }, { phone: "call me" }, { rota: { from: "soon", cover: {} } }, { rota: { from: "2031-01-06", cover: { "2031-01-13": "nobody" } } }]) expect((await save(bad)).statusCode).toBe(400);
    const test = () => h.app.inject({ method: "POST", url: `/api/technicians/${h.lee.id}/test-page` });
    expect((await test()).json()).toEqual({ ways: ["email"] });
    expect(h.woken()).toEqual(["lee"]);
    expect((await test()).statusCode).toBe(429);
  });
});
