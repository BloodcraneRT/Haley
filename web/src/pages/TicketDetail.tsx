import {
  ArrowRight,
  CalendarClock,
  Check,
  ChevronRight,
  ClipboardList,
  CircleDot,
  CircleX,
  Flag,
  Hourglass,
  Lock,
  Mail,
  MessageCircle,
  PencilLine,
  Play,
  Reply,
  Send,
  ShieldAlert,
  ShieldCheck,
  ShieldX,
  Smartphone,
  Sparkles,
  TriangleAlert,
  Undo2,
  X,
  HeartPulse,
} from "lucide-react";
import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { Link, useParams } from "react-router-dom";
import { Allow, Locked } from "../components/Access";
import {
  api,
  ApiError,
  errorMessage,
  TICKET_PRIORITIES,
  TICKET_STATUSES,
  type Action,
  type Delivery,
  type Run,
  type RunMode,
  type Schedule,
  type SlaState,
  type TicketDetail,
  type TicketEvent,
  type TicketPatch,
  type TicketPriority,
  type TicketStatus,
  type AssistMode,
  type AssistResult,
  type QaResult,
  type AssigneeSuggestion,
  type Attachment,
} from "../api";
import { ApprovalGroup, byRun } from "../components/ApprovalGroup";
import { CloseCheckModal } from "../components/CloseCheck";
import { Disclosure } from "../components/Disclosure";
import { AttachmentList } from "../components/Attachments";
import { Avatar, displayName, isHaley } from "../components/Avatar";
import { EmptyState, ErrorBanner, Loading, Spinner } from "../components/Feedback";
import { Markdown } from "../components/Markdown";
import { PageHeader } from "../components/PageHeader";
import { FixStatePill, ChannelBadge, IdentityBadge, Pill, psaRef, RunModeBadge, RunStatusPill, SlaStatePill, TicketStatusPill } from "../components/Pill";
import { SimilarTicketsCard, TicketIncidentBanner } from "../components/Incidents";
import { RequesterSnapshotCard } from "../components/RequesterSnapshot";
import { RelativeTime } from "../components/RelativeTime";
import { UndoChange } from "../components/UndoChange";
import { RevealSecretButton } from "../components/RevealSecret";
import { HandoverBox, hasHandover } from "../components/Handover";
import { Reviews } from "../components/Reviews";
import { NightBanner } from "../components/AfterHours";
import { AccessGrants } from "../components/AccessGrants";
import { RunProgress } from "../components/RunProgress";
import { usePoll } from "../hooks/usePoll";
import { useApp } from "../lib/app-context";
import { CopyButton } from "../components/CopyButton";
import { useNow } from "../hooks/useNow";
import { relativeTime, runStarter,
  absoluteTime,
  ASSURANCE_META,
  CADENCE_META,
  CHANNEL_META,
  humanize,
  isRunActive,
  mfaExpiresAt,
  PRIORITY_META,
  TICKET_STATUS_META,
  VERIFICATION_META,
} from "../lib/format";

const runBusy = (r: Run) => r.status === "queued" || r.status === "running" || r.status === "awaiting_approval";

