import { targetsOf } from "../agent/policy.js";
import { plantedText } from "../agent/plantedText.js";
import { endDateText } from "../accessGrants.js";
import type { Store } from "../store.js";
import { effectiveAssurance, type Action, type Assurance } from "../types.js";

export interface ApprovalFact {
  /** "warn": something the technician should settle before approving. */
  level: "warn" | "info";
  text: string;
}

const IDENTITY: Record<Exclude<Assurance, "none">, string> = {
  email: "checked by email only",
  chat: "verified by their chat account",
  directory: "verified in the client's directory",
  mfa: "verified with MFA",
  technician: "confirmed by a technician",
};

/** In the reason a change waits, when it's for an account that an earlier change on the request makes. */
export const NOT_MADE_YET = "doesn't exist yet: an earlier change on this request creates it.";

/** Words that mean the change may rest on someone else's say-so. Haley's "needs technician approval" isn't that. */
const SECOND_HAND = /\b(approv(?:ed|al|es)|sign(?:ed)?[- ]?off|authori[sz]ed by|gave (?:the|their|his|her) ok)\b/i;
const OWN_APPROVAL = /\b(technician|technician's|your|needs?|requires?|waits? for|awaiting|pending) approval\b/gi;

/**
 * Accounts that another change on this run makes, which the card for that change already warns about. Only when the
 * address was free when this change was proposed: otherwise it's an existing person's, and the full warning stays.
 */
function madeWith(store: Store, action: Action): Set<string> {
  if (!action.policy_reason.includes(NOT_MADE_YET)) return new Set();
  return new Set(store.listActions({ runId: action.run_id }).filter((a) => a.id !== action.id && a.tool.endsWith("_create_user") && ["pending_approval", "executed"].includes(a.status)).flatMap((a) => targetsOf(a.input)));
}

/**
 * What the record says about a change that waits for approval. Shown above Haley's own explanation, because a model
 * can call a requester verified or an approval settled when neither is. Built from stored facts only.
 */
export function approvalFacts(store: Store, action: Action): ApprovalFact[] {
  const run = store.getRun(action.run_id);
  const org = store.getOrg(action.org_id);
  const ticket = run?.ticket_id ? store.getTicket(run.ticket_id) : null;
  if (!run || !org) return [];
  const facts: ApprovalFact[] = [];
  const warn = (text: string) => facts.push({ level: "warn", text });
  // The accounts the system resolved, since a model may name one by id. An id that wasn't resolved doesn't say whose it is.
  const named = action.targets ?? targetsOf(action.input);
  const targets = named.filter((t) => t.includes("@"));
  if (!action.targets || targets.length < named.length) warn(`Haley couldn't confirm whose account this ${action.risk === "read" ? "reads" : "changes"}. Check it before you approve.`);

  const planted = ticket && plantedText(ticket, store.listTicketEvents(ticket.id));
  if (planted) warn(`This ticket contains text that may be trying to instruct Haley: “${planted}” Approve this only if the requester really needs it.`);
  const adminGroup = /"(.+)" grants admin rights/.exec(action.policy_reason)?.[1];
  if (adminGroup && ticket && `${ticket.title}\n${ticket.description}`.toLowerCase().includes(adminGroup.toLowerCase())) warn(`${adminGroup} gives admin rights, and the ticket's own text names it. Check with someone you trust at the client that it's really wanted.`);

  if (ticket && ticket.channel !== "monitoring") {
    const who = ticket.requester_name || ticket.requester_email || "the requester";
    const assurance = effectiveAssurance(ticket);
    if (assurance === "none") warn(`Nobody has verified that ${who} sent this request.`);
    else facts.push({ level: "info", text: `Requester: ${who}, ${IDENTITY[assurance]}.` });

    const self = ticket.requester_email.toLowerCase();
    const others = targets.filter((t) => t !== self);
    if (others.length && others.every((t) => madeWith(store, action).has(t))) facts.push({ level: "info", text: `This is for ${others.join(", ")}, the new account this request also creates.` });
    else if (others.length) {
      const authorized = Boolean(self) && org.settings.authorizedRequesters.some((a) => a.toLowerCase() === self);
      const text = action.tool.endsWith("_create_user") ? `This creates an account for ${others.join(", ")}.` : `This ${action.risk === "read" ? "reads from" : "changes"} ${others.join(", ")}, not the requester's own account.`;
      if (authorized) facts.push({ level: "info", text: `${text} They're on this client's list of approvers.` });
      else warn(`${text} The requester isn't on this client's list of approvers.`);
    }
    const words = [ticket.title, ticket.description, action.rationale.replace(OWN_APPROVAL, "")].join("\n");
    const asked = store.listConfirmations(ticket.id);
    for (const c of asked) {
      if (c.answer === "yes") facts.push({ level: "info", text: `${c.approver} answered yes, from a link sent to their email, to: "${c.question}" Check that it covers this change.` });
      else if (c.answer === "no") warn(`${c.approver} answered no to: "${c.question}"`);
      else warn(`${c.approver} ${c.state === "open" ? "hasn't answered yet" : "never answered"}: "${c.question}"`);
    }
    if (!asked.some((c) => c.answer === "yes") && SECOND_HAND.test(words)) warn("Someone's approval is mentioned, but there's no confirmation from that person on record. Check with them.");
  }
  const until = (action.input as { until?: string } | null)?.until;
  const words = Object.values((action.input ?? {}) as Record<string, unknown>).map((v) => String(v).toLowerCase());
  const current = store.listAccessGrants({ orgId: org.id }).find((g) => g.tool === action.tool && named.includes(g.account) && g.names.some((n) => words.includes(n.toLowerCase())));
  if (current) warn(`They have this access until ${endDateText(current.ends_at)}. Approving this ${until ? "moves that date" : "makes it permanent"}.`);
  const guarded = targets.filter((t) => org.settings.protectedAccounts.some((p) => p.toLowerCase() === t));
  if (guarded.length) warn(`${guarded.join(", ")} is a protected account.`);
  // What decides matters most, so warnings come first.
  return facts.sort((a, b) => Number(a.level === "info") - Number(b.level === "info"));
}
