import { DatabaseSync } from "node:sqlite";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS orgs (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  domain TEXT NOT NULL DEFAULT '',
  autonomy TEXT NOT NULL DEFAULT 'supervised',
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS integrations (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  label TEXT NOT NULL,
  mode TEXT NOT NULL,
  config_sealed TEXT,
  state TEXT,
  status TEXT NOT NULL DEFAULT 'unknown',
  status_detail TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  UNIQUE (org_id, provider)
);

CREATE TABLE IF NOT EXISTS tickets (
  id TEXT PRIMARY KEY,
  number INTEGER NOT NULL UNIQUE,
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  requester_name TEXT NOT NULL DEFAULT '',
  requester_email TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'new',
  priority TEXT NOT NULL DEFAULT 'normal',
  category TEXT NOT NULL DEFAULT 'uncategorized',
  assignee TEXT NOT NULL DEFAULT 'haley',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ticket_events (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  author TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  meta TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  ticket_id TEXT REFERENCES tickets(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  instruction TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,
  messages TEXT NOT NULL DEFAULT '[]',
  pending TEXT,
  summary TEXT NOT NULL DEFAULT '',
  error TEXT NOT NULL DEFAULT '',
  iterations INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL DEFAULT 'system',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS actions (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  org_id TEXT NOT NULL,
  tool_use_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  input TEXT NOT NULL,
  risk TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  rationale TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,
  result TEXT,
  secrets_sealed TEXT,
  decided_by TEXT,
  decision_note TEXT,
  decided_at TEXT,
  executed_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS kb_articles (
  id TEXT PRIMARY KEY,
  org_id TEXT REFERENCES orgs(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  tags TEXT NOT NULL DEFAULT '[]',
  source TEXT NOT NULL DEFAULT 'manual',
  run_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_log (
  id TEXT PRIMARY KEY,
  org_id TEXT,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tickets_org ON tickets(org_id, status);
CREATE INDEX IF NOT EXISTS idx_events_ticket ON ticket_events(ticket_id, created_at);
CREATE INDEX IF NOT EXISTS idx_runs_ticket ON runs(ticket_id);
CREATE INDEX IF NOT EXISTS idx_actions_run ON actions(run_id);
CREATE INDEX IF NOT EXISTS idx_actions_status ON actions(status);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log(created_at);
`;

export type Db = DatabaseSync;

/** Forward-only migrations, applied in order and tracked with PRAGMA user_version. */
const MIGRATIONS: string[] = [
  // 1: end-user channels, verified identity, per-org self-service settings
  `ALTER TABLE orgs ADD COLUMN settings TEXT NOT NULL DEFAULT '{}';
   ALTER TABLE tickets ADD COLUMN channel TEXT NOT NULL DEFAULT 'portal';
   ALTER TABLE tickets ADD COLUMN channel_ref TEXT NOT NULL DEFAULT '{}';
   ALTER TABLE tickets ADD COLUMN assurance TEXT NOT NULL DEFAULT 'none';
   ALTER TABLE tickets ADD COLUMN verification TEXT NOT NULL DEFAULT '';
   ALTER TABLE tickets ADD COLUMN needs_followup INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE actions ADD COLUMN policy_reason TEXT NOT NULL DEFAULT '';
   ALTER TABLE runs ADD COLUMN mode TEXT NOT NULL DEFAULT 'live';
   CREATE INDEX IF NOT EXISTS idx_tickets_requester ON tickets(channel, requester_email, status);`,
  // 2: schedules and SLA timestamps
  `CREATE TABLE IF NOT EXISTS schedules (
     id TEXT PRIMARY KEY,
     org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
     ticket_id TEXT REFERENCES tickets(id) ON DELETE CASCADE,
     title TEXT NOT NULL,
     instruction TEXT NOT NULL,
     cadence TEXT NOT NULL,
     mode TEXT NOT NULL DEFAULT 'live',
     next_run_at TEXT,
     last_run_at TEXT,
     last_run_id TEXT,
     enabled INTEGER NOT NULL DEFAULT 1,
     created_by TEXT NOT NULL,
     created_at TEXT NOT NULL
   );
   CREATE INDEX IF NOT EXISTS idx_schedules_due ON schedules(enabled, next_run_at);
   ALTER TABLE tickets ADD COLUMN first_response_at TEXT;
   ALTER TABLE tickets ADD COLUMN resolved_at TEXT;
   ALTER TABLE tickets ADD COLUMN sla_escalated INTEGER NOT NULL DEFAULT 0;`,
  // 3: provider-agnostic AI models
  `CREATE TABLE IF NOT EXISTS model_profiles (
     id TEXT PRIMARY KEY,
     name TEXT NOT NULL,
     provider TEXT NOT NULL,
     model TEXT NOT NULL,
     base_url TEXT NOT NULL DEFAULT '',
     api_key_sealed TEXT,
     options TEXT NOT NULL DEFAULT '{}',
     fallback_id TEXT,
     is_default INTEGER NOT NULL DEFAULT 0,
     created_at TEXT NOT NULL
   );
   ALTER TABLE runs ADD COLUMN model TEXT NOT NULL DEFAULT '';`,
  // 4: MFA step-up verification and one-time secret links
  `ALTER TABLE tickets ADD COLUMN mfa_verified_at TEXT;
   ALTER TABLE tickets ADD COLUMN mfa_method TEXT NOT NULL DEFAULT '';
   CREATE TABLE IF NOT EXISTS verification_attempts (
     id TEXT PRIMARY KEY,
     org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
     ticket_id TEXT REFERENCES tickets(id) ON DELETE CASCADE,
     method TEXT NOT NULL,
     target TEXT NOT NULL,
     outcome TEXT NOT NULL,
     detail TEXT NOT NULL DEFAULT '',
     created_at TEXT NOT NULL
   );
   CREATE INDEX IF NOT EXISTS idx_verification_target ON verification_attempts(target, created_at);
   CREATE TABLE IF NOT EXISTS secret_links (
     token_hash TEXT PRIMARY KEY,
     action_id TEXT NOT NULL REFERENCES actions(id) ON DELETE CASCADE,
     ticket_id TEXT NOT NULL,
     expires_at TEXT NOT NULL,
     viewed_at TEXT,
     created_at TEXT NOT NULL
   );`,
  // 5: PSA / service desk sync (SyncroMSP, Dynamics 365)
  `CREATE TABLE IF NOT EXISTS psa_connections (
     id TEXT PRIMARY KEY,
     kind TEXT NOT NULL,
     name TEXT NOT NULL,
     config_sealed TEXT NOT NULL,
     customer_map TEXT NOT NULL DEFAULT '{}',
     options TEXT NOT NULL DEFAULT '{}',
     cursor TEXT,
     enabled INTEGER NOT NULL DEFAULT 1,
     status TEXT NOT NULL DEFAULT 'unknown',
     status_detail TEXT NOT NULL DEFAULT '',
     last_sync_at TEXT,
     created_at TEXT NOT NULL
   );
   CREATE TABLE IF NOT EXISTS ticket_links (
     ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
     connection_id TEXT NOT NULL REFERENCES psa_connections(id) ON DELETE CASCADE,
     external_id TEXT NOT NULL,
     external_number TEXT NOT NULL DEFAULT '',
     seen_comment_ids TEXT NOT NULL DEFAULT '[]',
     pushed_event_ids TEXT NOT NULL DEFAULT '[]',
     last_status TEXT NOT NULL DEFAULT '',
     created_at TEXT NOT NULL,
     PRIMARY KEY (ticket_id, connection_id),
     UNIQUE (connection_id, external_id)
   );`,
  // 6: client policy rules can route an approval to named technicians; Microsoft 365 tenant discovery
  `ALTER TABLE actions ADD COLUMN approvers TEXT NOT NULL DEFAULT '[]';
   CREATE TABLE IF NOT EXISTS tenant_discoveries (
     integration_id TEXT PRIMARY KEY REFERENCES integrations(id) ON DELETE CASCADE,
     data TEXT NOT NULL,
     created_at TEXT NOT NULL
   );`,
  // 7: per-client memory: short facts Haley learns about a client's environment
  `CREATE TABLE IF NOT EXISTS client_memories (
     id TEXT PRIMARY KEY,
     org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
     content TEXT NOT NULL,
     status TEXT NOT NULL,
     source TEXT NOT NULL,
     run_id TEXT,
     ticket_id TEXT,
     created_by TEXT NOT NULL,
     reviewed_by TEXT,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL
   );
   CREATE INDEX IF NOT EXISTS idx_client_memories_org ON client_memories(org_id, status);`,
  // 8: billing metrics: model usage per call, the recipe a run came from, confirmed resolutions, workspace settings
  `CREATE TABLE IF NOT EXISTS model_usage (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
     org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
     model TEXT NOT NULL,
     input_tokens INTEGER NOT NULL,
     output_tokens INTEGER NOT NULL,
     created_at TEXT NOT NULL
   );
   CREATE INDEX IF NOT EXISTS idx_model_usage_org ON model_usage(org_id, created_at);
   ALTER TABLE runs ADD COLUMN template_id TEXT;
   ALTER TABLE tickets ADD COLUMN resolution_confirmed_at TEXT;
   CREATE TABLE IF NOT EXISTS workspace_settings (
     key TEXT PRIMARY KEY,
     value TEXT NOT NULL
   );`,
  // 9: preserve recipe attribution when recurring tasks fire
  `ALTER TABLE schedules ADD COLUMN template_id TEXT;`,
  // 10: Haley's work logged as PSA time entries
  `ALTER TABLE ticket_links ADD COLUMN logged_time TEXT NOT NULL DEFAULT '[]';`,
  // 11: incidents: several tickets about one shared problem (a likely outage)
  `CREATE TABLE IF NOT EXISTS incidents (
     id TEXT PRIMARY KEY,
     org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
     title TEXT NOT NULL,
     status TEXT NOT NULL DEFAULT 'open',
     created_by TEXT NOT NULL,
     created_at TEXT NOT NULL,
     resolved_at TEXT
   );
   CREATE INDEX IF NOT EXISTS idx_incidents_org ON incidents(org_id, status);
   ALTER TABLE tickets ADD COLUMN incident_id TEXT REFERENCES incidents(id) ON DELETE SET NULL;
   CREATE INDEX IF NOT EXISTS idx_tickets_incident ON tickets(incident_id);`,
  // 12: model calls outside runs (the technician copilot) are billed too: run_id becomes optional
  `CREATE TABLE model_usage_v12 (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     run_id TEXT REFERENCES runs(id) ON DELETE CASCADE,
     org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
     model TEXT NOT NULL,
     input_tokens INTEGER NOT NULL,
     output_tokens INTEGER NOT NULL,
     created_at TEXT NOT NULL,
     purpose TEXT NOT NULL DEFAULT 'run'
   );
   INSERT INTO model_usage_v12 (id, run_id, org_id, model, input_tokens, output_tokens, created_at)
     SELECT id, run_id, org_id, model, input_tokens, output_tokens, created_at FROM model_usage;
   DROP TABLE model_usage;
   ALTER TABLE model_usage_v12 RENAME TO model_usage;
   CREATE INDEX IF NOT EXISTS idx_model_usage_org ON model_usage(org_id, created_at);
   CREATE INDEX IF NOT EXISTS idx_model_usage_run ON model_usage(run_id);`,
  // 13: technician directory: who the MSP's technicians are, and their Slack and Teams identities
  `CREATE TABLE IF NOT EXISTS technicians (
     id TEXT PRIMARY KEY,
     name TEXT NOT NULL UNIQUE COLLATE NOCASE,
     email TEXT,
     slack_user_id TEXT,
     teams_aad_id TEXT,
     psa_refs TEXT NOT NULL DEFAULT '{}',
     working_hours TEXT,
     active INTEGER NOT NULL DEFAULT 1,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL
   );
   CREATE UNIQUE INDEX IF NOT EXISTS idx_technicians_email ON technicians(email COLLATE NOCASE) WHERE email IS NOT NULL;
   CREATE UNIQUE INDEX IF NOT EXISTS idx_technicians_slack ON technicians(slack_user_id) WHERE slack_user_id IS NOT NULL;
   CREATE UNIQUE INDEX IF NOT EXISTS idx_technicians_teams ON technicians(teams_aad_id) WHERE teams_aad_id IS NOT NULL;`,
  // 14: approval cards and escalation notices posted to the MSP's Slack and Teams, so they can be updated
  `CREATE TABLE IF NOT EXISTS approval_posts (
     id TEXT PRIMARY KEY,
     action_id TEXT REFERENCES actions(id) ON DELETE CASCADE,
     ticket_id TEXT REFERENCES tickets(id) ON DELETE CASCADE,
     channel TEXT NOT NULL,
     ref TEXT NOT NULL,
     created_at TEXT NOT NULL
   );
   CREATE INDEX IF NOT EXISTS idx_approval_posts_action ON approval_posts(action_id);`,
  // 15: ticket flags (a frustrated requester, a VIP) and the technician suggested when Haley escalates
  `ALTER TABLE tickets ADD COLUMN flags TEXT NOT NULL DEFAULT '{}';
   ALTER TABLE tickets ADD COLUMN suggested_assignee TEXT;`,
  // 16: lessons from technicians' decisions: copilot drafts (to see how they were edited) and suggested policy rules
  `CREATE TABLE IF NOT EXISTS assist_drafts (
     id TEXT PRIMARY KEY,
     ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
     mode TEXT NOT NULL,
     text TEXT NOT NULL,
     created_by TEXT NOT NULL,
     created_at TEXT NOT NULL
   );
   CREATE TABLE IF NOT EXISTS rule_suggestions (
     id TEXT PRIMARY KEY,
     org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
     rule TEXT NOT NULL,
     why TEXT NOT NULL,
     ticket_id TEXT REFERENCES tickets(id) ON DELETE SET NULL,
     run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
     status TEXT NOT NULL DEFAULT 'pending',
     decided_by TEXT,
     created_at TEXT NOT NULL
   );
   CREATE INDEX IF NOT EXISTS idx_rule_suggestions_org ON rule_suggestions(org_id, status);`,
  // 17: attachments (screenshots, PDFs, text files) on tickets; the bytes stay in the database file
  `CREATE TABLE IF NOT EXISTS attachments (
     id TEXT PRIMARY KEY,
     ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
     event_id TEXT,
     source TEXT NOT NULL,
     filename TEXT NOT NULL,
     media_type TEXT NOT NULL,
     kind TEXT NOT NULL,
     size INTEGER NOT NULL,
     sha256 TEXT NOT NULL,
     extracted_text TEXT,
     note TEXT NOT NULL DEFAULT '',
     data BLOB,
     created_at TEXT NOT NULL
   );
   CREATE INDEX IF NOT EXISTS idx_attachments_ticket ON attachments(ticket_id, created_at);`,
  // 18: "What would Haley handle?" reports from PSA ticket history (aggregates only; raw tickets aren't kept)
  `CREATE TABLE IF NOT EXISTS insight_reports (
     id TEXT PRIMARY KEY,
     created_by TEXT NOT NULL,
     params TEXT NOT NULL,
     status TEXT NOT NULL,
     result TEXT,
     error TEXT,
     created_at TEXT NOT NULL,
     finished_at TEXT
   );`,
  // 19: PSA ticket owners, technicians' PSA time entries and PSA attachments on synced tickets
  `ALTER TABLE ticket_links ADD COLUMN last_owner TEXT NOT NULL DEFAULT '';
   ALTER TABLE ticket_links ADD COLUMN seen_attachment_ids TEXT NOT NULL DEFAULT '[]';
   ALTER TABLE ticket_links ADD COLUMN time_entry_ids TEXT NOT NULL DEFAULT '[]';`,
  // 20: approval cards sent to approvers directly, and one reminder per waiting change
  `ALTER TABLE actions ADD COLUMN reminded_at TEXT;
   ALTER TABLE approval_posts ADD COLUMN kind TEXT NOT NULL DEFAULT 'card';`,
  // 21: retry a linked ticket whose notes or status didn't reach the PSA
  `ALTER TABLE ticket_links ADD COLUMN push_attempts INTEGER NOT NULL DEFAULT 0;`,
  // 22: technician roles, dashboard sessions (Microsoft sign-in) and keys that can only open tickets
  `ALTER TABLE technicians ADD COLUMN role TEXT NOT NULL DEFAULT 'technician';
   CREATE TABLE IF NOT EXISTS sessions (
     token_hash TEXT PRIMARY KEY,
     technician_id TEXT NOT NULL REFERENCES technicians(id) ON DELETE CASCADE,
     account_id TEXT NOT NULL,
     created_at TEXT NOT NULL,
     last_seen_at TEXT NOT NULL,
     expires_at TEXT NOT NULL
   );
   CREATE TABLE IF NOT EXISTS intake_keys (
     id TEXT PRIMARY KEY,
     name TEXT NOT NULL,
     key_hash TEXT NOT NULL UNIQUE,
     org_id TEXT REFERENCES orgs(id) ON DELETE CASCADE,
     may_vouch INTEGER NOT NULL DEFAULT 0,
     created_by TEXT NOT NULL,
     created_at TEXT NOT NULL,
     last_used_at TEXT,
     revoked_at TEXT
   );`,
  // 23: outcomes of changes that finish after their API call returned (scripts, restarts, isolation)
  `CREATE TABLE IF NOT EXISTS fix_checks (
     action_id TEXT PRIMARY KEY REFERENCES actions(id) ON DELETE CASCADE,
     org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
     ticket_id TEXT REFERENCES tickets(id) ON DELETE CASCADE,
     run_id TEXT NOT NULL,
     before_state TEXT,
     state TEXT NOT NULL,
     detail TEXT NOT NULL DEFAULT '',
     output TEXT NOT NULL DEFAULT '',
     created_at TEXT NOT NULL,
     next_look_at TEXT,
     give_up_at TEXT NOT NULL,
     settled_at TEXT,
     reported_at TEXT
   );
   CREATE INDEX IF NOT EXISTS idx_fix_checks_due ON fix_checks(state, next_look_at);
   CREATE INDEX IF NOT EXISTS idx_fix_checks_ticket ON fix_checks(ticket_id);`,
  // 24: earlier copies of articles, and Haley's articles held for review
  `ALTER TABLE kb_articles ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
   ALTER TABLE kb_articles ADD COLUMN updated_by TEXT NOT NULL DEFAULT '';
   ALTER TABLE kb_articles ADD COLUMN edited_by TEXT;
   ALTER TABLE kb_articles ADD COLUMN reviewed_at TEXT;
   UPDATE kb_articles SET edited_by = (
     SELECT actor FROM audit_log WHERE target = kb_articles.id AND action IN ('kb.created', 'kb.updated') ORDER BY created_at DESC LIMIT 1
   );
   UPDATE kb_articles SET edited_by = 'a technician' WHERE edited_by IS NULL AND source = 'manual';
   UPDATE kb_articles SET updated_by = COALESCE(edited_by, 'haley'), reviewed_at = CASE WHEN edited_by IS NULL THEN NULL ELSE updated_at END;
   CREATE TABLE IF NOT EXISTS kb_versions (
     article_id TEXT NOT NULL REFERENCES kb_articles(id) ON DELETE CASCADE,
     version INTEGER NOT NULL,
     title TEXT NOT NULL,
     body TEXT NOT NULL,
     tags TEXT NOT NULL,
     author TEXT NOT NULL,
     saved_at TEXT NOT NULL,
     PRIMARY KEY (article_id, version)
   );
   CREATE TABLE IF NOT EXISTS kb_drafts (
     id TEXT PRIMARY KEY,
     article_id TEXT REFERENCES kb_articles(id) ON DELETE CASCADE,
     org_id TEXT REFERENCES orgs(id) ON DELETE CASCADE,
     title TEXT NOT NULL,
     body TEXT NOT NULL,
     tags TEXT NOT NULL,
     run_id TEXT NOT NULL,
     ticket_id TEXT REFERENCES tickets(id) ON DELETE SET NULL,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL
   );`,
  // 25: actions whose results show someone's private details, which viewers don't see
  `ALTER TABLE actions ADD COLUMN private INTEGER NOT NULL DEFAULT 0;
   UPDATE actions SET private = 1 WHERE tool IN ('m365_list_inbox_rules', 'm365_disable_inbox_rule', 'm365_delete_inbox_rule');`,
  // 26: what a run was doing when the server stopped, and how often that happened to it. Nobody recorded whether steps
  // already approved had started, so they count as started and are never run on a guess.
  `ALTER TABLE actions ADD COLUMN started_at TEXT;
   UPDATE actions SET started_at = COALESCE(decided_at, created_at) WHERE status = 'approved';
   ALTER TABLE runs ADD COLUMN restarts INTEGER NOT NULL DEFAULT 0;`,
  // 27: what still has to reach the requester: credentials, and replies that couldn't be sent. Older ones count as done.
  // Also the accounts each change affects, for approval cards.
  `ALTER TABLE actions ADD COLUMN handed_over_at TEXT;
   UPDATE actions SET handed_over_at = COALESCE(executed_at, created_at) WHERE secrets_sealed IS NOT NULL;
   ALTER TABLE tickets ADD COLUMN untold_since TEXT;
   ALTER TABLE actions ADD COLUMN targets TEXT;`,
  // 28: questions Haley emailed to a client's approvers, and their answers
  `CREATE TABLE confirmations (
     id TEXT PRIMARY KEY,
     token_hash TEXT NOT NULL UNIQUE,
     org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
     ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
     run_id TEXT NOT NULL,
     approver TEXT NOT NULL,
     question TEXT NOT NULL,
     answer TEXT,
     answered_at TEXT,
     expires_at TEXT NOT NULL,
     expired_at TEXT,
     created_at TEXT NOT NULL
   );
   CREATE INDEX idx_confirmations_ticket ON confirmations(ticket_id);`,
  // 29: access given until a date, which the server takes back
  `CREATE TABLE access_grants (
     id TEXT PRIMARY KEY,
     org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
     ticket_id TEXT REFERENCES tickets(id) ON DELETE SET NULL,
     action_id TEXT NOT NULL,
     integration_id TEXT NOT NULL,
     tool TEXT NOT NULL,
     ids TEXT NOT NULL,
     names TEXT NOT NULL,
     account TEXT NOT NULL,
     resource TEXT NOT NULL,
     state TEXT NOT NULL,
     ends_at TEXT NOT NULL,
     approved_by TEXT,
     tries INTEGER NOT NULL DEFAULT 0,
     next_try_at TEXT,
     last_error TEXT,
     ended_at TEXT,
     ended_by TEXT,
     end_reason TEXT,
     created_at TEXT NOT NULL
   );
   CREATE INDEX idx_access_grants_state ON access_grants(state, ends_at);
   CREATE INDEX idx_access_grants_ticket ON access_grants(ticket_id);`,
  // 30: a sample of the tickets Haley resolved alone, for a technician to check afterwards
  `CREATE TABLE ticket_reviews (
     id TEXT PRIMARY KEY,
     org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
     ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
     resolved_at TEXT NOT NULL,
     verdict TEXT,
     reason TEXT,
     note TEXT NOT NULL DEFAULT '',
     reviewer TEXT,
     reviewed_at TEXT,
     created_at TEXT NOT NULL,
     UNIQUE (ticket_id, resolved_at)
   );
   CREATE INDEX idx_ticket_reviews_open ON ticket_reviews(verdict, created_at);
   ALTER TABLE rule_suggestions ADD COLUMN record_tool TEXT;`,
  // 31: how to put a simple change back
  `CREATE TABLE action_undos (
     action_id TEXT PRIMARY KEY REFERENCES actions(id) ON DELETE CASCADE,
     integration_id TEXT NOT NULL,
     data_sealed TEXT NOT NULL,
     text TEXT NOT NULL,
     limits TEXT NOT NULL DEFAULT '',
     account TEXT NOT NULL,
     groups TEXT NOT NULL DEFAULT '[]',
     claimed_at TEXT,
     undone_by TEXT,
     undone_at TEXT,
     created_at TEXT NOT NULL
   );`,
  // 32: waking the person on call
  `ALTER TABLE technicians ADD COLUMN pager_email TEXT;
   ALTER TABLE orgs ADD COLUMN page_limit_told_at TEXT;
   CREATE TABLE pages (
     id TEXT PRIMARY KEY,
     org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
     ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
     night TEXT NOT NULL,
     kind TEXT NOT NULL,
     state TEXT NOT NULL DEFAULT 'waiting',
     asks INTEGER NOT NULL DEFAULT 0,
     starts INTEGER NOT NULL DEFAULT 0,
     next_at TEXT,
     first_asked_at TEXT,
     limited INTEGER NOT NULL DEFAULT 0,
     told TEXT,
     taken_by TEXT,
     taken_at TEXT,
     created_at TEXT NOT NULL,
     UNIQUE (ticket_id, night)
   );
   CREATE INDEX idx_pages_org ON pages(org_id, state);`,
];

/** `upTo`: stop at this version, as an older Haley would (tests of upgrades). */
export function openDb(path: string, upTo = MIGRATIONS.length): Db {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
  db.exec(SCHEMA);
  const { user_version: version } = db.prepare("PRAGMA user_version").get() as { user_version: number };
  for (let i = version; i < upTo; i++) {
    tx(db, () => {
      db.exec(MIGRATIONS[i]);
      db.exec(`PRAGMA user_version = ${i + 1}`);
    });
  }
  return db;
}

/** Runs fn inside a transaction; rolls back on throw. */
export function tx<T>(db: Db, fn: () => T): T {
  db.exec("BEGIN");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}
