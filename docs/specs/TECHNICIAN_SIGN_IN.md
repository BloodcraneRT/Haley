# Spec: technician sign-in, roles and intake keys

Status: **built** as one change, and not yet tried against a real Microsoft tenant. "The problem" describes how things were before it. Setup steps are in [SIGN_IN.md](../SIGN_IN.md).

Changes made while building:

- A sign-in in progress is kept in a sealed, 10-minute cookie, so there is no `login_attempts` table.
- Sessions also store the Microsoft account id, so unlinking or changing it ends them.
- The audit log records the signed-in technician's directory name. It didn't gain a technician id column.
- `PATCH /api/helpdesk/settings` is for admins only, rather than checked by field.
- Routes are listed in one table (`auth/access.ts`) instead of each route's config. Registering an `/api` route that isn't in the table stops the server from starting.
- The last admin who has a linked Microsoft account can't be demoted, deactivated or unlinked.

## The problem

- Everyone uses one shared token (`HALEY_API_TOKEN`, checked in `server/src/app.ts:318`).
- The technician's name is whatever the browser sends in `x-haley-user` (`app.ts:104`). `decideAction` compares that name with a rule's approvers (`agent/runner.ts`), so anyone with the token can approve as someone else. The audit log records the same unproven name.
- PSA ticket intake (`POST /api/intake`) uses that token too, so an integration that only needs to open tickets can also approve changes, reveal credentials and edit policy.
- Nobody can be given less access, and removing one person means changing the token for everyone.

`docs/TRUST_MODEL.md` already admits the first two. Approvals in Slack and Teams don't have this problem, because those identities are verified.

## What changes

1. Technicians sign in to the dashboard with their Microsoft work account.
2. Each has a role: Admin, Technician or Viewer.
3. Integrations get their own keys, which can only open tickets.

Not included: Google sign-in, passwords stored by Haley, access limited to certain clients, and sign-in for end users.

## 1. Microsoft sign-in

**Entra app.** A separate, single-tenant app registration in the MSP's own tenant, with no Graph application permissions. It must not be the multi-tenant app that connects clients, which holds powerful permissions.

| Setting | Meaning |
|---|---|
| `HALEY_SSO_TENANT_ID` | The MSP's tenant. Must be a GUID, never `common` or `organizations` |
| `HALEY_SSO_CLIENT_ID`, `HALEY_SSO_CLIENT_SECRET` | The sign-in app |

If some but not all are set, Haley refuses to start.

**Flow.** Authorization code with PKCE, run by the server:

1. `GET /auth/login` keeps a one-time state, nonce and PKCE verifier in a sealed cookie (10 minutes) and redirects to the tenant's own sign-in address.
2. `GET /auth/callback` checks the state, clears the cookie, exchanges the code, and validates the ID token: signature, issuer, audience, expiry, nonce, and `tid` equal to the configured tenant.
3. It looks for an active technician whose Entra object id equals the token's `oid`, then starts a session.
4. `POST /auth/logout` deletes the session.