export function TicketDetailPage() {
  const { id = "" } = useParams();
  const { toast, refreshStats } = useApp();
  const detail = usePoll(() => api.ticket(id), [id], (d) => (d?.runs.some((r) => isRunActive(r.status)) ? 2000 : 15_000));
  const [starting, setStarting] = useState<RunMode | null>(null);
  const [closeCheck, setCloseCheck] = useState<{ patch: TicketPatch; result: QaResult } | null>(null);
  const [closing, setClosing] = useState(false);

  if (detail.error instanceof ApiError && detail.error.status === 404) {
    return (
      <div className="card">
        <EmptyState title="Ticket not found" actions={<Link to="/tickets" className="btn">Back to tickets</Link>}>
          It may have been deleted along with its client.
        </EmptyState>
      </div>
    );
  }
  if (!detail.data) return detail.error ? <ErrorBanner error={detail.error} onRetry={detail.reload} /> : <Loading />;

  const { ticket, events, runs, actions } = detail.data;
  const schedules = detail.data.schedules ?? [];
  // Runs come newest first.
  const latest = runs[0];
  const active = runs.find(runBusy);
  const pending = actions.filter((a) => a.status === "pending_approval");
  const secrets = actions.filter((a) => a.has_secrets);
  const actionsById = new Map(actions.map((a) => [a.id, a]));

  const runHaley = async (mode: RunMode = "live") => {
    setStarting(mode);
    try {
      await api.runTicket(ticket.id, mode);
      toast(mode === "plan" ? "Haley is planning this ticket. Nothing will be changed." : "Haley is working this ticket.");
      refreshStats();
    } catch (err) {
      toast(err instanceof ApiError && err.status === 409 ? err.message : errorMessage(err), err instanceof ApiError && err.status === 409 ? "info" : "error");
    } finally {
      setStarting(null);
      void detail.reload();
    }
  };

  const patchTicket = async (patch: TicketPatch) => {
    // Resolving or closing runs the checks first; a failed check never blocks the technician.
    if ((patch.status === "resolved" || patch.status === "closed") && patch.status !== ticket.status && !patch.qaOverride) {
      const result = await api.ticketQa(ticket.id).catch(() => null);
      if (result && result.issues.length) {
        setCloseCheck({ patch, result });
        return;
      }
    }
    detail.mutate((d) => d && { ...d, ticket: { ...d.ticket, ...patch } });
    try {
      await api.updateTicket(ticket.id, patch);
      refreshStats();
    } catch (err) {
      toast(errorMessage(err), "error");
    } finally {
      void detail.reload();
    }
  };

  return (
    <>
      {detail.error && <ErrorBanner error={`Refresh failed. Showing the last loaded ticket. ${detail.error.message}`} onRetry={detail.reload} />}
      <PageHeader
        docTitle={`#${ticket.number} ${ticket.title}`}
        breadcrumb={
          <>
            <Link to="/tickets">Tickets</Link>
            <ChevronRight className="icon-sm" aria-hidden="true" />
            <Link to={`/clients/${ticket.org_id}`}>{ticket.org_name}</Link>
            <ChevronRight className="icon-sm" aria-hidden="true" />
            <span>#{ticket.number}</span>
          </>
        }
        title={
          <>
            <span className="ticket-number">#{ticket.number}</span> {ticket.title}
          </>
        }
        subtitle={
          <span className="row row-wrap" style={{ gap: 8 }}>
            <TicketStatusPill status={ticket.status} />
            {ticket.flags?.vip && (
              <Pill tone="violet" title="VIP requester for this client">
                VIP
              </Pill>
            )}
            {ticket.resolution_confirmed_at && (
              <Pill tone="green" title={`The requester confirmed the fix ${new Date(ticket.resolution_confirmed_at).toLocaleString()}`}>
                Confirmed fixed
              </Pill>
            )}
            {ticket.channel && <ChannelBadge channel={ticket.channel} externalNumber={psaRef(ticket) ? ticket.channel_ref.externalNumber : undefined} />}
            {ticket.assurance && <IdentityBadge ticket={ticket} />}
            <span>
              {ticket.requester_name || ticket.requester_email || "Unknown requester"} · opened <RelativeTime iso={ticket.created_at} />
            </span>
          </span>
        }
        actions={
          <>
            {!active && (
              <Allow role="technician"><button
                className="btn"
                onClick={() => void runHaley("plan")}
                disabled={starting !== null}
                title="Dry run: Haley investigates and writes up exactly what she would do. Nothing is changed and the requester isn't contacted."
              >
                {starting === "plan" ? <Spinner /> : <ClipboardList className="icon-sm" aria-hidden="true" />} Plan (dry run)
              </button></Allow>
            )}
            <Allow role="technician"><button
              className="btn btn-primary"
              onClick={() => void runHaley("live")}
              disabled={starting !== null || Boolean(active)}
              title={active ? "Haley is already working this ticket" : undefined}
            >
              {starting === "live" || (active && isRunActive(active.status)) ? <Spinner /> : <Play className="icon-sm" aria-hidden="true" />}
              {active
                ? active.status === "awaiting_approval"
                  ? "Waiting for approval"
                  : active.mode === "plan"
                    ? "Haley is planning…"
                    : "Haley is working…"
                : runs.length
                  ? "Run Haley again"
                  : "Run Haley"}
            </button></Allow>
          </>
        }
      />

      <div className="layout-main-side">
        <div className="stack" style={{ gap: 20 }}>
          {ticket.incident_id && <TicketIncidentBanner incidentId={ticket.incident_id} />}
          {ticket.flags?.frustrated && (
            <div className="banner banner-warn care-banner" role="status">
              <HeartPulse className="icon-sm" aria-hidden="true" />
              <span style={{ flex: 1 }}>
                <strong>{ticket.requester_name || "The requester"} seems frustrated:</strong> {ticket.flags.frustrated.reason}.
                {ticket.flags.frustrated.confirmed ? " Confirmed by the AI check." : ""}
              </span>
              <Allow role="technician"><button
                className="btn btn-sm btn-ghost"
                onClick={async () => {
                  try {
                    await api.clearTicketFlag(ticket.id, "frustrated");
                    void detail.reload();
                  } catch (err) {
                    toast(errorMessage(err), "error");
                  }
                }}
              >
                Clear
              </button></Allow>
            </div>
          )}
          <NightBanner ticketId={ticket.id} page={detail.data.page} onChanged={() => void detail.reload()} />
          {hasHandover(detail.data.handover) && (
            <HandoverBox handover={detail.data.handover} requester={ticket.requester_name || ticket.requester_email} onChanged={() => void detail.reload()} />
          )}
          <AccessGrants ticketId={ticket.id} version={ticket.updated_at} onChanged={() => void detail.reload()} />
          {["resolved", "closed"].includes(ticket.status) && <Reviews ticketId={ticket.id} version={ticket.updated_at} onChanged={() => void detail.reload()} />}
          {!["resolved", "closed"].includes(ticket.status) && <QuestionBanner questions={detail.data.questions ?? []} />}
          {latest && <RunBanner run={latest} actions={actions} pendingCount={pending.length} onRunLive={() => void runHaley("live")} starting={starting === "live"} />}
          {ticket.needs_followup && (
            <div className="banner banner-info" role="status">
              <MessageCircle className="icon" aria-hidden="true" />
              <span>
                <strong>Something new for Haley.</strong> A message or answer arrived while she was busy or paused. She'll take another pass when she can.
              </span>
            </div>
          )}

          {pending.length > 0 && (
            <section className="stack" aria-labelledby="pending-title">
              <div className="section-title" style={{ marginBottom: 0 }}>
                <ShieldCheck className="icon" style={{ color: "var(--tone-amber-dot)" }} aria-hidden="true" />
                <h2 id="pending-title">Needs your approval</h2>
                <span className="count">{pending.length}</span>
              </div>
              {byRun(pending).map((group) => (
                <ApprovalGroup
                  key={group[0].run_id}
                  actions={group}
                  hideContext
                  onDecided={(ids) => {
                    detail.mutate((d) => d && { ...d, actions: d.actions.map((x) => (ids.includes(x.id) ? { ...x, status: "approved" as const } : x)) });
                    void detail.reload();
                  }}
                />
              ))}
            </section>
          )}

          <section aria-labelledby="tl-title">
            <h2 id="tl-title" className="sr-only">
              Timeline
            </h2>
            <ol className="timeline">
              {foldUpdates(events).map((group) => {
                const items = group.map((e) => (
                  <TimelineItem
                    key={e.id}
                    event={e}
                    onChanged={() => void detail.reload()}
                    action={typeof e.meta.actionId === "string" ? actionsById.get(e.meta.actionId) : undefined}
                    attachments={(detail.data?.attachments ?? []).filter((a) => (e.kind === "created" ? a.event_id === null : a.event_id === e.id))}
                  />
                ));
                return group.length === 1 ? items[0] : <FoldedUpdates key={group[0].id} events={group}>{items}</FoldedUpdates>;
              })}
            </ol>
          </section>

          <Allow role="technician"><Composer ticketId={ticket.id} runActive={Boolean(active)} requester={ticket.requester_name || ticket.requester_email} onPosted={() => void detail.reload()} /></Allow>
          <CloseCheckModal
            check={closeCheck?.result ?? null}
            statusLabel={closeCheck?.patch.status ? TICKET_STATUS_META[closeCheck.patch.status].label : "Closed"}
            busy={closing}
            onClose={() => setCloseCheck(null)}
            onReply={() => {
              setCloseCheck(null);
              window.setTimeout(() => document.getElementById("composer-body")?.focus(), 0);
            }}
            onCloseAnyway={async (reason) => {
              if (!closeCheck) return;
              setClosing(true);
              try {
                await api.updateTicket(ticket.id, { ...closeCheck.patch, ...(reason ? { qaOverride: reason } : {}) });
                setCloseCheck(null);
                refreshStats();
              } catch (err) {
                toast(errorMessage(err), "error");
              } finally {
                setClosing(false);
                void detail.reload();
              }
            }}
          />
        </div>

        <aside className="stack">
          <Locked role="technician"><TicketProps detail={detail.data} onPatch={patchTicket} /></Locked>
          <RequesterSnapshotCard ticketId={ticket.id} />
          <SimilarTicketsCard ticketId={ticket.id} />
          {ticket.sla && <SlaCard ticket={detail.data.ticket} />}
          {schedules.length > 0 && <FollowUps schedules={schedules} />}
          {secrets.length > 0 && (
            <section className="card" aria-labelledby="cred-title">
              <div className="card-header">
                <Lock className="icon-sm" aria-hidden="true" />
                <h2 id="cred-title">Temporary credentials</h2>
              </div>
              <ul className="list">
                {secrets.map((a) => (
                  <li key={a.id} className="list-row" style={{ flexDirection: "column", alignItems: "flex-start", gap: 8 }}>
                    <span style={{ fontSize: "var(--text-sm)" }}>{a.description}</span>
                    <RevealSecretButton actionId={a.id} />
                  </li>
                ))}
              </ul>
            </section>
          )}
          <section className="card" aria-labelledby="runs-title">
            <div className="card-header">
              <Sparkles className="icon-sm" style={{ color: "var(--tone-violet-fg)" }} aria-hidden="true" />
              <h2 id="runs-title">Haley's runs</h2>
            </div>
            {runs.length === 0 ? (
              <p className="muted card-body" style={{ fontSize: "var(--text-sm)" }}>
                Haley hasn't worked this ticket yet. Use <strong>Run Haley</strong> to start.
              </p>
            ) : (
              <ul className="list">
                {runs.map((r, n) => (
                  <li key={r.id}>
                    <Link to={`/runs/${r.id}`} className="list-row">
                      <span style={{ flex: 1, minWidth: 0 }}>
                        <span className="title row" style={{ gap: 6 }}>
                          Run {runs.length - n}
                          <RunModeBadge mode={r.mode} />
                        </span>
                        <span className="meta">
                          {runStarter(r.created_by)} · <RelativeTime iso={r.created_at} />
                        </span>
                      </span>
                      <RunStatusPill status={r.status} />
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </aside>
      </div>
    </>
  );
}

/** Who Haley is waiting for, or who said no. Otherwise the ticket just looks idle. */
function QuestionBanner({ questions }: { questions: NonNullable<TicketDetail["questions"]> }) {
  const open = questions.filter((q) => q.state === "open");
  if (open.length) {
    return (
      <div className="banner banner-info" role="status">
        <Hourglass className="icon" aria-hidden="true" />
        <span>
          <strong>Waiting for {open.map((q) => q.approver).join(" and ")} to answer.</strong> Haley asked {relativeTime(open[0].askedAt)}. She continues when they answer, and a technician gets the ticket if nobody does within a day.
        </span>
      </div>
    );
  }
  const last = questions.at(-1);
  if (last?.answer !== "no") return null;
  return (
    <div className="banner banner-warn" role="status">
      <CircleX className="icon" aria-hidden="true" />
      <span>
        <strong>{last.approver} said no.</strong> Check that the requester knows, and close the ticket if nothing else is needed.
      </span>
    </div>
  );
}

function RunBanner({ run, actions, pendingCount, onRunLive, starting }: { run: Run; actions: Action[]; pendingCount: number; onRunLive: () => void; starting: boolean }) {
  const plan = run.mode === "plan";
  if (run.status === "queued" || run.status === "running") {
    return (
      <div className="banner banner-info" role="status">
        <Spinner />
        <span className="spacer">
          {plan ? (
            <>
              <strong>Haley is planning this ticket (dry run).</strong> Nothing will be changed and the requester won't be contacted.{" "}
              <RunProgress run={run} actions={actions} />
            </>
          ) : (
            <>
              <strong>{run.status === "queued" ? "Haley will work on this ticket next." : "Haley is working on this ticket."}</strong> <RunProgress run={run} actions={actions} />
            </>
          )}
        </span>
        <Link to={`/runs/${run.id}`} className="row nowrap" style={{ gap: 4 }}>
          Watch live <ArrowRight className="icon-sm" aria-hidden="true" />
        </Link>
      </div>
    );
  }
  if (run.status === "awaiting_approval") {
    return (
      <div className="banner banner-warn" role="status">
        <ShieldCheck className="icon" aria-hidden="true" />
        <span className="spacer">
          <strong>Haley is paused</strong> until {pendingCount === 1 ? "the action below is" : `the ${pendingCount} actions below are`} approved or rejected.
        </span>
        <Link to={`/runs/${run.id}`} className="nowrap">
          View run
        </Link>
      </div>
    );
  }
  if (run.status === "completed" && plan) {
    return (
      <div className="banner banner-plan" role="status">
        <ClipboardList className="icon" aria-hidden="true" />
        <span className="spacer">
          <strong>Plan ready.</strong> Haley's dry run finished without changing anything. Review her plan below, then let her do it for real.
        </span>
        <Link to={`/runs/${run.id}`} className="nowrap">
          View plan run
        </Link>
        <Allow role="technician"><button className="btn btn-primary btn-sm" onClick={onRunLive} disabled={starting}>
          {starting ? <Spinner /> : <Play className="icon-sm" aria-hidden="true" />} Run for real
        </button></Allow>
      </div>
    );
  }
  if (run.status === "failed") {
    return (
      <div className="banner banner-error" role="status">
        <TriangleAlert className="icon" aria-hidden="true" />
        <span className="spacer">
          <strong>{plan ? "Haley's plan run failed." : "Haley's last run failed."}</strong> {run.error}
        </span>
        <Link to={`/runs/${run.id}`} className="nowrap">
          View run
        </Link>
      </div>
    );
  }
  return null;
}

function TicketProps({ detail, onPatch }: { detail: TicketDetail; onPatch: (p: TicketPatch) => void }) {
  const t = detail.ticket;
  const [category, setCategory] = useState(t.category);
  const [assignee, setAssignee] = useState(t.assignee);
  useEffect(() => setCategory(t.category), [t.category]);
  useEffect(() => setAssignee(t.assignee), [t.assignee]);

  const commit = (field: "category" | "assignee", value: string) => {
    if (value.trim() !== t[field]) onPatch({ [field]: value.trim() });
  };
  // Directory names for the assignee picker (free text still works).
  const directory = usePoll(() => api.technicians().catch(() => ({ technicians: [], suggestions: [] })), []);
  const names = (directory.data?.technicians ?? []).filter((x) => x.active).map((x) => x.name);
  const [options, setOptions] = useState<AssigneeSuggestion[] | null>(null);
  const suggestion = t.suggested_assignee && t.suggested_assignee.name !== t.assignee ? t.suggested_assignee : null;

  return (
    <section className="card" aria-labelledby="props-title">
      <div className="card-header">
        <h2 id="props-title">Properties</h2>
      </div>
      <div className="card-body">
        <dl className="props">
          <dt>
            <label htmlFor="tp-status">Status</label>
          </dt>
          <dd>
            <select id="tp-status" className="select select-sm" value={t.status} onChange={(e) => onPatch({ status: e.target.value as TicketStatus })}>
              {TICKET_STATUSES.map((s) => (
                <option key={s} value={s}>
                  {TICKET_STATUS_META[s].label}
                </option>
              ))}
            </select>
          </dd>
          <dt>
            <label htmlFor="tp-priority">Priority</label>
          </dt>
          <dd>
            <select id="tp-priority" className="select select-sm" value={t.priority} onChange={(e) => onPatch({ priority: e.target.value as TicketPriority })}>
              {TICKET_PRIORITIES.map((p) => (
                <option key={p} value={p}>
                  {PRIORITY_META[p].label}
                </option>
              ))}
            </select>
          </dd>
          <dt>
            <label htmlFor="tp-category">Category</label>
          </dt>
          <dd>
            <input
              id="tp-category"
              className="input input-sm"
              value={category}
              placeholder="Uncategorized"
              onChange={(e) => setCategory(e.target.value)}
              onBlur={() => commit("category", category)}
              onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
            />
          </dd>
          <dt>
            <label htmlFor="tp-assignee">Assignee</label>
          </dt>
          <dd>
            <input
              id="tp-assignee"
              className="input input-sm"
              value={assignee}
              placeholder="Unassigned"
              list="technician-names"
              onChange={(e) => setAssignee(e.target.value)}
              onBlur={() => commit("assignee", assignee)}
              onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
            />
            <datalist id="technician-names">
              {names.map((n) => (
                <option key={n} value={n} />
              ))}
            </datalist>
            {suggestion ? (
              <div className="assignee-suggestion">
                <span>
                  Suggested: <strong>{suggestion.name}</strong> <span className="muted">({suggestion.reasons.join(", ")})</span>
                </span>
                <button className="btn btn-sm" onClick={() => onPatch({ assignee: suggestion.name })}>
                  Assign
                </button>
              </div>
            ) : (
              names.length > 0 &&
              !options && (
                <button className="btn btn-ghost btn-sm" onClick={() => void api.assigneeSuggestions(t.id).then(setOptions).catch(() => setOptions([]))}>
                  Who should take this?
                </button>
              )
            )}
            {options && !suggestion && (
              <ul className="assignee-options">
                {options.map((o) => (
                  <li key={o.name}>
                    <button className="btn btn-sm" onClick={() => onPatch({ assignee: o.name })} disabled={o.name === t.assignee}>
                      {o.name}
                    </button>{" "}
                    <span className="muted">{o.reasons.join(", ")}</span>
                  </li>
                ))}
              </ul>
            )}
          </dd>
          <dt>Client</dt>
          <dd className="truncate">
            <Link to={`/clients/${t.org_id}`}>{t.org_name}</Link>
          </dd>
          <dt>Requester</dt>
          <dd style={{ minWidth: 0 }}>
            <div className="truncate">{t.requester_name || <span className="muted">—</span>}</div>
            {t.requester_email && (
              <a href={`mailto:${t.requester_email}`} className="row truncate" style={{ gap: 4, fontSize: "var(--text-sm)" }}>
                <Mail className="icon-sm" aria-hidden="true" />
                <span className="truncate">{t.requester_email}</span>
              </a>
            )}
          </dd>
          {t.channel && (
            <>
              <dt>Channel</dt>
              <dd>
                <span title={CHANNEL_META[t.channel]?.help}>
                  <ChannelBadge channel={t.channel} externalNumber={psaRef(t) ? t.channel_ref.externalNumber : undefined} />
                </span>
                {t.channel === "phone" && t.channel_ref.recordingUrl?.startsWith("https://") && (
                  <>
                    {" "}
                    <a href={t.channel_ref.recordingUrl} target="_blank" rel="noreferrer noopener">
                      Recording
                    </a>
                  </>
                )}
              </dd>
            </>
          )}
          {(detail.psaLinks ?? []).filter((l) => !(psaRef(t) && l.externalId === t.channel_ref.externalId)).length > 0 && (
            <>
              <dt>Synced to</dt>
              <dd className="stack-sm" style={{ gap: 4 }}>
                {(detail.psaLinks ?? [])
                  .filter((l) => !(psaRef(t) && l.externalId === t.channel_ref.externalId))
                  .map((l) => (
                    <span key={l.connectionId}>
                      {l.name} #{l.externalNumber || l.externalId}
                    </span>
                  ))}
              </dd>
            </>
          )}
          {t.assurance && (
            <>
              <dt>Identity</dt>
              <dd className="stack-sm" style={{ gap: 4 }}>
                <span>
                  <IdentityBadge ticket={t} />
                </span>
                <span className="muted" style={{ fontSize: "var(--text-sm)", overflowWrap: "anywhere" }}>
                  {t.verification || ASSURANCE_META[t.assurance]?.how}
                </span>
                {t.mfa_verified_at && <MfaLine ticket={t} />}
              </dd>
            </>
          )}
          <dt>Updated</dt>
          <dd>
            <RelativeTime iso={t.updated_at} />
          </dd>
        </dl>
      </div>
    </section>
  );
}

/** Bookkeeping: status and field changes, and the note that approvals are waiting (they're shown above while they are). */
const isUpdate = (e: TicketEvent) => e.kind === "status_change" || e.kind === "field_change" || e.meta.waiting === true;

/** Puts bookkeeping that follows on from itself into one group, so the work stands out. */
function foldUpdates(events: TicketEvent[]): TicketEvent[][] {
  const groups: TicketEvent[][] = [];
  // Haley's own note straight before her summary says much the same, so it folds with what's around it.
  const work = events.filter((e) => !isUpdate(e));
  const repeated = new Set(work.filter((e, i) => e.kind === "agent_note" && e.author === "haley" && !e.meta.summary && !e.meta.error && !e.meta.sandbox && work[i + 1]?.meta.summary && work[i + 1].meta.runId === e.meta.runId).map((e) => e.id));
  const small = (e: TicketEvent) => isUpdate(e) || repeated.has(e.id);
  for (const e of events) {
    const last = groups.at(-1);
    if (last && small(e) && small(last[0])) last.push(e);
    else groups.push([e]);
  }
  return groups;
}

function FoldedUpdates({ events, children }: { events: TicketEvent[]; children: ReactNode }) {
  const status = events.filter((e) => e.kind === "status_change").at(-1)?.meta.to;
  return (
    <li className="tl-item">
      <div className="tl-gutter">
        <span className="tl-icon">
          <CircleDot className="icon-sm" aria-hidden="true" />
        </span>
      </div>
      <Disclosure
        className="tl-fold"
        summary={
          <span className="tl-compact">
            {events.length} updates by {[...new Set(events.map((e) => displayName(e.author)))].join(" and ")}
            {typeof status === "string" && status in TICKET_STATUS_META && <TicketStatusPill status={status as TicketStatus} />}
            <span>· <RelativeTime iso={events.at(-1)!.created_at} /></span>
          </span>
        }
      >
        <ol className="tl-fold-items">{children}</ol>
      </Disclosure>
    </li>
  );
}

function TimelineItem({ event: e, action, attachments = [], onChanged }: { event: TicketEvent; action: Action | undefined; attachments?: Attachment[]; onChanged: () => void }) {
  const who = displayName(e.author);
  const time = <RelativeTime iso={e.created_at} />;
  const runLink = typeof e.meta.runId === "string" ? <Link to={`/runs/${e.meta.runId}`}>View run</Link> : null;

  if (e.kind === "status_change" || e.kind === "field_change") {
    const field = typeof e.meta.field === "string" ? e.meta.field : "";
    const from = e.meta.from == null ? "" : String(e.meta.from);
    const to = e.meta.to == null ? "" : String(e.meta.to);
    return (
      <li className="tl-item">
        <div className="tl-gutter">
          <span className="tl-icon">
            {e.kind === "status_change" ? <CircleDot className="icon-sm" aria-hidden="true" /> : <PencilLine className="icon-sm" aria-hidden="true" />}
          </span>
        </div>
        <div className="tl-compact">
          <strong>{who}</strong>
          {e.kind === "status_change" && to in TICKET_STATUS_META ? (
            <>
              changed status {from in TICKET_STATUS_META && <TicketStatusPill status={from as TicketStatus} />} <span aria-hidden="true">→</span>{" "}
              <TicketStatusPill status={to as TicketStatus} />
            </>
          ) : field ? (
            <span>
              {from ? (
                <>
                  changed {field} from <strong>{humanize(from)}</strong> to <strong>{humanize(to) || "empty"}</strong>
                </>
              ) : (
                <>
                  set {field} to <strong>{humanize(to)}</strong>
                </>
              )}
            </span>
          ) : (
            <span>{e.body}</span>
          )}
          <span>· {time}</span>
        </div>
      </li>
    );
  }

  if (e.kind === "action" && typeof e.meta.verification === "string") {
    return <VerificationItem event={e} outcome={e.meta.verification} time={time} runLink={runLink} />;
  }

  if (e.kind === "agent_note" && e.meta.sandbox === true) {
    return <SandboxSmsItem event={e} time={time} />;
  }

  if (e.kind === "action") {
    const decision = typeof e.meta.decision === "string" ? e.meta.decision : null;
    const failed = e.body.startsWith("Failed:");
    // "Done" only means the change was sent: a green tick waits for the outcome.
    const outcome = !decision && !failed && !e.meta.undone ? action?.check?.state : undefined;
    const saidNo = e.meta.answer === "no";
    const tone = saidNo || decision === "rejected" || decision === "changes_requested" || outcome === "pending" || outcome === "unclear" ? "neutral" : failed || outcome === "failed" ? "red" : decision === "approved" ? "amber" : "green";
    const Icon = saidNo || decision === "rejected" ? X : decision === "changes_requested" || e.meta.undone ? Undo2 : failed ? CircleX : decision === "approved" ? ShieldCheck : Check;
    const hasSecrets = Boolean(e.meta.hasSecrets) || Boolean(action?.has_secrets);
    return (
      <li className="tl-item">
        <div className="tl-gutter">
          <span className={`tl-icon tone-${tone}`}>
            <Icon className="icon-sm" aria-hidden="true" />
          </span>
        </div>
        <div className="stack-sm" style={{ gap: 6 }}>
          <div className="tl-action">
            <span style={{ color: failed ? "var(--tone-red-fg)" : undefined, overflowWrap: "anywhere" }}>{e.body}</span>
            {outcome && <FixStatePill state={outcome} />}
            <span className="muted" style={{ fontSize: "var(--text-sm)" }}>
              {decision ? `by ${who}` : isHaley(e.author) ? "by Haley" : `by ${who}`} · {time}
            </span>
            {action && (
              <Link to={`/runs/${action.run_id}`} style={{ fontSize: "var(--text-sm)" }}>
                Details
              </Link>
            )}
          </div>
          {hasSecrets && action && !decision && (
            <div>
              <RevealSecretButton actionId={action.id} />
            </div>
          )}
          {action?.undo && e.body.startsWith("Done: ") && <div><UndoChange action={action} onDone={onChanged} /></div>}
        </div>
      </li>
    );
  }

  let cardClass = "tl-card";
  let label: ReactNode = null;
  let body: ReactNode = <Markdown source={e.body} />;

  switch (e.kind) {
    case "created":
      label = <span>opened the ticket</span>;
      body = e.body.trim() ? <div className="pre-wrap">{e.body}</div> : <span className="muted">No description.</span>;
      break;
    case "comment":
      if (typeof e.meta.channel === "string") {
        // Messages that arrived from the requester's channel (email, Slack, Teams, chat) are theirs, not internal notes.
        cardClass += " inbound";
        label = (
          <span className="row" style={{ gap: 4 }}>
            <MessageCircle className="icon-sm" aria-hidden="true" /> wrote via {CHANNEL_META[e.meta.channel as keyof typeof CHANNEL_META]?.label ?? e.meta.channel}
          </span>
        );
        body = <div className="pre-wrap">{e.body}</div>;
        break;
      }
      cardClass += " note";
      label = (
        <span className="row" style={{ gap: 4 }}>
          <Lock className="icon-sm" aria-hidden="true" /> Internal note
        </span>
      );
      break;
    case "reply": {
      const unsent = isDelivery(e.meta.delivery) && !e.meta.delivery.delivered;
      cardClass += unsent ? " reply unsent" : " reply";
      label = (
        <span className="row" style={{ gap: 4 }}>
          <Reply className="icon-sm" aria-hidden="true" /> {unsent ? "Reply not sent: shown on this ticket only" : e.meta.auto ? "Automatic reply" : "Replied to requester"}
        </span>
      );
      break;
    }
    case "agent_note":
      cardClass += " haley";
      if (e.meta.error) cardClass += " error";
      if (e.meta.plan) cardClass += " plan";
      label = e.meta.summary && e.meta.plan ? (
        <span className="row" style={{ gap: 6 }}>
          <RunModeBadge mode="plan" />
        </span>
      ) : e.meta.summary ? (
        <Pill tone="violet">Summary</Pill>
      ) : e.meta.error ? (
        <Pill tone="red">Stopped</Pill>
      ) : (
        <span className="row" style={{ gap: 4 }}>
          <Lock className="icon-sm" aria-hidden="true" /> Note
        </span>
      );
      break;
    case "escalation":
      cardClass += " escalation";
      label = (
        <span className="row" style={{ gap: 4, fontWeight: 600 }}>
          <Flag className="icon-sm" aria-hidden="true" /> Escalated to a technician
        </span>
      );
      break;
  }

  return (
    <li className="tl-item">
      <div className="tl-gutter">
        <Avatar name={e.author} />
      </div>
      <article className={cardClass}>
        <header className="tl-card-head">
          <span className="author">{who}</span>
          {label}
          <span>· {time}</span>
          <span className="spacer" />
          {runLink}
        </header>
        <div className="tl-card-body">{body}</div>
        <AttachmentList attachments={attachments} />
        {e.kind === "reply" && isDelivery(e.meta.delivery) && <DeliveryLine delivery={e.meta.delivery} />}
      </article>
    </li>
  );
}

const VERIFY_ICONS: Record<string, typeof Check> = {
  code_sent: Smartphone,
  approved: ShieldCheck,
  denied: ShieldX,
  timeout: Hourglass,
  unavailable: ShieldAlert,
  wrong_code: ShieldAlert,
};

/** verify_requester_identity / confirm_verification_code outcomes: "<method> for <email>: <outcome>. <detail>". */
function VerificationItem({ event: e, outcome, time, runLink }: { event: TicketEvent; outcome: string; time: ReactNode; runLink: ReactNode }) {
  const meta = VERIFICATION_META[outcome] ?? { label: humanize(outcome), tone: "neutral" as const };
  const Icon = VERIFY_ICONS[outcome] ?? ShieldCheck;
  const m = /^(.*?) for (\S+): [a-z ]+\.\s*([\s\S]*)$/.exec(e.body);
  const method = m?.[1] ?? "";
  const who = m?.[2] ?? "";
  const detail = m ? m[3] : e.body;
  return (
    <li className="tl-item">
      <div className="tl-gutter">
        <span className={`tl-icon tone-${meta.tone}`}>
          <Icon className="icon-sm" aria-hidden="true" />
        </span>
      </div>
      <div className={`tl-verify tone-${meta.tone}`}>
        <div className="tl-verify-head">
          <strong>Identity verification</strong>
          <Pill tone={meta.tone} dot>
            {meta.label}
          </Pill>
          {method && <span className="secondary">{method}</span>}
          {who && <span className="muted truncate">to {who}</span>}
          <span className="muted">· by Haley · {time}</span>
          <span className="spacer" />
          {runLink && <span style={{ fontSize: "var(--text-sm)" }}>{runLink}</span>}
        </div>
        {detail && <div className="tl-verify-body">{detail}</div>}
        {outcome === "approved" && (
          <div className="tl-verify-foot">Counts as MFA verified for 30 minutes: Haley may now make security-sensitive changes to this requester's own account.</div>
        )}
      </div>
    </li>
  );
}

/** A sandbox "text message": the SMS verifier's outbox. The code is shown on purpose so testers can reply with it. */
function SandboxSmsItem({ event: e, time }: { event: TicketEvent; time: ReactNode }) {
  const m = /^\[Sandbox text to ([^\]]+)\]\s*([\s\S]*)$/.exec(e.body);
  const phone = m?.[1] ?? "";
  const text = m ? m[2] : e.body;
  const code = /\b\d{6}\b/.exec(text)?.[0];
  return (
    <li className="tl-item">
      <div className="tl-gutter">
        <span className="tl-icon tone-violet">
          <Smartphone className="icon-sm" aria-hidden="true" />
        </span>
      </div>
      <article className="tl-card sms-card">
        <header className="tl-card-head">
          <span className="author">Sandbox text message</span>
          <Pill tone="violet">Not sent</Pill>
          {phone && <span className="mono">to {phone}</span>}
          <span>· {time}</span>
        </header>
        <div className="tl-card-body stack-sm">
          <div className="sms-bubble">
            {code
              ? text.split(code).flatMap((part, i) => (i === 0 ? [part] : [<mark key={i} className="sms-code">{code}</mark>, part]))
              : text}
          </div>
          <div className="row row-wrap" style={{ gap: 8 }}>
            <span className="muted" style={{ fontSize: "var(--text-sm)" }}>
              For testers: the SMS verifier is in sandbox mode, so this text went to the timeline instead of a phone. Reply with the code as the
              requester.
            </span>
            {code && <CopyButton value={code} label="Copy code" />}
          </div>
        </div>
      </article>
    </li>
  );
}

const shortTime = new Intl.DateTimeFormat(undefined, { timeStyle: "short" });

function MfaLine({ ticket }: { ticket: TicketDetail["ticket"] }) {
  const now = useNow();
  const expires = mfaExpiresAt(ticket);
  if (!ticket.mfa_verified_at || expires === null) return null;
  const fresh = now < expires;
  return (
    <span className={`mfa-line ${fresh ? "is-fresh" : ""}`} title={`Verified ${absoluteTime(ticket.mfa_verified_at)}`}>
      <ShieldCheck className="icon-xs" aria-hidden="true" />
      <span>
        {ticket.mfa_method || "Step-up verification"} <RelativeTime iso={ticket.mfa_verified_at} />
        {fresh ? <> · valid until {shortTime.format(expires)}</> : " · expired (30 min window)"}
      </span>
    </span>
  );
}

function Composer({ ticketId, runActive, requester, onPosted }: { ticketId: string; runActive: boolean; requester: string; onPosted: () => void }) {
  const { toast, refreshStats } = useApp();
  const [kind, setKind] = useState<"comment" | "reply">("comment");
  const [body, setBody] = useState("");
  const [runAgent, setRunAgent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [assisting, setAssisting] = useState<AssistMode | null>(null);
  const [advice, setAdvice] = useState<AssistResult | null>(null);
  /** The copilot draft the reply box started from, sent with the reply (lessons compare the two). */
  const [draftId, setDraftId] = useState<string | null>(null);
  const [learning, setLearning] = useState(false);

  const suggestLesson = async () => {
    setLearning(true);
    try {
      const result = await api.suggestLesson(ticketId);
      if (result.kind === "note") toast(`Haley suggested a note for this client: “${result.memory.content}” Confirm it on the client page.`);
      else if (result.kind === "rule") toast(`Haley suggested a policy rule, "${result.suggestion.rule.name}". Review it on the client page.`);
      else toast(result.reason, "info");
    } catch (err) {
      toast(errorMessage(err), "error");
    } finally {
      setLearning(false);
    }
  };

  /** The copilot: a draft fills the reply box (anything typed there is used as guidance); other answers show above it. */
  const askHaley = async (mode: AssistMode) => {
    setAssisting(mode);
    try {
      const guidance = mode === "draft_reply" ? body.trim() : "";
      const result = await api.assist(ticketId, mode, guidance);
      if (mode === "draft_reply") {
        setKind("reply");
        setBody(result.text);
        setDraftId(result.draftId ?? null);
        toast("Draft ready. Review and edit it before sending.");
      } else {
        setAdvice(result);
      }
    } catch (err) {
      toast(errorMessage(err), "error");
    } finally {
      setAssisting(null);
    }
  };

  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!body.trim()) return;
    setBusy(true);
    const wantRun = runAgent && !runActive;
    try {
      const res = await api.addComment(ticketId, { body: body.trim(), kind, runAgent: wantRun, ...(kind === "reply" && draftId ? { draftId } : {}) });
      setDraftId(null);
      const delivery = res.event.meta.delivery;
      if (isDelivery(delivery) && !delivery.delivered) toast(`Saved on the ticket, but not sent: ${delivery.detail}`, "error");
      else toast(res.runId ? "Posted. Haley is picking it up." : kind === "reply" ? "Reply posted." : "Note added.");
      setBody("");
      setRunAgent(false);
      if (res.runId) refreshStats();
    } catch (err) {
      // 409: Haley is already on this ticket; nothing was saved, so keep the draft.
      if (err instanceof ApiError && err.status === 409) {
        toast(`Not posted: ${err.message} Uncheck "ask Haley to continue" to post it now.`, "info");
      } else {
        toast(errorMessage(err), "error");
      }
    } finally {
      setBusy(false);
      onPosted();
    }
  };

  return (
    <>
    {advice && (
      <section className="card copilot-advice" aria-label={advice.mode === "summarize" ? "Ticket summary" : "Suggested next steps"}>
        <div className="card-header">
          <Sparkles className="icon-sm" style={{ color: "var(--tone-violet-fg)" }} aria-hidden="true" />
          <h2>{advice.mode === "summarize" ? "Summary" : "Suggested next steps"}</h2>
          <span className="muted" style={{ fontSize: "var(--text-xs)" }}>Haley · check before acting</span>
          <span className="spacer" />
          <button
            className="btn btn-sm btn-ghost"
            type="button"
            onClick={() => {
              setKind("comment");
              setBody(advice.text);
              setAdvice(null);
            }}
          >
            Use as internal note
          </button>
          <button className="btn btn-ghost btn-sm btn-icon" type="button" onClick={() => setAdvice(null)} aria-label="Dismiss">
            <X className="icon-sm" aria-hidden="true" />
          </button>
        </div>
        <div className="card-body">
          <Markdown source={advice.text} />
        </div>
      </section>
    )}
    <form className={`composer ${kind === "reply" ? "reply-mode" : "note-mode"}`} onSubmit={submit} aria-label="Add to ticket">
      <div className="composer-head">
        <div className="segmented" role="group" aria-label="Message type">
          <button type="button" aria-pressed={kind === "comment"} onClick={() => setKind("comment")}>
            <Lock className="icon-sm" aria-hidden="true" style={{ verticalAlign: "-2px", marginRight: 4 }} />
            Internal note
          </button>
          <button type="button" aria-pressed={kind === "reply"} onClick={() => setKind("reply")}>
            <Reply className="icon-sm" aria-hidden="true" style={{ verticalAlign: "-2px", marginRight: 4 }} />
            Reply to requester
          </button>
        </div>
        <span className="muted" style={{ fontSize: "var(--text-sm)" }}>
          {kind === "comment" ? "Only technicians and Haley see this." : `Public reply${requester ? ` to ${requester}` : ""}.`}
        </span>
      </div>
      <div className="copilot-bar" role="group" aria-label="Ask Haley">
        <Sparkles className="icon-xs" style={{ color: "var(--tone-violet-fg)" }} aria-hidden="true" />
        <span className="muted">Ask Haley:</span>
        {(
          [
            ["draft_reply", "Draft a reply", "Writes a reply for you to edit. Anything already in the box is used as guidance."],
            ["next_steps", "Next steps", "Likely causes and what to check next."],
            ["summarize", "Summarize", "The ticket so far, in a few bullets."],
          ] as const
        ).map(([mode, label, title]) => (
          <button key={mode} type="button" className="btn btn-ghost btn-sm" title={title} onClick={() => void askHaley(mode)} disabled={assisting !== null}>
            {assisting === mode ? <Spinner /> : null}
            {label}
          </button>
        ))}
        <span className="spacer" />
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          title="Turn the corrections on this ticket (rejected or sent-back changes, edited drafts) into a note or rule for this client, for you to review"
          onClick={() => void suggestLesson()}
          disabled={learning}
        >
          {learning ? <Spinner /> : null}
          Suggest a lesson
        </button>
      </div>
      <label htmlFor="composer-body" className="sr-only">
        {kind === "comment" ? "Internal note" : "Reply"}
      </label>
      <textarea
        id="composer-body"
        value={body}
        onChange={(e) => setBody(e.target.value)}
        placeholder={kind === "comment" ? "Add context for Haley and other technicians… (Markdown supported)" : "Write a reply to the requester… (Markdown supported)"}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void submit();
        }}
      />
      <div className="composer-foot">
        <label className="checkbox" title={runActive ? "Haley is already working this ticket" : undefined}>
          <input type="checkbox" checked={runAgent && !runActive} disabled={runActive} onChange={(e) => setRunAgent(e.target.checked)} />
          and ask Haley to continue
        </label>
        <span className="spacer" />
        <span className="muted hide-sm" style={{ fontSize: "var(--text-xs)" }}>
          <kbd className="kbd">Ctrl</kbd> + <kbd className="kbd">Enter</kbd>
        </span>
        <button className="btn btn-primary btn-sm" type="submit" disabled={busy || !body.trim()}>
          {busy ? <Spinner /> : <Send className="icon-sm" aria-hidden="true" />}
          {kind === "comment" ? "Add note" : "Send reply"}
        </button>
      </div>
    </form>
    </>
  );
}

function isDelivery(v: unknown): v is Delivery {
  return Boolean(v) && typeof v === "object" && typeof (v as Delivery).delivered === "boolean";
}

function DeliveryLine({ delivery }: { delivery: Delivery }) {
  return (
    <div className={`delivery-line ${delivery.delivered ? "ok" : "failed"}`}>
      {delivery.delivered ? <Check className="icon-xs" aria-hidden="true" /> : <Undo2 className="icon-xs" aria-hidden="true" />}
      <span>{delivery.delivered ? `Delivered: ${delivery.detail}` : `Not delivered: ${delivery.detail}`}</span>
    </div>
  );
}

function SlaRow({ label, state, due }: { label: string; state: SlaState; due: string }) {
  const done = state === "met";
  return (
    <div className="sla-row">
      <div className="sla-row-head">
        <span className="sla-label">{label}</span>
        <SlaStatePill state={state} />
      </div>
      <span className="muted" style={{ fontSize: "var(--text-sm)" }} title={absoluteTime(due)}>
        {done ? (
          <>Target {absoluteTime(due)}</>
        ) : (
          <>
            {state === "breached" ? "Was due " : "Due "}
            <RelativeTime iso={due} /> · {absoluteTime(due)}
          </>
        )}
      </span>
    </div>
  );
}

function SlaCard({ ticket }: { ticket: TicketDetail["ticket"] }) {
  const sla = ticket.sla!;
  const breached = sla.response === "breached" || sla.resolution === "breached";
  return (
    <section className={`card ${breached ? "card-alert" : ""}`} aria-labelledby="sla-title">
      <div className="card-header">
        <h2 id="sla-title">SLA</h2>
        <span className="spacer" />
        <span className="muted" style={{ fontSize: "var(--text-sm)" }}>
          {PRIORITY_META[ticket.priority].label} priority
        </span>
      </div>
      <div className="card-body stack-sm" style={{ gap: 12 }}>
        <SlaRow label="First response" state={sla.response} due={sla.responseDue} />
        <SlaRow label="Resolution" state={sla.resolution} due={sla.resolutionDue} />
        {ticket.first_response_at && (
          <span className="muted" style={{ fontSize: "var(--text-sm)" }}>
            First responded <RelativeTime iso={ticket.first_response_at} />
          </span>
        )}
      </div>
    </section>
  );
}

function FollowUps({ schedules }: { schedules: Schedule[] }) {
  return (
    <section className="card" aria-labelledby="fu-title">
      <div className="card-header">
        <CalendarClock className="icon-sm" aria-hidden="true" />
        <h2 id="fu-title">Scheduled follow-ups</h2>
      </div>
      <ul className="list">
        {schedules.map((s) => (
          <li key={s.id} className="list-row" style={{ flexDirection: "column", alignItems: "flex-start", gap: 4 }}>
            <span className="row row-wrap" style={{ gap: 6 }}>
              <span className="title">{s.title}</span>
              {s.cadence !== "once" && <Pill tone="blue">{CADENCE_META[s.cadence].every}</Pill>}
              <RunModeBadge mode={s.mode} />
            </span>
            <span className="meta">
              {s.enabled && s.next_run_at ? (
                <>
                  Runs <RelativeTime iso={s.next_run_at} />
                </>
              ) : s.last_run_id ? (
                <>
                  Ran <RelativeTime iso={s.last_run_at} /> · <Link to={`/runs/${s.last_run_id}`}>View run</Link>
                </>
              ) : (
                "Not scheduled"
              )}
            </span>
            <span className="secondary line-clamp-2" style={{ fontSize: "var(--text-sm)" }} title={s.instruction}>
              {s.instruction}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}
