# Spec: one approval for everything a ticket needs

Status: **built**, no migration. Not yet tried with a real model.

## The problem

When a ticket needs three changes, Haley is told to propose them together. Some models propose one, wait for the approval, then propose the next. A technician has to come back three times, and the requester waits for each.

## What happens now

1. Haley proposes a change that needs approval. Instead of pausing at once, the server tells her that it's waiting, and asks what else this request needs, in the order it should run. That includes changes that only need the first one done, such as a group for a new account.
2. She answers once, or twice if her first answer only looked something up or tried to write to someone. New changes that need approval join the first. Lookups and changes that run by themselves run as usual.
3. Then the run pauses, and the approvers hear about all of it at once: one card in the dashboard, and a card per change in Slack and Teams, as before.
4. When everything is decided, she gets the results together and goes on.

## Rules

- **At most twice in a run,** and only when she proposed a single change. The second time is before a second visit, for what only came up after the first. Showing a BitLocker key counts as a change here; reading inbox rules doesn't. It costs one more model turn, or two, a few seconds before approvers hear about it.
- During that turn her own tools, such as replying, resolving, asking an approver and booking follow-ups, are refused. Nothing has been approved yet, so she could only get it wrong.
- Each change still has its own policy check, approver rules and audit entry. Policy is checked again before anything runs.
- Nothing can be decided while she's answering. The change shows as "Checking what else is needed", isn't on the approvals page yet and doesn't wake anyone. Each answer gets one try of at most a minute.
- Changes run in the order she proposed them. If an account wasn't created, changes approved for it don't run: its address may belong to someone else. A change for an account that a waiting change creates always waits with it, and no client rule waives that. Its card says that the account doesn't exist yet, or that the address is already in use. One listed before the account in the same response is refused, and Haley is told to create the account first.
- The card for a change to an account being created says that it's for the new account, and leaves out the warning about someone else's account, which the account's own card already has. The warning stays if the address was in use when the change was proposed, or if the client's system didn't clearly answer that it's free.
- A new account's address is compared with the client's other accounts (`connectors/addressPattern.ts`). If at least three people, and three in four of those with a recognisable address, follow one pattern and the new address doesn't, the account waits for a technician and the card names the usual address. Nothing is said when that address is taken, when the name has accents or other letters with more than one usual spelling, or when the directory can't be read.
- Proposing a change again that already waits is refused.
- If the model fails, refuses or is cut off at that point, its answer isn't kept and the first change still goes to the approvers.
- A restart in between loses nothing: what was proposed goes to the approvers as it stands.
- `HALEY_GROUP_APPROVALS=off` turns it off, for a model that proposes changes together by itself or to save the extra turn.

## How it's built

- `handleToolUse` in `runner.ts` gives the waiting call the result "Not done yet: waiting for a technician" and saves its action id as `pending.earlier`. The loop's next answer ends the collecting, whatever it is.
- Each call can have only one result, and a waiting call has had its own. So what became of it follows as text, after the results of the last turn.

## Limits

- A change that needs something only the first one's result can tell, such as a new id, still needs its own approval.
- Pausing the client during that turn ends the run and drops the change. One that's already with the approvers stays.
- It's up to the model whether it names the rest.
