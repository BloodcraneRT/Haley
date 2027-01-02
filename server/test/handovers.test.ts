import { afterEach, describe, expect, it } from "vitest";
import { approvalCard } from "../src/approvals/teams.js";
import { approvalBlocks } from "../src/approvals/slack.js";
import { slaFor } from "../src/sla.js";
import type { Ticket } from "../src/types.js";
import { firstUserText, lastToolResults, makeApp, ScriptedLlm, text, toolUse, turn } from "./helpers.js";

const MEGAN = "megan.bowen@contoso.example";
const ALEX = "alex.wilber@contoso.example";
let close: (() => Promise<unknown>) | null = null;
afterEach(async () => { await close?.(); close = null; });

async function setup(llm: ScriptedLlm, ticket: Partial<Ticket> & { title?: string } = {}, mail = false) {
  const haley = await makeApp(llm, {}, undefined, mail ? { sendMail: async () => ({}) } : undefined);
  close = () => haley.app.close();
  await haley.app.inject({ method: "POST", url: "/api/demo" });
  const org = haley.store.listOrgs().find((o) => o.name === "Contoso Ltd")!;
  const t = haley.store.createTicket({ orgId: org.id, title: ticket.title ?? "Help", description: ticket.description ?? "", requesterName: "Megan Bowen", requesterEmail: MEGAN, channel: ticket.channel ?? "portal", assurance: ticket.assurance ?? "none" });
  const work = async () => { const run = haley.agent.startTicketRun(t.id, "Dana"); await haley.agent.settled(run.id); return run; };
  const get = async (url: string) => (await haley.app.inject({ url })).json();
  const post = (url: string) => haley.app.inject({ method: "POST", url, headers: { "x-haley-user": "Dana" } });
  return { ...haley, org, ticket: t, work, get, post, now: () => haley.store.getTicket(t.id)! };
}

describe("replies that reached nobody", () => {
  it("don't count as a response, can't be resolved over, and wait for a person", async () => {
    const llm = new ScriptedLlm(
      turn(toolUse("update_ticket", { status: "resolved" }), toolUse("reply_to_requester", { message: "Fixed. Reply to let me know." })),
      turn(toolUse("update_ticket", { status: "resolved" }), toolUse("update_ticket", { status: "waiting_on_customer" })),
      turn(text("Tell Megan it's fixed.")),
    );
    const h = await setup(llm);
    await h.work();
    expect(lastToolResults(llm.requests[1])[1].content).toContain("A technician has to tell them");
    for (const refused of lastToolResults(llm.requests[2])) expect(refused).toMatchObject({ is_error: true, content: expect.stringContaining("hasn't reached the requester") });
    expect(h.now()).toMatchObject({ status: "in_progress", first_response_at: null, untold_since: expect.any(String) });

    const listed = (await h.get("/api/handovers")).filter((x: any) => x.ticket.id === h.ticket.id);
    expect(listed).toMatchObject([{ replySince: expect.any(String), credentials: [] }]);
    expect((await h.get("/api/stats")).handovers).toBe(1);

    expect((await h.post(`/api/tickets/${h.ticket.id}/told`)).statusCode).toBe(200);
    expect(h.now()).toMatchObject({ first_response_at: expect.any(String), untold_since: null });
    expect(await h.get("/api/handovers")).toEqual([]);
    expect(h.store.listTicketEvents(h.ticket.id).at(-1)).toMatchObject({ author: "Dana", body: "Passed the reply on to the requester" });
  });

  it("keep the response timer running even if a technician resolves the ticket", async () => {
    const h = await setup(new ScriptedLlm());
    const res = await h.app.inject({ method: "POST", url: `/api/tickets/${h.ticket.id}/comments`, payload: { kind: "reply", body: "Done." } });
    expect(res.json().event.meta.delivery.delivered).toBe(false);
    h.store.updateTicket(h.ticket.id, { status: "resolved" }, "Dana");
    expect(slaFor(h.now(), h.org.settings.sla).response).toBe("pending");
    expect((await h.app.inject({ method: "POST", url: `/api/tickets/${h.ticket.id}/qa` })).json().issues[0].text).toContain("didn't reach Megan Bowen");
    // Closing it is the technician's word that nothing is left.
    await h.app.inject({ method: "PATCH", url: `/api/tickets/${h.ticket.id}`, payload: { status: "closed" } });
    expect(await h.get("/api/handovers")).toEqual([]);
  });

  it("are settled by a later reply that arrives", async () => {
    const h = await setup(new ScriptedLlm(turn(toolUse("reply_to_requester", { message: "Hi" }), toolUse("update_ticket", { status: "resolved" })), turn(text("Done."))), { channel: "email" }, true);
    h.store.recordReply(h.ticket.id, false);
    await h.work();
    expect(h.now()).toMatchObject({ status: "resolved", untold_since: null, first_response_at: expect.any(String) });
  });
});

