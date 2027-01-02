# Spec: check that a fix worked

Status: **built**, and not yet tried on a live Intune, NinjaOne or SentinelOne. Builds on technician sign-in (migration 22).

## The problem

Scripts, restarts and isolations run on the device after the API call returns. Haley was told "queued" or "started", and nothing looked again. She could resolve a ticket, and it could be billed as resolved, when the script failed or never ran. Nothing in the code stopped her: the prompt only said to resolve "when the fix is done and verified".

Changes to accounts, licences and groups don't have this problem, because the API answers with the result.

## What changes

1. After a change that finishes later, Haley's server looks up the outcome itself. No model is involved.
2. The outcome goes on the action and the ticket: **Fixed**, **Finished**, **Failed** (shown as "Didn't work" on the run page) or **Couldn't confirm**.
3. Haley is woken with the outcome, so she can reply, try something else or escalate.
4. She can't mark the ticket resolved while an outcome is still being checked.

"Finished" is not "Fixed". A script that ends without an error hasn't shown that the user's problem is gone, so Haley still asks them.

## What each system can tell us

| Action | How it's checked | Best outcome | Gives up after |
|---|---|---|---|
| Intune remediation | The device's run state for that script, newer than before the run. Intune runs its own detection again afterwards | Fixed | 2 hours |
| Intune restart | The newest restart in the device's action results | Finished | 2 hours |
| Intune sync | The last check-in time moved | Finished | 1 hour |
| Intune retire, wipe | The device's action results, or the device leaving Intune | Finished | 24 hours |
| NinjaOne script | The device's activities after the run, matched on the script's name | Finished | 2 hours |
| NinjaOne restart | The last boot time moved | Finished | 2 hours |
| SentinelOne mitigation | The threat is marked mitigated | Fixed | 1 hour |
| SentinelOne disconnect, reconnect | The device's network status | Finished | 1 hour |
| Syncro script | Nothing to read: Syncro's API has no script results | Couldn't confirm, straight away | - |

Sources: Microsoft's [run state](https://github.com/microsoftgraph/microsoft-graph-docs-contrib/blob/main/api-reference/beta/resources/intune-devices-devicehealthscriptdevicestate.md) and [action result](https://github.com/microsoftgraph/microsoft-graph-docs-contrib/blob/main/api-reference/v1.0/resources/intune-devices-deviceactionresult.md) pages, and a [copy of NinjaOne's API spec](https://gist.github.com/homotechsual/e32d9c815c62b41501dc7d049fbd06f5) (version 2.0.9 draft) for activities. None has been tried on a live tenant.

**Telling this run from an earlier one.** Each check reads the current state just before the change and looks for something newer, so clocks don't have to agree. If that first read fails, the change still runs and the outcome is "Couldn't confirm".

**"The script found nothing to fix"** (Intune's `skipped`) counts as "Couldn't confirm". Nothing was changed, so the user's problem has another cause.

**A threat SentinelOne had already marked mitigated** also counts as "Couldn't confirm", because the status can't show what this action did.

**Known limit:** NinjaOne's activities don't identify a run. If someone else runs the same script on the same device at the same time, Haley can't tell the two apart.

## Design

**Tools** declare the check next to the change, in `HaleyTool.verify`:

```ts
verify?: {
  before?: (input) => Promise<unknown>;           // read just before the change, stored with the check
  look: (before) => Promise<FixOutcome>;          // {state: "pending" | "fixed" | "finished" | "failed" | "unclear", detail, output?}
  giveUpMinutes: number;
} | { unavailable: string };                      // why this system can't be checked
```

**Runner.** When such a change succeeds, `execute()` stores a check and adds to the tool result that the outcome isn't known yet. Plan mode creates none.

**`fixChecks.ts`**, called from the scheduler tick:
- The first look is after 2 minutes. Later looks wait half the time already passed, between 2 and 30 minutes.
- A failed look (a timeout, say) is tried again until the check gives up. A refused one (401 or 403) gives up straight away and names the permission problem.
- While Haley is paused for the client, nothing is looked up. Afterwards each check gets at least one more look.
- Checks survive a restart, because they are rows, not timers.

**When an outcome arrives:**
- It's written on the ticket and in the audit log.
- If the ticket is Haley's and still open, she takes another pass. If she's busy on it, the pass happens afterwards. An outcome stays marked as not acted on until a live run has seen it or a person has been brought in, so a dry run can't use it up.
- After three failed changes on one ticket, it's escalated instead, so a script can't be retried forever. This holds however the failures were found, and a fourth change is refused during the same run. The count starts again when a person hands the ticket back.
- A ticket that is closed, escalated or assigned to a person only gets the note.

**`check_fixes`** is a read tool that lets Haley look now, for example when the user says it's working. In a dry run it only shows what's already known. Outcomes she reads this way don't wake her again.

**Resolving.** `update_ticket` refuses `resolved` while a check is pending, unless the requester has written since the change. Technicians can always resolve. Their close check warns about a failed change and hints at one still being checked or not confirmed.

## Safety

- Looking is read-only and uses permissions Haley already asks for.
- Script output is untrusted and may contain secrets. It's cut to 400 characters, and lines that look like credentials are dropped, before it's stored. It goes into the ticket history as data, and never into the instruction that starts Haley's next pass. The filter is best effort, and the docs say so.
- Each look is scoped to the client, like every other read.
- A follow-up pass has the same requester's authority as before, so a check can't make a change easier to get.

## Data (migration 23)

```sql
CREATE TABLE fix_checks (
  action_id TEXT PRIMARY KEY REFERENCES actions(id) ON DELETE CASCADE,
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  ticket_id TEXT REFERENCES tickets(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL,
  before_state TEXT, state TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '', output TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL, next_look_at TEXT, give_up_at TEXT NOT NULL, settled_at TEXT, reported_at TEXT
);
```

## Phases

1. The checks, resolve guard and follow-up pass, with Intune and the sandbox.
2. NinjaOne, SentinelOne and Syncro.
3. The dashboard: outcome on each action, and the close check.

## Not included

- Undoing a change that failed (roadmap item 10).
- Comparing performance or disk space before and after a fix.
- Counting only confirmed fixes as billable. Worth deciding once there's real data on how often checks fail.
