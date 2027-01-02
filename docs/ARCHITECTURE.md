# Architecture

```
            ┌──────────────┐        ┌────────────────────────────── server ─────────────────────────────┐
 browser ──▶│  web (React) │──/api─▶│ app.ts (Fastify routes, token auth, validation)                    │
            └──────────────┘        │                                                                    │
 email ─────── /hooks/email ───────▶│ routes/hooks.ts ─▶ channels/* (verify caller, resolve identity)    │
 Slack ─────── /hooks/slack/events ▶│        │                     email · slack · teams · chat         │
 Teams ─────── /hooks/teams/messages│        ▼                                                           │
 chat bridge ─ /hooks/chat ────────▶│   ChannelHub: open/continue ticket, ack, start Haley, deliver ◀─┐  │
                                    │        │                                             replies  │  │
                                    │        ▼                                                      │  │
                                    │   AgentService (agent/runner.ts) ── tool-use loop ─▶ Claude API │  │
                                    │        │  policy.ts: run / approve / block per call ──────────┘  │
                                    │        ├─ built-in tools: tickets, replies, KB, follow-ups         │
                                    │        └─ connectors: m365 (Graph), google (Admin SDK), slack      │
                                    │           ninjaone (RMM), itglue, hudu (docs), rest (any API)      │
                                    │                                                                    │
                                    │   Scheduler: recurring tasks, Haley's follow-ups, SLA escalation   │
                                    │   Store (SQLite): orgs, integrations, tickets, runs, actions,      │
                                    │     schedules, kb_articles, audit_log; credentials AES-256-GCM     │
                                    └────────────────────────────────────────────────────────────────────┘
```

## The agent loop

`AgentService` (`server/src/agent/runner.ts`) runs a manual Claude tool-use loop rather than the SDK's tool runner, because a run must be able to **pause for hours** while a technician decides on an action, then resume from a different HTTP request or after the approval arrives.

1. A run starts from a ticket or a task. The first user message holds today's date, the organization context (autonomy policy, connected systems, MSP notes) and the ticket with its history. The system prompt (`agent/prompts.ts`) is identical for every run so it caches.
2. Each model turn is appended to `runs.messages` exactly as returned: the history is append-only, which keeps prompt caching and thinking-block replay valid.
3. For every `tool_use` block the runner validates the input with the tool's zod schema, resolves targets and safety checks, then evaluates the client's current policy and requester authority. Pause is checked before every call and again after asynchronous lookups:
   - **run**: executes now and records an `actions` row.
   - **block**: records a blocked action and returns an error result telling the model to recommend the step instead.
   - **approve**: records a `pending_approval` action and keeps going through the other calls in the turn.
4. If anything is pending, the run is saved as `awaiting_approval` together with the results already produced (`runs.pending`), and the ticket moves to `awaiting_approval`.
5. When the last pending action of a run is approved or rejected, `resume()` checks the kill switch and current policy before executing the approved ones. New blocks, failed verification and changed named approvers invalidate the old approval. Rejections become error results that carry the technician's note; all results return **in the order the model called them**, and the loop continues.
6. The loop ends on `end_turn` (the final text becomes the technician summary on the ticket), on a refusal, context or iteration limit (the run fails and the ticket is escalated), or on an API error.

**What she told the requester.** When a run ends, `agent/promises.ts` checks its replies. If one says that someone on the team has the request but the ticket wasn't handed over, or promises to check back with nothing booked, she is reminded once and can put it right. It matches common wording only. She is also reminded once when the run ends and the requester has had no answer since they last wrote (from her, or from a technician here or in the PSA), or when she asked a question and left the ticket in progress. That skips alert tickets, tickets opened in the dashboard when no email is set up to answer them, tickets a technician holds, and escalated ones from an unverified sender. If she answers that reminder by saying she already replied, and nobody ever answered on the ticket, she's told once that nothing was sent. The summary gets a line for the technicians that no reply is on record when it still says so, or when she was reminded and sent nothing. It also gets one when it says that credentials were passed on while they're still held. A reply she writes while changes wait for approval isn't sent, and she's told so again with the results. A ticket handed over in a run stays escalated for the rest of it, whatever status she sets.

