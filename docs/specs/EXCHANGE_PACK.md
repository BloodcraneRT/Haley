# Spec: Exchange pack

Status: **phase 1 is built**, 2027-01-02, and not tried on a live tenant. Phases 2 to 4 are proposed.

**What changed while building phase 1**
- Changes are confirmed in the same step instead of through `verify`. Graph answers straight away, so Haley reads the rules again and reports before and after. `verify` is for work that finishes later.
- Turning off or deleting someone else's rule always waits for a technician too. A deleted rule's record also shows what it said.
- Changing a rule takes its id and its name, and both must match, because the name is what a technician approves.
- Folders appear as ids. Reading their names needs a mail permission Haley doesn't have. A rule counts as hiding mail when it moves mail and marks it as read. Moving alone isn't flagged.
- Viewers don't see what Haley read in a mailbox, or what she wrote after reading it.
- A plan skips a private read that would have to wait, instead of holding the plan up.

## The problem

Haley can set an out-of-office reply and nothing else in Exchange. "Where did my email go", calendar sharing, shared mailboxes and forwarding are everyday tickets. The offboarding and compromised-account recipes hand those steps to a technician. Rallied, Pia and Mizo already do much of this.

## What Microsoft's APIs allow

| Job | Route | New access needed in each client | Phase |
|---|---|---|---|
| See, turn off and delete inbox rules | Graph `mailFolders/inbox/messageRules` (v1.0) | None: `MailboxSettings.ReadWrite` is already granted | 1 |
| Tell a shared mailbox from a person's | Graph `mailboxSettings/userPurpose` | None | 1 |
| Trace a message | Graph `admin/exchange/tracing/messageTraces` (v1.0 since January 2026) | `ExchangeMessageTrace.Read.All`, plus a service principal for a Microsoft app | 2 |
| Calendar access | Exchange Admin API, `MailboxFolderPermission` | `Exchange.AdminAPI.ManageAsApp`, plus an Exchange role | 3 |
| Send on behalf | Exchange Admin API, `Mailbox` | The same as calendar access | 3 |
| Read distribution list members | Exchange Admin API, `DistributionGroupMember` | The same | 3 |
| Full access, Send as, forwarding, convert to shared, change distribution lists, quarantine | **No documented API found.** Exchange Online PowerShell | `Exchange.ManageAsApp`, an Entra or Exchange role, and a **certificate** | 4 |

**This changes the roadmap's order.** It put calendar access first. Inbox rules need no new consent, so every connected client gets them on upgrade, and attackers often use them to hide mail.

Three findings to plan around:

- **Preview or not?** Microsoft's Admin API overview says it's generally available. Its getting-started, `Mailbox` and folder-permission pages still say preview and "not available in all organizations". Phase 3 starts with a check on a test tenant.
- **The permission was renamed.** `Exchange.ManageAsAppV2`, which older pages show, is being retired for `Exchange.AdminAPI.ManageAsApp`.
- **The Admin API works with Haley's existing client secret.** Microsoft's guide for app-only PowerShell describes only certificates, which Haley doesn't store today.

## Tools

| Tool | Risk | Limits |
|---|---|---|
| `m365_list_inbox_rules` | read, private | Shows each rule's conditions and actions, and marks any that forward outside the client's domains, delete or hide mail |
| `m365_disable_inbox_rule` | write | Keeps the rule, so it can be turned back on |
| `m365_delete_inbox_rule` | destructive | Records the whole rule on the run first |
| `m365_trace_message` | read, private | Needs a sender or recipient. At most 10 days at a time, up to 90 days back |
| `m365_get_calendar_access` | read, private | |
| `m365_set_calendar_access` | write, grants access | Fixed levels: free/busy, reviewer, editor. Seeing private items always needs a technician |
| `m365_remove_calendar_access` | write | |
| `m365_set_send_on_behalf` | write, grants access | Adds or removes one person. Never replaces the list |
| `m365_set_mailbox_access` | write, grants access | Full access or Send as. Technician only |
| `m365_set_forwarding` | destructive | Inside the client's domains only. Outside is refused, and a person does it by hand |
| `m365_convert_to_shared` | write | Technician only |

There's no tool to create inbox rules. Free-form PowerShell is never offered: the model picks a tool and fills in checked fields.

## Safety

**Reading is the new risk.** A message trace shows who someone writes to and the subject lines. Inbox rules and calendar access are private as well. Today reads always run, and the rails that protect other people's accounts apply only to changes (`policyFor` in `runner.ts`).

So tools can be marked `private: true`, and a private read goes through the existing `self_only` rail. It runs by itself only when the requester's identity is verified and they ask about their own mailbox. Anything else waits for a technician. Technician tasks aren't held up. No client rule can relax this. This has to be built before any tool that uses it.

For a trace, the requester must be the sender or the recipient, and the results show only messages where they are.

