import { toolMatches } from "./agent/policy.js";
import type { HaleyTool } from "./connectors/types.js";
import type { PolicyRuleInput } from "./policyRuleSchema.js";
import type { Store } from "./store.js";
import type { Org, ToolRecord } from "./types.js";

export const RECORD_DAYS = 90;
/** Enough approvals, over enough separate runs, that one bulk task can't make a record. */
export const MIN_APPROVED = 10;
export const MIN_RUNS = 5;

export interface TrackRecord {
  days: number;
  /** Sampled tickets a technician checked, and how many were right. */
  reviews: { checked: number; right: number };
  /** `suggest`: its record is clean enough to propose letting it run without approval. */
  tools: Array<ToolRecord & { suggest: boolean }>;
}

/** Why a change can't be let through without approval on its record, or null when it can. */
function whyNot(org: Org, record: ToolRecord | undefined, tool: HaleyTool | undefined): string | null {
  if (org.autonomy !== "supervised") return "The client isn't on Supervised.";
  if (org.settings.paused) return "The client is paused.";
  if (!tool) return "No connected product offers this change anymore.";
  // Marked by hand, so a new tool is never offered by accident.
  if (!tool.routine || tool.risk !== "write" || tool.rail || tool.grantsAccess) return "This kind of change always needs approval on a supervised client.";
  if (!record || record.approved < MIN_APPROVED || record.approvedRuns < MIN_RUNS) return `It needs at least ${MIN_APPROVED} approvals over ${MIN_RUNS} runs in ${RECORD_DAYS} days.`;
  if (record.turnedDown) return "A technician turned one down.";
  if (record.failed || record.didNotHold) return "One failed or didn't hold.";
  if (record.undone) return "A technician undid one.";
  if (record.inBadReview) return "A technician found a ticket with this change not right.";
  // Rules are checked in order, so a narrower one still wins. One that names this change, or every change of its risk, already settles it.
  const settled = org.settings.policyRules.some((r) => r.enabled && (r.tools.length ? r.tools.some((p) => toolMatches(p, tool.name)) : (!r.risks.length || r.risks.includes(tool.risk as "write")) && !(r.targets.length || r.departments.length || r.requesters.length || r.groups?.length)));
  return settled ? "Another rule already covers it." : null;
}

const sinceOf = (nowMs: number) => new Date(nowMs - RECORD_DAYS * 86_400_000).toISOString();

/** Looked at again when an admin accepts: the record may have changed while the suggestion waited. */
export function noLongerClean(store: Store, org: Org, tools: Map<string, HaleyTool>, tool: string, nowMs = Date.now()): string | null {
  return whyNot(org, store.toolRecords(org.id, sinceOf(nowMs)).find((r) => r.tool === tool), tools.get(tool));
}

/** What technicians decided about each kind of change for a client, and how it went. */
export function trackRecord(store: Store, org: Org, tools: Map<string, HaleyTool>, nowMs = Date.now()): TrackRecord {
  const since = sinceOf(nowMs);
  const suggested = new Set([...store.suggestedFromRecord(org.id, since), ...store.listRuleSuggestions(org.id).flatMap((s) => s.rule.tools ?? [])]);
  return {
    days: RECORD_DAYS,
    reviews: store.countTicketReviews(org.id, since, new Date(nowMs).toISOString()),
    tools: store.toolRecords(org.id, since).map((r) => ({ ...r, suggest: !suggested.has(r.tool) && whyNot(org, r, tools.get(r.tool)) === null })),
  };
}

const PRODUCTS: Record<string, string> = { m365: "Microsoft 365", syncro: "Syncro" };

/** m365_sync_device as "Sync device (Microsoft 365)". */
function readable(tool: string): string {
  const [product, ...words] = tool.split("_");
  const name = (PRODUCTS[product] ? words : [product, ...words]).join(" ");
  return `${name.charAt(0).toUpperCase()}${name.slice(1)}${PRODUCTS[product] ? ` (${PRODUCTS[product]})` : ""}`;
}

/** The rule a clean record leads to. An admin still has to accept it. */
export function ruleFor(record: ToolRecord): { rule: PolicyRuleInput; why: string } {
  return {
    rule: { name: `${readable(record.tool)}: run without approval`, enabled: true, tools: [record.tool], risks: [], targets: [], departments: [], requesters: [], groups: [], effect: "allow", approvers: [], confirmBy: [], minAssurance: "directory" },
    why: `Technicians approved all ${record.approved} of these in ${RECORD_DAYS} days, and none failed.`,
  };
}
