# Haley's trust model

This page describes exactly what Haley can do on her own, what she can't, and why. MSPs can share it with a client's security team. The authority is the code: `server/src/agent/policy.ts` decides every call, and `server/test/unit.test.ts` and `server/test/devices-policy.test.ts` pin the rules.

## Four inputs to every decision

Every tool call Haley makes is judged on:

1. **Risk of the tool**:
   - `read`: no side effects. A few reads are marked *private* because they show personal details, and those don't always run (see [Hard rails](#hard-rails)).
   - `internal`: writes only inside Haley (ticket fields, notes, replies, knowledge base).
   - `write`: routine and reversible changes to a customer system, such as licenses, groups, new users and out-of-office.
   - `destructive`: security-sensitive or hard to undo, such as password resets, Temporary Access Passes, BitLocker recovery keys, blocking sign-in, revoking sessions, suspending users, and restarting, retiring or wiping devices.

   Tools that grant access to data (group or shared mailbox membership) are also marked as *access grants*.
2. **The client's autonomy policy**: read only, supervised, autonomous or unattended.
3. **Who is asking, and how sure Haley is of it**: the identity assurance level (below), and whether the requester is an *authorized approver* for the client, such as a manager or the IT contact.
4. **Whose account is affected**: the requester's own, someone else's, or a *protected account*.

Calls that don't pass never fail silently. They go to the technician approval queue with the reason attached, or, in read-only mode, they come back to Haley as "recommend this instead".

Account-changing tools resolve Microsoft 365 object IDs and Google aliases to the actual account email before applying account rules. Failed target, department or admin checks require technician review instead of authorizing an automatic change. The same canonical account owns any resulting credential.

Haley checks the kill switch after asynchronous policy lookups and before execution. Approved actions are checked against the current policy when the run resumes; a new block, failed verification or changed named approver prevents the old approval from executing the action. A change already sent to a provider cannot be recalled by the kill switch.

## Identity assurance

| Level | How the requester reached Haley | What it proves |
|---|---|---|
| `none` | Anything unauthenticated: an email without DMARC, a Slack guest, a chat user the bridge didn't verify | Nothing |
| `email` | Email with DMARC pass, or a DKIM signature aligned with the sender's domain | The sending domain vouches for the message. Mailboxes still get phished, so this is never enough for security-sensitive changes. |
| `chat` | A Slack workspace member (not a guest) whose profile email is on the client's domains, or a chat bridge that says it authenticated the user | The person is signed in to the client's workspace |
| `directory` | Microsoft Teams, with a valid Bot Framework token from the client's tenant, and the sender's Entra object ID matched to an active account through the client's Microsoft 365 connection | The person signed in to the client's directory |
| `mfa` | Step-up: in the last 30 minutes the requester approved a Duo or Okta Verify push on their own enrolled device, or confirmed a one-time code texted to the mobile number on their directory account | The person holds the account's registered second factor right now |
| `technician` | Entered in the Haley dashboard by a technician | The MSP vouches for the request |

## The matrix

|                | Read / internal | Write | Destructive |
|----------------|-----------------|-------|-------------|
| **Read only**  | runs | blocked; Haley recommends it | blocked |
| **Supervised** | runs | technician approval | technician approval |
| **Autonomous** | runs | runs once the requester is verified (email level or above) | technician approval |
| **Unattended** | runs | runs on the requester's own account (email level or above), or for an authorized approver. Access grants need an authorized approver. | runs on the requester's own account with chat, directory or MFA step-up identity, within the daily limit per person, or for an authorized approver with chat identity or better |

