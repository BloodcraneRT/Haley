import type { FastifyInstance, FastifyReply } from "fastify";
import type { ChannelHub } from "../channels/hub.js";
import type { Confirmation, Store } from "../store.js";
import { effectiveAssurance } from "../types.js";

const escape = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const shell = (body: string) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><meta name="referrer" content="no-referrer"><title>A question from IT support</title>
<style>
  :root { color-scheme: light dark; --bg:#f6f7f9; --card:#fff; --fg:#111827; --muted:#6b7280; --accent:#4f46e5; --line:#e5e7eb; --q:#eef2ff; }
  @media (prefers-color-scheme: dark) { :root { --bg:#0b0d12; --card:#151922; --fg:#e5e7eb; --muted:#9ca3af; --line:#262b36; --q:#1e2340; } }
  body { margin:0; background:var(--bg); color:var(--fg); font:16px/1.55 system-ui, sans-serif; padding:24px 16px; }
  main { max-width:520px; margin:0 auto; background:var(--card); border:1px solid var(--line); border-radius:14px; padding:24px; }
  h1 { font-size:20px; margin:0 0 8px; } .muted { color:var(--muted); font-size:14px; }
  blockquote { margin:16px 0; padding:12px 14px; background:var(--q); border-radius:10px; white-space:pre-wrap; overflow-wrap:anywhere; }
  .row { display:flex; gap:10px; flex-wrap:wrap; } form { margin:0; }
  button { background:var(--accent); color:#fff; border:0; border-radius:10px; padding:11px 18px; font-size:15px; cursor:pointer; }
  button.secondary { background:transparent; color:var(--fg); border:1px solid var(--line); }
</style></head><body><main>${body}</main></body></html>`;

/**
 * Where a client's approver answers Haley: /c/<token>. Opening the page changes nothing, because mail scanners
 * follow links; only the buttons do. The link proves no more than that someone could read that mailbox, so an answer
 * is recorded for the technician and never approves a change by itself.
 */
export function registerConfirmPage(app: FastifyInstance, deps: { store: Store; hub: ChannelHub }): void {
  const { store, hub } = deps;
  const html = (reply: FastifyReply) =>
    reply
      .header("cache-control", "no-store")
      .header("x-robots-tag", "noindex")
      .header("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'")
      .type("text/html; charset=utf-8");
  const settled = (c: Confirmation | null) =>
    shell(
      c?.answer
        ? `<h1>Thanks, we have your answer</h1><p>You said <strong>${c.answer}</strong>. If that's wrong, contact your IT team.</p>`
        : "<h1>This link has expired or isn't valid</h1><p>If you still want to answer, contact your IT team.</p>",
    );

  app.get<{ Params: { token: string } }>("/c/:token", async (req, reply) => {
    const c = store.getConfirmationByToken(req.params.token);
    const ticket = c ? store.getTicket(c.ticket_id) : null;
    if (!c || !ticket || c.state !== "open") return html(reply).status(c?.answer ? 200 : 404).send(settled(c));
    const who = ticket.requester_name || ticket.requester_email || "Someone";
    const verified = effectiveAssurance(ticket) !== "none";
    const action = (answer: string) => `/c/${encodeURIComponent(req.params.token)}/${answer}`;
    return html(reply).send(
      shell(`<h1>IT support needs your answer</h1>
  <p>This is about a request from <strong>${escape(who)}</strong> (ticket #${ticket.number}).${verified ? "" : " We haven't verified that they sent it."}</p>
  <blockquote>${escape(c.question)}</blockquote>
  <div class="row">
    <form method="post" action="${action("yes")}"><button type="submit">Yes</button></form>
    <form method="post" action="${action("no")}"><button type="submit" class="secondary">No</button></form>
  </div>
  <p class="muted">Haley, the IT team's AI assistant, wrote the question. A technician may still check with you. This link was sent only to ${escape(c.approver)}. Please don't share it.</p>`),
    );
  });

  void app.register(async (scope) => {
    // The buttons send an empty form.
    scope.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string", bodyLimit: 1024 }, (_req, _body, done) => done(null, {}));
    for (const answer of ["yes", "no"] as const) {
      scope.post<{ Params: { token: string } }>(`/c/:token/${answer}`, async (req, reply) => {
        const c = store.answerConfirmation(req.params.token, answer);
        if (c) {
          // Without the question: it's in Haley's own note, which viewers may not be allowed to read.
          store.addTicketEvent(c.ticket_id, "action", c.approver, `Answered ${answer} to Haley's question.`, { confirmation: c.id, answer, runId: c.run_id });
          store.audit({ orgId: c.org_id, actor: "requester", action: "confirmation.answered", target: c.ticket_id, detail: { approver: c.approver, answer, ip: req.ip } });
          hub.continueAfterAnswer(c.ticket_id);
        }
        return reply.status(303).header("location", `/c/${encodeURIComponent(req.params.token)}`).send();
      });
    }
  });
}
