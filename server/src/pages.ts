import type { ReplyDelivery } from "./channels/types.js";
import { heldByPerson, type Page, type Store } from "./store.js";
import type { AfterHoursPlan, Org, Technician, Ticket } from "./types.js";
import { isAway, localDate, supportState } from "./workingHours.js";

const DAY = 86_400_000;
const HOUR = 3_600_000;
const ROUNDS = 2;
/** Tickets that may wake someone in 24 hours. Anyone can write "urgent", so text in a ticket can't wake people all night. */
export const PAGE_LIMITS = { client: 5, requester: 2, alerts: 5 };
/** How often one ticket can start asking in a night, such as for one change after another. */
export const STARTS_PER_NIGHT = 4;

/** Sends one message to one technician, and says over what ("Slack", "email"). Empty when nothing got through. */
export type SendPage = (technician: Technician, subject: string, text: string) => Promise<string[]>;

/** Why a ticket needs a person now, and since when. */
interface Need {
  kind: Page["kind"];
  at: string;
  approvers: string[];
}

export const afterHours = (org: Org, nowMs = Date.now()): { plan: AfterHoursPlan; night: string; opens: string } | null => {
  const plan = org.settings.afterHours;
  if (!plan?.enabled) return null;
  const state = supportState(plan, nowMs);
  return state.open ? null : { plan, night: state.night, opens: state.opens };
};

/**
 * Technician ids in the order to ask them. With a rota, a night belongs to the week of its last evening, so nobody
 * changes over in the middle of a night or a weekend: one that ends on Monday morning is still last week's. A gap within one day, such as a lunch break, belongs to that day.
 */
export function onCallOrder(plan: AfterHoursPlan, nowMs = Date.now()): string[] {
  const list = [...new Set(plan.onCall)];
  if (!plan.rota || !list.length) return list;
  const state = supportState(plan, nowMs);
  const day = Date.parse(state.open ? localDate(nowMs, plan.hours.tz) : state.day);
  const from = Date.parse(plan.rota.from);
  // Before the first week, it's as if that one had started.
  const week = Math.max(0, Math.floor((day - from) / (7 * DAY)));
  const turn = [...list.slice(week % list.length), ...list.slice(0, week % list.length)];
  const cover = plan.rota.cover[new Date(from + week * 7 * DAY).toISOString().slice(0, 10)];
  return cover ? [cover, ...turn.filter((id) => id !== cover)] : turn;
}

/** Who can be asked now, in order. Their own working hours don't count: being on call is the point. */
export function onCallNow(store: Store, plan: AfterHoursPlan, nowMs = Date.now()): Technician[] {
  return onCallOrder(plan, nowMs).flatMap((id) => {
    const t = store.getTechnician(id);
    return t && t.active && t.role !== "viewer" && !isAway(t.working_hours, nowMs) ? [t] : [];
  });
}

/**
 * Wakes the person on call when a ticket needs someone outside the client's support hours, and tells the requester
 * what to expect. Looks at how tickets stand rather than listening for changes, so a raised priority, a ticket someone
 * let go of and a restart are all handled the same way. No model is involved.
 */
export class Pages {
  constructor(
    private readonly store: Store,
    private readonly send: SendPage,
    private readonly delivery: Pick<ReplyDelivery, "deliverReply">,
    /** Posts to the client's Slack or Teams channel when support opens and nobody has it. */
    private readonly remindChannel: (ticket: Ticket, reason: string) => void,
    private readonly link: (path: string) => string | null,
    /** Lists what waited in the same channel, if the client wants that. */
    private readonly morningList: (org: Org, tickets: Ticket[]) => void = () => {},
  ) {}

  async poll(nowMs = Date.now()): Promise<void> {
    for (const org of this.store.listOrgs()) {
      try {
        await this.sweep(org, nowMs);
      } catch (err) {
        this.store.audit({ orgId: org.id, actor: "system", action: "page.failed", target: org.id, detail: { error: err instanceof Error ? err.message : String(err) } });
      }
    }
  }