**Limits.** `RunQueue` (`agent/runQueue.ts`) lets `HALEY_MAX_RUNS` runs work at once, and `HALEY_MAX_RUNS_PER_CLIENT` for one client. The rest wait as `queued`: decided approvals go first, then people's tickets, then alerts, schedules and tasks. A run waiting for approval holds no place.

**Restarts.** `stop()` lets the current step finish and leaves runs as they are; `recoverInterrupted()` continues them at the next start from the last saved turn. `actions.started_at` is saved just before a step runs, so a step with a start and no result is never run again: it's marked failed with "may or may not have happened", and Haley is told to check. Details: `docs/specs/RELIABILITY.md`.

**What's left for a person.** `tickets.untold_since` is set when a reply couldn't be sent, and `actions.handed_over_at` when credentials reached their owner. `GET /api/handovers` lists what's open (`routes/handovers.ts`), and `update_ticket` refuses `resolved` and `waiting_on_customer` while something is.

**Related changes.** Changes waiting on the same run show as one card in the dashboard (`web/src/components/ApprovalGroup.tsx`). "Approve all" still sends one decision per change, so approver rules and the audit log work as before. When Haley proposes a single change, the server asks her what else the request needs, at most twice in a run, before it tells anyone (`docs/specs/GROUP_APPROVALS.md`, `HALEY_GROUP_APPROVALS`).

### Any model: `server/src/ai/`

The runner stores conversations in a **provider-neutral format**: text, tool calls and tool results (`ai/types.ts`). Adapters translate to each provider's wire format.

- **`ai/anthropic.ts`, native Claude:**
  - adaptive thinking;
  - streaming with `finalMessage()`;
  - prompt caching of the system prompt and conversation;
  - eager input streaming;
  - server-side refusal fallbacks.

  Claude's own turns, thinking blocks included, are replayed untouched when the run continues on the same model.
- **`ai/openai.ts`, any OpenAI-compatible `/chat/completions` endpoint with function calling.** It handles tool calls without ids, non-JSON arguments and misreported finish reasons. What a server attaches to its own turns (`extra_content`) goes back to the same model unchanged. Gemini needs this from version 3 on: it refuses a tool call that comes back without its thought signature. Calls made by another model get the placeholder that Google documents.
- **Model profiles** (`model_profiles` table, `ai/registry.ts`) hold the provider, model, base URL, an encrypted API key, options and a fallback profile.
  - There is one workspace default, and a client can override it (`settings.modelProfileId`).
  - `FallbackLlm` walks the fallback chain on errors. If the provider was busy or unreachable, the runner then asks again after 5, 20 and 60 seconds.
  - Because the conversation is neutral, a run can continue on a different model: after a fallback, a default change, or a pause for approval.
  - Runs record which provider/model served them.
  - **Test** on the AI models page asks for a tool call and then sends its result back, since some servers only refuse the second request.
  - `POST /api/models/:id/test` checks that a model can call tools, since Haley can't work with one that can't.

On first start, a Claude profile is created from `HALEY_MODEL`, `HALEY_EFFORT` and `HALEY_FALLBACKS`, using the server's environment credentials.

### End-user channels

`channels/hub.ts` is the single entry point for messages from end users (see [CHANNELS.md](CHANNELS.md) for setup).

1. **Verify the caller.** Each webhook checks its own proof: a shared secret for email, Slack's HMAC signature with a replay window, the Bot Framework JWT for Teams (checked against Microsoft's published signing keys), and HMAC for the chat bridge.
2. **Resolve the client and the person.** The client comes from the email domain, the Slack workspace, the Entra tenant or the bridge. The person's **assurance level** comes from DMARC/DKIM alignment, the Slack profile email (guests excluded), or the Teams Entra object ID matched in the client's directory.
3. **Thread.** A message continues an open ticket if it matches the email subject tag or message ID, the Slack thread or DM, the Teams conversation, or the bridge thread, and establishes the same requester with at least the original channel's identity assurance. Unverified messages cannot reuse an earlier MFA step-up. Otherwise it opens a separate ticket, sends an acknowledgement and starts Haley. PSA comments that cannot establish a safe continuation remain visible to technicians but are excluded from later agent context.
4. **Follow-ups.** A message on a busy ticket sets `needs_followup`, and a fresh pass starts when the current run ends. Messages on escalated tickets wait for the technician.
5. **Replies.** `reply_to_requester`, technician replies and automatic notices ("needs a quick sign-off", "passed to the IT team") all go out on the ticket's channel, and the delivery result is stored on the timeline.