describe("credentials nobody handed over", () => {
  it("keep the ticket open, off auto-close and on the list until a technician passes them on", async () => {
    const llm = new ScriptedLlm(turn(toolUse("m365_reset_password", { user: MEGAN })), turn(toolUse("update_ticket", { status: "resolved" })), turn(text("Done.")));
    const h = await setup(llm, { channel: "email", assurance: "email" }, true);
    const run = await h.work();
    const [reset] = h.store.listActions({ runId: run.id, status: "pending_approval" });
    await h.agent.decideAction(reset.id, true, "Dana");
    await h.agent.settled(run.id);
    expect(lastToolResults(llm.requests[2])[0].content).toContain("haven't reached their owner");
    expect((await h.get(`/api/tickets/${h.ticket.id}`)).handover).toEqual({ ticketId: h.ticket.id, replySince: null, credentials: [{ actionId: reset.id, description: reset.description }] });

    // A technician may resolve it anyway; it still doesn't close on its own.
    h.store.updateTicket(h.ticket.id, { status: "resolved" }, "haley");
    const later = Date.now() + 30 * 86_400_000;
    await h.scheduler.tick(later);
    expect(h.now().status).toBe("resolved");
    expect((await h.post(`/api/actions/${reset.id}/handed-over`)).statusCode).toBe(200);
    expect((await h.get("/api/stats")).handovers).toBe(0);
    await h.scheduler.tick(later);
    expect(h.now().status).toBe("closed");
  });
});

describe("credentials left after the ticket was set to done", () => {
  it.each(["resolved", "waiting_on_customer"])("reopens a ticket set to %s just before the reset", async (status) => {
    const llm = new ScriptedLlm(turn(toolUse("update_ticket", { status }), toolUse("m365_reset_password", { user: MEGAN })), turn(text("Done.")));
    const h = await setup(llm, { channel: "slack", assurance: "chat" });
    h.store.updateOrg(h.org.id, { autonomy: "unattended" });
    const run = await h.work();
    expect(h.store.listActions({ runId: run.id }).at(-1)).toMatchObject({ tool: "m365_reset_password", status: "executed", decided_by: null, handed_over_at: null });
    expect(h.now().status).toBe("in_progress");
  });

  async function resolvedWithPassword(llm: ScriptedLlm) {
    const h = await setup(llm, { channel: "slack", assurance: "chat" });
    h.store.updateOrg(h.org.id, { autonomy: "unattended" });
    await h.work();
    h.store.updateTicket(h.ticket.id, { status: "resolved" }, "haley");
    return h;
  }
  const reset = () => [turn(toolUse("m365_reset_password", { user: MEGAN })), turn(text("Done."))];

  it("isn't closed by the requester's confirmation, on the status page or to Haley", async () => {
    const llm = new ScriptedLlm(...reset(), turn(toolUse("confirm_resolution", { evidence: "it works" })), turn(text("Left.")));
    const h = await resolvedWithPassword(llm);
    h.store.addTicketEvent(h.ticket.id, "comment", "Megan Bowen", "it works", { channel: "slack", fromRequester: true });
    await h.work();
    expect(lastToolResults(llm.requests.at(-1)!)[0]).toMatchObject({ is_error: true, content: expect.stringContaining("haven't reached their owner") });

    h.store.updateTicket(h.ticket.id, { status: "resolved" }, "haley");
    await h.app.inject({ method: "POST", url: `/t/${h.store.statusToken(h.ticket.id)}/confirm` });
    expect(h.now()).toMatchObject({ status: "resolved", resolution_confirmed_at: expect.any(String) });
    const [left] = await h.get("/api/handovers");
    await h.post(`/api/actions/${left.credentials[0].actionId}/handed-over`);
    expect(h.now().status).toBe("closed");
  });

  it("stays listed when the ticket is closed from elsewhere", async () => {
    const h = await resolvedWithPassword(new ScriptedLlm(...reset()));
    h.store.updateTicket(h.ticket.id, { status: "closed" }, "ConnectWise PSA");
    expect(await h.get("/api/handovers")).toHaveLength(1);
    expect((await h.get("/api/stats")).handovers).toBe(1);
  });
});