  private async sweep(org: Org, nowMs: number) {
    const now = afterHours(org, nowMs);
    const open = this.store.openPages(org.id);
    const waited: Ticket[] = [];
    for (const page of open) {
      if (now && page.night === now.night) continue;
      const ticket = this.store.getTicket(page.ticket_id);
      this.store.updatePage(page.id, { state: "ended" });
      const unanswered = page.state === "asking" || page.state === "unanswered";
      // Not when the hours were changed during the night: support hasn't opened then.
      if (!now && ticket && unanswered && org.settings.afterHours?.enabled && this.needOf(org, ticket)) this.remindChannel(ticket, "Support hours have started, and nobody took this during the night.");
      else if (!now && ticket && page.state === "waiting" && org.settings.afterHours?.enabled && org.settings.afterHours.morningList && this.needOf(org, ticket)) waited.push(ticket);
    }
    if (waited.length) this.morningList(org, waited);
    if (!now) return;

    const needs = new Map<string, { ticket: Ticket; need: Need }>();
    for (const ticket of this.store.ticketsForPaging(org.id)) {
      const need = this.needOf(org, ticket);
      if (need) needs.set(ticket.id, { ticket, need });
    }
    for (const page of open) {
      if (page.night !== now.night || needs.has(page.ticket_id)) continue;
      const ticket = this.store.getTicket(page.ticket_id);
      const taken = heldByPerson(ticket) ? ticket!.assignee : null;
      if (page.state !== "taken") this.store.updatePage(page.id, taken ? { state: "taken", taken_by: taken, taken_at: new Date(nowMs).toISOString() } : { state: "ended" });
    }
    for (const { ticket, need } of needs.values()) {
      // One ticket that fails mustn't keep the others from waking someone.
      await this.handle(org, now, ticket, need, nowMs).catch((err) => this.store.audit({ orgId: org.id, actor: "system", action: "page.failed", target: ticket.id, detail: { error: err instanceof Error ? err.message : String(err) } }));
    }
  }

  private needOf(org: Org, ticket: Ticket): Need | null {
    if (["resolved", "closed"].includes(ticket.status) || heldByPerson(ticket)) return null;
    if (ticket.status === "escalated") return { kind: "escalated", at: this.store.escalatedAt(ticket.id) ?? ticket.updated_at, approvers: [] };
    const [waiting] = this.store.pendingForTicket(ticket.id);
    if (waiting) return { kind: "approval", at: waiting.created_at, approvers: waiting.approvers };
    // While Haley is paused, every new ticket is a person's.
    if (org.settings.paused && ticket.assignee === "unassigned" && ticket.status === "new") return { kind: "escalated", at: ticket.created_at, approvers: [] };
    return null;
  }

  private async handle(org: Org, now: NonNullable<ReturnType<typeof afterHours>>, ticket: Ticket, need: Need, nowMs: number) {
    const { plan, night } = now;
    let page = this.store.getPage(ticket.id, night);
    if (!page) {
      // What already waited during the day was the team's to see then, except in the last hour, when they may have left.
      const at = Date.parse(need.at);
      const tonight = (ms: number) => { const s = supportState(plan, ms); return !s.open && s.night === night; };
      if (!tonight(at) && !(supportState(plan, at).open && tonight(at + HOUR))) return;
      page = this.store.createPage({ orgId: org.id, ticketId: ticket.id, night, kind: need.kind });
    } else if (page.state === "ended" || (page.state === "taken" && !this.stillDeciding(ticket, page))) {
      // Something new came up, or whoever took it let it go again.
      this.store.updatePage(page.id, { state: "waiting", kind: need.kind, asks: 0, next_at: null, limited: false });
      page = this.store.getPage(ticket.id, night)!;
    }

    if (page.state === "taken" && page.taken_by && need.kind === "escalated") {
      // Whoever is deciding its change has the ticket too, now that it needs a person.
      this.store.updateTicket(ticket.id, { assignee: page.taken_by }, "system");
      this.store.updatePage(page.id, { kind: "escalated" });
      return this.note(ticket, `${page.taken_by} already had its change, so the ticket is theirs too.`);
    }

    if (page.state === "waiting") {
      const wakes = plan.wakePriorities.includes(ticket.priority) || (plan.wakeVip && Boolean(ticket.flags.vip));
      if (!wakes) return this.tell(now, ticket, page, "waiting");
      if (page.limited) return;
      const often = page.starts >= STARTS_PER_NIGHT;
      if (often || (!page.first_asked_at && this.overLimit(org, ticket, nowMs))) return this.hold(org, now, ticket, page, often, nowMs);
      this.store.updatePage(page.id, { state: "asking", starts: page.starts + 1, next_at: new Date(nowMs).toISOString() });
      page = this.store.getPage(ticket.id, night)!;
    }
    if (page.state !== "asking" || !page.next_at || page.next_at > new Date(nowMs).toISOString()) return;
    // Checked again on each try until one gets through, or an outage that ends would let every waiting ticket wake someone.
    if (!page.first_asked_at && this.overLimit(org, ticket, nowMs)) return this.hold(org, now, ticket, page, false, nowMs);
    await this.ask(org, now, ticket, need, page, nowMs);
  }