### Step-up verification

- **Providers:** verification providers are ordinary client integrations with `kind: "verification"`: Duo (`verification/duo.ts`, Auth API with v5 HMAC-SHA512 signing), Okta (`verification/okta.ts`, Factors API) and SMS code (`verification/sms.ts`, Twilio).
- **Phone lookup:** the SMS provider finds the user's mobile number through the client's other connectors (Microsoft 365 phone methods or the Google recovery phone).
- **Tools:** `verify_requester_identity` and, for codes, `confirm_verification_code` are available on ticket runs when a verifier exists.
- **Approval:** an approval stamps `mfa_verified_at`, and `effectiveAssurance()` counts it as the `mfa` level for 30 minutes.
- **Denial:** a denial escalates the ticket, and the runner blocks every customer change on it from then on.
- **Records:** attempts are stored in `verification_attempts`, which also drives the fatigue limits.
- **Credential links:** after step-up, email requesters receive credentials via `secret_links`, view-once and hashed (`routes/secretLinks.ts`).

### PSA sync: `server/src/psa/`

- **One interface:** `PsaAdapter` covers customers, changed tickets with comments, adding a comment, setting status and creating a ticket. Implementations are `psa/syncro.ts` (SyncroMSP REST v1), `psa/connectwise.ts` (ConnectWise PSA REST 3.0, tickets and notes), `psa/autotask.ts` (Autotask REST v1.0, tickets and ticket notes), `psa/halopsa.ts` (HaloPSA REST, tickets and actions) and `psa/dynamics.ts` (Dataverse Web API v9.2, cases and notes).
- **`PsaSync` pulls** changed tickets for mapped customers:
  - New tickets go through the channel hub (acknowledgement, then Haley works them).
  - A customer comment continues the ticket.
  - A technician comment is recorded without waking Haley.
  - Closing the ticket upstream resolves it in Haley.
- **Replies:** PSA-originated tickets are answered through a channel adapter as public PSA comments. Dynamics and Autotask notes don't notify customers (nor do ConnectWise notes unless the MSP says its board emails contacts), so those replies are also emailed.
- **Mirroring:** Haley's notes, actions and conversations from other channels go back upstream as internal comments. Tickets that start in Haley are created in the PSA.
- **Loop prevention:** `ticket_links` tracks the comment ids Haley posted and the events already mirrored, so nothing echoes back.
- **Failed pushes:** one ticket's failure doesn't hold up the rest. What didn't arrive is retried on the next syncs, up to five in a row.
- **Owners (`psa/owners.ts`):** every adapter reads the ticket's owner (`ExternalTicket.owner`). It's matched to a directory technician by their saved PSA id, then email, then name, and the id is saved. A changed owner assigns the Haley ticket; the link's `last_owner` stops an unchanged owner from overwriting an assignment made in Haley. With the connection's `syncOwner` option, assignments go back through `setOwner`. Tickets closed in the PSA credit their assignee in dispatch.
- **Working hours (`workingHours.ts`):** technicians' weekly hours in their own time zone (via `Intl`, no date library) and a last day away. Dispatch leaves out people who are off and never auto-assigns them.
- **Technicians' time:** `listTimeEntries` lets the close check warn when no technician time is on a PSA-linked ticket. Haley's own entries are known by the ids kept on the link (`time_entry_ids`) or by her note. Advisory only: `require` mode doesn't enforce it, and a PSA failure is a hint.
- **Attachments:** `listAttachments` and `getAttachment` bring in files on changed tickets (`seen_attachment_ids`, capped per ticket and per sync). Customer files go through the hub like a message's; technicians' files are stored on an internal note with `technicianFiles`, which keeps them out of Haley's runs.
- **Schedule:** the scheduler syncs each connection every 2 minutes, and `POST /api/psa/:id/sync` syncs on demand.

### Evaluation set: `server/src/evals/`

`npm run eval` works invented tickets on the sandbox clients with a real model and scores the end state in code. Run it before and after changing the system prompt, tool descriptions or the model. It uses model credit, so it isn't part of CI. See `specs/EVALUATION_SET.md`.

### Plan mode

A run with `mode: "plan"` works like a live run with one difference: every tool that isn't `read` is simulated. For each simulated step, the action is recorded as `planned`, together with the decision the live policy *would* have made and its reason. The model is told the same thing, so its final message is an exact plan. Plan runs don't touch the ticket's status and never message the requester.

