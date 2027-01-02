import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { SQLInputValue } from "node:sqlite";
import { seal, unseal } from "./crypto.js";
import { tx, type Db } from "./db.js";
import type {
  Action,
  ActionStatus,
  ApprovalDecision,
  AuditEntry,
  Assurance,
  ClientMemory,
  Cadence,
  Incident,
  IncidentStatus,
  Autonomy,
  Integration,
  IntegrationMode,
  KbArticle,
  Org,
  OrgSettings,
  ProviderId,
  Risk,
  Run,
  RunKind,
  Schedule,
  RunMode,
  RunStatus,
  Ticket,
  TicketEvent,
  TicketPriority,
  TicketChannel,
  TicketStatus,
  TicketFlags,
  AssigneeSuggestion,
  RuleSuggestion,
  Attachment,
  Technician,
  WorkingHours,
  IntakeKey,
  FixCheck,
  FixState,
  KbDraft,
  KbVersion,
  IntakeSettings,
} from "./types.js";
import type { Role } from "./auth/access.js";
import {
  DEFAULT_APPROVAL_SETTINGS,
  DEFAULT_BILLING_SETTINGS,
  DEFAULT_HELPDESK_SETTINGS,
  DEFAULT_ORG_SETTINGS,
  type ApprovalSettings,
  type BillingSettings,
  type HelpdeskSettings,
  UNDO_DAYS,
  type ReviewReason,
  type TicketReview,
  type ToolRecord,
  type UsagePurpose,
  SYSTEM_ACTORS,
  ALERT_PROVIDERS,
  alertTicketsOn,
} from "./types.js";
import type { UndoPlan } from "./connectors/types.js";
import type { ModelProfile } from "./ai/providers.js";
import { DEFAULT_PSA_OPTIONS, type PsaConnection, type PsaKind, type PsaOptions, type TicketLink } from "./psa/types.js";

type Row = Record<string, unknown>;

/** Runs in which Haley is being asked what else needs approval, so nothing of theirs can be decided yet. */
const COLLECTING = "SELECT id FROM runs WHERE status IN ('queued', 'running') AND json_extract(pending, '$.earlier') IS NOT NULL";
/** A card in a channel, the same card sent to someone directly, or a reminder posted under a card. */
export type ApprovalPostKind = "card" | "dm" | "reminder";

/** One ticket that needed a person outside support hours, in one night. */
export interface Page {
  id: string;
  ticket_id: string;
  /** When support opens after it (see supportState). */
  night: string;
  kind: "escalated" | "approval";
  /** waiting: nobody is woken for it. unanswered: everyone was asked. ended: it stopped needing anyone. */
  state: "waiting" | "asking" | "taken" | "unanswered" | "ended";
  asks: number;
  /** Times this ticket started asking this night. */
  starts: number;
  next_at: string | null;
  first_asked_at: string | null;
  limited: boolean;
  /** What the requester was last told. */
  told: "waking" | "waiting" | "unanswered" | null;
  taken_by: string | null;
  taken_at: string | null;
}

const toPage = (row: Row): Page => ({ ...(row as unknown as Page), limited: row.limited === 1 });

export const heldByPerson = (ticket: Pick<Ticket, "assignee"> | null) => ticket !== null && ticket.assignee !== "haley" && ticket.assignee !== "unassigned";

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

