# Spec: after-hours plan

Status: **both phases built** (migration 32; phase 2 needed none). Roadmap item 11.

## The problem

Haley works at night, but when she needs a person she only posts to the team's Slack or Teams channel. Nobody may read it until morning, and the requester doesn't know whether to wait or call. An urgent change that waits for approval is stuck in the same way.

## What an MSP sets, per client

On the client's page, under **After hours** (off until someone turns it on):

| Setting | Meaning |
|---|---|
| Support hours | Days, times and time zone. Anything outside them is after hours, and so are the holiday dates listed |
| On call | Technicians from the directory, in order. The first is asked first |
| Weekly turns | Optional. Each week the next person on the list is asked first, from a chosen start day. Someone else can cover a week |
| Morning list | Optional. When support opens, one message in the team's channel lists the tickets that waited |
| What wakes them | Ticket priorities (urgent by default), and optionally any VIP requester |
| Wait before the next person | 15 minutes by default |
| Emergency number | Optional. Given to requesters whose ticket waits, or when nobody answers |
| What the requester is told | Two short texts: someone is being woken, or it waits until support opens. Both have a default. Haley adds when support opens, and the emergency number |

A technician can also have a **pager address**: an email address that their paging service turns into a call or text. Haley doesn't place calls or send texts herself, because that needs a paid account. Only an admin sets the plan and pager addresses.

## What happens

The server does all of this. No model decides who is woken or what they're told.

1. After hours, a ticket needs a person when it's escalated, or when a change on it waits for approval.
2. **If it should wake someone,** the first person on call gets a direct message in Slack or Teams and an email to their pager address, or to their own address if they have none. It has the client, ticket number, priority and a link. It leaves out the title and details, because these can show on a locked phone.
3. They press **I've got it** on the ticket. Opening the link does nothing, because mail scanners open links. For an escalation the button assigns it to them, and so does an escalation that comes while they're deciding a change they took. Without Microsoft sign-in, it's whoever's name is set in the dashboard. Approving or rejecting the change also counts, and so does assigning the ticket to anyone.
4. If nobody does that in time, the next person is asked. After the last one it starts again at the first, for two rounds. If no message gets through to anyone, Haley waits just as long before the next round, in case mail or chat comes back. Then it stops, the ticket says that nobody answered, and the requester is told too.
5. **If it shouldn't,** nobody is woken and it waits for the next support day.
6. Either way the requester is told, once for each of these, on the channel they used. They're never told that someone is coming before a message to that person was sent.

If the ticket's priority rises to one that wakes people, step 2 starts then. It stops when the ticket is resolved or closed, or the change is decided. If whoever took the ticket lets go of it that night, it starts again. When support opens, it stops and the ticket is posted to the channel again.

A **night** is the whole stretch until support next opens, so a weekend is one night. It's named by local time, so a clock change makes no difference.

## Rules

- **Limits over 24 hours:** 5 tickets per client may wake someone, 2 from one requester, and 5 alert tickets, counted apart. A ticket counts once a message was sent to someone. Haley sets a ticket's priority from what it says, so the words in a ticket can wake someone. The limits are what keeps that in bounds. After that the requester gets the "waits" text, and the person on call is told once, with a link to the client's open tickets, so that a real outage isn't missed.
- **One ticket** can start asking 4 times in a night, such as for one change after another or when people keep letting go of it. After that it waits, as with the limits above.
- Haley's automatic assignment is off during the night. Otherwise a ticket could go to someone who's asleep and look taken.
- Tickets that already needed a person during support hours don't wake anyone, unless it began in the last hour and nobody has them. The team may have left by then.
- A ticket that's assigned to a person counts as taken, also when the PSA assigned it to someone who's asleep.
- Alert tickets follow the same priorities, but have no requester to tell.
- On-call people are woken whatever their own working hours say, except on days they're marked as away.
- Someone who's no longer active is skipped. If nobody is left, or no message could be sent, the ticket says so, and the requester gets the "waits" text.
- A paused client still wakes people, because then every ticket is a person's.
- Being on call gives no extra rights. Approval rules stay as they are, and the message says when a rule names other approvers.

## Weekly turns

- The list of people stays the one under **On call**. In week 1 the first person is asked first, in week 2 the second, and so on. The others follow in the same order, so there's always a backup.
- Weeks start on the weekday of the start day. A night belongs to the week of its last evening, so nobody changes over in the middle of a night or a weekend. With Monday as the start, the weekend stays with last week's person until support opens on Monday. A long holiday closure is one night, and goes to whoever has its last evening. When support closes and opens again on the same day, such as for lunch or with hours of 18:00 to 08:00, that gap belongs to that day.
- **Cover:** for one week, someone else can be asked first, also someone who isn't on the list. The person whose week it was is still asked next.
- Someone who's away or no longer active is skipped for the time being, and their place in the turns stays.
- Adding, removing or moving people changes whose week it is. The client's page shows the next eight weeks, so that's visible before saving.
- Before the start day, the first week's order applies.

## Morning list

- It's posted once, when support opens, and only if something still needs a person then. It has the ticket numbers, titles, priorities and links, most urgent first, 10 at most. It mentions nobody.
- It covers tickets that woke nobody, because of their priority or a limit. A ticket that someone was woken for, and nobody took, is posted by itself as before.
- It goes to the Slack or Teams channel that gets the client's approvals. Without one, nothing is posted.

## Where it shows

- The ticket's timeline: who was asked, when, how, and who took it.
- The audit log.
- A banner on the ticket, with the button, until somebody has it.

## How it's built

- `afterHours` in the client's settings. It reuses the working-hours format and `isWorking`.
- Migration 32: a `pages` table with one row per ticket and night, and a pager address on technicians.
- `pages.ts`, run by the scheduler every 30 seconds. It looks at how tickets stand instead of listening for changes, so a restart, a raised priority and a ticket someone let go of need nothing special. Each ask is claimed before the message goes out, so it's never sent twice.
- The approval notifier already sends direct messages. It gets a second kind, without the card.

## Phases

1. Settings, paging, "I've got it", the texts and the timeline.
2. A weekly rota instead of a fixed order, and a quiet list in the morning of tickets that waited.

## Limits

- It depends on someone's phone making a sound for Slack, Teams or email. The settings page says so, and there's a **Send a test** button on each technician, once a minute.
- Nothing is sent to a paging service's API directly.
- Approvals for tasks without a ticket don't wake anyone.
- Slack and Teams messages have only the link, not a button.
- Changing the support hours or holidays during a night can start a new one, so the same people may be woken again and the requester told twice.
- After someone presses "I've got it" for a change, nobody else is asked about it that night, even if they never decide.
- A closed date is closed from midnight to midnight, also for support hours that run past midnight.
- The sentence that says when support opens is in English only.
- If Haley's server is down from before support opens until after it closes again, the morning list for that night isn't posted.
- There are no shifts within a week, such as weekdays and weekends with different people. Cover works for whole weeks only.
- One plan per client. A plan shared by several clients has to be set on each.
