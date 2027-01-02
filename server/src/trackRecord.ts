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

function mayRunAlone(org: Org, record: ToolRecord, tool: HaleyTool | undefined, suggested: Set<string>): boolean {
  if (org.autonomy !== "supervised" || !tool) return false;
  // Nothing sensitive, nothing that gives access, and nothing a hard rule protects.
  if (tool.risk !== "write" || tool.rail || tool.grantsAccess) return false;
  if (record.approved < MIN_APPROVED || record.approvedRuns < MIN_RUNS) return false;
  if (record.turnedDown || record.failed || record.didNotHold || record.inBadReview) return false;
  // Rules are checked in order, so a narrower one still wins. One that names this change, or matches everything, already settles it.
  const settled = org.settings.policyRules.some((r) => r.enabled && (r.tools.length ? r.tools.some((p) => toolMatches(p, record.tool)) : !(r.risks.length || r.targets.length || r.departments.length || r.requesters.length || r.groups?.length)));
  return !settled && !suggested.has(record.tool);
}

/** What technicians decided about each kind of change for a client, and how it went. */
export function trackRecord(store: Store, org: Org, tools: Map<string, HaleyTool>, nowMs = Date.now()): TrackRecord {
  const since = new Date(nowMs - RECORD_DAYS * 86_400_000).toISOString();
  const suggested = new Set(store.listRuleSuggestions(org.id).flatMap((s) => s.rule.tools ?? []));
  return {
    days: RECORD_DAYS,
    reviews: store.countTicketReviews(org.id, since, new Date(nowMs).toISOString()),
    tools: store.toolRecords(org.id, since).map((r) => ({ ...r, suggest: mayRunAlone(org, r, tools.get(r.tool), suggested) })),
  };
}

/** The rule a clean record leads to. An admin still has to accept it. */
export function ruleFor(record: ToolRecord): { rule: PolicyRuleInput; why: string } {
  return {
    rule: { name: `${record.tool} runs without approval`, enabled: true, tools: [record.tool], risks: [], targets: [], departments: [], requesters: [], groups: [], effect: "allow", approvers: [], confirmBy: [], minAssurance: "directory" },
    why: `Technicians approved all ${record.approved} of these in ${RECORD_DAYS} days, and none failed.`,
  };
}
