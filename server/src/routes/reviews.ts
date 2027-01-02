import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { inputError } from "../inputError.js";
import type { HaleyTool } from "../connectors/types.js";
import type { Store } from "../store.js";
import { ruleFor, trackRecord } from "../trackRecord.js";
import { REVIEW_REASONS, type Org, type ReviewReason } from "../types.js";

interface Options {
  store: Store;
  actor: (req: FastifyRequest) => string;
  toolsFor: (orgId: string) => Map<string, HaleyTool>;
  /** Looks for a lasting lesson in what the technician wrote. */
  learn: (ticketId: string, actor: string) => void;
  fail: (status: number, message: string) => Error;
}

export const REASON_TEXT: Record<ReviewReason, string> = {
  wrong_fix: "wrong fix",
  not_fixed: "not fixed",
  bad_reply: "wrong or unclear reply",
  not_allowed: "shouldn't have done it",
  other: "something else",
};

const verdictInput = z.discriminatedUnion("verdict", [
  z.object({ verdict: z.literal("right"), note: z.string().trim().max(1000).default("") }),
  z.object({ verdict: z.literal("not_right"), reason: z.enum(REVIEW_REASONS), note: z.string().trim().min(10, "Say what was wrong in a few words.").max(1000) }),
]);

/** Checking a sample of what Haley did alone, and how each kind of change went. */
export function registerReviews(app: FastifyInstance, { store, actor, toolsFor, learn, fail }: Options): void {
  app.get("/api/reviews", async () => {
    const orgs = new Map(store.listOrgs().map((o) => [o.id, o.name]));
    return store.listTicketReviews({ open: true }).map((r) => {
      const t = store.getTicket(r.ticket_id)!;
      return { ...r, org_name: orgs.get(r.org_id) ?? "", ticket: { id: t.id, number: t.number, title: t.title } };
    });
  });

  app.post<{ Params: { id: string } }>("/api/reviews/:id", async (req) => {
    const review = store.getTicketReview(req.params.id);
    if (!review) throw fail(404, "That review doesn't exist.");
    if (!review.verdict && store.getTicket(review.ticket_id)?.resolved_at !== review.resolved_at) throw fail(409, "This ticket was reopened, so there's nothing to check yet.");
    const parsed = verdictInput.safeParse(req.body ?? {});
    if (!parsed.success) throw fail(400, inputError(parsed.error));
    const input = parsed.data;
    const reason = input.verdict === "not_right" ? input.reason : null;
    const who = actor(req);
    if (!store.decideTicketReview(review.id, { verdict: input.verdict, reason, note: input.note, reviewer: who })) throw fail(409, "Someone already checked this ticket.");
    const text = reason ? `Checked Haley's work: not right (${REASON_TEXT[reason]}). ${input.note}` : `Checked Haley's work: looks right.${input.note ? ` ${input.note}` : ""}`;
    store.addTicketEvent(review.ticket_id, "action", who, text, { review: input.verdict });
    store.audit({ orgId: review.org_id, actor: who, action: "ticket.reviewed", target: review.ticket_id, detail: { verdict: input.verdict, ...(reason ? { reason } : {}) } });
    if (reason) learn(review.ticket_id, who);
    return store.getTicketReview(review.id)!;
  });

  const orgOf = (id: string): Org => {
    const org = store.getOrg(id);
    if (!org) throw fail(404, "Organization not found.");
    return org;
  };

  app.get<{ Params: { id: string } }>("/api/orgs/:id/track-record", async (req) => {
    const org = orgOf(req.params.id);
    return trackRecord(store, org, toolsFor(org.id));
  });

  /** Proposes a rule that lets a change with a clean record run without approval. An admin accepts it or not. */
  app.post<{ Params: { id: string } }>("/api/orgs/:id/track-record/suggest", async (req) => {
    const org = orgOf(req.params.id);
    const parsed = z.object({ tool: z.string() }).safeParse(req.body ?? {});
    if (!parsed.success) throw fail(400, inputError(parsed.error));
    // Checked again, since the page may be old.
    const record = trackRecord(store, org, toolsFor(org.id)).tools.find((t) => t.tool === parsed.data.tool);
    if (!record?.suggest) throw fail(409, "Its record doesn't support that rule, or one was already suggested.");
    const { rule, why } = ruleFor(record);
    const suggestion = store.createRuleSuggestion({ orgId: org.id, rule, why, ticketId: null, runId: null, recordTool: record.tool });
    store.audit({ orgId: org.id, actor: actor(req), action: "rule.suggested", target: suggestion.id, detail: { tool: record.tool } });
    return suggestion;
  });
}
