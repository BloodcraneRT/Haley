# Spec: asking a client's approver

Status: **built**. Not yet tried with a real model or a real mailbox.

## The problem

Some requests need the OK of a manager or the client's IT contact. Haley had no way to ask them, so she took the requester's word ("Lynne approved this"). The approval card warns about that, but the technician still has to go and ask.

## What happens

1. Haley calls `ask_approver` with an address and one yes or no question.
2. Haley emails that person a link. The page shows who made the request, whether they were verified, and the question.
3. Their answer goes on the ticket, and Haley picks the ticket up again. If the client is paused, she does so when it's resumed. Until then the ticket says who she's waiting for, or who said no. After a no, a ticket she leaves open goes to a technician.
4. The approval card shows the answer with the question's exact words, so a technician can see whether it covers the change.
5. If nobody answers within a day, the ticket goes to a technician, who is told to check for temporary access to remove. A ticket that's already resolved, or has another approver's yes, is left as it is.

## Rules

- **A yes never approves a change.** Policy and technician approval work as before. The answer only replaces the warning that someone's approval isn't on record.
- **Only the client's authorized approvers, and people a client rule names, can be asked**, and never the requester about their own request. Haley can't add anyone to that list.
- **The link proves only that someone could read that mailbox.** The card says so: "from a link sent to their email".
- **Opening the link answers nothing**, because mail scanners open links. The first answer counts. The database keeps only a hash of the link's token.
- **Not on read-only clients:** nothing would be changed whatever they answer. Haley recommends the change and says who should confirm it.
- **No links in the question**, and the requester's own title is left out of the email, so nobody can use Haley to send a manager a phishing link.
- **Limits:** three questions per ticket, and five per approver per client per day. A requester can push Haley to send these, so they can't be used to flood someone.
- A question that couldn't be sent isn't recorded as asked. Haley is told a technician has to ask.
- Replies to the email don't count as an answer. They open a new ticket, like any email.

## Rules that name a person

Telling Haley to wait for the named person didn't hold in tests with a real model, so a client rule can enforce it: under "Needs approval", an admin lists who at the client must agree first (`confirmBy`) and, if it's about a group, which one (`groups`). `applyConfirmations` in `agent/policy.ts` checks it. People named in such a rule can be asked even if they aren't on the approvers list.

Client notes that name an approver are still only instructions to the model. Add a rule for the ones that matter.

## Needs

Email sending (`HALEY_SMTP_URL`) and `HALEY_PUBLIC_URL`, as for status pages.

## Not in this pass

- Asking in Slack or Teams.
- Asking approvers who aren't on the list, or letting a yes skip the technician.
- Linking an answer to one exact change. The technician compares them.
