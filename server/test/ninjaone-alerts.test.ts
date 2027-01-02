import { expect, it } from "vitest";
import { validateProviderConfig } from "../src/connectors/registry.js";
import { AlertTickets } from "../src/monitoring/alerts.js";
import { ninjaOneAlertSource } from "../src/monitoring/ninjaOneAlerts.js";
import { fakeFetch, makeApp, ScriptedLlm, text, turn } from "./helpers.js";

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
  expect(h.store.listTicketEvents(again.updated[0]).some((e) => e.body.includes("raised this alert again (#a2)") && e.body.includes("Disk D:"))).toBe(true);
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
