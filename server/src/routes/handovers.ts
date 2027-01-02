import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Store } from "../store.js";
import type { ViewerPrivacy } from "../viewerPrivacy.js";

/** What a person still has to pass on for one ticket, or for one task without a ticket. */
export interface Handover {
  ticket: { id: string; number: number; title: string; org_name: string } | null;
  run: { id: string; title: string; org_name: string } | null;
  /** Since when a reply has been waiting, because it couldn't be sent. */
  replySince: string | null;
  credentials: Array<{ actionId: string; description: string }>;
}

interface Options {
  store: Store;
  actor: (req: FastifyRequest) => string;
  viewerPrivacy: (req: FastifyRequest) => ViewerPrivacy | null;
  notFound: (what: string) => Error;
}

/** Passwords and replies that Haley couldn't deliver: they stay listed until a technician says they passed them on. */
export function registerHandovers(app: FastifyInstance, { store, actor, viewerPrivacy, notFound }: Options): void {
  app.get("/api/handovers", async (req): Promise<Handover[]> => {
    const orgs = new Map(store.listOrgs().map((o) => [o.id, o.name]));
    const hidden = viewerPrivacy(req);
    const found = new Map<string, Handover>();
    const forTicket = (id: string) => {
      const t = store.getTicket(id)!;
      if (!found.has(id)) found.set(id, { ticket: { id, number: t.number, title: t.title, org_name: orgs.get(t.org_id) ?? "" }, run: null, replySince: t.untold_since, credentials: [] });
      return found.get(id)!;
    };
    for (const secret of store.listUndeliveredSecrets()) {
      const run = store.getRun(secret.run_id)!;
      if (!run.ticket_id && !found.has(run.id)) found.set(run.id, { ticket: null, run: { id: run.id, title: run.title, org_name: orgs.get(run.org_id) ?? "" }, replySince: null, credentials: [] });
      const entry = run.ticket_id ? forTicket(run.ticket_id) : found.get(run.id)!;
      entry.credentials.push({ actionId: secret.id, description: (hidden ? hidden.action(secret) : secret).description });
    }
    for (const t of store.listUntoldTickets()) forTicket(t.id);
    return [...found.values()];
  });

  /** A technician passed the reply on another way, such as by phone. */
  app.post<{ Params: { id: string } }>("/api/tickets/:id/told", async (req) => {
    const ticket = store.getTicket(req.params.id);
    if (!ticket) throw notFound("Ticket");
    if (ticket.untold_since) {
      store.recordReply(ticket.id, true);
      store.addTicketEvent(ticket.id, "action", actor(req), "Passed the reply on to the requester", { handedOver: true });
      store.audit({ orgId: ticket.org_id, actor: actor(req), action: "reply.passed_on", target: ticket.id });
    }
    return { ok: true };
  });

  /** A technician gave the credentials of one change to their owner. */
  app.post<{ Params: { id: string } }>("/api/actions/:id/handed-over", async (req) => {
    const action = store.getAction(req.params.id);
    if (!action?.has_secrets) throw notFound("Secret");
    if (store.markHandedOver(action.id)) {
      const ticketId = store.getRun(action.run_id)?.ticket_id;
      if (ticketId) store.addTicketEvent(ticketId, "action", actor(req), `Handed over the credentials: ${action.description}`, { handedOver: true, actionId: action.id });
      store.audit({ orgId: action.org_id, actor: actor(req), action: "secret.handed_over", target: action.id });
      // The requester already confirmed the fix, so this was all that kept the ticket open.
      const ticket = ticketId ? store.getTicket(ticketId) : null;
      if (ticket?.status === "resolved" && ticket.resolution_confirmed_at && !ticket.untold_since && !store.listUndeliveredSecrets(ticket.id).length) {
        store.updateTicket(ticket.id, { status: "closed" }, actor(req));
      }
    }
    return { ok: true };
  });
}