**Access grants:**
- The target is the mailbox owner, not the person receiving access, so "give me access to the director's calendar" always counts as someone else's account.
- Calendar and send-on-behalf grants follow the existing access rules for approvers. Full access, Send as and conversion always need a technician.
- Each change reads the state before, and the state after through `verify` from PR 23, so the run shows both.

**Untrusted text.** Subject lines, rule names and conditions are written by outsiders. They reach Haley as data, cut to a fixed length.

**Scope.** Every mailbox is looked up in the client's own tenant first, and the id from that lookup is used in the call.

**The app's own power.** An Exchange role can change any mailbox. Microsoft names Recipient Management for these endpoints. A custom role group with only "Mail Recipients" may be enough and is narrower; test that first. Exchange Administrator is not asked for.

## Phases

**1. Inbox rules.** Private reads, the three rule tools and the mailbox type. The compromised-account recipe checks for and turns off bad rules. Graph may not list every hidden rule, so the report tells the technician to check in Exchange as well. No client has to consent again.

**2. Message trace.** One new permission. Connected clients keep working without it: the tool isn't offered until the permission test passes, and the client page says what to add. Setup also creates the service principal for Microsoft's tracing app (`8bd644d1-64a1-4d4b-ae52-2e0cbf64e373`), which can take hours. The limit is 100 requests per 5 minutes per tenant, so each run gets a few.

**3. Calendar access, send on behalf and reading lists.** A second token, for `https://outlook.office365.com/.default`, with the same client secret. Calls go to `/adminapi/v2.0/{tenant}/{endpoint}` with an `X-AnchorMailbox` header. Folder names are translated ("Kalender"), so the calendar's real name is looked up first.

**4. Mailbox access, forwarding, shared mailboxes and lists.** Needs PowerShell, which Haley's image doesn't have. Proposal: a small separate container with PowerShell and Microsoft's module, which accepts a fixed list of commands from Haley and nothing else. Haley works without it, and the phase 4 tools appear only when it's connected. It holds the most powerful access in the product, so it gets its own spec and security review first.

Each phase adds sandbox data, tests, `M365_ONBOARDING.md` steps and the offboarding recipe's new steps.

## Alternatives considered

- **PowerShell inside Haley's main image.** One container to run, but it puts a shell and a mailbox-wide certificate next to the model loop.
- **The web endpoint that Microsoft's PowerShell module calls.** It may avoid PowerShell, but Microsoft doesn't document it for this use, so it could change without notice.
- **Waiting for Microsoft to extend the Admin API.** Costs nothing, and worth checking again before phase 4 starts.

## To check on a test tenant

- Phase 1: that app-only calls list every rule Outlook shows, and what a hidden rule looks like. Also that turning a rule off through Graph leaves rules that only run in desktop Outlook alone.
- Phase 2: how soon a message shows up in a trace, and the error before the service principal is ready.
- Phase 3: that the Admin API is available there, the narrowest working role, and the error format, which Microsoft doesn't document.
- All: what Haley sees for mailboxes still on a local Exchange server.

## For the owner to decide

1. Is it fine to ask every client for the two new permissions (phases 2 and 3)? They can be requested together, so each client consents once. Assumed yes.
2. Should phase 4 be built at all, given what its access can do? Not assumed. Phases 1 to 3 don't depend on it.

## Sources

Read on 2027-01-02. Some came from copies stored in November and December 2026.

- Inbox rules: [list](https://github.com/microsoftgraph/microsoft-graph-docs-contrib/blob/main/api-reference/v1.0/api/mailfolder-list-messagerules.md), [update](https://github.com/microsoftgraph/microsoft-graph-docs-contrib/blob/main/api-reference/v1.0/api/messagerule-update.md), [delete](https://github.com/microsoftgraph/microsoft-graph-docs-contrib/blob/main/api-reference/v1.0/api/messagerule-delete.md)
- Message trace: [setup guide](https://learn.microsoft.com/en-us/exchange/monitoring/trace-an-email-message/graph-api-message-trace), [v1.0 reference](https://github.com/microsoftgraph/microsoft-graph-docs-contrib/blob/main/api-reference/v1.0/resources/exchangemessagetrace.md)
- Exchange Admin API: [overview](https://learn.microsoft.com/en-us/exchange/reference/admin-api-overview), [sign-in and roles](https://learn.microsoft.com/en-us/exchange/reference/admin-api-authentication), [getting started](https://learn.microsoft.com/en-us/exchange/reference/admin-api-get-started), [mailbox](https://learn.microsoft.com/en-us/exchange/reference/admin-api-endpoints-mailbox), [folder permissions](https://learn.microsoft.com/en-us/exchange/reference/admin-api-endpoints-mailbox-folder-permission), and [an Exchange specialist's review](https://michev.info/blog/post/7142/quick-look-at-the-new-exchange-admin-api-additions)
- PowerShell: [app-only sign-in](https://learn.microsoft.com/en-us/powershell/exchange/app-only-auth-powershell-v2?view=exchange-ps)