describe("what the record says on an approval", () => {
  const askReset = () => new ScriptedLlm(turn(text("Request verified, and Lynne approved it, so it runs immediately."), toolUse("m365_reset_password", { user: ALEX })));

  it("warns about identity, someone else's account and a second-hand approval, whatever Haley writes", async () => {
    const h = await setup(askReset());
    await h.work();
    const [card] = await h.get("/api/approvals");
    expect(card.facts.map((f: any) => f.level)).toEqual(["warn", "warn", "warn"]);
    const words = card.facts.map((f: any) => f.text).join(" ");
    expect(words).toContain("Nobody has verified that Megan Bowen sent this");
    expect(words).toContain(`This changes ${ALEX}, not the requester's own account`);
    expect(words).toContain("no confirmation from that person");
    expect((await h.get(`/api/tickets/${h.ticket.id}`)).actions[0].facts).toEqual(card.facts);

    const posted = h.approvalNotifier.card(h.store.getAction(card.id)!)!;
    for (const shown of [JSON.stringify(approvalBlocks(posted)), JSON.stringify(approvalCard(posted))]) {
      expect(shown.indexOf("Nobody has verified")).toBeGreaterThan(0);
      expect(shown.indexOf("Nobody has verified")).toBeLessThan(shown.indexOf("Request verified"));
      expect(shown).toContain("not checked");
    }
  });

  it("names the real account when Haley used an id, and says when it couldn't be confirmed", async () => {
    const llm = new ScriptedLlm((req) => ({ content: [toolUse("m365_reset_password", { user: JSON.parse(lastToolResults(req)[0].content).id })] }));
    const lookup = new ScriptedLlm(turn(toolUse("m365_get_user", { user: ALEX })), (req) => llm.create(req).then((r) => ({ content: r.parts })));
    const h = await setup(lookup, { channel: "slack", assurance: "directory" });
    h.store.updateOrg(h.org.id, { settings: { ...h.org.settings, protectedAccounts: [ALEX] } });
    await h.work();
    const [card] = await h.get("/api/approvals");
    expect(card.input.user).not.toContain("@");
    const words = card.facts.map((f: any) => f.text).join(" ");
    expect(words).toContain(`This changes ${ALEX}`);
    expect(words).toContain(`${ALEX} is a protected account`);

    const unknown = await setup(new ScriptedLlm(turn(toolUse("m365_reset_password", { user: "00000000-dead" }))), { channel: "slack", assurance: "directory" });
    await unknown.work();
    expect((await unknown.get("/api/approvals"))[0].facts[0]).toMatchObject({ level: "warn", text: expect.stringContaining("couldn't confirm whose account") });
  });

  it("says a new account is created, not changed", async () => {
    const llm = new ScriptedLlm(turn(toolUse("m365_create_user", { displayName: "Dana Ng", userPrincipalName: "dana@contoso.example", mailNickname: "dana" })));
    const h = await setup(llm, { channel: "slack", assurance: "directory" });
    await h.work();
    const words = (await h.get("/api/approvals"))[0].facts.map((f: any) => f.text).join(" ");
    expect(words).not.toContain("couldn't confirm");
    expect(words).toContain("This creates an account for dana@contoso.example. The requester isn't on");
  });

  it("stays calm for a verified person's own account", async () => {
    const h = await setup(new ScriptedLlm(turn(text("This needs technician approval."), toolUse("m365_reset_password", { user: MEGAN }))), { channel: "email", assurance: "directory" });
    await h.work();
    expect((await h.get("/api/approvals"))[0].facts).toEqual([{ level: "info", text: "Requester: Megan Bowen, verified in the client's directory." }]);
  });

  it("tells Haley that an unverified request waits, and nothing about a technician entering it", async () => {
    const llm = new ScriptedLlm(turn(text("Ok.")));
    await (await setup(llm)).work();
    expect(firstUserText(llm.requests[0])).toContain("every change on this ticket waits for a technician");
    expect(firstUserText(llm.requests[0])).not.toContain("entered by a technician");
  });
});
