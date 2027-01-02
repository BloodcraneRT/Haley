import { expect, it } from "vitest";
import { makeApp, ScriptedLlm } from "./helpers.js";
import type { PsaAdapter, PsaConnection } from "../src/psa/types.js";

it("keeps syncing other tickets when one can't be updated, and retries what didn't arrive", async () => {
  const sent: Array<[string, string]> = [];
  let broken = true;
  const adapter = {
    kind: "connectwise",
    listUpdatedTickets: async () => [],
    listComments: async () => [],
    addComment: async (id: string, c: { body: string }) => {
      if (id === "1" && broken && c.body.includes("second")) throw new Error("PSA said no");
      sent.push([id, c.body]);
      return `c${sent.length}`;
    },
    setStatus: async () => {},
  } as unknown as PsaAdapter;
  const { app, store } = await makeApp(new ScriptedLlm(), {}, undefined, undefined, () => adapter);
  try {
    const org = store.createOrg({ name: "Contoso" });
    const connection = (await app.inject({ method: "POST", url: "/api/psa", payload: { kind: "connectwise", config: { site: "a", companyId: "b", publicKey: "c", privateKey: "d", clientId: "e", board: "f" } } })).json() as PsaConnection;
    const tickets = ["1", "2"].map((externalId) => {
      const ticket = store.createTicket({ orgId: org.id, title: `Ticket ${externalId}`, channel: "connectwise" });
      store.createTicketLink({ ticketId: ticket.id, connectionId: connection.id, externalId, externalNumber: externalId, seenCommentIds: [] });
      return ticket;
    });
    store.addTicketEvent(tickets[0].id, "agent_note", "haley", "first note");
    store.addTicketEvent(tickets[0].id, "agent_note", "haley", "second note");
    store.addTicketEvent(tickets[1].id, "agent_note", "haley", "other note");
    const count = (id: string, words: string) => sent.filter(([to, body]) => to === id && body.includes(words)).length;
    const sync = () => app.inject({ method: "POST", url: `/api/psa/${connection.id}/sync` });

    await sync();
    expect([count("1", "first"), count("1", "second"), count("2", "other")]).toEqual([1, 0, 1]);
    expect(store.getPsaConnection(connection.id)).toMatchObject({ status: "error", status_detail: expect.stringContaining("PSA said no") });

    // Nothing on the ticket changed, but the missing note still goes out, and nothing is sent twice.
    broken = false;
    await new Promise((resolve) => setTimeout(resolve, 5));
    await sync();
    await sync();
    expect([count("1", "first"), count("1", "second"), count("2", "other")]).toEqual([1, 1, 1]);
    expect(store.getTicketLink(tickets[0].id, connection.id)!.push_attempts).toBe(0);
  } finally {
    await app.close();
  }
});

it("stops after five tries when the status can't be sent, and starts again once the ticket changes", async () => {
  const calls: string[] = [];
  let broken = true;
  const adapter = {
    kind: "connectwise",
    listUpdatedTickets: async () => [],
    listComments: async () => [],
    addComment: async () => "c",
    setStatus: async (id: string) => {
      calls.push(id);
      if (id === "1" && broken) throw new Error("PSA said no");
    },
  } as unknown as PsaAdapter;
  const { app, store } = await makeApp(new ScriptedLlm(), {}, undefined, undefined, () => adapter);
  try {
    const org = store.createOrg({ name: "Contoso" });
    const connection = (await app.inject({ method: "POST", url: "/api/psa", payload: { kind: "connectwise", config: { site: "a", companyId: "b", publicKey: "c", privateKey: "d", clientId: "e", board: "f" } } })).json() as PsaConnection;
    const [stuck] = ["1", "2"].map((externalId) => {
      const ticket = store.createTicket({ orgId: org.id, title: `Ticket ${externalId}`, channel: "connectwise" });
      store.createTicketLink({ ticketId: ticket.id, connectionId: connection.id, externalId, externalNumber: externalId, seenCommentIds: [] });
      store.updateTicket(ticket.id, { status: "resolved" }, "haley");
      return ticket;
    });
    const pause = () => new Promise((resolve) => setTimeout(resolve, 5));
    const sync = async (times: number) => { for (let i = 0; i < times; i++) { await pause(); await app.inject({ method: "POST", url: `/api/psa/${connection.id}/sync` }); } };
    const tries = (id: string) => calls.filter((c) => c === id).length;

    await sync(8);
    expect([tries("1"), tries("2")]).toEqual([5, 1]);
    expect(store.getPsaConnection(connection.id)!.status).toBe("connected");
    expect(store.listAudit().filter((a) => a.action === "psa.push_skipped")).toHaveLength(1);

    await pause();
    store.addTicketEvent(stuck.id, "agent_note", "haley", "a new note");
    await sync(1);
    expect(store.getTicketLink(stuck.id, connection.id)!.push_attempts).toBe(1);
    broken = false;
    await sync(2);
    expect(tries("1")).toBe(7);
    expect(store.getTicketLink(stuck.id, connection.id)).toMatchObject({ push_attempts: 0, last_status: "resolved" });
  } finally {
    await app.close();
  }
});