  /** Over a limit: it waits until support opens. */
  private async hold(org: Org, now: NonNullable<ReturnType<typeof afterHours>>, ticket: Ticket, page: Page, often: boolean, nowMs: number) {
    this.store.updatePage(page.id, { state: "waiting", limited: true, next_at: null });
    this.note(ticket, often ? `Nobody was woken again: Haley already started asking ${STARTS_PER_NIGHT} times for this ticket tonight. It waits until support opens.` : "Nobody was woken: too many tickets already woke someone in the last 24 hours. It waits until support opens.");
    await this.tell(now, ticket, page, "waiting");
    await this.tellLimit(org, now.plan, nowMs);
  }

  /** Whoever pressed "I've got it" for a change is still deciding it, even if the ticket was escalated since. */
  private stillDeciding(ticket: Ticket, page: Page): boolean {
    return page.kind === "approval" && this.store.pendingForTicket(ticket.id).some((a) => page.taken_at && a.created_at <= page.taken_at);
  }

  private async ask(org: Org, now: NonNullable<ReturnType<typeof afterHours>>, ticket: Ticket, need: Need, page: Page, nowMs: number) {
    let people = onCallNow(this.store, now.plan, nowMs);
    // Whoever took the last change on this ticket is up already.
    const up = need.kind === "approval" ? people.findIndex((t) => t.name.toLowerCase() === page.taken_by?.toLowerCase()) : -1;
    if (up > 0) people = [...people.slice(up), ...people.slice(0, up)];
    const url = this.link(`/tickets/${ticket.id}`);
    const text = [
      `${org.name}: ticket #${ticket.number} (${ticket.priority}) needs someone outside support hours.`,
      need.kind === "approval" ? `A change is waiting for approval.${need.approvers.length ? ` Only ${need.approvers.join(", ")} can approve it.` : ""}` : "",
      `Press "I've got it" on the ticket${url ? `: ${url}` : " in Haley."}`,
    ].filter(Boolean).join("\n");

    // Once each for now: if no message gets through to anyone, the next round waits, in case mail or chat comes back.
    let asks = page.asks;
    for (; asks < people.length * ROUNDS && asks < page.asks + people.length; asks++) {
      const person = people[asks % people.length];
      const nextAt = new Date(nowMs + now.plan.waitMinutes * 60_000).toISOString();
      // Claimed first: a message sent twice is worse than one that's late.
      if (!this.store.claimPage(page.id, asks, nextAt)) return;
      const ways = await this.send(person, `Haley: ${org.name} ticket #${ticket.number} needs you`, text).catch(() => [] as string[]);
      this.note(ticket, ways.length ? `Outside support hours: asked ${person.name} (${ways.join(", ")}).` : `Outside support hours: couldn't reach ${person.name}. Check their chat account and pager address.`);
      this.store.audit({ orgId: org.id, actor: "system", action: ways.length ? "page.sent" : "page.not_sent", target: ticket.id, detail: { technician: person.name, ways } });
      if (ways.length) {
        // Counts towards the limits only now: a ticket that reached nobody woke nobody.
        if (!page.first_asked_at) this.store.updatePage(page.id, { first_asked_at: new Date(nowMs).toISOString() });
        // They may have taken it while this was being sent.
        const current = this.store.getPage(ticket.id, now.night)!;
        if (current.state === "asking") await this.tell(now, ticket, current, "waking");
        return;
      }
    }
    if (this.store.getPage(ticket.id, now.night)?.state !== "asking") return;
    const reached = page.told === "waking";
    if (asks < people.length * ROUNDS) {
      this.note(ticket, `Outside support hours: no message reached anyone on call. Haley tries again in ${now.plan.waitMinutes} minutes.`, true);
      if (!reached) await this.tell(now, ticket, page, "waiting");
      return;
    }
    this.store.updatePage(page.id, { state: "unanswered", next_at: null });
    this.note(ticket, !people.length ? "Outside support hours: nobody is on call, so nobody was asked." : reached ? "Outside support hours: nobody on call answered, so Haley stopped asking." : "Outside support hours: no message reached anyone on call, so Haley stopped trying.", true);
    await this.tell(now, ticket, page, reached ? "unanswered" : "waiting");
  }

