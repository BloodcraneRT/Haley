import { expect, it } from "vitest";
import { validateProviderConfig } from "../src/connectors/registry.js";
import { AlertTickets } from "../src/monitoring/alerts.js";
import { ninjaOneAlertSource } from "../src/monitoring/ninjaOneAlerts.js";
import { fakeFetch, makeApp, ScriptedLlm, text, toolUse, turn } from "./helpers.js";

const CONFIG = { region: "eu", clientId: "c", clientSecret: "s", organizationId: "77", alertTickets: "true" };
const alert = (uid: string, more: object = {}) => ({ uid, deviceId: 101, createTime: Date.now() / 1000, subject: "Disk C: below 5%", message: "3 GB free", severity: "MAJOR", sourceConfigUid: "disk", ...more });

async function setup(config: Record<string, string> = CONFIG) {
  const state = { alerts: [] as object[] };
  const net = fakeFetch([
    [/\/ws\/oauth\/token$/, () => ({ access_token: "tok", expires_in: 3600 })],
    // The filter may be ignored, so another client's alerts come back too.
    [/\/v2\/alerts/, () => state.alerts],
    [/\/v2\/organization\/77\/devices/, () => [{ id: 101, organizationId: 77, systemName: "ACME-LT-01" }, { id: 102, organizationId: 77, systemName: "ACME-SRV-01" }]],
  ]);
  const h = await makeApp(new ScriptedLlm(...Array.from({ length: 5 }, () => turn(text("Looking into it.")))));
  const org = h.store.createOrg({ name: "Acme", domain: "acme.example" });
  h.store.createIntegration({ orgId: org.id, provider: "ninjaone", label: "NinjaOne", mode: "live", config });
  const alerts = new AlertTickets(h.store, h.agent, [ninjaOneAlertSource(net.impl)]);
  const tickets = () => h.store.listTickets({ orgId: org.id });
  return { ...h, net, org, tickets, poll: (list: object[]) => { state.alerts = list; return alerts.poll(Date.now(), true); } };
}

it("opens a ticket for each new alert on the client's own devices", async () => {
  const h = await setup();
  expect((await h.poll([alert("old", { createTime: Date.now() / 1000 - 3600 })])).created).toEqual([]);
  const result = await h.poll([
    alert("old", { createTime: Date.now() / 1000 - 3600 }),
    alert("a1"),
    alert("other", { deviceId: 202, subject: "Another client's server" }),
    alert("ticketed", { deviceId: 102, psaTicketId: 9 }),
    alert("no-device", { deviceId: undefined }),
  ]);
  expect(result).toMatchObject({ errors: [], updated: [] });
  expect(h.tickets()).toHaveLength(1);
  expect(h.tickets()[0]).toMatchObject({ title: "ACME-LT-01: Disk C: below 5%", channel: "monitoring", requester_name: "NinjaOne", channel_ref: { source: "ninjaone", alertId: "a1", deviceId: "101" } });
  expect(h.tickets()[0].description).toContain("3 GB free");
  expect(decodeURIComponent(h.net.calls.find((c) => c.url.includes("/v2/alerts"))!.url.replaceAll("+", " "))).toContain("df=org = 77");
});

it("adds the same condition on the same device to the open ticket, with what it's about this time", async () => {
  const h = await setup();
  await h.poll([]);
  await h.poll([alert("a1")]);
  const again = await h.poll([alert("a1"), alert("a2", { subject: "Disk D: below 5%" }), alert("a3", { deviceId: 102 })]);
  expect(again.updated).toEqual([h.tickets().find((t) => t.title.startsWith("ACME-LT-01"))!.id]);
  expect(again.created).toHaveLength(1);
  expect(h.store.listTicketEvents(again.updated[0]).some((e) => e.body.includes("raised this alert again at ") && e.body.includes("Disk D:"))).toBe(true);
});

it("is off unless the client turned it on", async () => {
  const h = await setup({ ...CONFIG, alertTickets: "" });
  await h.poll([]);
  await h.poll([alert("a1")]);
  expect(h.net.calls).toEqual([]);
  expect(validateProviderConfig("ninjaone", { ...CONFIG, alertTickets: "maybe" })).toContain("true or false");
  expect(validateProviderConfig("ninjaone", CONFIG)).toBeNull();
});

