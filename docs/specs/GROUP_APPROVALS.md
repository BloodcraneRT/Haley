# Spec: one approval for everything a ticket needs

Status: **built**, no migration. Not yet tried with a real model.

## The problem

When a ticket needs three changes, Haley is told to propose them together. Some models propose one, wait for the approval, then propose the next. A technician has to come back three times, and the requester waits for each.

## What happens now

1. Haley proposes a change that needs approval. Instead of pausing at once, the server tells her that it's waiting, and asks what else this request needs that doesn't depend on its result.
2. She answers once. New changes that need approval join the first. Lookups and changes that run by themselves run as usual.
3. Then the run pauses, and the approvers hear about all of it at once: one card in the dashboard, and a card per change in Slack and Teams, as before.
4. When everything is decided, she gets the results together and goes on.

## Rules

- **Once per run,** and only when she proposed a single change. Showing a BitLocker key counts as a change here; reading inbox rules doesn't. It costs one more model turn, a few seconds before approvers hear about it.
- During that turn her own tools, such as replying, resolving, asking an approver and booking follow-ups, are refused. Nothing has been approved yet, so she could only get it wrong.
- Each change still has its own policy check, approver rules and audit entry. Policy is checked again before anything runs.
- A change can be decided in the dashboard while she's still answering. Nothing runs until the others are decided too.
- Proposing a change again that already waits is refused.
- If the model fails, refuses or is cut off at that point, its answer isn't kept and the first change still goes to the approvers.
- A restart in between loses nothing: what was proposed goes to the approvers as it stands.
- `HALEY_GROUP_APPROVALS=off` turns it off, for a model that proposes changes together by itself or to save the extra turn.

## How it's built

- `handleToolUse` in `runner.ts` gives the waiting call the result "Not done yet: waiting for a technician" and saves its action id as `pending.earlier`. The loop's next answer ends the collecting, whatever it is.
- Each call can have only one result, and a waiting call has had its own. So what became of it follows as text, after the results of the last turn.

## Limits

- Changes that depend on each other, such as a new account and its licence, still need separate approvals.
- Pausing the client during that turn ends the run and drops the change. One that's already with the approvers stays.
- It's up to the model whether it names the rest.