**Matching uses the object id only.** Microsoft says an email claim must [never be used for authorization](https://learn.microsoft.com/en-us/entra/identity-platform/id-token-claims-reference). The technician directory already stores this id as `teams_aad_id`, so it is reused and relabelled "Microsoft account". Someone who isn't matched is refused, sees their object id to pass to an admin, and appears in the audit log.

**Token checking.** Microsoft recommends [a validation library over manual checks](https://learn.microsoft.com/en-us/entra/identity-platform/v2-protocols-oidc). Use `jose`, a new dependency, rather than extending the hand-written check in `channels/teams.ts`.

**MFA** is enforced by the MSP's Conditional Access policy on the app. Haley doesn't check it, and the setup guide must say so.

**Sessions.**
- The cookie is `__Host-haley_session`: `HttpOnly`, `Secure`, `SameSite=Lax`, holding 32 random bytes. Only its hash is stored.
- It ends after 8 hours idle or 24 hours in total. Deactivating a technician or changing their role takes effect on the next request, because both are read from the database each time.
- Requests that change something must also carry an `x-haley-request` header and a matching `Origin`, so another site can't use the cookie.
- The browser no longer keeps any token in `localStorage`.

## 2. Roles

| | Viewer | Technician | Admin |
|---|---|---|---|
| Read tickets, runs, reports and articles | ✓ | ✓ | ✓ |
| Work tickets, run recipes, approve changes | | ✓ | ✓ |
| Reveal a credential | | ✓ | ✓ |
| Edit articles and client notes | | ✓ | ✓ |
| Pause Haley for a client | | ✓ | ✓ |
| Unpause, change autonomy, policy rules or protected accounts | | | ✓ |
| Accept a suggested policy rule | | | ✓ |
| Connect clients, PSAs, models and channels | | | ✓ |
| Manage technicians, roles and intake keys | | | ✓ |
| Read the audit log and billing | | | ✓ |
| Use the end-user simulator | | | ✓ |

- **Every route declares who may use it**, in one table. The server won't start with an undeclared `/api` route, so a new one can't be forgotten.
- `PATCH /api/orgs/:id` mixes everyday and sensitive fields, so it checks by field.
- Roles never loosen anything. An admin isn't exempt from named-approver rules or hard rails.
- Haley refuses to remove or demote the last active admin.
- Chat approvals follow roles too: a Viewer can't approve from Slack or Teams.

**Who did it.** One `principal` on the request replaces the header: a technician (id, name, role), an intake key, or recovery. `actor(req)` returns the directory name.

**Renaming a technician** rewrites client rules today, but not changes already waiting for approval. Those must be updated as well, or nobody can approve them.

## 3. Intake keys

- Created by an admin, shown once, and stored as a hash. Each has a name, an optional client, a last-used time and a revoke button.
- A key works on `POST /api/intake` and nothing else. A key tied to a client can't open tickets for another.
- `verified: true` is accepted only from keys marked "may vouch for requesters". It's off by default, because it raises the requester to email level.
- The shared token keeps working for intake until an admin turns that off. Haley shows when it was last used that way.

## Turning it on

1. With no `HALEY_SSO_*` settings, everything works as it does today, and the Technicians and Settings pages say that names aren't verified. Local development and Codespaces stay as they are.
2. Before switching, an admin fills in Microsoft ids on the Technicians page. Migration 22 makes every existing technician a Technician, and the page asks for at least one Admin with a Microsoft account.
3. Once the settings are present, the shared token and `x-haley-user` stop working for the dashboard.
4. **Recovery.** Starting the server with `HALEY_RECOVERY=on` lets the shared token open the Technicians page and nothing else. That needs access to the server itself, every use is audited, and the dashboard shows a warning while it's on.

## Data (migration 22)

```sql
ALTER TABLE technicians ADD COLUMN role TEXT NOT NULL DEFAULT 'technician';
CREATE TABLE sessions (token_hash TEXT PRIMARY KEY, technician_id TEXT NOT NULL REFERENCES technicians(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL, created_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, expires_at TEXT NOT NULL);
CREATE TABLE intake_keys (id TEXT PRIMARY KEY, name TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE, org_id TEXT REFERENCES orgs(id) ON DELETE CASCADE,
  may_vouch INTEGER NOT NULL DEFAULT 0, created_by TEXT NOT NULL, created_at TEXT NOT NULL, last_used_at TEXT, revoked_at TEXT);
```

## Tests

- Tokens with the wrong tenant, audience, issuer, nonce, signature or expiry are refused, as are a mismatched state and an unknown or inactive technician.
- A forged `x-haley-user` changes nothing once sign-in is on.
- Every route is checked against every role.
- A cross-site request with a valid cookie is refused.
- Deactivating someone blocks their next request.
- An intake key can't read, approve or reveal anything, or open a ticket for another client.
- With no settings, the existing tests pass unchanged.

## Decisions for the owner

Built with the recommended option for each. The owner hasn't confirmed them.

1. **Microsoft only to start?** Recommended. Google can follow with the same design.
2. **May a technician approve a change from a task they started?** Today they can. Recommended: keep that, and add an optional per-client "second person must approve" later.
3. **Should the simulator refuse clients with live connections?** It can pose as a verified end user. Recommended: yes.