### Repeated calls

Some models repeat a call many times instead of stopping. `agent/callGuard.ts` refuses such calls before policy and approvals see them: more than 25 calls in one turn, the same call more than a few times in one run, a third question to the same approver, or one of Haley's own tools more than 20 times. A ticket holds at most 5 booked follow-ups. It also holds back, once, a reply that says something was left alone when changes were made on the ticket, and lists them for the model. If the model never sends it again, even after a reminder, the ticket goes to a technician with the unsent text. A call that a technician rejected can't be proposed again in the same run.

### Scheduler

`scheduler.ts` runs on a 30-second tick. Among other things, it does these:
- **Recurring task runs** that technicians create (for example, a weekly security review).
- **One-off follow-ups Haley creates with `schedule_follow_up`.** These run *on the original ticket*, so they carry that requester's authority rather than a technician's. While the client is paused they stay due; if one can't start, it is retried hourly and the ticket says so once. After 24 tries it stops and the ticket is escalated.
- **Access that ends** (`accessGrants.ts`). A tool that gives access can declare `timed`, which adds an optional end date (`until`). The runner records the grant around the call, and the scheduler takes it back with no model involved. See `docs/specs/TEMPORARY_ACCESS.md`.
- **Sampled review** (`reviews.ts`). A share of the tickets Haley resolved alone goes on a list for a technician to check (`ticket_reviews`, migration 30). `trackRecord.ts` adds up what technicians decided about each kind of change and may propose an "allow" rule. See `docs/specs/TRUST_SCORECARD.md`.
- **Waking the person on call** (`pages.ts`, migration 32). Outside a client's support hours, tickets that need a person send a message to each on-call technician in turn, and tell the requester what to expect. No model is involved. `onCallOrder` works out whose week it is, and a list of what waited can be posted when support opens. See `docs/specs/AFTER_HOURS.md`.
- **Undo** (`undo.ts`). Not scheduled: a technician starts it. A tool that declares `undo` has its state read before the change, and what it takes to put it back is stored encrypted in `action_undos` (migration 31). See `docs/specs/UNDO.md`.
- **Outcome checks.** See below.
- **SLA escalation.** Tickets past their resolution target are escalated to a technician once.

### Checking that a change worked

Scripts, restarts and device isolation finish after their API call returns. Such a tool declares `verify`: `before()` reads the current state just before the change, and `look()` reads it again later. Or it gives a reason the system can't tell (`unavailable`, as with Syncro).
- `AgentService.execute()` stores a row in `fix_checks` (migration 23). `fixChecks.ts` looks it up on the scheduler tick, without the model, until there's an outcome or the time limit passes.
- The outcome goes on the action, the ticket and the audit log. Haley then takes another pass, or the ticket is escalated after three failures, or after five such passes with nobody writing on the ticket.
- `update_ticket` refuses `resolved` while a check is pending, unless the requester has written since. `check_fixes` lets Haley look on demand.
- Give `verify` to any new tool whose API only says "queued". Design: [specs/CHECK_FIXES_WORKED.md](specs/CHECK_FIXES_WORKED.md).

### Risk levels

Every tool declares one. The full decision matrix, including identity assurance, authorized approvers, protected accounts and volume limits, is in [TRUST_MODEL.md](TRUST_MODEL.md).

- `read`: no side effects. Mark it `private: true` if it shows someone's personal details: it then runs only for the verified owner or a technician (`decidePrivateRead`), and needs `resolveTargets` and `describe()`. `private` on any tool also hides its result, and what Haley writes after it, from viewers (`viewerPrivacy.ts`). A new route that returns actions, runs, schedules or ticket events to viewers has to use it, and a ticket entry that quotes Haley under another name needs a marker in its meta that `events()` checks.
- `internal`: writes only inside Haley (ticket fields, notes, replies, KB articles). Never gated. `save_knowledge_article` decides itself whether the text is published or held as a draft.
- `write`: changes a customer system in a routine, reversible way.
- `destructive`: security-sensitive or hard to undo.

After the matrix, `applyRules` applies the client's policy rules (first match wins), then `applyRails` applies each tool's hard rail:
- `rail: "technician_only"` always escalates to approval;
- `rail: "self_only"` escalates unless the target is the requester or a technician;
- `guard(input)` can force approval based on the real input, such as an admin group.