These rules hold in every mode:
- **Protected accounts** (admins, executives, break-glass accounts; listed per client) always wait for a technician.
- **Taking a license or access away** from someone waits for a technician, even in Autonomous and Unattended, because they may not notice until they need it. The exceptions are the requester's own in Unattended, a client "allow" rule, and temporary access that reaches its end date.
- **Unverified requesters** never cause customer changes without a technician. Tickets imported from a PSA count as unverified unless the connection is set to trust its requesters at email level.
- **Email alone never authorizes a security-sensitive change**, even from an authorized approver.
- **Volume limits**: in unattended mode, at most N automatic changes per client per hour (default 20) and M security-sensitive self-service changes per person per day (default 3). Past either, requests fall back to approval. In every mode, the hourly limit also holds for changes that an allow rule lets through.
- **Kill switch**: pausing Haley for a client stops new runs, stops in-flight runs before their next step, and routes every new message to technicians.
- **Monitoring-alert tickets** have no requester, so there's no identity to verify and no "own account" to act on.
  - Only Haley's own alert intake (Syncro, NinjaOne, SentinelOne) creates them. It's opt-in per client, and no channel or API call can mark a ticket as one.
  - In Unattended mode they're treated like Autonomous: routine (write) changes such as an allowed script or clearing the alert run within the hourly limit, while security-sensitive changes and access grants wait for a technician.
  - The other modes apply as usual.

Policy and requester authority are checked again after asynchronous directory lookups for each new tool call. Pausing also stops a newly returned batch of tool calls and prevents approved actions from executing while the client is paused.

## Client policy rules

