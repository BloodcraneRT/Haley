import { clip } from "../connectors/http.js";
import { ninjaHost, NinjaOneApi, type NinjaAlert } from "../connectors/ninjaone/api.js";
import { iso } from "../connectors/ninjaone/tools.js";
import { readableTime } from "../readableTime.js";
import { alertTicketsOn } from "../types.js";
import type { AlertSource } from "./alerts.js";

interface Found {
  alert: NinjaAlert;
  device: string;
}

const what = (a: NinjaAlert) => a.subject?.trim() || a.conditionName?.trim() || a.message?.trim() || "NinjaOne alert";

/**
 * NinjaOne alerts on the devices of a client's organization. Alerts NinjaOne already opened a PSA ticket for are left
 * to the PSA sync. NinjaOne lists only alerts that are still active, so one that cleared between checks isn't seen.
 */
export function ninjaOneAlertSource(fetchImpl: typeof fetch = fetch): AlertSource {
  return {
    provider: "ninjaone",
    label: "NinjaOne",
    enabled: alertTicketsOn,
    async listActive(_integration, config, since) {
      const orgId = Number(config.organizationId);
      const api = new NinjaOneApi({ host: ninjaHost(config.region), clientId: config.clientId.trim(), clientSecret: config.clientSecret.trim() }, fetchImpl);
      const alerts = (await api.alerts(orgId)).filter((a) => a.uid && Date.parse(iso(a.createTime) ?? "") >= Date.parse(since));
      if (!alerts.length) return [];
      // Alerts name no organization, so only those on a device of this client's count, whatever the filter returned.
      const names = new Map((await api.organizationDevices(orgId)).map((d) => [d.id, d.systemName || d.displayName || `device ${d.id}`]));
      return alerts
        .filter((a) => a.deviceId !== undefined && names.has(a.deviceId))
        .map((alert) => ({ id: alert.uid!, createdAt: iso(alert.createTime)!, skip: Boolean(alert.psaTicketId), raw: { alert, device: names.get(alert.deviceId!)! } satisfies Found }));
    },
    // By condition rather than by text, which can hold a changing number such as "CPU at 97%".
    dedupeKey: (item) => {
      const { alert } = item.raw as Found;
      return `ninjaone:${alert.deviceId}:${alert.sourceConfigUid || `${alert.sourceType ?? ""}:${what(alert).toLowerCase().replace(/\d+([.,]\d+)?/g, "#")}`}`;
    },
    describe(item) {
      const { alert, device } = item.raw as Found;
      const text = what(alert);
      const message = alert.message?.trim();
      return {
        title: `${device}: ${text}`,
        body: [
          `NinjaOne alert on ${device} (NinjaOne device id ${alert.deviceId}), raised ${readableTime(item.createdAt)}.`,
          clip(text, 1000),
          message && message !== text ? clip(message, 3000) : "",
          [alert.severity ? `Severity: ${alert.severity}` : "", alert.priority ? `Priority: ${alert.priority}` : ""].filter(Boolean).join("\n"),
        ]
          .filter(Boolean)
          .join("\n\n"),
        ref: { deviceId: String(alert.deviceId) },
      };
    },
  };
}
