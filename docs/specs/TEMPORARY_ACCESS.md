# Spec: access that ends on time

Status: **built**, tested only against the sandbox connectors.

## The problem

"Give Alex the VPN group until Friday" depends on a free-text follow-up. Haley comes back, and with a supervised client the removal then waits for a second approval. If nobody gives it, the access stays. There is no list of who has temporary access or what is overdue.

## What happens

1. Haley adds someone to a group with an end date (`until` on `m365_add_group_member` and `gws_add_group_member`).
2. The approval says both halves: "Add Alex to group "VPN Users" until Fri, 5 Mar 2027, 17:00 UTC, then remove them". Approving it approves that removal and no other change.
3. Once the change has worked, a record is kept: who, which group, when it ends, who approved it, and the ticket.
4. At the end date the server removes the access itself. No model is involved. The ticket says so.
5. If that fails, it's tried every hour. The record shows as overdue, and after a day the ticket goes to a technician. Access from a task, or whose ticket was deleted, gets a new ticket then.

## Rules

- **Only access Haley really added gets a record.** Someone who was already in the group is never removed from it.
- **The record holds ids, not names or addresses**, so a renamed person or group can't send the removal elsewhere.
- **An interrupted grant is never guessed at.** If Haley's server stopped halfway, or the platform didn't say whether it worked, the record asks a technician to check. They can remove the access, keep it, or confirm that the person doesn't have it.
- **The removal still respects** a paused client, a read-only client and a client rule that forbids it. The access then shows as overdue, with the reason.
- **Asking again with another date moves the date**, under the same policy as the grant itself. Asking again without a date changes nothing, unless a technician approves it: the card says that this makes the access permanent.
- **Each removal is claimed first.** Until it's done, nobody can keep or move that access, and access that was kept or moved a moment earlier isn't removed.
- **Only the integration that gave the access takes it back.** If it was removed from Haley, or replaced, a technician gets the ticket, because the new one may reach another tenant.
- **Viewers don't see who got what** when the ticket or run involved a private lookup.
- **Technicians can** remove the access now, move the date, or keep the access for good. If a client rule names the technicians who may approve the grant, only they can move the date or keep it. Viewers can only look.
- End dates are at least 15 minutes and at most a year away.

## Where it shows

- Dashboard: overdue access, and access that ends within three days.
- Client page: everything still active.
- Ticket: what was granted there.

## Also in this change

When an approver answers no and Haley's next pass leaves the ticket open with her, it goes to a technician. Before, only a banner on the ticket said so.

## Not in this pass

- Someone who was deleted counts as gone. If they're restored later, the platform may give their groups back.
- Mailbox and calendar access (waits for the rest of the Exchange pack), licences, admin roles.
- Telling the requester shortly before the access ends.
- Access a technician gave outside Haley. If a technician removes someone by hand and later adds them again for good, the record doesn't know: choose **Keep** on it.
