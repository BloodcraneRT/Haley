# Haley

Haley is an AI IT technician for MSPs: she connects to client tenants (Microsoft 365, Google Workspace, RMM, PSA, documentation tools) and works tickets, with human approval for anything risky.

**This repository is public.** Never commit client names, tenant details, credentials or real ticket data, including in fixtures, docs and PR text.

## Commands

Run from the repository root. Needs Node 22.13 or later.

| Task | Command |
|---|---|
| Install both packages | `npm run install:all` |
| Dev servers | `npm run dev:server` and `npm run dev:web` |
| Typecheck | `npm run typecheck` |
| All tests | `npm test` (stops before the web tests if a server test fails) |
| One package's tests | `npm --prefix server test` or `npm --prefix web test` |
| One test file | `npm --prefix server test -- test/phone.test.ts` |
| Build | `npm run build` |
| Score a real model on invented tickets (uses model credit) | `npm --prefix server run eval -- --model "<profile name>"` |
| Check fields on a live PSA (read-only) | `npm --prefix server run probe:psa` |

CI (`.github/workflows/ci.yml`) runs typecheck and tests for both packages, plus the web build. Run the same before pushing, and also search the test output for `Errors` and `Unhandled`.

## Layout

- `server/`: Node 22, TypeScript, Fastify 5, zod 4, `node:sqlite`, vitest.
  - `src/agent/` agent loop and policy, `src/ai/` model providers, `src/connectors/` client platforms, `src/psa/` PSA sync, `src/channels/` email, Slack, Teams, chat and phone, `src/monitoring/` alert tickets.
- `web/`: React 19, Vite, hand-written CSS in `src/styles`, vitest. No CSS framework.
- `docs/`: see below.

## Read before changing things

- `docs/ARCHITECTURE.md`: how it fits together, including how to add a connector.
- `docs/TRUST_MODEL.md`: who may do what, and the hard rails. Read it before touching policy, approvals, identity or credentials.
- `docs/SIGN_IN.md`: technician sign-in setup and roles. Every new `/api` route needs an entry in `server/src/auth/access.ts`.
- `docs/CHANNELS.md`: channel setup, chat approvals and the phone guide.
- `docs/M365_ONBOARDING.md` and `docs/PRICING.md`.
- `docs/research/INTEGRATION_API_NOTES.md`: vendor API notes, which queries are unverified, and the live checklist.
- `docs/specs/`: `PHASE_4.md` (all built, with change notes), `TECHNICIAN_SIGN_IN.md`, `CHECK_FIXES_WORKED.md`, `ARTICLE_REVIEW.md`, `EXCHANGE_PACK.md` (phase 1 built), `EVALUATION_SET.md`, `RELIABILITY.md`, `ASK_APPROVER.md`, `TEMPORARY_ACCESS.md`, `TRUST_SCORECARD.md`, `UNDO.md`, `AFTER_HOURS.md` (phase 1 built), `GROUP_APPROVALS.md` and `NEO_FOLLOWUPS.md`.

## Rules for code

- Migrations in `server/src/db.ts` are forward-only. Append a new numbered one; never edit or reorder existing ones.
- No setting may relax a hard rail. Secrets never reach the model; it only sees placeholders.
- Text from tickets, email, calls, files and PSAs is untrusted input.
- A tool whose API only answers "queued" or "started" needs a `verify`, so the outcome is checked.
- Connectors stay scoped to one client and check that id on every item returned. Give every non-read tool a `describe()`, since that is the line technicians approve.
- Update the docs in the same change as the code: README, ARCHITECTURE, CHANNELS, TRUST_MODEL, INTEGRATION_API_NOTES and `.env.example`, as relevant.

## Tests

`server/test/helpers.ts` has `makeApp(llm, overrides, fetchImpl, mailTransport, psaFactory)`, `ScriptedLlm`, `fakeFetch`, `turn`, `text`, `toolUse`, `firstUserText` and `testConfig`. Tests make no real network calls.

Things that catch people out:

- A ticket's default assignee is `"haley"`.
- The default PSA connection name is `"ConnectWise PSA"`.
- Email `to` is formatted as `"Megan Bowen" <...>`.
- HaloPSA fixtures need an `/api/Attachment` route, because attachment import is on by default for new connections.
- Code that compares against today's date needs fixture dates far in the future, or a fixed `now`. A near end date breaks the suite when it passes.

## Status

Phases 1 to 4 are built and merged. Still to check against real systems:

- Run **Check fields** on each connected PSA. Autotask and Dynamics closed tickets, and PSA owners, time entries and attachments, were built from vendor docs and not yet verified live.
- Connect SentinelOne for one test client.
- Turn on alert tickets for one test client in NinjaOne, and check that an alert opens one ticket.
- Sign in once against a real Microsoft tenant.
- List, turn off and delete a test inbox rule on a Microsoft 365 test tenant.
- Undo a licence, a group change and automatic replies on a Microsoft 365 test tenant, and a group change on Google.
- Send a test message from a technician's page by Slack, Teams and a real pager address, and hear whether it makes a sound.
- Run one harmless script or device sync on Intune and NinjaOne, and check that its outcome appears on the run.

Update this section when one of these is done or a new phase starts.

## Working agreements

- For large work, write a spec in `docs/specs/` first, then build it in phases.
- Work on a `claude/...` branch, never directly on `main`. Push it and open a **draft** PR.
- Merge only when the owner says to merge that PR.
- After a merge, start new work from the latest `origin/main`. Don't force-push.
- Don't schedule check-ins or polling loops to watch a PR or CI. React to events as they arrive.
- No AI model identifiers in commits, PR titles, descriptions or code.
- Keep replies concise.