Tools whose input doesn't name the affected account (devices) implement `resolveTargets(input)`, so identity and self-service checks use the device's owner.

### Secrets

A tool can return `new SensitiveResult(visible, secrets, owners?)`. `owners` names whose secret it is when the input doesn't, as with a BitLocker key and the device's owner. The runner stores `secrets` sealed in `actions.secrets_sealed`, passes only `visible` to the model and stores only `visible` in the action result. Technicians fetch secrets with `POST /api/actions/:id/reveal`, which writes a `secret.revealed` audit entry.

### Prompt injection

Ticket text comes from end users. The system prompt tells the model to treat it as data, and the real defenses are structural: customer changes are gated by policy and approvals regardless of what the model is convinced of, credentials never enter the model's context, and tools are scoped to the ticket's own organization. `agent/plantedText.ts` looks for common wording that is meant for a model. If it finds any, `policyFor` makes every change on the ticket wait, and `approvals/facts.ts` warns on the card.

## Monitoring alerts

`monitoring/alerts.ts` (`AlertTickets`) runs on the scheduler tick for each integration of an alert source with `alertTickets` turned on, at most every two minutes per client. Each source implements `AlertSource` (`listActive`, `dedupeKey`, `describe`): `monitoring/syncroAlerts.ts` (SyncroMSP RMM alerts), `monitoring/ninjaOneAlerts.ts` (NinjaOne alerts) and `monitoring/sentinelOneAlerts.ts` (SentinelOne threats). A new source is only an adapter.
- **Starting point:** the first check only records a cursor, so existing alerts aren't ticketed. An admin turns alert tickets on and off on the client's integration (`PATCH /api/integrations/:id`), and turning them on starts afresh.
- **New alerts:** after that, each new alert for the client opens a ticket on the `monitoring` channel and starts a run.
- **Skipped alerts:** alerts the product already handled are skipped (Syncro: already ticketed, which the PSA sync imports; NinjaOne: it has a PSA ticket; SentinelOne: already resolved). An alert that fires again while its ticket is open (same device and problem: Syncro's description, NinjaOne's monitoring condition, SentinelOne's file hash) is noted on that ticket instead of opening another.
- **Limits:** at most 5 tickets per check and 20 per client per hour; the rest wait for later checks.
- **Policy:** the runner gives monitoring tickets a requester flagged `monitoring`, so in Unattended mode routine fixes run as in Autonomous mode (see [TRUST_MODEL.md](TRUST_MODEL.md)).

## PSA tools and the Syncro webhook

`psa/tools.ts` gives Haley tools from the client's PSA beyond ticket sync, for the first enabled PSA connection that maps the client. Each tool exists only when the adapter implements the optional method behind it:
- `psa_find_canned_response` (`findCannedResponses`)
- `psa_list_contracts` (`listContracts`)
- `psa_book_appointment` (`createAppointment`), which is write risk and linked to the PSA ticket when the Haley ticket is synced

Syncro implements all three.

`routes/syncroWebhook.ts` serves `POST /hooks/syncro/:secret`. The secret is a sealed workspace setting, shown and rotated on the PSA page. A valid delivery runs a `Debouncer`: at most one run per 10 seconds, plus one trailing run. That run syncs every enabled Syncro connection and forces an alert check. The request body is never parsed.

## Help desk features

- **`snapshot.ts`:** builds the requester snapshot by calling the client's read tools directly, each with a 15-second timeout: `m365_get_user` / `gws_get_user`, `m365_list_devices` and `syncro_list_devices`.
- **`similar.ts`:** keyword similarity with stop words, light stemming and doubled title weight, behind `/api/tickets/:id/similar` and incident detection.
- **`incidents.ts`:** hooks `Store.onTicketCreated`. A new ticket joins an open incident it matches. Otherwise, 3 or more matching tickets from 2 or more people within an hour start one. Matching is stricter here: they must name the same service or share several words.
- **Incident context:** Haley's run intro gets an `<incident>` block for tickets in an open incident.
- **`routes/incidents.ts`:** message-all, resolve-all and dismiss.
- **`copilot.ts`:** makes one tool-less model call, and `model_usage` rows can now have no run (migration 12, `purpose = 'assist'`).
- **`routes/statusPage.ts`:** serves `/t/<ticket>.<expiry>.<hmac>` as a server-rendered page with a strict CSP. The forms post url-encoded bodies to a scoped parser.
- **`routes/confirmPage.ts`:** serves `/c/<token>`, where a client's approver answers Haley's yes or no question. Only the buttons record an answer. `confirmations.ts` has the limits and hands unanswered questions to a technician.

## Attachments

- **`attachments.ts`:**
  - `storeAttachments()` sniffs each file's bytes, applies the limits, extracts PDF text (`unpdf`, pure JS) or text and `.eml` bodies, and stores everything in the `attachments` table (migration 17, bytes in SQLite).
  - `attachmentParts()` builds a run's attachment text and image parts.
  - `withImageData()` loads the 4 most recent images just before each model call. Stored conversations keep only `attachmentId`.
  - `downloadFile()` is the size-capped, host-allow-listed downloader the Slack and Teams adapters use.
- **AI layer:** a neutral `image` part. Anthropic gets base64 image blocks and OpenAI-compatible models get content arrays. `ModelOptions.vision` (`supportsVision()`) turns images into text placeholders for text-only models.
- **Intake:** `InboundMessage.attachments`. `ChannelHub` stores files before starting Haley, and for follow-ups links them to the message, so untrusted continuations stay out of runs.

## "What would Haley handle?" reports

- **`PsaAdapter.listClosedTickets(from, to, { max })`** (optional): all five PSAs return closed tickets with subject, the start of the description, recorded time and category. No comments are read.
- **`insights.ts`:**
  - `clusterTickets()` is leader clustering over subject and description words (`similar.ts`). Groups need three tickets; the rest are "Other".
  - `buildInsights()` names the 30 biggest groups with one model call (the workspace's default model, if any) and matches them to `CAPABILITIES` and recipes. The answer is validated, and coverage is capped at what the matched capability allows. Without a model, or when its answer doesn't parse, `matchCluster()` matches by words.
  - Hours use the median recorded time where at least half a group has it, else the minutes-per-ticket setting, scaled to a 30-day month.
  - `InsightService` runs reports in the background (at most 5,000 tickets) and stores only aggregates and three example subjects per group (`insight_reports`, migration 18).
- **Checking queries (`psa/probe.ts`):** a read-only probe reports which fields a PSA returned and how often they were filled in, never values. It runs from the PSA page (**Check fields**, `POST /api/psa/:id/probe`) or `npm run probe:psa`. Unchecked queries are marked `preview` in `psa/registry.ts`, and the dashboard says so.
- **Prospects:** `POST /api/insights { prospect: { kind, config } }` builds a throwaway adapter. Credentials are never stored or audited.

## Help desk quality: checks before close, needs-care flags, dispatch, lessons

- **`qa.ts`:** deterministic checks before close (no reply since the requester's last message, no resolution note, an unkept promise) plus an optional model check (purpose `qa`). `PATCH /api/tickets/:id` enforces `require` mode with `qaOverride` (audited). The setting is `HelpdeskSettings` in workspace settings.
- **`frustration.ts`:**
  - `FrustrationDetector` hooks `Store.onTicketCreated` and the new `Store.onTicketEvent`. It scores free signals, sets `tickets.flags` (migration 15), and optionally confirms with a model call (purpose `sentiment`).
  - VIPs (`OrgSettings.vipRequesters`) get a priority bump.
  - `careContext()` adds a `<care>` block to the run intro.
  - `ChannelHub.appendToTicket` escalates instead of re-running when a frustrated requester says the fix didn't hold.
- **`dispatch.ts`:**
  - `rankTechnicians()` scores directory technicians: similar-ticket resolvers, client and category familiarity, minus load. It uses `Store.resolutionsSince()` and `openTicketsByAssignee()`.
  - `onEscalated()` is a status listener registered before the notifier. It stores `tickets.suggested_assignee` and optionally assigns.
- **`lessons.ts`:**
  - `LessonService` is a second `ApprovalEvents` listener, so `AgentService` now keeps a list of them. `decided` is emitted after the resume is queued, so listeners can wait for the run to settle.
  - It collects feedback, makes one model call (purpose `lesson`), and validates the result with the shared `policyRuleSchema.ts`. Notes become pending `client_memories` (`source: "lesson"`), rules become `rule_suggestions` (migration 16), and copilot drafts are kept in `assist_drafts` so a reply's `draftEditRatio` can be recorded.

## Sign-in and roles

- **`auth/access.ts`:** the table of who may call each `/api` route (`public`, `intake`, or the lowest role). `requireDeclaredAccess()` throws when a route is registered without an entry, so add one with every new route.
- **`auth/plugin.ts`:** one `onRequest` hook sets `req.principal` (technician, shared token, recovery or intake key) and checks the table against the matched route, never the raw URL. `actor(req)` is the name to record. It also serves `/auth/login`, `/auth/callback` and `/auth/logout`. A sign-in in progress is a sealed cookie.
- **`auth/microsoft.ts`:** authorization code flow with PKCE. `jose` validates the token.
- **`sessions` and `intake_keys` (migration 22)** store hashes, never the values.
- Setup is in [SIGN_IN.md](SIGN_IN.md), and the design in [specs/TECHNICIAN_SIGN_IN.md](specs/TECHNICIAN_SIGN_IN.md).

## Technicians and chat approvals

- **`technicians` table (migration 13):** name (the sign-in name), email, Slack user id, Teams (Entra) object id, role (migration 22), active. Behind `routes/technicians.ts`; renaming rewrites approver names in client rules.
- **`AgentService.attachApprovalEvents()`:**
  - `pending()` fires after a run parks actions, with the run's read steps as evidence.
  - `decided()` fires after `decideAction` (approve, reject or `changes`), and when a failed run rejects what was still pending.
- **`approvals/notify.ts`:** turns those events into cards for each `ApprovalChannel`, and records each post in `approval_posts` (migration 14) so every card can be updated later. It also posts escalation notices from `Store.onTicketStatusChanged`, only when the actor is Haley, the scheduler or the system.
  - **Direct messages:** with `dmApprovers`, named approvers also get the card through `postDirect` (Slack `conversations.open`; Teams `POST /v3/conversations`, which needs the app installed for them, so a 403 or 404 becomes `DirectMessageUnavailable`, audited once a day). Recorded with `kind: "dm"` and updated like channel cards.
  - **Reminders:** `remind()` runs on each scheduler tick when `reminderMinutes` is set. It claims each overdue action with `actions.reminded_at` (migration 20), so a reminder is sent once. It replies under channel cards (`postReminder`, recorded as `kind: "reminder"` and never updated) and sends the card again to the approvers, or to the ticket's assigned technician.
- **`approvals/slack.ts`:**
  - posts Block Kit cards with `chat.postMessage` and updates them with `chat.update`;
  - `/hooks/slack/interactivity` (`routes/approvals.ts`, with a scoped url-encoded parser that keeps the raw body for the signature) handles `block_actions` and the `views.open` modal for reject and changes.
- **`approvals/teams.ts`:**
  - posts Adaptive Cards and updates them with a PUT to the activity;
  - `/hooks/teams/messages` hands `adaptiveCard/action` invokes and "approvals here" to it before end-user handling (`HookDeps.teamsIntercept`).
- **Settings:** `ApprovalSettings` is a workspace setting. The Slack bot token is a sealed workspace secret (`Store.getWorkspaceSecret`), and a client can override the channel with `OrgSettings.approvalSlackChannel`.

## Adding a connector

1. Define a normalized API interface for the platform (see `connectors/m365/api.ts`).
2. Implement it against the real service (`connectors/m365/graph.ts`) and, ideally, as an in-memory sandbox (`connectors/sandbox/m365.ts`) so it can be demoed and tested without credentials.
3. Write tools with `defineTool({ name, description, input: zodSchema, risk, describe, run })` (see `connectors/m365/tools.ts`). Prefix tool names with the provider (`okta_…`) so they don't collide. Write descriptions for the model: say when to use the tool, not just what it does. Give every non-read tool a `describe()`, since that's the line technicians approve.
4. Register the provider in `connectors/registry.ts`: its `ProviderInfo` (form fields, setup steps, capabilities) and a branch in `buildConnector`.
5. Add the provider id to `ProviderId` in `types.ts` and to the provider enum in the integration route in `app.ts`.

The dashboard renders the connect form from `ProviderInfo`, so no UI work is needed.

Every live connector's `fetch` is wrapped by `withRetries` (`connectors/http.ts`): a 429 is waited out as `Retry-After` asks, and failed lookups are tried again. A change that may have gone through is never repeated. Don't add retries in a connector.

Connectors that call an MSP-configured host or tenant (NinjaOne, SyncroMSP RMM, IT Glue, Hudu, generic REST) share `connectors/http.ts`: base URLs must be https with a public hostname (no IP literals, localhost or internal names; nothing is resolved, so DNS rebinding isn't covered), requests use `redirect: "manual"` and a 20-second timeout, and `stripSecrets()` drops password/secret/token/OTP-like fields from documentation results. Each connector is scoped to one client-side tenant (NinjaOne organization, Syncro customer, IT Glue organization, Hudu company) and checks that id on every item it returns, so a tool can't read or act on another client's records even with a guessed id. The generic REST connector exposes `api_<name>_get` (read) and, only with `allowWrites`, `api_<name>_write` (write) and `api_<name>_delete` (destructive); the auth value is scrubbed from every response.

## Data model

| Table | Purpose |
|---|---|
| `orgs` | Client organizations: autonomy policy, MSP notes (fed to the agent), and `settings` (approvers, protected accounts, email domains, Teams tenant, limits, SLA targets, pause). |
| `integrations` | One per provider per org; `config_sealed` holds encrypted credentials, `state` holds sandbox tenant state. |
| `tickets`, `ticket_events` | Tickets (channel, reply routing, requester assurance, SLA timestamps) and their timeline (comments, replies with delivery status, agent notes, field changes, actions, escalations). |
| `runs` | Agent runs: conversation, pending approval state, summary, token usage. |
| `actions` | Every tool call Haley made: input, risk, rationale, decision, result, sealed secrets. |
| `kb_articles` | Markdown knowledge base, per client or global. |
| `kb_versions` | Earlier copies of articles, newest 20 each (migration 24). |
| `kb_drafts` | Articles and changes Haley wrote that wait for review. A separate table, so article search can't return one by mistake. |
| `schedules` | Recurring tasks and Haley's one-off ticket follow-ups. |
| `access_grants` | Group access given until a date, and how it ended. |
| `model_profiles` | AI models: provider, model, base URL, encrypted key, options, fallback, default flag. |
| `verification_attempts`, `secret_links` | Step-up verification history (drives fatigue limits) and view-once credential links (hashed tokens). |
| `confirmations` | Questions emailed to a client's approvers (hashed tokens), their answers and when they ran out. |
| `psa_connections`, `ticket_links` | PSA credentials (encrypted), customer→client map, sync cursor and options; ticket ↔ PSA ticket links with seen comments and attachments, mirrored events, Haley's time entries and the last PSA owner. |
| `assist_drafts`, `rule_suggestions` | Copilot reply drafts (30 days, to see how they were edited) and policy rules Haley suggested from technicians' feedback. |
| `technicians`, `approval_posts` | The MSP's technicians with their Slack and Teams ids; approval cards and escalation notices posted to chat, so they can be updated. |
| `attachments` | Files that came with messages (bytes, sniffed type, extracted text), purged after the retention period. |
| `insight_reports` | "What would Haley handle?" reports: parameters, status, and the aggregated result. |
| `audit_log` | Append-only record of security-relevant events. |

Schema changes are forward-only migrations in `db.ts`, tracked with `PRAGMA user_version`. SQLite (built into Node 22) keeps deployment to a single process and a single file. The `Store` class is the only thing that touches SQL, so moving to Postgres later is contained.

## Roadmap ideas

These are ranked from the [competitive research](research/COMPETITIVE_LANDSCAPE.md).

- **Compromised-account playbook**: investigate sign-ins, inbox rules, forwarding and OAuth grants with read-only tools, then contain with approval.
- **Exchange Online depth** (inbox rules are built; see [the spec](specs/EXCHANGE_PACK.md)): shared mailbox and calendar permissions, forwarding, message trace, and converting a mailbox to shared on offboarding.
- **More PSAs** (HaloPSA, ConnectWise, Autotask) on the same `PsaAdapter` interface, and more **RMM connectors** (Datto RMM, ConnectWise Automate) alongside NinjaOne.
- **Google sign-in** for technicians, and limiting a technician to certain clients.
- **Service catalog** forms feeding deterministic tools; **tenant standards and drift** checks.
- **Live run streaming** over SSE instead of polling.
