import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { Store } from "../store.js";
import { inputError } from "../inputError.js";

const fail = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });

/** Keys for integrations that open tickets through POST /api/intake. A key can do nothing else. */
export function registerIntakeKeyRoutes(app: FastifyInstance, store: Store, actor: (req: FastifyRequest) => string): void {
  const parse = <S extends z.ZodType>(schema: S, value: unknown): z.infer<S> => {
    const parsed = schema.safeParse(value ?? {});
    if (!parsed.success) throw fail(400, inputError(parsed.error));
    return parsed.data;
  };

  app.get("/api/intake-keys", async () => ({ keys: store.listIntakeKeys(), ...store.getIntakeSettings() }));

  app.post("/api/intake-keys", async (req, reply) => {
    const input = parse(z.object({ name: z.string().trim().min(1).max(80), orgId: z.string().nullable().default(null), mayVouch: z.boolean().default(false) }), req.body);
    if (input.orgId && !store.getOrg(input.orgId)) throw fail(400, "That client doesn't exist.");
    const { key, record } = store.createIntakeKey({ ...input, createdBy: actor(req) });
    store.audit({ orgId: record.org_id, actor: actor(req), action: "intake_key.created", target: record.id, detail: { name: record.name, mayVouch: record.may_vouch } });
    reply.header("cache-control", "no-store");
    return { ...record, key };
  });

  app.delete<{ Params: { id: string } }>("/api/intake-keys/:id", async (req) => {
    const record = store.revokeIntakeKey(req.params.id);
    if (!record) throw fail(404, "Key not found");
    store.audit({ orgId: record.org_id, actor: actor(req), action: "intake_key.revoked", target: record.id, detail: { name: record.name } });
    return record;
  });

  app.patch("/api/intake-settings", async (req) => {
    const { sharedToken } = parse(z.object({ sharedToken: z.boolean() }), req.body);
    const next = store.setIntakeSettings({ sharedToken });
    store.audit({ actor: actor(req), action: "intake.shared_token_changed", target: "intake", detail: { sharedToken } });
    return next;
  });
}
