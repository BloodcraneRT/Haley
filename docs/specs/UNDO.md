# Spec: undo for simple changes

Status: **built**. Roadmap item 10.

## The problem

When Haley gets a simple change wrong, a technician has to find the admin center, work out what it was before, and put it back. That makes MSPs slower to let her work alone.

## What a technician gets

An **Undo** button on the change, on the ticket and on the run. It says exactly what it will do, asks once, and then the server does it. No model is involved, and Haley can't press it.

| Change | Undo |
|---|---|
| Licence assigned / removed (Microsoft 365) | Removes it / assigns it again |
| Group member added / removed (Microsoft 365, Google) | Removes them / adds them again |
| Automatic replies set (Microsoft 365) | Puts back the earlier replies |

Everything else has no undo: passwords, sign-outs, wipes, accounts created or turned off, deleted inbox rules, and scripts can't be put back or need a person to think.

## Rules

- **Only what Haley changed.** The state is read just before the change. If the person already had the licence or was already in the group, there's nothing to undo and no button. If the state can't be read, the change still goes ahead, without an undo.
- **Only if it's still so.** Undo reads the state again. If someone changed it since, it stops and says so instead of overwriting their work.
- **By id.** People, groups and licences are kept by id, so a rename can't send the undo elsewhere. It only goes through the integration that made the change.
- **For 30 days,** once.
- **Client rules count.** A "deny" rule on the opposite change blocks it, and so does a read-only client. If a rule names who may approve that change, or the original change had named approvers, only they can undo it. That includes every rule that also names who at the client must agree, wherever it is in the list. If the undo gives something back, the dialog says who has to agree, and the technician confirms that they did. A paused client can be undone, because that's when it's most needed.
- **Temporary access** isn't covered: it has its own list with *Remove now*. Undoing its removal would also make it permanent. An older change can't be undone while the same person has temporary access to the same group: that access was a later decision.
- If the platform doesn't answer, the button stays and can be pressed again. That's safe, since the state is read first. The answer and the audit log give only the platform's status, because its own words could repeat an earlier automatic reply.

## Afterwards

- The ticket's timeline and the audit log say who undid what.
- It counts as a technician's touch, so the ticket is no longer "resolved by Haley alone".
- The track record counts it as **undone**, and a change with one isn't offered a rule.
- The requester isn't told. The technician decides that.

## Limits

- If Haley is working on the ticket at that moment, she hears about the undo on her next run.
- A licence comes back with all its apps on, even if some were switched off before.
- A Google group member comes back as a plain member, not as a manager or owner.
- The earlier automatic replies are stored encrypted, and are never shown.