export const newId = (prefix: string) => `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
const now = () => new Date().toISOString();
const json = (value: unknown) => JSON.stringify(value ?? null);
const parse = <T>(text: unknown, fallback: T): T => {
  if (typeof text !== "string" || text === "") return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
};

/** What a model call was for, for billing: a ticket run, a task run, or a call outside runs (the copilot). */
export type UsageKind = "ticket" | "task" | "assist";

export interface PendingState {
  /** tool_use ids in the order the model emitted them. */
  order: string[];
  /** Results already produced for auto-executed calls in the same turn. */
  results: Record<string, { content: string; is_error: boolean }>;
  /** Actions proposed a turn earlier that wait with these (see docs/specs/GROUP_APPROVALS.md). Their results are kept by action id. */
  earlier?: string[];
  /** She was asked a second time what else there is, because her first answer named no change. */
  again?: true;
}

export interface TicketFilter {
  orgId?: string;
  status?: string;
  search?: string;
  /** Only tickets with this flag set ("Needs care"). */
  flag?: "frustrated" | "vip";
  limit?: number;
}

/** Earlier copies kept per article. */
const MAX_ARTICLE_VERSIONS = 20;

/** A question Haley emailed to one of the client's approvers. */
export interface Confirmation {
  id: string;
  org_id: string;
  ticket_id: string;
  run_id: string;
  approver: string;
  question: string;
  answer: "yes" | "no" | null;
  answered_at: string | null;
  state: "open" | "answered" | "expired";
  created_at: string;
}

/** Access given until a date. */
export interface AccessGrant {
  id: string;
  org_id: string;
  ticket_id: string | null;
  /** The step that gave it, or last moved its date. */
  action_id: string;
  /** Another integration may reach another tenant, so only this one may take the access back. */
  integration_id: string;
  tool: string;
  ids: Record<string, string>;
  names: string[];
  account: string;
  resource: string;
  /** "granting" and "ending" while the change runs; "check" when nobody knows whether it happened. */
  state: "granting" | "active" | "ending" | "check" | "ended";
  ends_at: string;
  /** The technician who approved it; null when policy let it run. */
  approved_by: string | null;
  tries: number;
  last_error: string | null;
  ended_at: string | null;
  ended_by: string | null;
  end_reason: "removed" | "already_gone" | "kept" | "replaced" | null;
  created_at: string;
}

const toAccessGrant = (row: Row): AccessGrant => {
  const { next_try_at: _next, ...grant } = row;
  return { ...grant, ids: JSON.parse(String(row.ids)), names: JSON.parse(String(row.names)) } as never;
};

const toConfirmation = (row: Row): Confirmation => ({
  id: String(row.id),
  org_id: String(row.org_id),
  ticket_id: String(row.ticket_id),
  run_id: String(row.run_id),
  approver: String(row.approver),
  question: String(row.question),
  answer: row.answer === "yes" || row.answer === "no" ? row.answer : null,
  answered_at: row.answered_at ? String(row.answered_at) : null,
  state: row.answer ? "answered" : row.expired_at || String(row.expires_at) <= now() ? "expired" : "open",
  created_at: String(row.created_at),
});

export class Store {
  constructor(
    readonly db: Db,
    private readonly secretKey: Buffer,
  ) {}

  // ---------------------------------------------------------------- orgs

  createOrg(input: { name: string; domain?: string; autonomy?: Autonomy; notes?: string; settings?: Partial<OrgSettings> }): Org {
    const org: Org = {
      id: newId("org"),
      name: input.name,
      domain: input.domain ?? "",
      autonomy: input.autonomy ?? "supervised",
      notes: input.notes ?? "",
      settings: { ...DEFAULT_ORG_SETTINGS, ...input.settings },
      created_at: now(),
    };
    this.db
      .prepare("INSERT INTO orgs (id, name, domain, autonomy, notes, settings, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(org.id, org.name, org.domain, org.autonomy, org.notes, json(org.settings), org.created_at);
    return org;
  }

  listOrgs(): Org[] {
    return (this.db.prepare("SELECT * FROM orgs ORDER BY name COLLATE NOCASE").all() as Row[]).map((r) => this.toOrg(r));
  }

  getOrg(id: string): Org | null {
    const row = this.db.prepare("SELECT * FROM orgs WHERE id = ?").get(id) as Row | undefined;
    return row ? this.toOrg(row) : null;
  }

  updateOrg(
    id: string,
    patch: Partial<Pick<Org, "name" | "domain" | "autonomy" | "notes">> & { settings?: Partial<OrgSettings> },
  ): Org | null {
    const org = this.getOrg(id);
    if (!org) return null;
    const next = { ...org, ...patch, settings: { ...org.settings, ...patch.settings } };
    this.db
      .prepare("UPDATE orgs SET name = ?, domain = ?, autonomy = ?, notes = ?, settings = ? WHERE id = ?")
      .run(next.name, next.domain, next.autonomy, next.notes, json(next.settings), id);
    return next;
  }

  /** The org whose primary or extra email domains include this address's domain. */
  findOrgByEmailDomain(email: string): Org | null {
    const domain = email.split("@")[1]?.toLowerCase();
    if (!domain) return null;
    return (
      this.listOrgs().find(
        (o) => o.domain.toLowerCase() === domain || o.settings.emailDomains.some((d) => d.toLowerCase() === domain),
      ) ?? null
    );
  }

  private toOrg(row: Row): Org {
    return { ...(row as unknown as Org), settings: { ...DEFAULT_ORG_SETTINGS, ...parse<Partial<OrgSettings>>(row.settings, {}) } };
  }

  deleteOrg(id: string): boolean {
    return this.db.prepare("DELETE FROM orgs WHERE id = ?").run(id).changes > 0;
  }

  // -------------------------------------------------------- integrations

  createIntegration(input: {
    orgId: string;
    provider: ProviderId;
    label: string;
    mode: IntegrationMode;
    config: Record<string, string>;
  }): Integration {
    const id = newId("int");
    const created = now();
    this.db
      .prepare(
        `INSERT INTO integrations (id, org_id, provider, label, mode, config_sealed, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'unknown', ?)`,
      )
      .run(id, input.orgId, input.provider, input.label, input.mode, seal(this.secretKey, json(input.config)), created);
    return this.getIntegration(id)!;
  }

  listIntegrations(orgId?: string): Integration[] {
    const rows = orgId
      ? this.db.prepare("SELECT * FROM integrations WHERE org_id = ? ORDER BY provider").all(orgId)
      : this.db.prepare("SELECT * FROM integrations ORDER BY org_id, provider").all();
    return rows.map((r) => this.toIntegration(r as Row));
  }

  getIntegration(id: string): Integration | null {
    const row = this.db.prepare("SELECT * FROM integrations WHERE id = ?").get(id) as Row | undefined;
    return row ? this.toIntegration(row) : null;
  }

  /** Decrypted credentials. Never return these from an API route. */
  getIntegrationConfig(id: string): Record<string, string> {
    const row = this.db.prepare("SELECT config_sealed FROM integrations WHERE id = ?").get(id) as Row | undefined;
    if (!row?.config_sealed) return {};
    return parse(unseal(this.secretKey, row.config_sealed as string), {});
  }

  getIntegrationState<T>(id: string): T | null {
    const row = this.db.prepare("SELECT state FROM integrations WHERE id = ?").get(id) as Row | undefined;
    return parse<T | null>(row?.state, null);
  }

  setIntegrationState(id: string, state: unknown): void {
    this.db.prepare("UPDATE integrations SET state = ? WHERE id = ?").run(json(state), id);
  }

  /** Latest tenant discovery for an integration (Microsoft 365 onboarding). */
  saveDiscovery(integrationId: string, data: unknown): void {
    this.db
      .prepare("INSERT INTO tenant_discoveries (integration_id, data, created_at) VALUES (?, ?, ?) ON CONFLICT(integration_id) DO UPDATE SET data = excluded.data, created_at = excluded.created_at")
      .run(integrationId, json(data), now());
  }

  getDiscovery<T>(integrationId: string): T | null {
    const row = this.db.prepare("SELECT data FROM tenant_discoveries WHERE integration_id = ?").get(integrationId) as Row | undefined;
    return parse<T | null>(row?.data, null);
  }

  setIntegrationStatus(id: string, status: Integration["status"], detail: string): void {
    this.db.prepare("UPDATE integrations SET status = ?, status_detail = ? WHERE id = ?").run(status, detail, id);
  }

  deleteIntegration(id: string): boolean {
    return this.db.prepare("DELETE FROM integrations WHERE id = ?").run(id).changes > 0;
  }

  /**
   * Turns alert tickets on or off without touching the credentials. Turning them on starts from now, so alerts raised
   * while it was off don't all become tickets. False when nothing changed.
   */
  setAlertTickets(id: string, on: boolean): boolean {
    const config = this.getIntegrationConfig(id);
    if (alertTicketsOn(config) === on) return false;
    this.db.prepare("UPDATE integrations SET config_sealed = ? WHERE id = ?").run(seal(this.secretKey, json({ ...config, alertTickets: String(on) })), id);
    if (on) this.setIntegrationState(id, null);
    return true;
  }

  /** Left out when the credentials can't be read, so one bad record doesn't take the whole list down. */
  private alertTickets(id: string): { alert_tickets?: boolean } {
    try {
      return { alert_tickets: alertTicketsOn(this.getIntegrationConfig(id)) };
    } catch {
      return {};
    }
  }

  private toIntegration(row: Row): Integration {
    return {
      ...(ALERT_PROVIDERS.includes(row.provider as ProviderId) ? this.alertTickets(row.id as string) : {}),
      id: row.id as string,
      org_id: row.org_id as string,
      provider: row.provider as ProviderId,
      label: row.label as string,
      mode: row.mode as IntegrationMode,
      status: row.status as Integration["status"],
      status_detail: row.status_detail as string,
      created_at: row.created_at as string,
    };
  }

  // ------------------------------------------------------------- tickets

  createTicket(input: {
    orgId: string;
    title: string;
    description?: string;
    requesterName?: string;
    requesterEmail?: string;
    priority?: TicketPriority;
    category?: string;
    author?: string;
    channel?: TicketChannel;
    channelRef?: Record<string, string>;
    assurance?: Assurance;
    verification?: string;
  }): Ticket {
    const created = tx(this.db, () => {
      const next = this.db.prepare("SELECT COALESCE(MAX(number), 1000) + 1 AS n FROM tickets").get() as Row;
      const ts = now();
      const ticket: Ticket = {
        id: newId("tkt"),
        number: Number(next.n),
        org_id: input.orgId,
        title: input.title,
        description: input.description ?? "",
        requester_name: input.requesterName ?? "",
        requester_email: input.requesterEmail ?? "",
        status: "new",
        priority: input.priority ?? "normal",
        category: input.category ?? "uncategorized",
        assignee: "haley",
        channel: input.channel ?? "portal",
        channel_ref: input.channelRef ?? {},
        assurance: input.assurance ?? "none",
        verification: input.verification ?? "",
        needs_followup: false,
        first_response_at: null,
        untold_since: null,
        resolved_at: null,
        sla_escalated: false,
        mfa_verified_at: null,
        mfa_method: "",
        resolution_confirmed_at: null,
        incident_id: null,
        flags: {},
        suggested_assignee: null,
        created_at: ts,
        updated_at: ts,
      };
      this.db
        .prepare(
          `INSERT INTO tickets (id, number, org_id, title, description, requester_name, requester_email,
             status, priority, category, assignee, channel, channel_ref, assurance, verification, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          ticket.id,
          ticket.number,
          ticket.org_id,
          ticket.title,
          ticket.description,
          ticket.requester_name,
          ticket.requester_email,
          ticket.status,
          ticket.priority,
          ticket.category,
          ticket.assignee,
          ticket.channel,
          json(ticket.channel_ref),
          ticket.assurance,
          ticket.verification,
          ticket.created_at,
          ticket.updated_at,
        );
      this.addTicketEvent(ticket.id, "created", input.author ?? (ticket.requester_name || "system"), ticket.description);
      return ticket;
    });
    this.ticketCreated(created);
    return this.getTicket(created.id) ?? created;
  }

  listTickets(filter: TicketFilter = {}): Ticket[] {
    const where: string[] = [];
    const args: SQLInputValue[] = [];
    if (filter.orgId) {
      where.push("org_id = ?");
      args.push(filter.orgId);
    }
    if (filter.status === "open") {
      where.push("status NOT IN ('resolved', 'closed')");
    } else if (filter.status) {
      where.push("status = ?");
      args.push(filter.status);
    }
    if (filter.flag) {
      where.push(`json_extract(flags, '$.${filter.flag === "vip" ? "vip" : "frustrated"}') IS NOT NULL`);
    }
    if (filter.search) {
      where.push("(title LIKE ? OR description LIKE ? OR requester_name LIKE ? OR CAST(number AS TEXT) = ?)");
      const like = `%${filter.search}%`;
      args.push(like, like, like, filter.search.replace(/^#/, ""));
    }
    const sql = `SELECT * FROM tickets ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY CASE priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END, updated_at DESC
      LIMIT ?`;
    args.push(filter.limit ?? 200);
    return (this.db.prepare(sql).all(...args) as Row[]).map((r) => this.toTicket(r));
  }

  // ------------------------------------------------------------ incidents

  private readonly statusListeners: Array<(ticket: Ticket, from: TicketStatus, actor: string) => void> = [];
  /** Called after any ticket status change, with the updated ticket. Listeners must not throw into the caller. */
  onTicketStatusChanged(listener: (ticket: Ticket, from: TicketStatus, actor: string) => void): void {
    this.statusListeners.push(listener);
  }

  private readonly eventListeners: Array<(event: TicketEvent) => void> = [];
  /** Called after every ticket event is recorded (frustration detection). Listener errors are ignored. */
  onTicketEvent(listener: (event: TicketEvent) => void): void {
    this.eventListeners.push(listener);
  }

  /** Called after every new ticket (incident detection). Listener errors never fail ticket creation. */
  private readonly ticketCreatedListeners: Array<(ticket: Ticket) => void> = [];
  onTicketCreated(listener: (ticket: Ticket) => void): void {
    this.ticketCreatedListeners.push(listener);
  }
  protected ticketCreated(ticket: Ticket): void {
    for (const listener of this.ticketCreatedListeners) {
      try {
        listener(ticket);
      } catch {
        // Detection is best effort.
      }
    }
  }

  createIncident(input: { orgId: string; title: string; createdBy: string }): Incident {
    const incident: Incident = { id: newId("inc"), org_id: input.orgId, title: input.title, status: "open", created_by: input.createdBy, created_at: now(), resolved_at: null };
    this.db
      .prepare("INSERT INTO incidents (id, org_id, title, status, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(incident.id, incident.org_id, incident.title, incident.status, incident.created_by, incident.created_at);
    return incident;
  }

  getIncident(id: string): Incident | null {
    return (this.db.prepare("SELECT * FROM incidents WHERE id = ?").get(id) as Incident | undefined) ?? null;
  }

  listIncidents(filter: { orgId?: string; status?: IncidentStatus } = {}): Incident[] {
    const where: string[] = [];
    const args: SQLInputValue[] = [];
    if (filter.orgId) {
      where.push("org_id = ?");
      args.push(filter.orgId);
    }
    if (filter.status) {
      where.push("status = ?");
      args.push(filter.status);
    }
    return this.db.prepare(`SELECT * FROM incidents ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC LIMIT 200`).all(...args) as unknown as Incident[];
  }

  updateIncident(id: string, patch: { title?: string; status?: IncidentStatus }): Incident | null {
    const current = this.getIncident(id);
    if (!current) return null;
    const status = patch.status ?? current.status;
    const resolvedAt = status === "open" ? null : current.resolved_at ?? now();
    this.db.prepare("UPDATE incidents SET title = ?, status = ?, resolved_at = ? WHERE id = ?").run(patch.title ?? current.title, status, resolvedAt, id);
    return this.getIncident(id);
  }

  setTicketIncident(ticketId: string, incidentId: string | null): void {
    this.db.prepare("UPDATE tickets SET incident_id = ? WHERE id = ?").run(incidentId, ticketId);
  }

  listIncidentTickets(incidentId: string): Ticket[] {
    return (this.db.prepare("SELECT * FROM tickets WHERE incident_id = ? ORDER BY created_at").all(incidentId) as Row[]).map((r) => this.toTicket(r));
  }

  /** A client's open tickets created since a time, newest first (incident detection). */
  listOpenTicketsCreatedSince(orgId: string, since: string): Ticket[] {
    return (
      this.db
        .prepare("SELECT * FROM tickets WHERE org_id = ? AND created_at >= ? AND status NOT IN ('resolved', 'closed') ORDER BY created_at DESC LIMIT 200")
        .all(orgId, since) as Row[]
    ).map((r) => this.toTicket(r));
  }

  /** The open alert ticket for the same device and alert, so a re-fired alert doesn't open a duplicate. */
  findOpenAlertTicket(orgId: string, alertKey: string): Ticket | null {
    const row = this.db
      .prepare(
        `SELECT * FROM tickets WHERE org_id = ? AND channel = 'monitoring' AND status NOT IN ('resolved', 'closed')
           AND json_extract(channel_ref, '$.alertKey') = ? ORDER BY created_at DESC LIMIT 1`,
      )
      .get(orgId, alertKey) as Row | undefined;
    return row ? this.toTicket(row) : null;
  }

  /** Alert tickets opened for a client since a time (the hourly cap). */
  countAlertTicketsSince(orgId: string, since: string): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM tickets WHERE org_id = ? AND channel = 'monitoring' AND created_at >= ?").get(orgId, since) as Row;
    return Number(row.n);
  }

  /** Scan open tickets for SLA checks without a queue-size cap or a UI priority sort. */
  *openTicketsForSla(): Generator<Ticket> {
    // Page by immutable ticket number: SLA sweeps can change status and updated_at while scanning.
    // Each query materializes only one batch and every open ticket is considered.
    const statement = this.db.prepare(`SELECT * FROM tickets
      WHERE status NOT IN ('resolved', 'closed') AND number > ? ORDER BY number LIMIT 1000`);
    let after = 0;
    for (;;) {
      const rows = statement.all(after) as Row[];
      if (!rows.length) return;
      for (const row of rows) yield this.toTicket(row);
      after = Number(rows[rows.length - 1].number);
    }
  }

  /** Exact client queue counts, independent of the dashboard's ticket-list limit. */
  countOpenTicketsByOrg(): Map<string, number> {
    const rows = this.db.prepare("SELECT org_id, COUNT(*) AS n FROM tickets WHERE status NOT IN ('resolved', 'closed') GROUP BY org_id").all() as Row[];
    return new Map(rows.map((r) => [r.org_id as string, Number(r.n)]));
  }

  getTicket(id: string): Ticket | null {
    const row = this.db.prepare("SELECT * FROM tickets WHERE id = ?").get(id) as Row | undefined;
    return row ? this.toTicket(row) : null;
  }

  getTicketByNumber(number: number): Ticket | null {
    const row = this.db.prepare("SELECT * FROM tickets WHERE number = ?").get(number) as Row | undefined;
    return row ? this.toTicket(row) : null;
  }

  /**
   * Most recently updated open ticket matching a channel reference key, for threading follow-up messages.
   * A ticket resolved within `confirmSince` that the requester hasn't confirmed yet still counts, so their
   * "yes, that fixed it" (or "no, still broken") lands on it instead of opening a new ticket.
   */
  findOpenTicketByChannelRef(orgId: string, channel: TicketChannel, key: string, value: string, confirmSince?: string): Ticket | null {
    const row = this.db
      .prepare(
        `SELECT * FROM tickets WHERE org_id = ? AND channel = ?
           AND (status NOT IN ('resolved', 'closed') OR (status = 'resolved' AND resolution_confirmed_at IS NULL AND resolved_at >= ?))
           AND json_extract(channel_ref, '$.' || ?) = ? ORDER BY updated_at DESC LIMIT 1`,
      )
      .get(orgId, channel, confirmSince ?? "9999", key, value) as Row | undefined;
    return row ? this.toTicket(row) : null;
  }

  /** Any ticket (any client, any status) whose channel reference has this value, e.g. a call's id. */
  findTicketByChannelRef(channel: TicketChannel, key: string, value: string): Ticket | null {
    const row = this.db
      .prepare("SELECT * FROM tickets WHERE channel = ? AND json_extract(channel_ref, '$.' || ?) = ? ORDER BY created_at LIMIT 1")
      .get(channel, key, value) as Row | undefined;
    return row ? this.toTicket(row) : null;
  }

  setTicketChannelRef(id: string, ref: Record<string, string>): void {
    this.db.prepare("UPDATE tickets SET channel_ref = ? WHERE id = ?").run(json(ref), id);
  }

  setNeedsFollowup(id: string, value: boolean): void {
    this.db.prepare("UPDATE tickets SET needs_followup = ? WHERE id = ?").run(value ? 1 : 0, id);
  }

  private toTicket(row: Row): Ticket {
    return {
      ...(row as unknown as Ticket),
      channel_ref: parse(row.channel_ref, {}),
      flags: parse<TicketFlags>(row.flags, {}),
      suggested_assignee: parse<AssigneeSuggestion | null>(row.suggested_assignee, null),
      needs_followup: Boolean(row.needs_followup),
      sla_escalated: Boolean(row.sla_escalated),
    };
  }

  /**
   * The requester confirmed Haley's fix. Their reply briefly reopened the ticket, so `resolvedAt` puts back
   * when the fix was actually made; SLA and reports shouldn't count the wait for their answer.
   */
  markResolutionConfirmed(id: string, at: string, resolvedAt?: string): void {
    this.db.prepare("UPDATE tickets SET resolution_confirmed_at = ?, resolved_at = COALESCE(?, resolved_at) WHERE id = ?").run(at, resolvedAt ?? null, id);
  }

  /** Tickets Haley resolved that have waited in "resolved" since before `before` (for auto-close). */
  listResolvedAwaitingClose(before: string): Ticket[] {
    return (
      this.db
        .prepare("SELECT * FROM tickets WHERE status = 'resolved' AND assignee = 'haley' AND resolved_at IS NOT NULL AND resolved_at < ? ORDER BY resolved_at LIMIT 1000")
        .all(before) as Row[]
    ).map((r) => this.toTicket(r));
  }

  /** Sets or clears ticket flags (null clears one). Doesn't touch updated_at: flags aren't ticket activity. */
  setTicketFlags(id: string, patch: { [K in keyof TicketFlags]?: TicketFlags[K] | null }): Ticket | null {
    const ticket = this.getTicket(id);
    if (!ticket) return null;
    const next: Record<string, unknown> = { ...ticket.flags };
    for (const [key, value] of Object.entries(patch)) {
      if (value === null || value === undefined || value === false) delete next[key];
      else next[key] = value;
    }
    this.db.prepare("UPDATE tickets SET flags = ? WHERE id = ?").run(json(next), id);
    return this.getTicket(id);
  }

  setSuggestedAssignee(id: string, suggestion: AssigneeSuggestion | null): void {
    this.db.prepare("UPDATE tickets SET suggested_assignee = ? WHERE id = ?").run(suggestion ? json(suggestion) : null, id);
  }

  /** Who (a person, not Haley or the system) last resolved or closed each ticket since a time, for dispatch suggestions. */
  resolutionsSince(since: string): Array<{ ticket_id: string; author: string; assignee: string; org_id: string; category: string; created_at: string }> {
    return this.db
      .prepare(
        `SELECT e.ticket_id, e.author, t.assignee, t.org_id, t.category, e.created_at FROM ticket_events e JOIN tickets t ON t.id = e.ticket_id
         WHERE e.kind = 'status_change' AND e.created_at >= ? AND json_extract(e.meta, '$.to') IN ('resolved', 'closed')
           AND e.author NOT IN ('haley', 'system', 'scheduler') ORDER BY e.created_at LIMIT 20000`,
      )
      .all(since) as Array<{ ticket_id: string; author: string; assignee: string; org_id: string; category: string; created_at: string }>;
  }

  /** Open tickets per assignee (lower-cased). */
  openTicketsByAssignee(): Map<string, number> {
    const rows = this.db.prepare("SELECT lower(assignee) AS a, COUNT(*) AS n FROM tickets WHERE status NOT IN ('resolved', 'closed') GROUP BY lower(assignee)").all() as Row[];
    return new Map(rows.map((r) => [r.a as string, Number(r.n)]));
  }

  markMfaVerified(id: string, method: string, at: string): void {
    this.db.prepare("UPDATE tickets SET mfa_verified_at = ?, mfa_method = ? WHERE id = ?").run(at, method, id);
  }

  recordVerification(input: { orgId: string; ticketId: string | null; method: string; target: string; outcome: string; detail: string }): void {
    this.db
      .prepare(
        "INSERT INTO verification_attempts (id, org_id, ticket_id, method, target, outcome, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(newId("ver"), input.orgId, input.ticketId, input.method, input.target.toLowerCase(), input.outcome, input.detail, now());
  }

  listVerifications(filter: { ticketId?: string; target?: string; since?: string }): Array<{ method: string; target: string; outcome: string; detail: string; ticket_id: string | null; created_at: string }> {
    const where: string[] = [];
    const args: SQLInputValue[] = [];
    if (filter.ticketId) {
      where.push("ticket_id = ?");
      args.push(filter.ticketId);
    }
    if (filter.target) {
      where.push("target = ?");
      args.push(filter.target.toLowerCase());
    }
    if (filter.since) {
      where.push("created_at >= ?");
      args.push(filter.since);
    }
    return this.db
      .prepare(`SELECT * FROM verification_attempts ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC`)
      .all(...args) as never;
  }

  /** A view-once link to an action's credential. Only the token's hash is stored. */
  createSecretLink(actionId: string, ticketId: string, ttlMs: number): string {
    const token = randomBytes(32).toString("base64url");
    const expires = new Date(Date.now() + ttlMs).toISOString();
    this.db
      .prepare("INSERT INTO secret_links (token_hash, action_id, ticket_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(hashToken(token), actionId, ticketId, expires, now());
    return token;
  }

  /** Whether a one-time link for this change can still be opened. */
  hasOpenSecretLink(actionId: string, nowMs = Date.now()): boolean {
    return this.db.prepare("SELECT 1 FROM secret_links WHERE action_id = ? AND viewed_at IS NULL AND expires_at > ?").get(actionId, new Date(nowMs).toISOString()) !== undefined;
  }

  getSecretLink(token: string): { action_id: string; ticket_id: string; expires_at: string; viewed_at: string | null } | null {
    return (this.db.prepare("SELECT * FROM secret_links WHERE token_hash = ?").get(hashToken(token)) as never) ?? null;
  }

  /** Marks the link used; false if it was already used or expired. */
  consumeSecretLink(token: string): boolean {
    return (
      this.db
        .prepare("UPDATE secret_links SET viewed_at = ? WHERE token_hash = ? AND viewed_at IS NULL AND expires_at > ?")
        .run(now(), hashToken(token), now()).changes > 0
    );
  }

  /** Written before the change runs, so a crash halfway leaves a trace. */
  createAccessGrant(input: Pick<AccessGrant, "org_id" | "ticket_id" | "action_id" | "integration_id" | "tool" | "ids" | "names" | "account" | "resource" | "ends_at" | "approved_by">): string {
    const id = newId("acc");
    this.db
      .prepare("INSERT INTO access_grants (id, org_id, ticket_id, action_id, integration_id, tool, ids, names, account, resource, state, ends_at, approved_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'granting', ?, ?, ?)")
      .run(id, input.org_id, input.ticket_id, input.action_id, input.integration_id, input.tool, JSON.stringify(input.ids), JSON.stringify(input.names), input.account, input.resource, input.ends_at, input.approved_by, now());
    return id;
  }

  getAccessGrant(id: string): AccessGrant | null {
    const row = this.db.prepare("SELECT * FROM access_grants WHERE id = ?").get(id) as Row | undefined;
    return row ? toAccessGrant(row) : null;
  }

  /** What hasn't ended yet, soonest first. With a ticket, also what has. */
  listAccessGrants(filter: { orgId?: string; ticketId?: string } = {}): AccessGrant[] {
    const where = filter.ticketId ? ["ticket_id = ?", "state != 'granting'"] : ["state IN ('active', 'ending', 'check')"];
    const args: string[] = filter.ticketId ? [filter.ticketId] : [];
    if (filter.orgId) {
      where.push("org_id = ?");
      args.push(filter.orgId);
    }
    return (this.db.prepare(`SELECT * FROM access_grants WHERE ${where.join(" AND ")} ORDER BY ends_at, rowid`).all(...args) as Row[]).map(toAccessGrant);
  }

  dueAccessGrants(at: string): AccessGrant[] {
    return (this.db.prepare("SELECT * FROM access_grants WHERE state = 'active' AND ends_at <= ? AND COALESCE(next_try_at, '') <= ? ORDER BY ends_at").all(at, at) as Row[]).map(toAccessGrant);
  }

  hasAccessGrants(orgId: string): boolean {
    return this.db.prepare("SELECT 1 FROM access_grants WHERE org_id = ? AND state != 'ended' LIMIT 1").get(orgId) !== undefined;
  }

  /** For access that came from a task, or whose ticket was deleted. */
  setAccessGrantTicket(id: string, ticketId: string): void {
    this.db.prepare("UPDATE access_grants SET ticket_id = ? WHERE id = ?").run(ticketId, id);
  }

  /** The current record of the same person's access to the same thing. */
  findAccessGrant(orgId: string, integrationId: string, tool: string, ids: Record<string, string>): AccessGrant | null {
    // One that another run is giving right now comes first.
    const rows = this.db.prepare("SELECT * FROM access_grants WHERE org_id = ? AND state != 'ended' ORDER BY state = 'granting' DESC, ends_at").all(orgId) as Row[];
    return rows.map(toAccessGrant).find((g) => g.integration_id === integrationId && g.tool === tool && Object.keys(ids).every((k) => g.ids[k] === ids[k])) ?? null;
  }

  activateAccessGrant(id: string): void {
    this.db.prepare("UPDATE access_grants SET state = 'active' WHERE id = ? AND state = 'granting'").run(id);
  }

  /** A person has to look: `why` is a sentence. */
  checkAccessGrant(id: string, why: string): void {
    this.db.prepare("UPDATE access_grants SET state = 'check', last_error = ? WHERE id = ? AND state != 'ended'").run(why.slice(0, 500), id);
  }

  /**
   * Claims the removal, so nobody keeps or moves it meanwhile; null if that's no longer possible. With `dueAt`, only if
   * it's still due then: a technician may have moved or kept it since the list was read.
   */
  claimAccessGrant(id: string, dueAt: string | null = null): AccessGrant | null {
    const before = this.getAccessGrant(id);
    const changed = dueAt
      ? this.db.prepare("UPDATE access_grants SET state = 'ending' WHERE id = ? AND state = 'active' AND ends_at <= ?").run(id, dueAt).changes
      : this.db.prepare("UPDATE access_grants SET state = 'ending' WHERE id = ? AND state IN ('active', 'check')").run(id).changes;
    return changed ? before : null;
  }

  /** The removal didn't happen: back to how it was. */
  releaseAccessGrant(claimed: AccessGrant): void {
    this.db.prepare("UPDATE access_grants SET state = ? WHERE id = ? AND state = 'ending'").run(claimed.state, claimed.id);
  }

  /** The change didn't happen. */
  deleteAccessGrant(id: string): void {
    this.db.prepare("DELETE FROM access_grants WHERE id = ? AND state = 'granting'").run(id);
  }

  /** After a restart: nobody knows whether these changes happened. */
  checkInterruptedGrants(): void {
    this.db.prepare("UPDATE access_grants SET state = 'check', last_error = ? WHERE state = 'granting'").run("Haley's server stopped while she was giving this access.");
    // Removing twice does no harm, so these are simply tried again.
    this.db.prepare("UPDATE access_grants SET state = 'active' WHERE state = 'ending'").run();
    // An undo reads the state first, so it can be pressed again too.
    this.db.prepare("UPDATE action_undos SET claimed_at = NULL").run();
  }

  moveAccessGrant(id: string, endsAt: string, by: { actionId: string; approvedBy: string | null } | null = null): boolean {
    const moved = this.db.prepare("UPDATE access_grants SET ends_at = ?, tries = 0, next_try_at = NULL, last_error = NULL WHERE id = ? AND state = 'active'").run(endsAt, id).changes > 0;
    if (by && moved) this.db.prepare("UPDATE access_grants SET action_id = ?, approved_by = ? WHERE id = ?").run(by.actionId, by.approvedBy, id);
    return moved;
  }

  /** False if it had already ended, or is being removed. `claimed`: by whoever is removing it. */
  endAccessGrant(id: string, by: string, reason: NonNullable<AccessGrant["end_reason"]>, claimed = false): boolean {
    return this.db.prepare(`UPDATE access_grants SET state = 'ended', ended_at = ?, ended_by = ?, end_reason = ?, last_error = NULL WHERE id = ? AND state IN (${claimed ? "'ending'" : "'active', 'check'"})`).run(now(), by, reason, id).changes > 0;
  }

  /** Returns how often it has failed. */
  failAccessRemoval(id: string, error: string, nextTryAt: string): number {
    this.db.prepare("UPDATE access_grants SET tries = tries + 1, last_error = ?, next_try_at = ? WHERE id = ?").run(error.slice(0, 500), nextTryAt, id);
    return this.getAccessGrant(id)?.tries ?? 0;
  }

  /** Only the link holds the token: the database keeps a hash. */
  createConfirmation(input: { orgId: string; ticketId: string; runId: string; approver: string; question: string; ttlMs: number }): { confirmation: Confirmation; token: string } {
    const token = randomBytes(32).toString("base64url");
    const id = newId("conf");
    this.db
      .prepare("INSERT INTO confirmations (id, token_hash, org_id, ticket_id, run_id, approver, question, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(id, hashToken(token), input.orgId, input.ticketId, input.runId, input.approver, input.question, new Date(Date.now() + input.ttlMs).toISOString(), now());
    return { confirmation: this.listConfirmations(input.ticketId).find((c) => c.id === id)!, token };
  }

  /** For a question that couldn't be sent. */
  deleteConfirmation(id: string): void {
    this.db.prepare("DELETE FROM confirmations WHERE id = ?").run(id);
  }

  listConfirmations(ticketId: string): Confirmation[] {
    return (this.db.prepare("SELECT * FROM confirmations WHERE ticket_id = ? ORDER BY created_at, rowid").all(ticketId) as Row[]).map(toConfirmation);
  }

  getConfirmationByToken(token: string): Confirmation | null {
    const row = this.db.prepare("SELECT * FROM confirmations WHERE token_hash = ?").get(hashToken(token)) as Row | undefined;
    return row ? toConfirmation(row) : null;
  }

  countConfirmationsSince(orgId: string, approver: string, since: string): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM confirmations WHERE org_id = ? AND approver = ? AND created_at > ?").get(orgId, approver, since) as { n: number }).n;
  }

  /** The first answer counts; null if it was already answered or ran out. */
  answerConfirmation(token: string, answer: "yes" | "no"): Confirmation | null {
    const changed = this.db
      .prepare("UPDATE confirmations SET answer = ?, answered_at = ? WHERE token_hash = ? AND answer IS NULL AND expired_at IS NULL AND expires_at > ?")
      .run(answer, now(), hashToken(token), now()).changes;
    return changed ? this.getConfirmationByToken(token) : null;
  }

  /** Marks the questions that ran out unanswered, and returns them once. */
  expireConfirmations(at: string): Confirmation[] {
    const rows = this.db.prepare("SELECT * FROM confirmations WHERE answer IS NULL AND expired_at IS NULL AND expires_at <= ?").all(at) as Row[];
    for (const row of rows) this.db.prepare("UPDATE confirmations SET expired_at = ? WHERE id = ?").run(at, String(row.id));
    return rows.map(toConfirmation);
  }

  markSlaEscalated(id: string): void {
    this.db.prepare("UPDATE tickets SET sla_escalated = 1 WHERE id = ?").run(id);
  }

  /** Hands a ticket to the technicians. One that a person already has stays theirs. */
  escalateTicket(id: string, actor: string): void {
    const withPerson = heldByPerson(this.getTicket(id));
    this.updateTicket(id, { status: "escalated", ...(withPerson ? {} : { assignee: "unassigned" }) }, actor);
  }

  updateTicket(
    id: string,
    patch: Partial<Pick<Ticket, "status" | "priority" | "category" | "assignee" | "title">>,
    actor: string,
  ): Ticket | null {
    const ticket = this.getTicket(id);
    if (!ticket) return null;
    const changes: Record<string, { from: unknown; to: unknown }> = {};
    for (const [key, value] of Object.entries(patch)) {
      if (value !== undefined && ticket[key as keyof Ticket] !== value) {
        changes[key] = { from: ticket[key as keyof Ticket], to: value };
      }
    }
    if (Object.keys(changes).length === 0) return ticket;
    const next = { ...ticket, ...patch, updated_at: now() } as Ticket;
    if (patch.status === "resolved" || patch.status === "closed") {
      next.needs_followup = false;
      next.resolved_at ??= next.updated_at;
    } else if (patch.status) {
      next.resolved_at = null;
      next.resolution_confirmed_at = null;
    }
    this.db
      .prepare(
        "UPDATE tickets SET status = ?, priority = ?, category = ?, assignee = ?, title = ?, needs_followup = ?, resolved_at = ?, resolution_confirmed_at = ?, updated_at = ? WHERE id = ?",
      )
      .run(next.status, next.priority, next.category, next.assignee, next.title, next.needs_followup ? 1 : 0, next.resolved_at, next.resolution_confirmed_at, next.updated_at, id);
    for (const [field, change] of Object.entries(changes)) {
      this.addTicketEvent(
        id,
        field === "status" ? "status_change" : "field_change",
        actor,
        `${field}: ${String(change.from)} → ${String(change.to)}`,
        { field, ...change },
        // Same instant as the ticket's updated_at/resolved_at, so the event can stand in for them later.
        next.updated_at,
      );
    }
    if (changes.status) {
      for (const listener of this.statusListeners) {
        try {
          listener(next, changes.status.from as TicketStatus, actor);
        } catch {
          // Notifications are best effort.
        }
      }
    }
    return next;
  }

  setTicketStatus(id: string, status: TicketStatus, actor: string): Ticket | null {
    return this.updateTicket(id, { status }, actor);
  }

  addTicketEvent(
    ticketId: string,
    kind: TicketEvent["kind"],
    author: string,
    body: string,
    meta: Record<string, unknown> = {},
    at: string = now(),
  ): TicketEvent {
    const event: TicketEvent = { id: newId("evt"), ticket_id: ticketId, kind, author, body, meta, created_at: at };
    this.db
      .prepare("INSERT INTO ticket_events (id, ticket_id, kind, author, body, meta, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(event.id, ticketId, kind, author, body, json(meta), event.created_at);
    this.db.prepare("UPDATE tickets SET updated_at = ? WHERE id = ?").run(event.created_at, ticketId);
    // Null: it's being sent now, and recordReply follows.
    if (kind === "reply" && !meta.auto && meta.delivery !== null) {
      this.recordReply(ticketId, (meta.delivery as { delivered?: boolean } | undefined)?.delivered !== false, event.created_at);
    }
    for (const listener of this.eventListeners) {
      try {
        listener(event);
      } catch {
        // Detection is best effort.
      }
    }
    return event;
  }

  /** A reply only counts once it reached the requester. Until then someone has to pass it on. */
  recordReply(ticketId: string, delivered: boolean, at: string = now()): void {
    this.db
      .prepare(
        delivered
          ? "UPDATE tickets SET first_response_at = COALESCE(first_response_at, ?), untold_since = NULL WHERE id = ?"
          : "UPDATE tickets SET untold_since = COALESCE(untold_since, ?) WHERE id = ? AND channel != 'monitoring'",
      )
      .run(at, ticketId);
  }

  /** Returns false when its credentials were already handed over, or it has none. */
  markHandedOver(actionId: string): boolean {
    return this.db.prepare("UPDATE actions SET handed_over_at = ? WHERE id = ? AND secrets_sealed IS NOT NULL AND handed_over_at IS NULL").run(now(), actionId).changes > 0;
  }

  /** A technician closed the ticket, which is their word that nothing is left to pass on. */
  settleHandovers(ticketId: string): void {
    for (const secret of this.listUndeliveredSecrets(ticketId)) this.markHandedOver(secret.id);
    this.db.prepare("UPDATE tickets SET untold_since = NULL WHERE id = ?").run(ticketId);
  }

  /** Changes whose credentials nobody has given to their owner yet, oldest first. */
  listUndeliveredSecrets(ticketId?: string): Action[] {
    return (
      this.db
        .prepare(
          `SELECT a.* FROM actions a JOIN runs r ON r.id = a.run_id
             WHERE a.secrets_sealed IS NOT NULL AND a.handed_over_at IS NULL
               ${ticketId ? "AND r.ticket_id = ?" : ""} ORDER BY a.created_at, a.rowid`,
        )
        .all(...(ticketId ? [ticketId] : [])) as Row[]
    ).map((r) => this.toAction(r));
  }

  /** Tickets with a reply that reached nobody, longest waiting first. */
  listUntoldTickets(): Ticket[] {
    return (this.db.prepare("SELECT * FROM tickets WHERE untold_since IS NOT NULL ORDER BY untold_since").all() as Row[]).map((r) => this.toTicket(r));
  }

  mergeEventMeta(eventId: string, meta: Record<string, unknown>): Record<string, unknown> {
    const row = this.db.prepare("SELECT meta FROM ticket_events WHERE id = ?").get(eventId) as Row | undefined;
    const merged = { ...parse<Record<string, unknown>>(row?.meta, {}), ...meta };
    this.db.prepare("UPDATE ticket_events SET meta = ? WHERE id = ?").run(json(merged), eventId);
    return merged;
  }

  listTicketEvents(ticketId: string): TicketEvent[] {
    return (this.db.prepare("SELECT * FROM ticket_events WHERE ticket_id = ? ORDER BY created_at, rowid").all(ticketId) as Row[]).map(
      (r) => ({ ...(r as unknown as TicketEvent), meta: parse(r.meta, {}) }),
    );
  }

  /** Reporting needs activity flags, not every timeline body in a query per ticket. */
  ticketActivityForReport(orgId: string): Map<string, { resolvedByHaley: boolean; escalated: boolean; technicianTouched: boolean }> {
    const rows = this.db.prepare(`
      SELECT e.ticket_id,
        MAX(CASE WHEN e.kind = 'status_change' AND e.author = 'haley'
          AND json_extract(e.meta, '$.to') IN ('resolved', 'closed') THEN 1 ELSE 0 END) AS resolved_by_haley,
        MAX(CASE WHEN e.kind = 'escalation' OR
          (e.kind = 'status_change' AND json_extract(e.meta, '$.to') = 'escalated')
          THEN 1 ELSE 0 END) AS escalated,
        MAX(CASE WHEN json_extract(e.meta, '$.fromTechnician') = 1 OR (e.author NOT IN ('haley', 'system') AND (
          (e.kind IN ('comment', 'reply') AND e.author <> t.requester_name
            AND json_extract(e.meta, '$.channel') IS NULL AND COALESCE(json_extract(e.meta, '$.auto'), 0) = 0)
          OR e.kind = 'agent_note'
          -- The requester closes it themselves when they confirm the fix on the status page.
          OR (e.kind IN ('status_change', 'field_change') AND e.author NOT IN (t.requester_name, t.requester_email, 'Requester'))
          OR (e.kind = 'action' AND (json_extract(e.meta, '$.decision') IN ('approved', 'rejected', 'changes_requested') OR json_extract(e.meta, '$.undone') = 1))
        )) THEN 1 ELSE 0 END) AS technician_touched
      FROM ticket_events e JOIN tickets t ON t.id = e.ticket_id
      WHERE t.org_id = ? GROUP BY e.ticket_id
    `).all(orgId) as Row[];
    return new Map(rows.map((r) => [r.ticket_id as string, {
      resolvedByHaley: Boolean(r.resolved_by_haley),
      escalated: Boolean(r.escalated),
      technicianTouched: Boolean(r.technician_touched),
    }]));
  }

  // ------------------------------------------------------------- reviews

  /** Real tickets resolved in (after, upTo], oldest first. */
  ticketsResolvedBetween(after: string, upTo: string): Ticket[] {
    const rows = this.db
      .prepare(
        `SELECT id FROM tickets WHERE resolved_at > ? AND resolved_at <= ? AND status IN ('resolved', 'closed')
         AND COALESCE(json_extract(channel_ref, '$.simulated'), '') <> '1' ORDER BY resolved_at`,
      )
      .all(after, upTo) as Row[];
    return rows.map((r) => this.getTicket(r.id as string)!);
  }

  /** Up to when resolved tickets were considered for review; null when it isn't running. */
  getReviewCursor(): string | null {
    const row = this.db.prepare("SELECT value FROM workspace_settings WHERE key = 'review_cursor'").get() as Row | undefined;
    return parse<string | null>(row?.value, null);
  }

  setReviewCursor(at: string | null): void {
    this.db.prepare("INSERT INTO workspace_settings (key, value) VALUES ('review_cursor', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(json(at));
  }

  addTicketReview(ticket: Ticket): void {
    this.db
      .prepare("INSERT OR IGNORE INTO ticket_reviews (id, org_id, ticket_id, resolved_at, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(newId("rev"), ticket.org_id, ticket.id, ticket.resolved_at, now());
  }

  getTicketReview(id: string): TicketReview | null {
    return (this.db.prepare("SELECT * FROM ticket_reviews WHERE id = ?").get(id) as unknown as TicketReview | undefined) ?? null;
  }

  /** `open`: still to check. One whose ticket was reopened no longer is. */
  listTicketReviews(filter: { ticketId?: string; open?: boolean } = {}): TicketReview[] {
    return this.db
      .prepare(`SELECT * FROM ticket_reviews WHERE (? IS NULL OR ticket_id = ?) ${filter.open ? "AND verdict IS NULL AND EXISTS (SELECT 1 FROM tickets t WHERE t.id = ticket_id AND t.resolved_at = ticket_reviews.resolved_at)" : ""} ORDER BY created_at`)
      .all(filter.ticketId ?? null, filter.ticketId ?? null) as unknown as TicketReview[];
  }

  /** False when someone else gave a verdict first. */
  decideTicketReview(id: string, input: { verdict: "right" | "not_right"; reason: ReviewReason | null; note: string; reviewer: string }): boolean {
    return (
      this.db
        .prepare("UPDATE ticket_reviews SET verdict = ?, reason = ?, note = ?, reviewer = ?, reviewed_at = ? WHERE id = ? AND verdict IS NULL")
        .run(input.verdict, input.reason, input.note, input.reviewer, now(), id).changes > 0
    );
  }

  /** Verdicts given in the period, for one client. */
  countTicketReviews(orgId: string, from: string, to: string): { checked: number; right: number } {
    const row = this.db
      .prepare("SELECT COUNT(*) AS checked, COALESCE(SUM(verdict = 'right'), 0) AS good FROM ticket_reviews WHERE org_id = ? AND verdict IS NOT NULL AND reviewed_at >= ? AND reviewed_at <= ?")
      .get(orgId, from, to) as Row;
    return { checked: Number(row.checked), right: Number(row.good) };
  }

  /** What became of each kind of change since then, on live runs. */
  toolRecords(orgId: string, since: string): ToolRecord[] {
    const rows = this.db
      .prepare(
        `SELECT a.tool,
           SUM(a.decided_by IS NOT NULL AND a.decided_by <> 'system' AND a.status IN ('approved', 'executed', 'failed')) AS approved,
           SUM(a.decided_by IS NOT NULL AND a.decided_by <> 'system' AND a.status IN ('rejected', 'changes_requested')) AS turnedDown,
           SUM(a.decided_by IS NULL AND a.status = 'executed') AS automatic,
           SUM(a.status = 'failed') AS failed,
           SUM(COALESCE(f.state = 'failed', 0)) AS didNotHold,
           SUM(EXISTS (SELECT 1 FROM action_undos u WHERE u.action_id = a.id AND u.undone_at IS NOT NULL)) AS undone,
           COUNT(DISTINCT CASE WHEN a.decided_by IS NOT NULL AND a.decided_by <> 'system' AND a.status = 'executed' THEN a.run_id END) AS approvedRuns,
           SUM(a.status = 'executed' AND EXISTS (SELECT 1 FROM ticket_reviews v WHERE v.ticket_id = r.ticket_id AND v.verdict = 'not_right')) AS inBadReview
         FROM actions a JOIN runs r ON r.id = a.run_id LEFT JOIN fix_checks f ON f.action_id = a.id LEFT JOIN tickets t ON t.id = r.ticket_id
         WHERE a.org_id = ? AND a.created_at >= ? AND a.risk IN ('write', 'destructive') AND r.mode = 'live'
           AND COALESCE(json_extract(t.channel_ref, '$.simulated'), '') <> '1'
         GROUP BY a.tool ORDER BY COUNT(*) DESC, a.tool`,
      )
      .all(orgId, since) as Row[];
    const n = (v: unknown) => Number(v ?? 0);
    return rows
      .map((r) => ({
        tool: r.tool as string, approved: n(r.approved), turnedDown: n(r.turnedDown), automatic: n(r.automatic), failed: n(r.failed),
        didNotHold: n(r.didNotHold), undone: n(r.undone), approvedRuns: n(r.approvedRuns), inBadReview: n(r.inBadReview),
      }))
      .filter((r) => r.approved + r.turnedDown + r.automatic + r.failed > 0);
  }

  // ---------------------------------------------------------------- runs

  createRun(input: {
    orgId: string;
    ticketId?: string | null;
    kind: RunKind;
    mode?: RunMode;
    title: string;
    instruction: string;
    createdBy: string;
    templateId?: string | null;
  }): Run {
    const ts = now();
    const id = newId("run");
    this.db
      .prepare(
        `INSERT INTO runs (id, org_id, ticket_id, kind, mode, title, instruction, status, created_by, template_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?)`,
      )
      .run(id, input.orgId, input.ticketId ?? null, input.kind, input.mode ?? "live", input.title, input.instruction, input.createdBy, input.templateId ?? null, ts, ts);
    return this.getRun(id)!;
  }

  getRun(id: string): Run | null {
    const row = this.db
      .prepare(
        `SELECT id, org_id, ticket_id, kind, mode, title, instruction, status, summary, error, iterations,
                input_tokens, output_tokens, model, template_id, restarts, created_by, created_at, updated_at FROM runs WHERE id = ?`,
      )
      .get(id);
    return (row as unknown as Run) ?? null;
  }

  activeTicketRun(ticketId: string): Run | undefined {
    const row = this.db.prepare(`SELECT id FROM runs WHERE ticket_id = ?
      AND status IN ('queued', 'running', 'awaiting_approval') ORDER BY created_at DESC, rowid DESC LIMIT 1`)
      .get(ticketId) as { id: string } | undefined;
    return row ? this.getRun(row.id) ?? undefined : undefined;
  }

  listRuns(filter: { orgId?: string; ticketId?: string; kind?: RunKind; limit?: number } = {}): Run[] {
    const where: string[] = [];
    const args: SQLInputValue[] = [];
    if (filter.orgId) {
      where.push("org_id = ?");
      args.push(filter.orgId);
    }
    if (filter.ticketId) {
      where.push("ticket_id = ?");
      args.push(filter.ticketId);
    }
    if (filter.kind) {
      where.push("kind = ?");
      args.push(filter.kind);
    }
    args.push(filter.limit ?? 100);
    return this.db
      .prepare(
        `SELECT id, org_id, ticket_id, kind, mode, title, instruction, status, summary, error, iterations,
                input_tokens, output_tokens, model, template_id, restarts, created_by, created_at, updated_at
         FROM runs ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC LIMIT ?`,
      )
      .all(...args) as unknown as Run[];
  }

  getRunMessages<T>(id: string): T[] {
    const row = this.db.prepare("SELECT messages FROM runs WHERE id = ?").get(id) as Row | undefined;
    return parse<T[]>(row?.messages, []);
  }

  getRunPending(id: string): PendingState | null {
    const row = this.db.prepare("SELECT pending FROM runs WHERE id = ?").get(id) as Row | undefined;
    return parse<PendingState | null>(row?.pending, null);
  }

  saveRunProgress(
    id: string,
    patch: {
      status?: RunStatus;
      messages?: unknown[];
      pending?: PendingState | null;
      summary?: string;
      error?: string;
      addIterations?: number;
      addInputTokens?: number;
      addOutputTokens?: number;
      model?: string;
    },
  ): void {
    const sets: string[] = ["updated_at = ?"];
    const args: SQLInputValue[] = [now()];
    if (patch.status !== undefined) {
      sets.push("status = ?");
      args.push(patch.status);
    }
    if (patch.messages !== undefined) {
      sets.push("messages = ?");
      args.push(json(patch.messages));
    }
    if (patch.pending !== undefined) {
      sets.push("pending = ?");
      args.push(patch.pending === null ? null : json(patch.pending));
    }
    if (patch.summary !== undefined) {
      sets.push("summary = ?");
      args.push(patch.summary);
    }
    if (patch.error !== undefined) {
      sets.push("error = ?");
      args.push(patch.error);
    }
    if (patch.model !== undefined) {
      sets.push("model = ?");
      args.push(patch.model);
    }
    if (patch.addIterations) {
      sets.push("iterations = iterations + ?");
      args.push(patch.addIterations);
    }
    if (patch.addInputTokens) {
      sets.push("input_tokens = input_tokens + ?");
      args.push(patch.addInputTokens);
    }
    if (patch.addOutputTokens) {
      sets.push("output_tokens = output_tokens + ?");
      args.push(patch.addOutputTokens);
    }
    args.push(id);
    this.db.prepare(`UPDATE runs SET ${sets.join(", ")} WHERE id = ?`).run(...args);
  }

  /** Runs left mid-flight by a previous process, including ones decided just before it stopped. Oldest first. */
  listInterruptedRuns(): Run[] {
    return this.db
      .prepare(
        `SELECT id FROM runs WHERE status IN ('queued', 'running') OR (status = 'awaiting_approval'
           AND NOT EXISTS (SELECT 1 FROM actions a WHERE a.run_id = runs.id AND a.status = 'pending_approval'))
         ORDER BY created_at, rowid`,
      )
      .all()
      .map((r) => this.getRun((r as Row).id as string)!);
  }

  // ------------------------------------------------------------- usage & billing

  /** Bound each export batch after selecting eligible work so linked recent tickets cannot hide older ones. */
  listTicketsAwaitingPsaExport(connection: PsaConnection, orgId: string, limit = 500): Ticket[] {
    return (this.db.prepare(`
      SELECT t.* FROM tickets t
      WHERE t.org_id = ? AND t.created_at >= ? AND t.channel <> ?
        AND NOT EXISTS (SELECT 1 FROM ticket_links l WHERE l.ticket_id = t.id AND l.connection_id = ?)
      ORDER BY t.created_at, t.number LIMIT ?
    `).all(orgId, connection.created_at, connection.kind, connection.id, limit) as Row[]).map((r) => this.toTicket(r));
  }

  /** One model call: a run's turn, or (runId null) a copilot answer for a technician. */
  recordModelUsage(input: { runId: string | null; orgId: string; model: string; inputTokens: number; outputTokens: number; purpose?: UsagePurpose }): void {
    this.db
      .prepare("INSERT INTO model_usage (run_id, org_id, model, input_tokens, output_tokens, created_at, purpose) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(input.runId, input.orgId, input.model, input.inputTokens, input.outputTokens, now(), input.purpose ?? "run");
  }

  /**
   * Token totals per client, model and kind of work in [from, to): "ticket" runs, "task" runs (recipes and
   * scheduled work), and "assist" calls made outside any run (the technician copilot).
   */
  modelUsageSummary(from: string, to: string, orgId?: string): Array<{ org_id: string; model: string; kind: UsageKind; calls: number; input_tokens: number; output_tokens: number }> {
    const where = `mu.created_at >= ? AND mu.created_at < ?${orgId ? " AND mu.org_id = ?" : ""}`;
    const args: SQLInputValue[] = orgId ? [from, to, orgId] : [from, to];
    return this.db
      .prepare(
        `SELECT mu.org_id, mu.model,
                CASE WHEN mu.run_id IS NULL THEN 'assist' WHEN r.ticket_id IS NOT NULL THEN 'ticket' ELSE 'task' END AS kind,
                COUNT(*) AS calls, SUM(mu.input_tokens) AS input_tokens, SUM(mu.output_tokens) AS output_tokens
         FROM model_usage mu LEFT JOIN runs r ON r.id = mu.run_id
         WHERE ${where} GROUP BY mu.org_id, mu.model, kind`,
      )
      .all(...args) as Array<{ org_id: string; model: string; kind: UsageKind; calls: number; input_tokens: number; output_tokens: number }>;
  }

  /** How many distinct tickets Haley made model calls on in [from, to), per client. */
  ticketsWorkedByOrg(from: string, to: string): Map<string, number> {
    const rows = this.db
      .prepare(
        `SELECT mu.org_id, COUNT(DISTINCT r.ticket_id) AS n FROM model_usage mu JOIN runs r ON r.id = mu.run_id
         WHERE r.ticket_id IS NOT NULL AND mu.created_at >= ? AND mu.created_at < ? GROUP BY mu.org_id`,
      )
      .all(from, to) as Array<{ org_id: string; n: number }>;
    return new Map(rows.map((r) => [r.org_id, r.n]));
  }

  /** Token totals per model for one run. */
  /** When each model call of a run finished, oldest first (for working-time estimates). */
  runModelCallTimes(runId: string): string[] {
    return (this.db.prepare("SELECT created_at FROM model_usage WHERE run_id = ? ORDER BY created_at, id").all(runId) as Array<{ created_at: string }>).map((r) => r.created_at);
  }

  runModelUsage(runId: string): Array<{ model: string; calls: number; input_tokens: number; output_tokens: number }> {
    return this.db
      .prepare("SELECT model, COUNT(*) AS calls, SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens FROM model_usage WHERE run_id = ? GROUP BY model")
      .all(runId) as Array<{ model: string; calls: number; input_tokens: number; output_tokens: number }>;
  }

  /**
   * A signed, expiring token for a ticket's end-user status page: `<ticket id>.<expiry>.<signature>`. Nothing
   * is stored; rotating HALEY_SECRET_KEY invalidates every link.
   */
  statusToken(ticketId: string, ttlMs = 60 * 86_400_000, nowMs = Date.now()): string {
    const exp = Math.floor((nowMs + ttlMs) / 1000).toString(36);
    return `${ticketId}.${exp}.${this.statusSignature(ticketId, exp)}`;
  }

  /** The ticket id a status token is for, or null if it's malformed, forged or expired. */
  verifyStatusToken(token: string, nowMs = Date.now()): string | null {
    const [ticketId, exp, sig] = token.split(".");
    if (!ticketId || !exp || !sig || !/^tkt_[A-Za-z0-9]+$/.test(ticketId) || !/^[0-9a-z]+$/.test(exp)) return null;
    const expected = Buffer.from(this.statusSignature(ticketId, exp));
    const given = Buffer.from(sig);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    return parseInt(exp, 36) * 1000 > nowMs ? ticketId : null;
  }

  private statusSignature(ticketId: string, exp: string): string {
    return createHmac("sha256", this.secretKey).update(`ticket-status:${ticketId}:${exp}`).digest("base64url").slice(0, 32);
  }

  /** Adds fields to a timeline event's metadata. */
  mergeTicketEventMeta(eventId: string, patch: Record<string, unknown>): void {
    const row = this.db.prepare("SELECT meta FROM ticket_events WHERE id = ?").get(eventId) as Row | undefined;
    if (!row) return;
    this.db.prepare("UPDATE ticket_events SET meta = ? WHERE id = ?").run(json({ ...parse<Record<string, unknown>>(row.meta, {}), ...patch }), eventId);
  }

  /** A workspace webhook secret (sealed at rest), created on first use. `rotate` replaces it. */
  webhookSecret(name: string, rotate = false): string {
    const key = `webhook:${name}`;
    const row = this.db.prepare("SELECT value FROM workspace_settings WHERE key = ?").get(key) as Row | undefined;
    if (row && !rotate) return unseal(this.secretKey, row.value as string);
    const secret = randomBytes(24).toString("hex");
    this.db
      .prepare("INSERT INTO workspace_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(key, seal(this.secretKey, secret));
    return secret;
  }

  /** A sealed workspace credential (e.g. the MSP's Slack bot token), or null. */
  getWorkspaceSecret(name: string): string | null {
    const row = this.db.prepare("SELECT value FROM workspace_settings WHERE key = ?").get(`secret:${name}`) as Row | undefined;
    return row ? unseal(this.secretKey, row.value as string) : null;
  }

  setWorkspaceSecret(name: string, value: string | null): void {
    if (value === null) {
      this.db.prepare("DELETE FROM workspace_settings WHERE key = ?").run(`secret:${name}`);
      return;
    }
    this.db
      .prepare("INSERT INTO workspace_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(`secret:${name}`, seal(this.secretKey, value));
  }

  getApprovalSettings(): ApprovalSettings {
    const row = this.db.prepare("SELECT value FROM workspace_settings WHERE key = 'approvals'").get() as Row | undefined;
    return { ...DEFAULT_APPROVAL_SETTINGS, ...parse<Partial<ApprovalSettings>>(row?.value, {}) };
  }

  setApprovalSettings(patch: Partial<ApprovalSettings>): ApprovalSettings {
    const next = { ...this.getApprovalSettings(), ...patch };
    this.db
      .prepare("INSERT INTO workspace_settings (key, value) VALUES ('approvals', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(json(next));
    return next;
  }

  /** Records an approval card or escalation notice posted to Slack or Teams, so it can be updated later. */
  addApprovalPost(input: { actionId: string | null; ticketId: string | null; channel: "slack" | "teams"; ref: Record<string, string>; kind?: ApprovalPostKind }): void {
    this.db
      .prepare("INSERT INTO approval_posts (id, action_id, ticket_id, channel, ref, kind, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(newId("apost"), input.actionId, input.ticketId, input.channel, json(input.ref), input.kind ?? "card", now());
  }

  listApprovalPosts(actionId: string): Array<{ channel: "slack" | "teams"; ref: Record<string, string>; kind: ApprovalPostKind }> {
    const rows = this.db.prepare("SELECT channel, ref, kind FROM approval_posts WHERE action_id = ? ORDER BY created_at").all(actionId) as Row[];
    return rows.map((r) => ({ channel: r.channel as "slack" | "teams", ref: parse<Record<string, string>>(r.ref, {}), kind: (r.kind as ApprovalPostKind) ?? "card" }));
  }

  /** Changes still waiting for approval since before a time that haven't had their one reminder. */
  listActionsToRemind(before: string): Action[] {
    const rows = this.db
      .prepare("SELECT * FROM actions WHERE status = 'pending_approval' AND reminded_at IS NULL AND created_at <= ? ORDER BY created_at LIMIT 50")
      .all(before) as Row[];
    return rows.map((r) => this.toAction(r));
  }

  /** Marks an action reminded; false when it already was (so only one caller sends the reminder). */
  markActionReminded(id: string): boolean {
    return this.db.prepare("UPDATE actions SET reminded_at = ? WHERE id = ? AND reminded_at IS NULL").run(now(), id).changes > 0;
  }

  getHelpdeskSettings(): HelpdeskSettings {
    const row = this.db.prepare("SELECT value FROM workspace_settings WHERE key = 'helpdesk'").get() as Row | undefined;
    return { ...DEFAULT_HELPDESK_SETTINGS, ...parse<Partial<HelpdeskSettings>>(row?.value, {}) };
  }

  setHelpdeskSettings(patch: Partial<HelpdeskSettings>): HelpdeskSettings {
    const next = { ...this.getHelpdeskSettings(), ...patch };
    this.db
      .prepare("INSERT INTO workspace_settings (key, value) VALUES ('helpdesk', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(json(next));
    return next;
  }

  getBillingSettings(): BillingSettings {
    const row = this.db.prepare("SELECT value FROM workspace_settings WHERE key = 'billing'").get() as Row | undefined;
    return { ...DEFAULT_BILLING_SETTINGS, ...parse<Partial<BillingSettings>>(row?.value, {}) };
  }

  setBillingSettings(patch: Partial<BillingSettings>): BillingSettings {
    const next = { ...this.getBillingSettings(), ...patch };
    this.db
      .prepare("INSERT INTO workspace_settings (key, value) VALUES ('billing', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(json(next));
    return next;
  }

  /** Distinct technician names that approved, rejected, commented or started work in [from, to) (dashboard sign-in names). */
  activeTechnicians(from: string, to: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT actor FROM audit_log WHERE created_at >= ? AND created_at < ?
         AND actor NOT IN (${SYSTEM_ACTORS.map(() => "?").join(", ")}) AND actor NOT LIKE '%@%' AND actor NOT LIKE 'schedule:%'
         -- The PSA sync records these under the connection's own name.
         AND action NOT IN ('psa.synced', 'psa.ticket_skipped', 'psa.push_skipped')`,
      )
      .all(from, to, ...SYSTEM_ACTORS) as Array<{ actor: string }>;
    return rows.map((r) => r.actor).sort((a, b) => a.localeCompare(b));
  }

  // ------------------------------------------------------------------ pages

  getPage(ticketId: string, night: string): Page | null {
    const row = this.db.prepare("SELECT * FROM pages WHERE ticket_id = ? AND night = ?").get(ticketId, night) as Row | undefined;
    return row ? toPage(row) : null;
  }

  openPages(orgId: string): Page[] {
    return (this.db.prepare("SELECT * FROM pages WHERE org_id = ? AND state != 'ended' ORDER BY rowid").all(orgId) as Row[]).map(toPage);
  }

  createPage(input: { orgId: string; ticketId: string; night: string; kind: Page["kind"] }): Page {
    this.db.prepare("INSERT INTO pages (id, org_id, ticket_id, night, kind, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(newId("page"), input.orgId, input.ticketId, input.night, input.kind, now());
    return this.getPage(input.ticketId, input.night)!;
  }

  updatePage(id: string, patch: Partial<Pick<Page, "state" | "kind" | "asks" | "starts" | "next_at" | "first_asked_at" | "limited" | "told" | "taken_by" | "taken_at">>): void {
    const entries = Object.entries(patch);
    this.db.prepare(`UPDATE pages SET ${entries.map(([k]) => `${k} = ?`).join(", ")} WHERE id = ?`).run(...entries.map(([, v]) => (typeof v === "boolean" ? Number(v) : (v ?? null))), id);
  }

  /** Counts one more person asked, unless someone took it or another sweep got there first. */
  claimPage(id: string, asks: number, nextAt: string): boolean {
    return this.db.prepare("UPDATE pages SET asks = asks + 1, next_at = ? WHERE id = ? AND asks = ? AND state = 'asking'").run(nextAt, id, asks).changes > 0;
  }

  takePage(id: string, who: string, kind: Page["kind"]): boolean {
    return this.db.prepare("UPDATE pages SET state = 'taken', kind = ?, taken_by = ?, taken_at = ?, next_at = NULL WHERE id = ? AND state IN ('waiting', 'asking', 'unanswered')").run(kind, who, now(), id).changes > 0;
  }

  /** Tickets that woke someone since then. */
  pagedSince(orgId: string, since: string): Array<{ channel: string; requester_email: string; requester_name: string }> {
    return this.db.prepare("SELECT DISTINCT t.id, t.channel, t.requester_email, t.requester_name FROM pages p JOIN tickets t ON t.id = p.ticket_id WHERE p.org_id = ? AND p.first_asked_at >= ?").all(orgId, since) as never;
  }

  claimPageLimitNotice(orgId: string, before: string, at: string): boolean {
    return this.db.prepare("UPDATE orgs SET page_limit_told_at = ? WHERE id = ? AND COALESCE(page_limit_told_at, '') < ?").run(at, orgId, before).changes > 0;
  }

  /** Open tickets that no person has, in the order they came. */
  ticketsForPaging(orgId: string): Ticket[] {
    const rows = this.db.prepare("SELECT * FROM tickets WHERE org_id = ? AND status NOT IN ('resolved', 'closed') AND assignee IN ('haley', 'unassigned') ORDER BY created_at, rowid").all(orgId) as Row[];
    return rows.map((r) => this.toTicket(r));
  }

  /** When it last went to the technicians. */
  escalatedAt(ticketId: string): string | null {
    const row = this.db.prepare("SELECT MAX(created_at) AS at FROM ticket_events WHERE ticket_id = ? AND kind = 'status_change' AND json_extract(meta, '$.to') = 'escalated'").get(ticketId) as { at: string | null };
    return row.at;
  }

  /** Changes on this ticket that wait for approval, newest first. */
  pendingForTicket(ticketId: string): Action[] {
    return this.listActions({ status: "pending_approval" }).filter((a) => this.getRun(a.run_id)?.ticket_id === ticketId && !this.isCollecting(a.run_id)).sort((a, b) => b.created_at.localeCompare(a.created_at));
  }

  // ------------------------------------------------------------- technicians

  private technicianRow(row: Row | undefined): Technician | null {
    if (!row) return null;
    return {
      id: row.id as string,
      name: row.name as string,
      email: (row.email as string | null) ?? null,
      slack_user_id: (row.slack_user_id as string | null) ?? null,
      teams_aad_id: (row.teams_aad_id as string | null) ?? null,
      psa_refs: parse<Record<string, string>>(row.psa_refs, {}),
      working_hours: parse<WorkingHours | null>(row.working_hours, null),
      pager_email: (row.pager_email as string | null) ?? null,
      role: row.role as Role,
      active: row.active === 1,
      created_at: row.created_at as string,
      updated_at: row.updated_at as string,
    };
  }

  /** Active technicians first, then by name. */
  listTechnicians(opts: { activeOnly?: boolean } = {}): Technician[] {
    const rows = this.db
      .prepare(`SELECT * FROM technicians ${opts.activeOnly ? "WHERE active = 1" : ""} ORDER BY active DESC, name COLLATE NOCASE`)
      .all() as Row[];
    return rows.map((r) => this.technicianRow(r)!);
  }

  getTechnician(id: string): Technician | null {
    return this.technicianRow(this.db.prepare("SELECT * FROM technicians WHERE id = ?").get(id) as Row | undefined);
  }

  /** An active technician by sign-in name, email, Slack user id or Teams (Entra) object id. Names and emails ignore case. */
  findTechnician(by: { name?: string; email?: string; slackUserId?: string; teamsAadId?: string }): Technician | null {
    const [column, value] = by.name
      ? ["name", by.name.trim()]
      : by.email
        ? ["email", by.email.trim()]
        : by.slackUserId
          ? ["slack_user_id", by.slackUserId]
          : by.teamsAadId
            ? ["teams_aad_id", by.teamsAadId.toLowerCase()]
            : [null, null];
    if (!column || !value) return null;
    const nocase = column === "name" || column === "email" ? " COLLATE NOCASE" : "";
    return this.technicianRow(this.db.prepare(`SELECT * FROM technicians WHERE active = 1 AND ${column} = ?${nocase}`).get(value) as Row | undefined);
  }

  createTechnician(input: { name: string; email?: string | null; slackUserId?: string | null; teamsAadId?: string | null; role?: Role }): Technician {
    const id = newId("tech");
    const ts = now();
    this.db
      .prepare("INSERT INTO technicians (id, name, email, slack_user_id, teams_aad_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(id, input.name.trim(), input.email?.trim().toLowerCase() || null, input.slackUserId || null, input.teamsAadId?.toLowerCase() || null, input.role ?? "technician", ts, ts);
    return this.getTechnician(id)!;
  }

  updateTechnician(
    id: string,
    patch: {
      name?: string;
      email?: string | null;
      slackUserId?: string | null;
      teamsAadId?: string | null;
      active?: boolean;
      role?: Role;
      psaRefs?: Record<string, string>;
      workingHours?: WorkingHours | null;
      pagerEmail?: string | null;
    },
  ): Technician | null {
    const current = this.getTechnician(id);
    if (!current) return null;
    const pick = <T>(value: T | undefined, fallback: T) => (value === undefined ? fallback : value);
    const hours = pick(patch.workingHours, current.working_hours);
    this.db
      .prepare("UPDATE technicians SET name = ?, email = ?, slack_user_id = ?, teams_aad_id = ?, active = ?, role = ?, psa_refs = ?, working_hours = ?, pager_email = ?, updated_at = ? WHERE id = ?")
      .run(
        pick(patch.name?.trim(), current.name),
        patch.email === undefined ? current.email : patch.email?.trim().toLowerCase() || null,
        pick(patch.slackUserId, current.slack_user_id) || null,
        patch.teamsAadId === undefined ? current.teams_aad_id : patch.teamsAadId?.toLowerCase() || null,
        pick(patch.active, current.active) ? 1 : 0,
        pick(patch.role, current.role),
        json(pick(patch.psaRefs, current.psa_refs)),
        hours ? json(hours) : null,
        pick(patch.pagerEmail, current.pager_email) || null,
        now(),
        id,
      );
    return this.getTechnician(id);
  }

  /** Active admins who could sign in with Microsoft. */
  linkedAdmins(): Technician[] {
    return this.listTechnicians().filter((t) => t.active && t.role === "admin" && t.teams_aad_id);
  }

  /** Changes waiting for named approvers keep working after one of them is renamed. */
  renamePendingApprover(from: string, to: string): void {
    for (const action of this.listActions({ status: "pending_approval" })) {
      if (!action.approvers.some((a) => a.toLowerCase() === from.toLowerCase())) continue;
      this.db
        .prepare("UPDATE actions SET approvers = ? WHERE id = ?")
        .run(json(action.approvers.map((a) => (a.toLowerCase() === from.toLowerCase() ? to : a))), action.id);
    }
  }

  // ---------------------------------------------------- sessions and intake keys

  /** Starts a dashboard session and returns its token, which is stored only as a hash. */
  createSession(technician: Technician, maxMs: number): string {
    const token = randomBytes(32).toString("base64url");
    const ts = Date.now();
    this.db.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(new Date(ts).toISOString());
    this.db
      .prepare("INSERT INTO sessions (token_hash, technician_id, account_id, created_at, last_seen_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(hashToken(token), technician.id, technician.teams_aad_id ?? "", new Date(ts).toISOString(), new Date(ts).toISOString(), new Date(ts + maxMs).toISOString());
    return token;
  }

  /**
   * The technician a session belongs to, read fresh each time so a role change or deactivation counts at once.
   * It also ends when their Microsoft account is unlinked or changed.
   */
  technicianForSession(token: string, idleMs: number, nowMs = Date.now(), inUse = true): Technician | null {
    const hash = hashToken(token);
    const row = this.db.prepare("SELECT * FROM sessions WHERE token_hash = ?").get(hash) as Row | undefined;
    if (!row) return null;
    const technician = this.getTechnician(row.technician_id as string);
    const lastSeen = Date.parse(row.last_seen_at as string);
    if (!technician?.active || !technician.teams_aad_id || technician.teams_aad_id !== row.account_id || Date.parse(row.expires_at as string) <= nowMs || lastSeen + idleMs <= nowMs) {
      this.db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(hash);
      return null;
    }
    if (inUse && nowMs - lastSeen > 60_000) this.db.prepare("UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?").run(new Date(nowMs).toISOString(), hash);
    return technician;
  }

  deleteSession(token: string): void {
    this.db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(hashToken(token));
  }

  private toIntakeKey(row: Row): IntakeKey {
    const { key_hash: _hash, ...rest } = row;
    return { ...(rest as unknown as IntakeKey), may_vouch: row.may_vouch === 1 };
  }

  listIntakeKeys(): IntakeKey[] {
    return (this.db.prepare("SELECT * FROM intake_keys ORDER BY created_at DESC, rowid DESC").all() as Row[]).map((r) => this.toIntakeKey(r));
  }

  /** Returns the new key once; only its hash is kept. */
  createIntakeKey(input: { name: string; orgId: string | null; mayVouch: boolean; createdBy: string }): { key: string; record: IntakeKey } {
    const key = `hik_${randomBytes(32).toString("base64url")}`;
    const id = newId("ikey");
    this.db
      .prepare("INSERT INTO intake_keys (id, name, key_hash, org_id, may_vouch, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(id, input.name, hashToken(key), input.orgId, input.mayVouch ? 1 : 0, input.createdBy, now());
    return { key, record: this.listIntakeKeys().find((k) => k.id === id)! };
  }

  /** The active key matching what an integration presented, marked as used. */
  useIntakeKey(key: string): IntakeKey | null {
    const row = this.db.prepare("SELECT * FROM intake_keys WHERE key_hash = ? AND revoked_at IS NULL").get(hashToken(key)) as Row | undefined;
    if (!row) return null;
    this.db.prepare("UPDATE intake_keys SET last_used_at = ? WHERE id = ?").run(now(), row.id as string);
    return this.toIntakeKey(row);
  }

  revokeIntakeKey(id: string): IntakeKey | null {
    const done = this.db.prepare("UPDATE intake_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(now(), id);
    return done.changes ? (this.listIntakeKeys().find((k) => k.id === id) ?? null) : null;
  }

  getIntakeSettings(): IntakeSettings {
    const row = this.db.prepare("SELECT value FROM workspace_settings WHERE key = 'intake'").get() as Row | undefined;
    return { sharedToken: true, sharedTokenLastUsedAt: null, ...parse<Partial<IntakeSettings>>(row?.value, {}) };
  }

  setIntakeSettings(patch: Partial<IntakeSettings>): IntakeSettings {
    const next = { ...this.getIntakeSettings(), ...patch };
    this.db
      .prepare("INSERT INTO workspace_settings (key, value) VALUES ('intake', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(json(next));
    return next;
  }

  noteSharedIntake(): void {
    this.setIntakeSettings({ sharedTokenLastUsedAt: now() });
  }

  // ------------------------------------------------------------- attachments

  addAttachment(input: {
    ticketId: string;
    eventId: string | null;
    source: string;
    filename: string;
    mediaType: string;
    kind: Attachment["kind"];
    size: number;
    sha256: string;
    extractedText?: string | null;
    note?: string;
    data?: Uint8Array | null;
  }): Attachment {
    const id = newId("att");
    this.db
      .prepare(
        `INSERT INTO attachments (id, ticket_id, event_id, source, filename, media_type, kind, size, sha256, extracted_text, note, data, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, input.ticketId, input.eventId, input.source, input.filename, input.mediaType, input.kind, input.size, input.sha256, input.extractedText ?? null, input.note ?? "", input.data ?? null, now());
    return this.getAttachment(id)!;
  }

  private static readonly ATTACHMENT_COLUMNS = "id, ticket_id, event_id, source, filename, media_type, kind, size, sha256, note, created_at";

  getAttachment(id: string): Attachment | null {
    return (this.db.prepare(`SELECT ${Store.ATTACHMENT_COLUMNS} FROM attachments WHERE id = ?`).get(id) as unknown as Attachment | undefined) ?? null;
  }

  /** Oldest first. */
  listAttachments(ticketId: string): Attachment[] {
    return this.db.prepare(`SELECT ${Store.ATTACHMENT_COLUMNS} FROM attachments WHERE ticket_id = ? ORDER BY created_at, rowid`).all(ticketId) as unknown as Attachment[];
  }

  /** Ties attachments stored before their message event existed to that event. */
  linkAttachments(ids: string[], eventId: string): void {
    for (const id of ids) this.db.prepare("UPDATE attachments SET event_id = ? WHERE id = ? AND event_id IS NULL").run(eventId, id);
  }

  attachmentData(id: string): Uint8Array | null {
    const row = this.db.prepare("SELECT data FROM attachments WHERE id = ?").get(id) as { data: Uint8Array | null } | undefined;
    return row?.data ?? null;
  }

  attachmentText(id: string): string | null {
    const row = this.db.prepare("SELECT extracted_text FROM attachments WHERE id = ?").get(id) as { extracted_text: string | null } | undefined;
    return row?.extracted_text ?? null;
  }

  /** Deletes attachments older than a time (retention). Returns how many. */
  purgeAttachmentsBefore(before: string): number {
    return Number(this.db.prepare("DELETE FROM attachments WHERE created_at < ?").run(before).changes);
  }

  // ------------------------------------------------------------- insight reports

  createInsightReport(input: { createdBy: string; params: Record<string, unknown> }): string {
    const id = newId("ins");
    this.db.prepare("INSERT INTO insight_reports (id, created_by, params, status, created_at) VALUES (?, ?, ?, 'running', ?)").run(id, input.createdBy, json(input.params), now());
    return id;
  }

  finishInsightReport(id: string, outcome: { result: unknown } | { error: string }): void {
    if ("result" in outcome) this.db.prepare("UPDATE insight_reports SET status = 'done', result = ?, finished_at = ? WHERE id = ?").run(json(outcome.result), now(), id);
    else this.db.prepare("UPDATE insight_reports SET status = 'failed', error = ?, finished_at = ? WHERE id = ?").run(outcome.error, now(), id);
  }

  getInsightReport(id: string): { id: string; created_by: string; params: Record<string, unknown>; status: string; result: unknown; error: string | null; created_at: string; finished_at: string | null } | null {
    const row = this.db.prepare("SELECT * FROM insight_reports WHERE id = ?").get(id) as Row | undefined;
    if (!row) return null;
    return { ...(row as Record<string, unknown>), params: parse(row.params, {}), result: parse(row.result, null) } as never;
  }

  /** Newest first, without results. */
  listInsightReports(): Array<{ id: string; created_by: string; params: Record<string, unknown>; status: string; error: string | null; created_at: string; finished_at: string | null }> {
    const rows = this.db.prepare("SELECT id, created_by, params, status, error, created_at, finished_at FROM insight_reports ORDER BY created_at DESC LIMIT 100").all() as Row[];
    return rows.map((r) => ({ ...(r as Record<string, unknown>), params: parse(r.params, {}) }) as never);
  }

  /** Reports still "running" when the server starts were cut off by the restart. */
  failInterruptedInsightReports(): number {
    return Number(this.db.prepare("UPDATE insight_reports SET status = 'failed', error = 'Interrupted by a server restart; run it again.', finished_at = ? WHERE status = 'running'").run(now()).changes);
  }

  deleteInsightReport(id: string): boolean {
    return this.db.prepare("DELETE FROM insight_reports WHERE id = ?").run(id).changes > 0;
  }

  // ------------------------------------------------------------- lessons

  /** Keeps a copilot draft for 30 days so the reply sent from it can be compared. */
  createAssistDraft(input: { ticketId: string; mode: string; text: string; createdBy: string }): string {
    const id = newId("draft");
    const ts = now();
    this.db.prepare("DELETE FROM assist_drafts WHERE created_at < ?").run(new Date(Date.now() - 30 * 86_400_000).toISOString());
    this.db.prepare("INSERT INTO assist_drafts (id, ticket_id, mode, text, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, input.ticketId, input.mode, input.text, input.createdBy, ts);
    return id;
  }

  getAssistDraft(id: string): { id: string; ticket_id: string; mode: string; text: string } | null {
    return (this.db.prepare("SELECT id, ticket_id, mode, text FROM assist_drafts WHERE id = ?").get(id) as { id: string; ticket_id: string; mode: string; text: string } | undefined) ?? null;
  }

  createRuleSuggestion(input: { orgId: string; rule: RuleSuggestion["rule"]; why: string; ticketId: string | null; runId: string | null; recordTool?: string }): RuleSuggestion {
    const id = newId("rsug");
    this.db
      .prepare("INSERT INTO rule_suggestions (id, org_id, rule, why, ticket_id, run_id, record_tool, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(id, input.orgId, json(input.rule), input.why, input.ticketId, input.runId, input.recordTool ?? null, now());
    return this.getRuleSuggestion(id)!;
  }

  getRuleSuggestion(id: string): RuleSuggestion | null {
    const row = this.db.prepare("SELECT * FROM rule_suggestions WHERE id = ?").get(id) as Row | undefined;
    return row ? ({ ...(row as unknown as RuleSuggestion), rule: parse(row.rule, {} as RuleSuggestion["rule"]) } as RuleSuggestion) : null;
  }

  listRuleSuggestions(orgId: string, status: RuleSuggestion["status"] = "pending"): RuleSuggestion[] {
    const rows = this.db.prepare("SELECT id FROM rule_suggestions WHERE org_id = ? AND status = ? ORDER BY created_at DESC").all(orgId, status) as Row[];
    return rows.map((r) => this.getRuleSuggestion(r.id as string)!);
  }

  /** Changes whose track record led to a suggestion that waits, or that someone dismissed since then. */
  suggestedFromRecord(orgId: string, since: string): string[] {
    const rows = this.db
      .prepare("SELECT record_tool FROM rule_suggestions WHERE org_id = ? AND record_tool IS NOT NULL AND (status = 'pending' OR (status = 'dismissed' AND created_at >= ?))")
      .all(orgId, since) as Row[];
    return rows.map((r) => r.record_tool as string);
  }

  decideRuleSuggestion(id: string, status: "accepted" | "dismissed", decidedBy: string): boolean {
    return this.db.prepare("UPDATE rule_suggestions SET status = ?, decided_by = ? WHERE id = ? AND status = 'pending'").run(status, decidedBy, id).changes > 0;
  }

  /** Model calls for a client and purpose since a time (for daily caps). */
  countModelUsage(orgId: string, purpose: UsagePurpose, since: string): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM model_usage WHERE org_id = ? AND purpose = ? AND created_at >= ?").get(orgId, purpose, since) as Row;
    return Number(row.n);
  }

  // ------------------------------------------------------------- memory

  createMemory(input: {
    orgId: string;
    content: string;
    status: ClientMemory["status"];
    source: ClientMemory["source"];
    createdBy: string;
    runId?: string | null;
    ticketId?: string | null;
  }): ClientMemory {
    const id = newId("mem");
    const ts = now();
    this.db
      .prepare(
        `INSERT INTO client_memories (id, org_id, content, status, source, run_id, ticket_id, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, input.orgId, input.content, input.status, input.source, input.runId ?? null, input.ticketId ?? null, input.createdBy, ts, ts);
    return this.getMemory(id)!;
  }

  getMemory(id: string): ClientMemory | null {
    return (this.db.prepare("SELECT * FROM client_memories WHERE id = ?").get(id) as unknown as ClientMemory | undefined) ?? null;
  }

  /** Newest first. */
  listMemories(orgId: string, status?: ClientMemory["status"]): ClientMemory[] {
    return (
      status
        ? this.db.prepare("SELECT * FROM client_memories WHERE org_id = ? AND status = ? ORDER BY updated_at DESC, rowid DESC").all(orgId, status)
        : this.db.prepare("SELECT * FROM client_memories WHERE org_id = ? ORDER BY updated_at DESC, rowid DESC").all(orgId)
    ) as unknown as ClientMemory[];
  }

  updateMemory(id: string, patch: { content?: string; status?: ClientMemory["status"]; reviewedBy?: string }): ClientMemory | null {
    const current = this.getMemory(id);
    if (!current) return null;
    this.db
      .prepare("UPDATE client_memories SET content = ?, status = ?, reviewed_by = COALESCE(?, reviewed_by), updated_at = ? WHERE id = ?")
      .run(patch.content ?? current.content, patch.status ?? current.status, patch.reviewedBy ?? null, now(), id);
    return this.getMemory(id);
  }

  deleteMemory(id: string): boolean {
    return this.db.prepare("DELETE FROM client_memories WHERE id = ?").run(id).changes > 0;
  }

  // ------------------------------------------------------------- actions

  createAction(input: {
    runId: string;
    orgId: string;
    toolUseId: string;
    tool: string;
    input: unknown;
    risk: Risk;
    description: string;
    rationale: string;
    status: ActionStatus;
    policyReason?: string;
    approvers?: string[];
    private?: boolean;
    targets?: string[] | null;
  }): Action {
    const id = newId("act");
    this.db
      .prepare(
        `INSERT INTO actions (id, run_id, org_id, tool_use_id, tool, input, risk, description, rationale, status, policy_reason, approvers, private, targets, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.runId,
        input.orgId,
        input.toolUseId,
        input.tool,
        json(input.input),
        input.risk,
        input.description,
        input.rationale,
        input.status,
        input.policyReason ?? "",
        json(input.approvers ?? []),
        input.private ? 1 : 0,
        input.targets ? json(input.targets) : null,
        now(),
      );
    return this.getAction(id)!;
  }

  /**
   * Runs that may hold someone's private details: ones where Haley looked them up, and every other run on the
   * same ticket, since she reads the ticket's history each time.
   */
  privateRunIds(): Set<string> {
    const rows = this.db
      .prepare(
        `WITH seen AS (SELECT DISTINCT run_id FROM actions WHERE private = 1 AND status IN ('executed', 'failed'))
         SELECT id FROM runs WHERE id IN (SELECT run_id FROM seen)
           OR ticket_id IN (SELECT ticket_id FROM runs WHERE ticket_id IS NOT NULL AND id IN (SELECT run_id FROM seen))`,
      )
      .all() as Row[];
    return new Set(rows.map((r) => r.id as string));
  }

  /** When Haley first looked up private details on a ticket; null if she never did. */
  privateSince(ticketId: string): string | null {
    const row = this.db
      .prepare("SELECT MIN(a.created_at) AS at FROM actions a JOIN runs r ON r.id = a.run_id WHERE r.ticket_id = ? AND a.private = 1 AND a.status IN ('executed', 'failed')")
      .get(ticketId) as Row;
    return (row.at as string) ?? null;
  }

  listPrivateLookups(ticketId: string): Action[] {
    const rows = this.db
      .prepare("SELECT a.* FROM actions a JOIN runs r ON r.id = a.run_id WHERE r.ticket_id = ? AND a.private = 1 AND a.status IN ('executed', 'failed')")
      .all(ticketId) as Row[];
    return rows.map((row) => this.toAction(row));
  }

  getAction(id: string): Action | null {
    const row = this.db.prepare("SELECT * FROM actions WHERE id = ?").get(id) as Row | undefined;
    return row ? this.toAction(row) : null;
  }

  listActions(filter: { runId?: string; status?: ActionStatus; orgId?: string; limit?: number } = {}): Action[] {
    const where: string[] = [];
    const args: SQLInputValue[] = [];
    if (filter.runId) {
      where.push("run_id = ?");
      args.push(filter.runId);
    }
    if (filter.status) {
      where.push("status = ?");
      args.push(filter.status);
    }
    if (filter.orgId) {
      where.push("org_id = ?");
      args.push(filter.orgId);
    }
    args.push(filter.limit ?? 500);
    return (
      this.db
        .prepare(`SELECT * FROM actions ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at, rowid LIMIT ?`)
        .all(...args) as Row[]
    ).map((r) => this.toAction(r));
  }

  finishAction(
    id: string,
    patch: {
      status: ActionStatus;
      result?: unknown;
      secrets?: Record<string, string> | null;
      decidedBy?: string;
      decisionNote?: string;
    },
  ): void {
    const ts = now();
    this.db
      .prepare(
        `UPDATE actions SET status = ?, result = COALESCE(?, result),
           secrets_sealed = COALESCE(?, secrets_sealed),
           decided_by = COALESCE(?, decided_by), decision_note = COALESCE(?, decision_note),
           decided_at = CASE WHEN ? IS NOT NULL THEN ? ELSE decided_at END,
           executed_at = CASE WHEN ? IN ('executed', 'failed') THEN ? ELSE executed_at END
         WHERE id = ?`,
      )
      .run(
        patch.status,
        patch.result === undefined ? null : json(patch.result),
        patch.secrets ? seal(this.secretKey, json(patch.secrets)) : null,
        patch.decidedBy ?? null,
        patch.decisionNote ?? null,
        patch.decidedBy ?? null,
        ts,
        patch.status,
        ts,
        id,
      );
  }

  /** Saved before a step runs, so a restart can tell "never ran" from "may have run". */
  markActionStarted(id: string): void {
    this.db.prepare("UPDATE actions SET started_at = ? WHERE id = ?").run(now(), id);
  }

  countRestart(runId: string): void {
    this.db.prepare("UPDATE runs SET restarts = restarts + 1 WHERE id = ?").run(runId);
  }

  /** Whether Haley is still being asked what else needs approval (docs/specs/GROUP_APPROVALS.md). */
  isCollecting(runId: string): boolean {
    return this.db.prepare(`SELECT 1 FROM runs WHERE id = ? AND id IN (${COLLECTING})`).get(runId) !== undefined;
  }

  /** Atomically moves an action out of pending_approval; returns false if someone else already decided. */
  claimPendingAction(id: string, decidedBy: string, note: string, decision: ApprovalDecision): boolean {
    const status: ActionStatus = decision === "approve" ? "approved" : decision === "reject" ? "rejected" : "changes_requested";
    const res = this.db
      .prepare(
        `UPDATE actions SET status = ?, decided_by = ?, decision_note = ?, decided_at = ?
         WHERE id = ? AND status = 'pending_approval' AND run_id NOT IN (${COLLECTING})`,
      )
      .run(status, decidedBy, note, now(), id);
    return res.changes > 0;
  }

  revealActionSecrets(id: string): Record<string, string> | null {
    const row = this.db.prepare("SELECT secrets_sealed FROM actions WHERE id = ?").get(id) as Row | undefined;
    if (!row?.secrets_sealed) return null;
    return parse(unseal(this.secretKey, row.secrets_sealed as string), null);
  }

  private toAction(row: Row): Action {
    return {
      id: row.id as string,
      run_id: row.run_id as string,
      org_id: row.org_id as string,
      tool_use_id: row.tool_use_id as string,
      tool: row.tool as string,
      input: parse(row.input, {}),
      risk: row.risk as Risk,
      description: row.description as string,
      rationale: row.rationale as string,
      policy_reason: (row.policy_reason as string) ?? "",
      approvers: parse<string[]>(row.approvers, []),
      status: row.status as ActionStatus,
      result: parse(row.result, null),
      has_secrets: Boolean(row.secrets_sealed),
      decided_by: (row.decided_by as string) ?? null,
      decision_note: (row.decision_note as string) ?? null,
      decided_at: (row.decided_at as string) ?? null,
      executed_at: (row.executed_at as string) ?? null,
      started_at: (row.started_at as string) ?? null,
      targets: parse<string[] | null>(row.targets, null),
      handed_over_at: (row.handed_over_at as string) ?? null,
      created_at: row.created_at as string,
      check: this.actionCheck(row.id as string),
      undo: this.actionUndo(row.id as string),
    };
  }

  // ------------------------------------------------------------- undo

  private actionUndo(actionId: string): Action["undo"] {
    const row = this.db.prepare("SELECT text, limits, undone_by, undone_at, created_at FROM action_undos WHERE action_id = ?").get(actionId) as Row | undefined;
    if (!row) return null;
    const open = !row.undone_at && Date.parse(row.created_at as string) > Date.now() - UNDO_DAYS * 86_400_000;
    return { text: row.text as string, limit: row.limits as string, available: open, undone_by: (row.undone_by as string) ?? null, undone_at: (row.undone_at as string) ?? null };
  }

  saveUndo(actionId: string, integrationId: string, plan: UndoPlan): void {
    this.db
      .prepare("INSERT INTO action_undos (action_id, integration_id, data_sealed, text, limits, account, groups, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(actionId, integrationId, seal(this.secretKey, json(plan.data)), plan.text, plan.limit ?? "", plan.account, json(plan.groups ?? []), now());
  }

  getUndo(actionId: string): (Pick<UndoPlan, "data" | "account"> & { integrationId: string; groups: string[] }) | null {
    const row = this.db.prepare("SELECT * FROM action_undos WHERE action_id = ?").get(actionId) as Row | undefined;
    if (!row) return null;
    return { integrationId: row.integration_id as string, data: parse(unseal(this.secretKey, row.data_sealed as string), {}), account: row.account as string, groups: parse<string[]>(row.groups, []) };
  }

  /** So two people can't undo it at once. A claim left by a restart runs out. */
  claimUndo(actionId: string): boolean {
    const stale = new Date(Date.now() - 5 * 60_000).toISOString();
    return this.db.prepare("UPDATE action_undos SET claimed_at = ? WHERE action_id = ? AND undone_at IS NULL AND (claimed_at IS NULL OR claimed_at < ?)").run(now(), actionId, stale).changes > 0;
  }

  /** `by`: who undid it; null when it didn't work and can be tried again. */
  settleUndo(actionId: string, by: string | null): void {
    this.db.prepare("UPDATE action_undos SET claimed_at = NULL, undone_by = ?, undone_at = ? WHERE action_id = ?").run(by, by && now(), actionId);
  }

  // --------------------------------------------------- outcomes of changes

  private actionCheck(actionId: string): Action["check"] {
    const row = this.db.prepare("SELECT state, detail, output, settled_at FROM fix_checks WHERE action_id = ?").get(actionId) as Row | undefined;
    return row ? { state: row.state as FixState, detail: row.detail as string, output: row.output as string, settled_at: (row.settled_at as string) ?? null } : null;
  }

  private fixChecks(where: string, ...args: SQLInputValue[]): FixCheck[] {
    const rows = this.db
      .prepare(`SELECT f.*, a.tool, a.description FROM fix_checks f JOIN actions a ON a.id = f.action_id WHERE ${where}`)
      .all(...args) as Row[];
    return rows.map((r) => ({ ...(r as unknown as FixCheck), before_state: parse(r.before_state, null) }));
  }

  /** `state` other than pending records an outcome that can't be looked up (or wasn't readable) straight away. */
  createFixCheck(input: { action: Action; ticketId: string | null; before: unknown; state?: FixState; detail?: string; nextLookAt: string | null; giveUpAt: string }): void {
    const ts = now();
    const state = input.state ?? "pending";
    this.db
      .prepare(
        `INSERT INTO fix_checks (action_id, org_id, ticket_id, run_id, before_state, state, detail, created_at, next_look_at, give_up_at, settled_at, reported_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(input.action.id, input.action.org_id, input.ticketId, input.action.run_id, json(input.before ?? null), state, input.detail ?? "", ts, input.nextLookAt, input.giveUpAt, state === "pending" ? null : ts, state === "pending" ? null : ts);
  }

  dueFixChecks(at: string): FixCheck[] {
    return this.fixChecks("f.state = 'pending' AND f.next_look_at <= ? ORDER BY f.next_look_at LIMIT 100", at);
  }

  /** Oldest first. */
  listFixChecks(filter: { ticketId: string } | { runId: string }): FixCheck[] {
    return "ticketId" in filter ? this.fixChecks("f.ticket_id = ? ORDER BY f.created_at, f.rowid", filter.ticketId) : this.fixChecks("f.run_id = ? ORDER BY f.created_at, f.rowid", filter.runId);
  }

  /** Tickets with an outcome that no live run has seen and nobody was brought in for. */
  ticketsWithUnreportedFixes(): string[] {
    const rows = this.db.prepare("SELECT DISTINCT ticket_id FROM fix_checks WHERE ticket_id IS NOT NULL AND state != 'pending' AND reported_at IS NULL").all() as Row[];
    return rows.map((r) => r.ticket_id as string);
  }

  markFixesReported(ticketId: string): void {
    this.db.prepare("UPDATE fix_checks SET reported_at = ? WHERE ticket_id = ? AND state != 'pending' AND reported_at IS NULL").run(now(), ticketId);
  }

  /** Changes that failed on this ticket since it was last handed to a person. */
  failedFixes(ticketId: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM fix_checks WHERE ticket_id = ? AND state = 'failed'
         AND settled_at > COALESCE((SELECT MAX(created_at) FROM ticket_events WHERE ticket_id = ? AND kind = 'escalation'), '')`,
      )
      .get(ticketId, ticketId) as Row;
    return Number(row.n);
  }

  /** Runs started by an outcome since the ticket last went to a person or somebody wrote on it. */
  fixPasses(ticketId: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM runs WHERE ticket_id = ? AND created_by = 'fix-check'
         AND created_at > COALESCE((SELECT MAX(created_at) FROM ticket_events WHERE ticket_id = ? AND kind IN ('escalation', 'comment')), '')`,
      )
      .get(ticketId, ticketId) as Row;
    return Number(row.n);
  }

  postponeFixCheck(actionId: string, nextLookAt: string, detail: string): void {
    this.db.prepare("UPDATE fix_checks SET next_look_at = ?, detail = ? WHERE action_id = ? AND state = 'pending'").run(nextLookAt, detail.slice(0, 500), actionId);
  }

  /** Records the outcome once; null when another look already did. */
  settleFixCheck(actionId: string, outcome: { state: FixState; detail: string; output: string }, at: string): FixCheck | null {
    const res = this.db
      .prepare("UPDATE fix_checks SET state = ?, detail = ?, output = ?, settled_at = ?, next_look_at = NULL WHERE action_id = ? AND state = 'pending'")
      .run(outcome.state, outcome.detail, outcome.output, at, actionId);
    return res.changes ? this.fixChecks("f.action_id = ?", actionId)[0] : null;
  }

  // ------------------------------------------------------------------ kb

  /**
   * Creates or changes an article, keeping the earlier copy. `author` is the person who wrote or approved this text,
   * or "haley" when nobody has looked at it.
   */
  saveArticle(input: {
    id?: string;
    orgId: string | null;
    title: string;
    body: string;
    tags?: string[];
    source?: KbArticle["source"];
    runId?: string | null;
    author?: string;
  }, atomic = <T>(fn: () => T) => tx(this.db, fn)): KbArticle {
    const ts = now();
    const author = input.author ?? (input.source === "agent" ? "haley" : "a technician");
    const person = author === "haley" ? null : author;
    const existing = input.id ? this.getArticle(input.id) : null;
    if (existing) {
      const tags = input.tags ?? existing.tags;
      if (input.title === existing.title && input.body === existing.body && json(tags) === json(existing.tags)) {
        return person ? this.markArticleReviewed(existing.id) : existing;
      }
      atomic(() => {
        this.db
          .prepare("INSERT INTO kb_versions (article_id, version, title, body, tags, author, saved_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .run(existing.id, existing.version, existing.title, existing.body, json(existing.tags), existing.updated_by, existing.updated_at);
        this.db.prepare("DELETE FROM kb_versions WHERE article_id = ? AND version <= ?").run(existing.id, existing.version - MAX_ARTICLE_VERSIONS);
        this.db
          .prepare(
            `UPDATE kb_articles SET title = ?, body = ?, tags = ?, updated_at = ?, version = version + 1, updated_by = ?,
             edited_by = COALESCE(?, edited_by), reviewed_at = ? WHERE id = ?`,
          )
          .run(input.title, input.body, json(tags), ts, author, person, person ? ts : null, existing.id);
      });
      return this.getArticle(existing.id)!;
    }
    const id = newId("kb");
    this.db
      .prepare(
        `INSERT INTO kb_articles (id, org_id, title, body, tags, source, run_id, created_at, updated_at, updated_by, edited_by, reviewed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, input.orgId, input.title, input.body, json(input.tags ?? []), input.source ?? "manual", input.runId ?? null, ts, ts, author, person, person ? ts : null);
    return this.getArticle(id)!;
  }

  markArticleReviewed(id: string): KbArticle {
    this.db.prepare("UPDATE kb_articles SET reviewed_at = ? WHERE id = ?").run(now(), id);
    return this.getArticle(id)!;
  }

  /** Newest first. */
  listArticleVersions(articleId: string): KbVersion[] {
    const rows = this.db.prepare("SELECT * FROM kb_versions WHERE article_id = ? ORDER BY version DESC").all(articleId) as Row[];
    return rows.map((r) => ({ ...(r as unknown as KbVersion), tags: parse(r.tags, []) }));
  }

  /** Holds an article for review. A ticket (or task run) that proposes the same change again replaces its own draft. */
  saveDraft(input: { articleId: string | null; orgId: string | null; title: string; body: string; tags: string[]; runId: string; ticketId: string | null }): KbDraft {
    const ts = now();
    const same = this.listDrafts().find(
      (d) =>
        (input.ticketId ? d.ticket_id === input.ticketId : d.run_id === input.runId) &&
        d.org_id === input.orgId &&
        d.article_id === input.articleId &&
        (input.articleId !== null || d.title.toLowerCase() === input.title.toLowerCase()),
    );
    if (same) {
      this.db
        .prepare("UPDATE kb_drafts SET title = ?, body = ?, tags = ?, run_id = ?, updated_at = ? WHERE id = ?")
        .run(input.title, input.body, json(input.tags), input.runId, ts, same.id);
      return this.getDraft(same.id)!;
    }
    const id = newId("kbd");
    this.db
      .prepare(
        `INSERT INTO kb_drafts (id, article_id, org_id, title, body, tags, run_id, ticket_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, input.articleId, input.orgId, input.title, input.body, json(input.tags), input.runId, input.ticketId, ts, ts);
    return this.getDraft(id)!;
  }

  getDraft(id: string): KbDraft | null {
    const row = this.db.prepare("SELECT * FROM kb_drafts WHERE id = ?").get(id) as Row | undefined;
    return row ? { ...(row as unknown as KbDraft), tags: parse(row.tags, []) } : null;
  }

  /** Oldest first, so the ones waiting longest are on top. */
  listDrafts(): KbDraft[] {
    const rows = this.db.prepare("SELECT * FROM kb_drafts ORDER BY created_at, rowid").all() as Row[];
    return rows.map((r) => ({ ...(r as unknown as KbDraft), tags: parse(r.tags, []) }));
  }

  /** Turns a draft into the article, as the technician left it. */
  publishDraft(draft: KbDraft, text: { title: string; body: string; tags: string[]; author: string }): KbArticle {
    return tx(this.db, () => {
      this.deleteDraft(draft.id);
      return this.saveArticle({ ...text, id: draft.article_id ?? undefined, orgId: draft.org_id, source: "agent", runId: draft.run_id }, (fn) => fn());
    });
  }

  deleteDraft(id: string): boolean {
    return this.db.prepare("DELETE FROM kb_drafts WHERE id = ?").run(id).changes > 0;
  }

  getArticle(id: string): KbArticle | null {
    const row = this.db.prepare("SELECT * FROM kb_articles WHERE id = ?").get(id) as Row | undefined;
    return row ? this.toArticle(row) : null;
  }

  /** Org-scoped search that also includes global (org_id NULL) articles. */
  searchArticles(filter: { orgId?: string | null; query?: string; limit?: number } = {}): KbArticle[] {
    const where: string[] = [];
    const args: SQLInputValue[] = [];
    if (filter.orgId) {
      where.push("(org_id = ? OR org_id IS NULL)");
      args.push(filter.orgId);
    }
    const terms = (filter.query ?? "").toLowerCase().split(/\s+/).filter((t) => t.length > 1).slice(0, 8);
    if (terms.length) {
      where.push(`(${terms.map(() => "(LOWER(title) LIKE ? OR LOWER(body) LIKE ? OR LOWER(tags) LIKE ?)").join(" OR ")})`);
      for (const t of terms) args.push(`%${t}%`, `%${t}%`, `%${t}%`);
    }
    args.push(filter.limit ?? 100);
    const rows = this.db
      .prepare(`SELECT * FROM kb_articles ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY updated_at DESC LIMIT ?`)
      .all(...args) as Row[];
    const articles = rows.map((r) => this.toArticle(r));
    if (!terms.length) return articles;
    const score = (a: KbArticle) =>
      terms.reduce((s, t) => s + (a.title.toLowerCase().includes(t) ? 3 : 0) + (a.body.toLowerCase().includes(t) ? 1 : 0), 0);
    return articles.sort((a, b) => score(b) - score(a));
  }

  deleteArticle(id: string): boolean {
    return this.db.prepare("DELETE FROM kb_articles WHERE id = ?").run(id).changes > 0;
  }

  private toArticle(row: Row): KbArticle {
    return { ...(row as unknown as KbArticle), tags: parse(row.tags, []) };
  }

  // -------------------------------------------------------------- models

  createModelProfile(input: {
    name: string;
    provider: string;
    model: string;
    baseUrl?: string;
    apiKey?: string;
    options?: Record<string, unknown>;
    fallbackId?: string | null;
    isDefault?: boolean;
  }): ModelProfile {
    const id = newId("mdl");
    tx(this.db, () => {
      if (input.isDefault) this.db.exec("UPDATE model_profiles SET is_default = 0");
      this.db
        .prepare(
          `INSERT INTO model_profiles (id, name, provider, model, base_url, api_key_sealed, options, fallback_id, is_default, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.name,
          input.provider,
          input.model,
          input.baseUrl ?? "",
          input.apiKey ? seal(this.secretKey, input.apiKey) : null,
          json(input.options ?? {}),
          input.fallbackId ?? null,
          input.isDefault ? 1 : 0,
          now(),
        );
    });
    return this.getModelProfile(id)!;
  }

  listModelProfiles(): ModelProfile[] {
    return (this.db.prepare("SELECT * FROM model_profiles ORDER BY is_default DESC, name COLLATE NOCASE").all() as Row[]).map((r) =>
      this.toModelProfile(r),
    );
  }

  getModelProfile(id: string): ModelProfile | null {
    const row = this.db.prepare("SELECT * FROM model_profiles WHERE id = ?").get(id) as Row | undefined;
    return row ? this.toModelProfile(row) : null;
  }

  getDefaultModelProfile(): ModelProfile | null {
    const row = this.db.prepare("SELECT * FROM model_profiles ORDER BY is_default DESC, created_at LIMIT 1").get() as Row | undefined;
    return row ? this.toModelProfile(row) : null;
  }

  /** Decrypted API key. Never return this from an API route. */
  getModelApiKey(id: string): string {
    const row = this.db.prepare("SELECT api_key_sealed FROM model_profiles WHERE id = ?").get(id) as Row | undefined;
    return row?.api_key_sealed ? unseal(this.secretKey, row.api_key_sealed as string) : "";
  }

  updateModelProfile(
    id: string,
    patch: { name?: string; model?: string; baseUrl?: string; apiKey?: string | null; options?: Record<string, unknown>; fallbackId?: string | null; isDefault?: boolean },
  ): ModelProfile | null {
    const current = this.getModelProfile(id);
    if (!current) return null;
    tx(this.db, () => {
      if (patch.isDefault) this.db.exec("UPDATE model_profiles SET is_default = 0");
      const sets: string[] = [];
      const args: SQLInputValue[] = [];
      const set = (col: string, value: SQLInputValue) => {
        sets.push(`${col} = ?`);
        args.push(value);
      };
      if (patch.name !== undefined) set("name", patch.name);
      if (patch.model !== undefined) set("model", patch.model);
      if (patch.baseUrl !== undefined) set("base_url", patch.baseUrl);
      if (patch.apiKey !== undefined) set("api_key_sealed", patch.apiKey ? seal(this.secretKey, patch.apiKey) : null);
      if (patch.options !== undefined) set("options", json(patch.options));
      if (patch.fallbackId !== undefined) set("fallback_id", patch.fallbackId);
      if (patch.isDefault !== undefined) set("is_default", patch.isDefault ? 1 : 0);
      if (sets.length) this.db.prepare(`UPDATE model_profiles SET ${sets.join(", ")} WHERE id = ?`).run(...args, id);
    });
    return this.getModelProfile(id);
  }

  deleteModelProfile(id: string): boolean {
    return tx(this.db, () => {
      this.db.prepare("UPDATE model_profiles SET fallback_id = NULL WHERE fallback_id = ?").run(id);
      return this.db.prepare("DELETE FROM model_profiles WHERE id = ?").run(id).changes > 0;
    });
  }

  private toModelProfile(row: Row): ModelProfile {
    return {
      id: row.id as string,
      name: row.name as string,
      provider: row.provider as ModelProfile["provider"],
      model: row.model as string,
      base_url: row.base_url as string,
      options: parse(row.options, {}),
      fallback_id: (row.fallback_id as string) ?? null,
      is_default: Boolean(row.is_default),
      has_key: Boolean(row.api_key_sealed),
      created_at: row.created_at as string,
    };
  }

  // ------------------------------------------------------------------ psa

  createPsaConnection(input: { kind: PsaKind; name: string; config: Record<string, string>; options?: Partial<PsaOptions> }): PsaConnection {
    const id = newId("psa");
    this.db
      .prepare("INSERT INTO psa_connections (id, kind, name, config_sealed, options, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(id, input.kind, input.name, seal(this.secretKey, json(input.config)), json({ ...DEFAULT_PSA_OPTIONS, ...input.options }), now());
    return this.getPsaConnection(id)!;
  }

  listPsaConnections(): PsaConnection[] {
    return (this.db.prepare("SELECT * FROM psa_connections ORDER BY created_at").all() as Row[]).map((r) => this.toPsa(r));
  }

  getPsaConnection(id: string): PsaConnection | null {
    const row = this.db.prepare("SELECT * FROM psa_connections WHERE id = ?").get(id) as Row | undefined;
    return row ? this.toPsa(row) : null;
  }

  getPsaConfig(id: string): Record<string, string> {
    const row = this.db.prepare("SELECT config_sealed FROM psa_connections WHERE id = ?").get(id) as Row | undefined;
    return row ? parse(unseal(this.secretKey, row.config_sealed as string), {}) : {};
  }

  updatePsaConnection(
    id: string,
    patch: {
      name?: string;
      config?: Record<string, string>;
      customerMap?: Record<string, string>;
      options?: Partial<PsaOptions>;
      cursor?: string | null;
      enabled?: boolean;
      status?: PsaConnection["status"];
      statusDetail?: string;
      lastSyncAt?: string;
    },
  ): PsaConnection | null {
    const current = this.getPsaConnection(id);
    if (!current) return null;
    const sets: string[] = [];
    const args: SQLInputValue[] = [];
    const set = (col: string, value: SQLInputValue) => {
      sets.push(`${col} = ?`);
      args.push(value);
    };
    if (patch.name !== undefined) set("name", patch.name);
    if (patch.config !== undefined) set("config_sealed", seal(this.secretKey, json({ ...this.getPsaConfig(id), ...patch.config })));
    if (patch.customerMap !== undefined) set("customer_map", json(patch.customerMap));
    if (patch.options !== undefined) set("options", json({ ...current.options, ...patch.options }));
    if (patch.cursor !== undefined) set("cursor", patch.cursor);
    if (patch.enabled !== undefined) set("enabled", patch.enabled ? 1 : 0);
    if (patch.status !== undefined) set("status", patch.status);
    if (patch.statusDetail !== undefined) set("status_detail", patch.statusDetail);
    if (patch.lastSyncAt !== undefined) set("last_sync_at", patch.lastSyncAt);
    if (sets.length) this.db.prepare(`UPDATE psa_connections SET ${sets.join(", ")} WHERE id = ?`).run(...args, id);
    return this.getPsaConnection(id);
  }

  deletePsaConnection(id: string): boolean {
    return this.db.prepare("DELETE FROM psa_connections WHERE id = ?").run(id).changes > 0;
  }

  private toPsa(row: Row): PsaConnection {
    return {
      id: row.id as string,
      kind: row.kind as PsaKind,
      name: row.name as string,
      customer_map: parse(row.customer_map, {}),
      options: { ...DEFAULT_PSA_OPTIONS, ...parse<Partial<PsaOptions>>(row.options, {}) },
      cursor: (row.cursor as string) ?? null,
      enabled: Boolean(row.enabled),
      status: row.status as PsaConnection["status"],
      status_detail: row.status_detail as string,
      last_sync_at: (row.last_sync_at as string) ?? null,
      created_at: row.created_at as string,
    };
  }

  createTicketLink(input: { ticketId: string; connectionId: string; externalId: string; externalNumber: string; seenCommentIds?: string[]; lastStatus?: string }): TicketLink {
    this.db
      .prepare(
        `INSERT INTO ticket_links (ticket_id, connection_id, external_id, external_number, seen_comment_ids, last_status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(input.ticketId, input.connectionId, input.externalId, input.externalNumber, json(input.seenCommentIds ?? []), input.lastStatus ?? "", now());
    return this.getTicketLink(input.ticketId, input.connectionId)!;
  }

  getTicketLink(ticketId: string, connectionId: string): TicketLink | null {
    const row = this.db.prepare("SELECT * FROM ticket_links WHERE ticket_id = ? AND connection_id = ?").get(ticketId, connectionId) as Row | undefined;
    return row ? this.toLink(row) : null;
  }

  findTicketLinkByExternal(connectionId: string, externalId: string): TicketLink | null {
    const row = this.db.prepare("SELECT * FROM ticket_links WHERE connection_id = ? AND external_id = ?").get(connectionId, externalId) as Row | undefined;
    return row ? this.toLink(row) : null;
  }

  listTicketLinks(filter: { connectionId?: string; ticketId?: string } = {}): TicketLink[] {
    const where: string[] = [];
    const args: SQLInputValue[] = [];
    if (filter.connectionId) {
      where.push("connection_id = ?");
      args.push(filter.connectionId);
    }
    if (filter.ticketId) {
      where.push("ticket_id = ?");
      args.push(filter.ticketId);
    }
    return (this.db.prepare(`SELECT * FROM ticket_links ${where.length ? `WHERE ${where.join(" AND ")}` : ""}`).all(...args) as Row[]).map((r) =>
      this.toLink(r),
    );
  }

  updateTicketLink(
    ticketId: string,
    connectionId: string,
    patch: {
      seenCommentIds?: string[];
      pushedEventIds?: string[];
      lastStatus?: string;
      loggedTime?: string[];
      timeEntryIds?: string[];
      lastOwner?: string;
      seenAttachmentIds?: string[];
      pushAttempts?: number;
    },
  ): void {
    const link = this.getTicketLink(ticketId, connectionId);
    if (!link) return;
    this.db
      .prepare(
        `UPDATE ticket_links SET seen_comment_ids = ?, pushed_event_ids = ?, last_status = ?, logged_time = ?, time_entry_ids = ?, last_owner = ?,
           seen_attachment_ids = ?, push_attempts = ? WHERE ticket_id = ? AND connection_id = ?`,
      )
      .run(
        json(patch.seenCommentIds ?? link.seen_comment_ids),
        json(patch.pushedEventIds ?? link.pushed_event_ids),
        patch.lastStatus ?? link.last_status,
        json(patch.loggedTime ?? link.logged_time),
        json(patch.timeEntryIds ?? link.time_entry_ids),
        patch.lastOwner ?? link.last_owner,
        json(patch.seenAttachmentIds ?? link.seen_attachment_ids),
        patch.pushAttempts ?? link.push_attempts,
        ticketId,
        connectionId,
      );
  }

  private toLink(row: Row): TicketLink {
    return {
      ...(row as unknown as TicketLink),
      seen_comment_ids: parse(row.seen_comment_ids, []),
      logged_time: parse(row.logged_time, []),
      pushed_event_ids: parse(row.pushed_event_ids, []),
      time_entry_ids: parse(row.time_entry_ids, []),
      seen_attachment_ids: parse(row.seen_attachment_ids, []),
      last_owner: (row.last_owner as string | undefined) ?? "",
    };
  }

  // ----------------------------------------------------------- schedules

  createSchedule(input: {
    orgId: string;
    ticketId?: string | null;
    templateId?: string | null;
    title: string;
    instruction: string;
    cadence: Cadence;
    mode?: RunMode;
    nextRunAt: string;
    createdBy: string;
  }): Schedule {
    const id = newId("sch");
    this.db
      .prepare(
        `INSERT INTO schedules (id, org_id, ticket_id, template_id, title, instruction, cadence, mode, next_run_at, enabled, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      )
      .run(id, input.orgId, input.ticketId ?? null, input.templateId ?? null, input.title, input.instruction, input.cadence, input.mode ?? "live", input.nextRunAt, input.createdBy, now());
    return this.getSchedule(id)!;
  }

  getSchedule(id: string): Schedule | null {
    const row = this.db.prepare("SELECT * FROM schedules WHERE id = ?").get(id) as Row | undefined;
    return row ? { ...(row as unknown as Schedule), enabled: Boolean(row.enabled) } : null;
  }

  listSchedules(filter: { orgId?: string; ticketId?: string } = {}): Schedule[] {
    const where: string[] = [];
    const args: SQLInputValue[] = [];
    if (filter.orgId) {
      where.push("org_id = ?");
      args.push(filter.orgId);
    }
    if (filter.ticketId) {
      where.push("ticket_id = ?");
      args.push(filter.ticketId);
    }
    return (
      this.db
        .prepare(`SELECT * FROM schedules ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY enabled DESC, next_run_at`)
        .all(...args) as Row[]
    ).map((r) => ({ ...(r as unknown as Schedule), enabled: Boolean(r.enabled) }));
  }

  dueSchedules(at: string): Schedule[] {
    return (this.db.prepare("SELECT * FROM schedules WHERE enabled = 1 AND next_run_at <= ? ORDER BY next_run_at").all(at) as Row[])
      .map((r) => ({ ...(r as unknown as Schedule), enabled: Boolean(r.enabled) }));
  }

  updateSchedule(
    id: string,
    patch: Partial<Pick<Schedule, "title" | "instruction" | "cadence" | "mode" | "next_run_at" | "last_run_at" | "last_run_id" | "enabled">>,
  ): Schedule | null {
    const current = this.getSchedule(id);
    if (!current) return null;
    const next = { ...current, ...patch };
    this.db
      .prepare(
        `UPDATE schedules SET title = ?, instruction = ?, cadence = ?, mode = ?, next_run_at = ?, last_run_at = ?, last_run_id = ?, enabled = ?
         WHERE id = ?`,
      )
      .run(next.title, next.instruction, next.cadence, next.mode, next.next_run_at, next.last_run_at, next.last_run_id, next.enabled ? 1 : 0, id);
    return next;
  }

  deleteSchedule(id: string): boolean {
    return this.db.prepare("DELETE FROM schedules WHERE id = ?").run(id).changes > 0;
  }

  // --------------------------------------------------------------- audit

  audit(entry: { orgId?: string | null; actor: string; action: string; target?: string; detail?: Record<string, unknown> }): void {
    this.db
      .prepare("INSERT INTO audit_log (id, org_id, actor, action, target, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(newId("aud"), entry.orgId ?? null, entry.actor, entry.action, entry.target ?? "", json(entry.detail ?? {}), now());
  }

  listAudit(filter: { orgId?: string; limit?: number } = {}): AuditEntry[] {
    const rows = filter.orgId
      ? this.db.prepare("SELECT * FROM audit_log WHERE org_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?").all(filter.orgId, filter.limit ?? 200)
      : this.db.prepare("SELECT * FROM audit_log ORDER BY created_at DESC, rowid DESC LIMIT ?").all(filter.limit ?? 200);
    return (rows as Row[]).map((r) => ({ ...(r as unknown as AuditEntry), detail: parse(r.detail, {}) }));
  }

  /** Failed starts of a schedule since it was last given up on. */
  failedStarts(scheduleId: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM audit_log WHERE target = ? AND action = 'schedule.start_failed'
         AND rowid > COALESCE((SELECT MAX(rowid) FROM audit_log WHERE target = ? AND action = 'schedule.gave_up'), 0)`,
      )
      .get(scheduleId, scheduleId) as Row;
    return Number(row.n);
  }

  countTicketsFromRequesterSince(orgId: string, requesterEmail: string, since: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM tickets WHERE org_id = ? AND LOWER(requester_email) = LOWER(?) AND created_at >= ?")
      .get(orgId, requesterEmail, since) as Row;
    return Number(row.n);
  }

  /** Security-sensitive changes Haley made on its own for one requester since the given ISO time. */
  countSelfServiceSince(orgId: string, requesterEmail: string, since: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM actions a JOIN runs r ON r.id = a.run_id JOIN tickets t ON t.id = r.ticket_id
         WHERE a.org_id = ? AND LOWER(t.requester_email) = LOWER(?) AND a.status = 'executed' AND a.risk = 'destructive'
           AND a.decided_by IS NULL AND a.executed_at >= ?`,
      )
      .get(orgId, requesterEmail, since) as Row;
    return Number(row.n);
  }

  /** Customer-system changes Haley executed for an org since the given ISO time. */
  countAgentChangesSince(orgId: string, since: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM actions WHERE org_id = ? AND status = 'executed' AND risk IN ('write', 'destructive')
           AND decided_by IS NULL AND executed_at >= ?`,
      )
      .get(orgId, since) as Row;
    return Number(row.n);
  }

  // --------------------------------------------------------------- stats

  stats(): Record<string, number> {
    const one = (sql: string) => Number((this.db.prepare(sql).get() as Row).n);
    return {
      orgs: one("SELECT COUNT(*) AS n FROM orgs"),
      integrations: one("SELECT COUNT(*) AS n FROM integrations"),
      openTickets: one("SELECT COUNT(*) AS n FROM tickets WHERE status NOT IN ('resolved', 'closed')"),
      awaitingApproval: one(`SELECT COUNT(*) AS n FROM actions WHERE status = 'pending_approval' AND run_id NOT IN (${COLLECTING})`),
      escalated: one("SELECT COUNT(*) AS n FROM tickets WHERE status = 'escalated'"),
      resolvedThisWeek: one(
        "SELECT COUNT(*) AS n FROM tickets WHERE status IN ('resolved', 'closed') AND resolved_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-7 days')",
      ),
      actionsExecutedThisWeek: one(
        "SELECT COUNT(*) AS n FROM actions WHERE status = 'executed' AND risk IN ('write', 'destructive') AND executed_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-7 days')",
      ),
      handovers: one(
        `SELECT COUNT(*) AS n FROM (
           SELECT COALESCE(r.ticket_id, r.id) AS owner FROM actions a JOIN runs r ON r.id = a.run_id
             WHERE a.secrets_sealed IS NOT NULL AND a.handed_over_at IS NULL
           UNION SELECT id FROM tickets WHERE untold_since IS NOT NULL)`,
      ),
      kbArticles: one("SELECT COUNT(*) AS n FROM kb_articles"),
      kbDrafts: one("SELECT COUNT(*) AS n FROM kb_drafts"),
      activeRuns: one("SELECT COUNT(*) AS n FROM runs WHERE status IN ('queued', 'running')"),
    };
  }
}