  private overLimit(org: Org, ticket: Ticket, nowMs: number): boolean {
    const recent = this.store.pagedSince(org.id, new Date(nowMs - DAY).toISOString());
    const alert = (t: { channel: string }) => t.channel === "monitoring";
    const same = recent.filter((r) => alert(r) === alert(ticket));
    if (alert(ticket)) return same.length >= PAGE_LIMITS.alerts;
    const who = (t: { requester_email: string; requester_name: string }) => (t.requester_email || t.requester_name).toLowerCase();
    return same.length >= PAGE_LIMITS.client || same.filter((r) => who(r) === who(ticket)).length >= PAGE_LIMITS.requester;
  }

  /** Once a day, so a real outage behind a flood of tickets isn't missed. */
  private async tellLimit(org: Org, plan: AfterHoursPlan, nowMs: number) {
    if (!this.store.claimPageLimitNotice(org.id, new Date(nowMs - DAY).toISOString(), new Date(nowMs).toISOString())) return;
    const url = this.link(`/tickets?status=open&orgId=${org.id}`);
    for (const person of onCallNow(this.store, plan, nowMs)) {
      const ways = await this.send(person, `Haley: more tickets are waiting at ${org.name}`, `${org.name}: more tickets need someone, but Haley won't wake you for each one, because too many already did in the last 24 hours. Look at the list${url ? `: ${url}` : " in Haley."}`).catch(() => [] as string[]);
      if (ways.length) return;
    }
  }

  private async tell(now: NonNullable<ReturnType<typeof afterHours>>, ticket: Ticket, page: Page, what: NonNullable<Page["told"]>) {
    if (page.told === what || (page.told === "unanswered" && what === "waiting")) return;
    this.store.updatePage(page.id, { told: what });
    if (ticket.channel === "monitoring" || (["portal", "api"].includes(ticket.channel) && !ticket.requester_email)) return;
    const { plan, opens } = now;
    const later = `Support opens again ${opens}.${plan.phone ? ` If it can't wait, call ${plan.phone}.` : ""}`;
    const text =
      what === "waking" ? plan.wakingText || "It's outside our support hours, so I've alerted the person on call. They'll follow up with you here."
      : what === "waiting" ? `${plan.waitingText || "It's outside our support hours, so our team will pick this up when they're back."} ${later}`
      : `I haven't been able to reach the person on call. Your request is waiting for our team. ${later}`;
    const delivery = await this.delivery.deliverReply(ticket, text);
    this.store.addTicketEvent(ticket.id, "reply", "haley", text, { auto: true, delivery });
  }

  private note(ticket: Ticket, text: string, error = false) {
    this.store.addTicketEvent(ticket.id, "agent_note", "scheduler", text, { paging: true, ...(error ? { error: true } : {}) });
  }

  /** For the ticket page, while nobody has it yet. */
  shown(ticketId: string): { state: Page["state"] | "unreached"; kind: Page["kind"] } | null {
    const ticket = this.store.getTicket(ticketId);
    const org = ticket && this.store.getOrg(ticket.org_id);
    const now = org && afterHours(org);
    const page = now && this.store.getPage(ticketId, now.night);
    const need = page && ["waiting", "asking", "unanswered"].includes(page.state) && this.needOf(org!, ticket!);
    return need ? { state: page.state === "unanswered" && page.told !== "unanswered" ? "unreached" : page.state, kind: need.kind } : null;
  }

  /** A technician pressed "I've got it". Says who has it when someone was first, or null when there's nothing to take. */
  take(ticketId: string, who: string): { ok: true } | { takenBy: string } | null {
    const ticket = this.store.getTicket(ticketId);
    const org = ticket && this.store.getOrg(ticket.org_id);
    const now = org && afterHours(org);
    const page = now && this.store.getPage(ticketId, now.night);
    if (!ticket || !page) return null;
    if (heldByPerson(ticket)) return { takenBy: ticket.assignee };
    // What it needs now, not what it was first asked for: a change that waited may have been escalated since.
    const need = this.needOf(org!, ticket);
    if (!need) return null;
    if (!this.store.takePage(page.id, who, need.kind)) {
      const current = this.store.getPage(ticketId, page.night)!;
      return current.state === "taken" && current.taken_by ? { takenBy: current.taken_by } : null;
    }
    // A change that waits for approval stays Haley's ticket: she still has to carry it out.
    if (need.kind === "escalated") this.store.updateTicket(ticketId, { assignee: who }, who);
    this.store.addTicketEvent(ticketId, "agent_note", who, `${who} has this.`, { paging: true });
    this.store.audit({ orgId: ticket.org_id, actor: who, action: "page.taken", target: ticketId });
    return { ok: true };
  }
}