it("lets every listed client platform be connected, SentinelOne included", async () => {
  const h = await setup();
  const res = await h.app.inject({ method: "POST", url: `/api/orgs/${h.org.id}/integrations`, payload: { provider: "sentinelone", config: {} } });
  expect(res.json().error).toContain("Missing: ");
});

it("turns alert tickets on and off without the credentials, and starts from now", async () => {
  const h = await setup({ ...CONFIG, alertTickets: "" });
  const [integration] = h.store.listIntegrations(h.org.id);
  expect(integration.alert_tickets).toBe(false);
  const set = (alertTickets: unknown, id = integration.id) => h.app.inject({ method: "PATCH", url: `/api/integrations/${id}`, payload: { alertTickets } });
  expect((await set(true)).json()).toMatchObject({ alert_tickets: true });
  expect(h.store.getIntegrationConfig(integration.id)).toMatchObject({ clientSecret: "s", organizationId: "77" });
  await h.poll([]);
  await set(false);
  await h.poll([alert("while-off")]);
  await set(true);
  await h.poll([alert("while-off")]);
  expect(h.tickets()).toEqual([]);
  await set(true);
  await h.poll([alert("while-off"), alert("new", { deviceId: 102 })]);
  expect(h.tickets().map((t) => t.channel_ref.alertId)).toContain("new");
  const hudu = h.store.createIntegration({ orgId: h.org.id, provider: "hudu", label: "Hudu", mode: "live", config: {} });
  expect(hudu).not.toHaveProperty("alert_tickets");
  expect((await set(true, hudu.id)).statusCode).toBe(400);
  expect((await set("yes")).statusCode).toBe(400);
  h.store["db"].prepare("UPDATE integrations SET config_sealed = 'unreadable' WHERE id = ?").run(integration.id);
  const unreadable = await set(true);
  expect(unreadable.statusCode).toBe(409);
  expect(unreadable.json().error).toContain("connect it again");
});

it("writes times people can read, and tells nobody about a sign-off", async () => {
  const h = await setup();
  await h.poll([]);
  await h.poll([alert("a1")]);
  expect(h.tickets()[0].description).toMatch(/raised \w{3}, \w{3} \d+, \d{4}, \d+:\d\d [AP]M UTC\./);
  const llm = new ScriptedLlm(turn(toolUse("m365_reset_password", { user: "megan.bowen@contoso.example" })));
  const d = await makeApp(llm);
  await d.app.inject({ method: "POST", url: "/api/demo" });
  const org = d.store.listOrgs().find((o) => o.name === "Contoso Ltd")!;
  const ticket = d.store.createTicket({ orgId: org.id, title: "Alert", requesterName: "NinjaOne", channel: "monitoring", assurance: "none" });
  const run = d.agent.startTicketRun(ticket.id, "monitoring");
  await d.agent.settled(run.id);
  expect(d.store.listActions({ status: "pending_approval" }).some((a) => a.run_id === run.id)).toBe(true);
  expect(d.store.listTicketEvents(ticket.id).filter((e) => e.kind === "reply")).toEqual([]);
});

it("still sees new alerts after one dated in the future", async () => {
  const h = await setup();
  await h.poll([]);
  const ahead = alert("ahead", { createTime: Date.now() / 1000 + 365 * 86_400 });
  await h.poll([ahead]);
  await h.poll([ahead, alert("real", { deviceId: 102 })]);
  expect(h.tickets().map((t) => t.channel_ref.alertId).sort()).toEqual(["ahead", "real"]);
});

it("matches repeats by their words when NinjaOne names no condition, whatever the number", async () => {
  const h = await setup();
  await h.poll([]);
  const cpu = (uid: string, n: number) => alert(uid, { sourceConfigUid: undefined, subject: `CPU at ${n}%` });
  await h.poll([cpu("a1", 97)]);
  expect(await h.poll([cpu("a1", 97), cpu("a2", 98.5)])).toMatchObject({ created: [], updated: [h.tickets()[0].id] });
});
