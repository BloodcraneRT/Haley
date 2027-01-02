# Spec: reliability under load, throttling and restarts

Status: **built**, not yet tried against a live Microsoft tenant or a real provider's rate limit.

## The problem

Three things work with a few clients and fail first with fifty.

1. **Every run starts at once.** Nothing limits how many work at the same time. An RMM that raises 200 alerts starts 200 runs, which hit the AI provider and Microsoft together. One busy client can slow every other one.
2. **Microsoft's "slow down" ends up as a failure.** The Graph client has no handling for 429 and no timeout. A throttled lookup reaches Haley as an error, and she may escalate a ticket she could have finished seconds later. The AI provider's rate limit is worse: with an OpenAI-compatible provider, one 429 ends the run.
3. **A restart strands tickets.** Runs that were working when the server stopped are marked failed, and nobody is told. Runs whose change was approved just before the stop stay in "awaiting approval" for good, with nothing left to approve.

## Limit on simultaneous runs

- At most `HALEY_MAX_RUNS` (10) runs work at once, and at most `HALEY_MAX_RUNS_PER_CLIENT` (3) for one client. The rest wait as **Queued**, a status the dashboard already shows.
- A run waiting for approval doesn't hold a place. It joins the queue again once it's decided.
- Order: decided approvals first, then tickets from people, then alerts, schedules and tasks. Each step down counts as five minutes of waiting, so nothing waits forever behind newer work.
- A client at its limit doesn't block the others.

## Throttling and timeouts

One wrapper around every live connector's requests (`connectors/http.ts`), not only Microsoft's:

| Answer | Lookups (GET) | Changes |
|---|---|---|
| 429 | Wait and try again, up to 3 times | Same. A 429 means the request was refused, so repeating it can't do it twice |
| 502, 503, 504 | Wait and try again, up to 3 times | Not repeated: it may have gone through |
| No answer in 90 seconds, or the connection dropped | One more try | Not repeated, unless the connection was never made. Haley is told it may or may not have happened, and to check before doing it again |

It waits as long as `Retry-After` says, as [Microsoft asks](https://learn.microsoft.com/graph/throttling), or 2, 4 and 8 seconds without one. If that's more than a minute, it gives up, and the connector's own error is shown.

Sign-in requests (OAuth tokens) count as lookups. Five connectors stop waiting for a request after 20 seconds (NinjaOne, Syncro, IT Glue, Hudu and the generic REST API), so a longer wait ends with their own error.

PSA sync keeps its own handling: it continues at the next sync.

**AI provider:** a rate limit, server error or dropped connection is tried again after 5, 20 and 60 seconds, after the model's own fallbacks. A model call changes nothing, so repeating it is safe.

## After a restart

**Stopping.** On shutdown Haley starts nothing new, lets the step she's on finish for up to 8 seconds, and leaves the run as it is. The database closes after that. A model answer still on its way is dropped and asked for again later.

**Starting.** Each run that was queued, working, or decided but not resumed continues from its last saved turn. What happens to each step of that turn:

| The step | Then |
|---|---|
| Finished | Its saved result is used. It isn't run again |
| Approved or allowed, not started | Policy is checked again, then it runs |
| Started, result not saved | **Never run again by the server.** It's marked failed with "may or may not have happened", technicians get a note, and Haley is told to look at the current state first |
| Waiting for a technician | The run keeps waiting |
| Not reached yet | Haley is told it didn't run |

"Started" is a new time on the action (migration 26), saved just before the step runs.

A run interrupted three times while it was working, or was last active more than 24 hours ago, goes to a person instead: it may be what's stopping the server, or its facts may be out of date.

Dry runs and tasks continue the same way.

## Not in this pass

- Separate loops for PSA sync and schedules, and sending notes to the PSA one ticket at a time.
- More than one server on the same database. The limits and the recovery assume one.
- Google's 403 "rate limit exceeded", which isn't a 429.
