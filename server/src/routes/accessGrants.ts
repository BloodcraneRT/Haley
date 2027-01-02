import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { endDateProblem, endDateText, type AccessGrants } from "../accessGrants.js";
import { inputError } from "../inputError.js";
import type { AccessGrant, Store } from "../store.js";
import type { ViewerPrivacy } from "../viewerPrivacy.js";

const BUSY = "This access is being removed right now.";

interface Options {
  store: Store;
  grants: AccessGrants;
  actor: (req: FastifyRequest) => string;
  viewerPrivacy: (req: FastifyRequest) => ViewerPrivacy | null;
  fail: (status: number, message: string) => Error;
}

/** Access with an end date: the list, and what a technician can do about one. */
export function registerAccessGrants(app: FastifyInstance, { store, grants, actor, viewerPrivacy, fail }: Options): void {
  const read = <S extends z.ZodType>(schema: S, input: unknown): z.infer<S> => {
    const parsed = schema.safeParse(input ?? {});
    if (!parsed.success) throw fail(400, inputError(parsed.error));
    return parsed.data;
  };
  const live = (id: string): AccessGrant => {
    const grant = store.getAccessGrant(id);
    if (!grant) throw fail(404, "That access record doesn't exist.");
    if (grant.state === "ending") throw fail(409, BUSY);
    if (grant.state !== "active" && grant.state !== "check") throw fail(409, "This access has already ended.");
    return grant;
  };
  /** Giving more time is giving access, so the people a client rule named for the grant decide that too. Empty when this person may. */
  const moreTimeFrom = (req: FastifyRequest, grant: AccessGrant): string[] => {
    const approvers = store.getAction(grant.action_id)?.approvers ?? [];
    return approvers.some((a) => a.toLowerCase() === actor(req).toLowerCase()) ? [] : approvers;
  };
  const mayGiveMore = (req: FastifyRequest, grant: AccessGrant) => {
    const approvers = moreTimeFrom(req, grant);
    if (approvers.length) {
      throw fail(403, `Only ${approvers.join(", ")} can give this access more time (client policy).`);
    }
  };
  const note = (req: FastifyRequest, grant: AccessGrant, action: string, text: string) => {
    store.audit({ orgId: grant.org_id, actor: actor(req), action, target: grant.id, detail: { account: grant.account, resource: grant.resource } });
    if (grant.ticket_id) store.addTicketEvent(grant.ticket_id, "action", actor(req), text, { accessGrant: grant.id });
  };

  app.get("/api/access-grants", async (req) => {
    const q = read(z.object({ orgId: z.string().optional(), ticketId: z.string().optional() }), req.query);
    const orgs = new Map(store.listOrgs().map((o) => [o.id, o]));
    const hidden = viewerPrivacy(req);
    return store.listAccessGrants(q).map((grant) => {
      const { ids: _ids, names: _names, integration_id: _integration, ...g } = hidden ? hidden.accessGrant(grant) : grant;
      const ticket = g.ticket_id ? store.getTicket(g.ticket_id) : null;
      return { ...g, state: g.state === "ending" ? "active" : g.state, org_name: orgs.get(g.org_id)?.name ?? "", more_time_from: moreTimeFrom(req, grant), paused: Boolean(orgs.get(g.org_id)?.settings.paused), ticket: ticket ? { id: ticket.id, number: ticket.number, title: ticket.title } : null };
    });
  });

  app.patch<{ Params: { id: string } }>("/api/access-grants/:id", async (req) => {
    const { endsAt } = read(z.object({ endsAt: z.iso.datetime({ offset: true }) }), req.body);
    const grant = live(req.params.id);
    if (grant.state === "check") throw fail(409, "Nobody knows whether this access was given. Check it first, then remove or keep it.");
    if (Date.parse(endsAt) > Date.parse(grant.ends_at)) mayGiveMore(req, grant);
    const problem = endDateProblem(endsAt);
    if (problem) throw fail(400, problem);
    const ends = new Date(endsAt).toISOString();
    if (!store.moveAccessGrant(grant.id, ends)) throw fail(409, BUSY);
    note(req, grant, "access.moved", `${grant.account} now has access to "${grant.resource}" until ${endDateText(ends)}.`);
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>("/api/access-grants/:id/keep", async (req) => {
    const grant = live(req.params.id);
    mayGiveMore(req, grant);
    if (!store.endAccessGrant(grant.id, actor(req), "kept")) throw fail(409, BUSY);
    note(req, grant, "access.kept", `${grant.account} keeps access to "${grant.resource}" with no end date.`);
    return { ok: true };
  });

  /** A technician looked after an uncertain one, and the person doesn't have the access (any more). */
  app.post<{ Params: { id: string } }>("/api/access-grants/:id/gone", async (req) => {
    const grant = live(req.params.id);
    if (grant.state !== "check") throw fail(409, "Haley can remove this herself. Use Remove now.");
    if (!store.endAccessGrant(grant.id, actor(req), "already_gone")) throw fail(409, BUSY);
    note(req, grant, "access.confirmed_gone", `Checked that ${grant.account} isn't in "${grant.resource}".`);
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>("/api/access-grants/:id/remove", async (req) => {
    const grant = live(req.params.id);
    try {
      await grants.remove(grant, actor(req));
    } catch (err) {
      throw fail(502, `Not removed: ${err instanceof Error ? err.message : String(err)}`);
    }
    return { ok: true };
  });
}
