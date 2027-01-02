import type { ReplyDelivery } from "./channels/types.js";
import { hasLink } from "./approvals/message.js";
import type { Confirmation, Store } from "./store.js";
import type { Ticket } from "./types.js";

/** How long an approver has to answer before a technician takes over. */
export const CONFIRMATION_TTL_MS = 24 * 3_600_000;
/** Haley's words reach someone outside the ticket, and a requester can push her to send them, so both are capped. */
export const MAX_ASKS_PER_TICKET = 3;
export const MAX_ASKS_PER_APPROVER_PER_DAY = 5;

/** Emails one of the client's listed approvers a link to answer yes or no. Throws with the reason when it can't. */
export async function askApprover(store: Store, hub: Pick<ReplyDelivery, "askApprover">, input: { ticket: Ticket; runId: string; approver: string; question: string }): Promise<Confirmation> {
  const { ticket, runId, question } = input;
  const approver = input.approver.trim().toLowerCase();
  const settings = store.getOrg(ticket.org_id)?.settings;
  const named = (settings?.policyRules ?? []).filter((r) => r.enabled && r.effect === "approve").flatMap((r) => r.confirmBy ?? []);
  const listed = [...(settings?.authorizedRequesters ?? []), ...named].some((a) => a.toLowerCase() === approver);
  if (!listed) throw new Error("Not asked: that person isn't on this client's list of approvers. A technician has to confirm it with them, so say so in your summary.");
  if (approver === ticket.requester_email.toLowerCase()) throw new Error("Not asked: that's the requester, and nobody can confirm their own request here.");
  // A requester can push her to ask, so the email must not carry anything they'd want someone to click.
  if (hasLink(question)) throw new Error("Not asked: a question can't contain links or web addresses. Say it in words.");
  const asked = store.listConfirmations(ticket.id);
  if (asked.some((c) => c.approver === approver && c.state === "open")) throw new Error("Not asked again: they already have a question from this ticket. You'll get the ticket back when they answer.");
  if (asked.length >= MAX_ASKS_PER_TICKET) throw new Error("Not asked: this ticket has used up its questions to approvers. Leave it to a technician.");
  if (store.countConfirmationsSince(ticket.org_id, approver, new Date(Date.now() - 86_400_000).toISOString()) >= MAX_ASKS_PER_APPROVER_PER_DAY) {
    throw new Error("Not asked: they've had several questions today. Leave it to a technician.");
  }
  const { confirmation, token } = store.createConfirmation({ orgId: ticket.org_id, ticketId: ticket.id, runId, approver, question, ttlMs: CONFIRMATION_TTL_MS });
  const sent = await hub.askApprover(ticket, approver, question, token);
  if (!sent.delivered) {
    store.deleteConfirmation(confirmation.id);
    throw new Error(`Not asked: ${sent.detail} A technician has to ask them, so say so in your summary.`);
  }
  store.addTicketEvent(ticket.id, "agent_note", "haley", `Asked ${approver} to confirm: ${question}`, { runId, confirmation: confirmation.id });
  store.audit({ orgId: ticket.org_id, actor: "haley", action: "confirmation.asked", target: ticket.id, detail: { approver } });
  return confirmation;
}

/** Questions nobody answered in time go to a technician, unless one already has the ticket, it's done, or someone else said yes. */
export function expireConfirmations(store: Store, nowMs: number): string[] {
  const escalated: string[] = [];
  for (const c of store.expireConfirmations(new Date(nowMs).toISOString())) {
    const ticket = store.getTicket(c.ticket_id);
    if (!ticket) continue;
    store.audit({ orgId: c.org_id, actor: "scheduler", action: "confirmation.expired", target: ticket.id, detail: { approver: c.approver } });
    const text = `${c.approver} didn't answer Haley's question within a day.`;
    // Someone else's yes settles it, unless a client rule needs this person's side of it and nobody on that rule agreed.
    const agreed = store.listConfirmations(ticket.id).filter((other) => other.answer === "yes").map((other) => other.approver);
    const needed = (store.getOrg(c.org_id)?.settings.policyRules ?? []).filter((r) => r.enabled && r.effect === "approve").map((r) => (r.confirmBy ?? []).map((p) => p.toLowerCase())).filter((people) => people.includes(c.approver));
    const settled = agreed.length > 0 && needed.every((people) => people.some((p) => agreed.includes(p)));
    if (settled || ["escalated", "resolved", "closed"].includes(ticket.status) || !["haley", "unassigned"].includes(ticket.assignee)) {
      store.addTicketEvent(ticket.id, "agent_note", "scheduler", text, { confirmation: c.id });
      continue;
    }
    store.updateTicket(ticket.id, { status: "escalated", assignee: "unassigned" }, "scheduler");
    store.addTicketEvent(ticket.id, "escalation", "scheduler", `${text} Check with them, and check whether anything temporary on this ticket should be removed.`, { confirmation: c.id });
    escalated.push(ticket.id);
  }
  return escalated;
}
