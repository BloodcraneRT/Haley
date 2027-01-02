# Spec: track record and sampled review

Status: **built**. Roadmap item 8.

## The problem

An MSP starts a client on Supervised and then has nothing to go on. How often was Haley right? Which changes could run without anyone looking? Approvals hold part of the answer but nobody adds them up. And once she works alone, a confident wrong fix is seen only if the requester complains.

## Sampled review

A share of the tickets Haley resolved alone goes on a list for a technician to check after the fact.

- **Which tickets:** resolved by Haley, never escalated, and never touched by a technician, which includes deciding or sending back a change (the client report's "resolved by Haley alone"). Simulated tickets are left out.
- **How many:** 5% by default, set by an admin under **How the team works**, 0 to turn it off. The choice depends only on the ticket and when it was resolved, so Haley can't influence it and a restart doesn't change it.
- **From when:** the first check only records a starting point, and so does turning it back on. Old tickets aren't added.
- **The verdict:** *Looks right*, or *Not right* with a reason (wrong fix, not fixed, wrong or unclear reply, shouldn't have done it, something else) and a note.
- **Afterwards:** the verdict is on the ticket's timeline and in the audit log. A "Not right" note goes to the lessons service, like a rejection with a reason. It doesn't reopen the ticket: the technician does that from the ticket if it's needed. A ticket that's reopened before anyone checked it leaves the list.

A review comes after the change. It never replaces an approval.

## Track record

The client page shows, for each kind of change over 90 days: approved, turned down (rejected or sent back), run without asking, failed, and didn't hold (the outcome check said it didn't work). It also shows how many sampled tickets were right.

Only live runs on real tickets count. Decisions the system made, such as when a run ended, don't.

## Suggesting a rule

When a kind of change has a clean record, a technician can ask for a rule that lets it run without approval. It becomes an ordinary rule suggestion, and an admin accepts or dismisses it.

All of these must hold. The server checks them when the suggestion is made, and again when an admin accepts it:

- The client is on Supervised and not paused.
- At least 10 approved in 90 days, over at least 5 runs.
- None turned down, failed or didn't hold, and no sampled ticket with such a change was "Not right".
- The tool is marked `routine` in the code: harmless whatever its input. Today that's syncing a device, and muting or clearing a Syncro alert. Auto-replies aren't, because a rule would let anyone verified set one on a colleague's mailbox. Creating users, licenses, org units, scripts and generic API writes are never offered, because they give access, cost money, change policy, or do different things each time.
- No rule of the client names it, or covers every change of its risk, and no suggestion for it is waiting or was dismissed in the last 90 days. Narrower rules come first, so they still win.

The rule is an "allow" rule with a requester identity of at least "directory". Protected accounts, identity checks, the hourly limit and hard rails still apply, as for every allow rule. Past the limit, changes wait for a technician.

## Limits

- On a supervised client, an approved change counts as a technician's touch, so those tickets are almost never sampled there. The "Not right" condition matters mainly for a client that was on another level before.
- Numbers say what technicians decided, not whether they looked closely.
- Nothing suggests tightening a rule. A bad record is visible, and the decision is the technician's.