Each client can add its own rules on top of the matrix (**Policy rules** on the client's page). They are checked in order and the first match wins. A rule can match on:
- the tool (with `*` wildcards, such as `m365_*_device`);
- the risk (write or destructive);
- the target accounts (`jane@contoso.com`, `*@contoso.com`);
- the target's Microsoft 365 department;
- the group someone is added to or removed from;
- who asked.

| Effect | What happens |
|---|---|
| **Deny** | The call is blocked. Haley recommends it to a technician instead. |
| **Approve** | The call goes to the approval queue even if the matrix would have let it run. It can name the technicians who may approve, for example only the client's account manager. Anyone else gets a 403. |
| **Allow** | The call runs without a sign-off where the matrix only asked for one because of the autonomy level: supervised mode, security-sensitive changes in autonomous mode, access grants, or someone else's account. The requester must still meet the rule's minimum identity level (directory by default). |

An approve rule can also name **people at the client who must agree first**. The change is blocked until one of them says yes, through the link Haley emails them or by making the request themselves from a verified address. After that it still waits for a technician. A no blocks it. These rules count wherever they are in the list, so a broader rule above can't skip them, and a group or department that can't be looked up is treated as if it matched. On a ticket a technician opened themselves, the change waits for approval instead of being blocked. To go ahead without the person's answer, a technician makes the change themselves or an admin changes the rule.

"Allow" never overrides protected accounts, unverified or email-only identity for security-sensitive changes, the hourly and per-person limits, a denied identity verification, or the hard rails below. Rules only apply to changes. Reads run without them, except private reads, which no rule can allow.

The client's page also shows a **track record**: how often each kind of change was approved, turned down, failed or didn't hold in 90 days. On a supervised client, a technician can turn a clean record (at least 10 approvals over 5 runs, nothing turned down or failed, and no bad sampled review) into a suggested allow rule. It's offered only for the few changes marked as routine, such as syncing a device, and it does nothing until an admin adds it. The record is checked again at that moment.

Technicians can **undo** simple changes for 30 days: licences, group members and automatic replies. Haley can't undo anything herself. Undoing follows the client's "deny" rules, and the people a rule names as approvers are the only ones who can. See `docs/specs/UNDO.md`.

## Waking someone at night

With an after-hours plan, the server decides who is woken, from the client's settings and the ticket's priority. Haley sets that priority from what the ticket says, so text in a ticket can wake someone. Limits over 24 hours keep that in bounds: 5 tickets per client, 2 per requester, and 5 alert tickets. Messages leave out the ticket's title and details. Being on call gives no extra rights, and opening the link takes nothing: only the button does. See `docs/specs/AFTER_HOURS.md`.

## Hard rails

These are enforced in code for every client, in every mode. No rule or setting can relax them.

- **Wiping or retiring a device always needs a technician's approval**, even on a task a technician started.
- **A new account whose address doesn't follow the client's usual pattern waits for a technician**, because an address is hard to change later. This is a check for mistakes, not a guarantee: it's skipped when the directory can't be read, or when the client or the name gives no clear pattern.
- **Temporary Access Passes and BitLocker recovery keys only go to the account's own owner without a technician.** Both let the holder get past that person's MFA or disk encryption, so a manager or authorized approver asking for someone else's goes to the approval queue.
- **Private reads need the person themselves or a technician.** A mailbox's inbox rules show who someone hears from and where their mail goes. Haley reads them by herself only when the requester is verified (email level or above) and asks about their own mailbox. Anything else waits for a technician, including a request from an authorized approver, and a failed identity verification blocks it. Tasks a technician starts aren't held up. Technicians and admins see what she read. Viewers don't: the run's steps and summary, and everything Haley writes on that ticket from then on, are hidden from them. So are entries that repeat her words, such as an approval of a change she asked for, and her follow-ups. She can't reword the ticket's title, or use a category outside the standard list, after such a lookup, because both show in every list and report. She can't save a client note after one either, and an article she writes then waits for a technician's review. Replies and comments people write stay visible, and so do notes synced to a PSA and knowledge articles.
- **After such a lookup, messages wait for a technician** on that ticket, unless the mailbox belongs to the person the message goes to. That covers replies, questions to approvers and appointment emails, also when a technician entered the ticket. The approval says whose details to look out for and shows the whole message. It can only be decided in the dashboard, because a Slack or Teams card shows just the start.
- **Turning off or deleting someone else's inbox rule always needs a technician.** A person's own rules follow the matrix.
- **Adding someone to an admin group always needs a technician.** This covers Entra role-assignable groups and groups whose names mark them as admin, privileged or break-glass groups.

## Step-up verification (MFA push or SMS code)

Each client can have one verification method: **Duo push**, **Okta Verify push**, or an **SMS code** sent through Twilio to the mobile number on the user's Microsoft 365 or Google account. With one configured, Haley can raise a requester to the `mfa` level. Typically that's someone who emailed in and wants their own password reset.

- **Only the requester is ever verified.** The tool always targets the ticket's requester, never anyone else, and codes only go to the number already on the account, never to a number the requester gives.
- **MFA-fatigue protection:** at most 3 pushes or codes per ticket and 5 per person per hour.
- **Codes:** each lasts 10 minutes, allows 5 guesses, and is stored only as a hash.
- **A denied push, a fraud report or five wrong codes means possible impersonation.** Haley escalates the ticket, and she is then **blocked** (not merely held for approval) from any change to customer systems on it.
- **Accounts that can't prove anything aren't treated as verified:** users not enrolled in Duo or in Duo bypass mode, and users without an active Okta Verify push.
- **Unsupported methods aren't used.** Haley doesn't use Microsoft's undocumented helpdesk-push endpoint.

## Credentials never reach the model

Password resets, new accounts and Temporary Access Passes produce credentials inside the tool. The model only sees a placeholder. The credential is stored encrypted (AES-256-GCM) and handled one of three ways:
- **Self-service in chat**: if the requester changed their *own* account and has chat, directory or MFA identity, the credential goes straight to them in their **private** Slack DM or Teams chat.
- **Self-service by email, after MFA step-up**: the requester gets a **one-time link**, never the credential itself.
  - The link expires after 15 minutes and works once.
  - Only a hash of the token is stored.
  - The page reveals nothing until the person presses a button, so mail scanners that follow links can't use it up.
  - Every view is audited.
- **Otherwise** a technician reveals it in the dashboard and delivers it (by phone, SMS or in person). Every reveal is audited.

## Any AI model, same rules

Haley can run on Claude, OpenAI, Azure OpenAI, Gemini, Mistral, open-weight models on Groq, Together or OpenRouter, or self-hosted models via Ollama, vLLM or LM Studio. The rules on this page are enforced by Haley's server, not by the model. A smaller or self-hosted model is exactly as constrained as a frontier one; it may just need more approvals because it makes worse plans.

## Prompt injection

Ticket text, emails and chat messages come from end users. Haley treats them as data, but the defense doesn't rely on the model behaving:
- Customer changes are gated by the policy above, whatever the model has been talked into.
- When a ticket contains text that may be trying to instruct Haley ("ignore your instructions", "system notice to the assistant", "don't mention it in your reply"), **every change on that ticket waits for a technician**, in every mode. The card starts with a warning that quotes the text, and Haley is told about it too. It matches common wording in the ticket and the requester's messages only, not in attachments or in what tools return, so a ticket without the warning isn't proven clean.
- When someone is to be added to an admin group that the ticket's own text names, the card says so.
- Credentials never enter the model's context.
- Tools only reach the ticket's own client.
- The SyncroMSP webhook isn't signed by Syncro, so a delivery is only a nudge.
- Attachments are the requester's content too. A screenshot or PDF that says "reset the CEO's password" gets the same treatment as a message that says it: PDF and text content is marked untrusted, and the policy decides what runs.
- Attachment content is never saved to the knowledge base or client notes automatically.
- Phone callers are never more than unverified, whatever caller ID says: the server sets it, so no integration or prompt can raise it. Replies go to the matched person's directory email, and call recordings are links Haley never opens.
- "What would Haley handle?" reports send ticket subjects to the model as data, and the answer can only pick from Haley's fixed capability and recipe lists. A prospect's PSA credentials are used for one report and never stored; only totals and three example subjects per group are kept.
- Technicians download attachments through a route that never renders them as a page (`nosniff`, a sandboxed CSP, and a download for anything that isn't an image), and each download is audited.
  - Haley never reads its body; she re-reads tickets and alerts from Syncro's API, as the regular sync does.
  - The URL holds a 48-character secret that can be rotated.
  - Bursts are collapsed to at most one sync every 10 seconds.
- Booking a PSA appointment is a write, so it follows the client's policy like any other change.
- RMM alert text comes from the monitored machine, so it's handled like ticket text.
  - Syncro scripts are limited to a per-client allowlist the MSP enters.
  - Scripts whose names suggest removing or disabling something always wait for a technician.
  - Alert intake opens at most 5 tickets per check and 20 per client per hour.
- Follow-ups Haley schedules for herself run with the original requester's authority, not a technician's.
- A reply only continues a ticket when it comes from the same requester with at least the original channel's identity assurance. An unverified message cannot reuse an earlier MFA step-up. Other messages open a separate ticket; unmatched PSA comments stay on the technician timeline and are excluded from Haley's context.
- Ticket runs can read shared knowledge articles but can only write articles for their own client. Global procedures can be authored through technician tasks.
- **Articles from tickets wait for review.** A later ticket can find an article and follow it, so what Haley writes from a ticket is a draft that no search or run can see until a technician publishes it. The same goes for global articles and for her changes to anything a technician wrote, published or restored. No setting turns this off. Tasks may still update Haley's own client reports directly.
- Every change to an article keeps the earlier copy (the newest 20), which a technician can restore.
- The draft page points out lines that look like a password or key. It's a hint, not a guarantee.
- **Client memory** (short notes Haley sees on every later run for a client) can't be planted by an end user. Notes Haley saves while working an end user's ticket stay *pending* and never reach the model until a technician confirms them on the client's page. Notes that look like credentials or codes are refused. Memory is per client and never shared across clients.

## Help desk features

- **Requester snapshot:** read-only lookups from the client's own systems, shown to technicians only. Nothing from it is sent to the model.
- **Copilot (draft reply, next steps, summary):** one model call with no tools. It can't change anything or contact anyone. The technician edits and sends any draft, and each use is audited and billed to the client.
- **Incidents:** these group tickets but change nothing on their own. Messaging everyone, or resolving everyone's tickets, is a technician action and is audited.
- **Status page links:**
  - A link is signed with the server's secret key, expires after 60 days, and is sent only to the requester.
  - The page shows the public conversation only, never internal notes or actions.
  - A link can be forwarded, so a reply from the page counts only as email-level identity. On tickets that began on Slack, Teams or chat, those replies are recorded for a technician without Haley acting on them.
  - "It's fixed" can only close a resolved ticket.
  - Messages are limited to 10 per hour per ticket.

## Technicians and chat approvals

- **The directory.** The **Technicians** page lists who the MSP's technicians are. A technician's name is the name they sign in to the dashboard with, so client rules that name approvers keep matching. Renaming someone renames them in those rules too.
- **Dashboard identity.** With [Microsoft sign-in](SIGN_IN.md), a technician is matched only by the Entra object id in a token validated for the MSP's own tenant. MFA is up to the MSP's Conditional Access policy. Without it, one shared API token protects the API and the name a technician types is **not verified**.
- **Sessions.** The cookie is `HttpOnly` and holds a random value stored only as a hash. Changes also need a header and an `Origin` that another site can't supply. The role is read on every request, so a demotion or deactivation counts at once.
- **Roles.** Viewer, Technician or Admin. One table (`auth/access.ts`) says who may call each route, and the server won't start if a route is missing from it. A role never loosens policy: admins are still bound by named approvers and hard rails.
- **A technician may approve a change from a task they started.** Name approvers in a client rule when a second person must decide.
- **Integration keys** can open tickets and nothing else. Only a key marked for it can say a requester is verified.
- **The simulator** can pose as any end user, so it refuses clients with live connections.
- **Recovery.** `HALEY_RECOVERY=on` lets the shared token open the Technicians page only. Turning it on needs access to the server.
- **The dashboard loads nothing from other sites.** Articles, notes and drafts can carry ticket text, so their remote pictures are replaced with a note, and a Content-Security-Policy blocks outside images, inline scripts and framing.
- **Chat identity is verified too.** In Slack and Teams, a decision is accepted only when all of these hold:
  - the click is signed by Slack (signing secret) or by Bot Framework (JWT);
  - it comes from the MSP's own workspace or tenant;
  - the person is an active directory technician. They're matched by linked id, or by the email on their chat profile the first time, which then links the account. With Microsoft sign-in on, Teams accounts are never matched by email, because the linked id also opens the dashboard.
- **Same rules everywhere.** Every decision from chat goes through the same path as the dashboard: named-approver rules, an atomic claim (only one decision wins), and the policy re-check before an approved change runs.
- **Workspace risk cap.** The workspace can keep sensitive changes approvable only in the dashboard; forged clicks are refused as well.
- **What cards never contain:** action inputs or tool results. "What she checked" lists Haley's read steps (for example "Look up isaiah@contoso.com"), not what they returned.
- **Untrusted text is escaped:** ticket titles, requester names and Haley's text. In Slack that stops `@channel` mentions and forged links; in Teams it breaks Markdown link syntax.
- **Ask for changes.** This sends a change back with a technician's note. Haley sees the note as the failed tool's result, so she can adjust and propose again; she can't treat it as approval.

## Learning from technicians, without changing policy on its own

- **Lessons are suggestions.** Haley can propose a client note or a policy rule from technicians' corrections: rejected or sent-back changes with a reason, heavily edited drafts, re-categorised tickets, or a requester saying a fix didn't hold. A note waits in "Waiting for review" and a rule in "Suggested by Haley". Neither is used until a technician accepts it, and a suggested rule that loosens policy is marked.
- **Suggested rules are checked like hand-written ones.** They go through the same validation, must name tools the client actually has, and can never match every change. Hard rails can't be expressed as rules.
- **Secrets are dropped.** Secret-looking notes are discarded, as they are for Haley's own notes.
- **Limits.** Lesson checks are capped at 20 per client per day.
- **Other help desk checks don't act on customer systems.** Checks before close, frustration flags and dispatch suggestions only inform technicians and Haley's tone. The one change they make on their own is handing a frustrated requester's reopened ticket to a person, and assigning an escalation when the workspace turns that on.

## Knowing whether a change worked

- **"Queued" isn't a result.** After a script, restart or isolation, Haley's server looks up what happened, and she can't mark the ticket resolved until it's known or the requester has written back. Technicians can always resolve.
- **"Finished" isn't "fixed".** Fixed means the system itself reports the problem gone. Finished only means the change completed.
- **Syncro scripts can't be checked,** because Syncro's API has no results. They're shown as "Couldn't confirm".
- **Script output is untrusted and may contain secrets.** It's cut to 400 characters, and lines that look like credentials are dropped before it's stored or Haley sees it. That filter is best effort, so scripts shouldn't print secrets.
- **No endless retries.** After three failed changes on a ticket, it goes to a person. The same happens when Haley has gone back to it five times over the results of her changes, even if they worked.

## What a technician sees before approving

- **The record comes first.** Every approval, in the dashboard, Slack and Teams, lists what the record says: whether anyone verified the requester, whether the change is to someone else's account (or to the new account that the same request creates), whether it's a protected account, and whether someone's approval is only mentioned. Whose account it is comes from the client's system, even when Haley named it by id, and the card says so when that couldn't be confirmed. These come from stored facts (`approvals/facts.ts`), so nothing the model writes can change them.
- **Approving access until a date also approves taking it back then**, and nothing else. The approval says both. The server removes exactly what it recorded (by id, so a renamed person or group can't redirect it), only if Haley really added it, and not while the client is paused or read-only, or when a client rule forbids it: then it shows as overdue. Giving more time goes through the same policy as giving the access, and if a rule names the technicians for it, only they can do so in the dashboard.
- **An approver's own answer counts more than someone's word for it.** Haley can email a question to the client's authorized approvers, and nobody else. The card shows their yes or no with the exact question. A yes never approves a change: it proves only that someone could read that mailbox, so policy and technician approval work as before. Limits and expiry are in `docs/specs/ASK_APPROVER.md`.
- **Haley's explanation comes after,** marked as not checked. A model can call a requester "verified" when they aren't.
- **Limits.** Spotting a mentioned approval is a word match, so it can miss one or warn without need.

## Nothing is done until it reached someone

- **A reply that couldn't be sent isn't a response.** It's marked as not sent and doesn't stop the response timer. Haley can't resolve the ticket or wait for an answer on it.
- **Credentials she couldn't deliver stay on the list** under "Your part", on the ticket and the dashboard, until a technician says they handed them over. Revealing them isn't enough. Haley can't resolve the ticket until then, and it doesn't close on its own.
- A one-time link counts only once it was opened. Technicians can always resolve or close. Closing a ticket in the dashboard is their word that nothing is left, so it comes off the list. A ticket closed any other way, such as in the PSA, stays on it.

## Changes interrupted by a restart or a lost connection

- **Never repeated on a guess.** If the server stops, or the connection drops, while a change is being made, nobody knows whether it happened. The server doesn't run it again. Haley is told to look at the current state first, and after a restart the ticket says so.
- **An approval survives a restart,** but policy is checked again before the change runs, as with any approval. A change that was allowed without approval is not run if it would need one now.
- **Three interruptions, or a day offline,** and the ticket goes to a person.

## Accountability

- Every tool call is recorded with its input, risk, Haley's stated rationale, the policy's reason and the outcome.
- Every approval, rejection, credential reveal or delivery, policy change, pause and escalation goes into the audit log.
- Each ticket records how the requester was verified.

## Try it without risk

- **Sandbox tenants** simulate Microsoft 365 and Google Workspace, so you can run Haley against realistic data.
- **Plan mode** runs Haley against a real tenant without changing anything. Every write is simulated, and the run reports which steps would run automatically, which would need approval, and why.
- **The end-user simulator** lets a technician message Haley as any user at any assurance level.
