import { Building, Check, Info, MessageSquareText, ShieldQuestion, Sparkles, Ticket as TicketIcon, TriangleAlert, Undo2, UserCheck, Wrench, X, Zap } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import { can } from "./Access";
import { api, ApiError, errorMessage, type Action, type Approval, type ApprovalFact } from "../api";
import { useApp } from "../lib/app-context";
import { JsonDisclosure } from "./Disclosure";
import { Spinner } from "./Feedback";
import { Markdown } from "./Markdown";
import { RiskPill } from "./Pill";
import { RelativeTime } from "./RelativeTime";

type Decision = "approve" | "reject" | "changes";

export function ApprovalCard({
  action,
  compact,
  hideContext,
  minimal,
  problem,
  onDecided,
}: {
  action: Action | Approval;
  compact?: boolean;
  /** Only the decision controls (used inside the run feed, which already shows reasoning and input). */
  minimal?: boolean;
  /** Hide org / ticket / run context (e.g. when already on that ticket or run). */
  hideContext?: boolean;
  /** Why an earlier try to decide it, together with others, was refused. */
  problem?: string;
  onDecided?: (action: Action, decision: Decision) => void;
}) {
  const { toast, refreshStats, user, role } = useApp();
  const [note, setNote] = useState("");
  const [denied, setDenied] = useState<string | null>(null);
  const [showNote, setShowNote] = useState(!compact);
  const [busy, setBusy] = useState<Decision | null>(null);
  const [leaving, setLeaving] = useState(false);
  const ctx = "org_name" in action ? action : null;

  const decide = async (decision: Decision) => {
    if (decision === "changes" && note.trim().length < 3) {
      setShowNote(true);
      setDenied("Say what should change in the note, then click Ask for changes again.");
      window.setTimeout(() => document.getElementById(noteId)?.focus(), 0);
      return;
    }
    setBusy(decision);
    setDenied(null);
    try {
      const updated =
        decision === "approve"
          ? await api.approve(action.id, note.trim())
          : decision === "reject"
            ? await api.reject(action.id, note.trim())
            : await api.requestChanges(action.id, note.trim());
      toast(
        decision === "approve"
          ? `Approved: ${action.description}. Haley will continue.`
          : decision === "reject"
            ? `Rejected: ${action.description}.`
            : `Sent back to Haley with your note.`,
      );
      setLeaving(true);
      window.setTimeout(() => onDecided?.(updated, decision), 180);
    } catch (err) {
      toast(errorMessage(err), "error");
      // 403: a client rule names other approvers; keep the reason on the card.
      if (err instanceof ApiError && err.status === 403) setDenied(err.message);
      // 409: someone else already decided; let the parent refresh.
      if (err instanceof ApiError && err.status === 409) onDecided?.(action, decision);
      setBusy(null);
    } finally {
      refreshStats();
    }
  };

  const noteId = `note-${action.id}`;
  const approvers = action.approvers ?? [];

  const controls = !can(role, "technician") ? (
    <p className="muted" style={{ margin: 0 }}>A technician decides this.</p>
  ) : (
    <>
      {(denied ?? problem) && (
        <p className="error-text approval-denied" role="alert">
          {denied ?? problem}
        </p>
      )}
    <div className="approval-actions">
      <button className="btn btn-approve" onClick={() => decide("approve")} disabled={busy !== null}>
        {busy === "approve" ? <Spinner /> : <Check className="icon-sm" aria-hidden="true" />} Approve
      </button>
      <button className="btn" onClick={() => decide("reject")} disabled={busy !== null}>
        {busy === "reject" ? <Spinner /> : <X className="icon-sm" aria-hidden="true" />} Reject
      </button>
      <button className="btn" onClick={() => decide("changes")} disabled={busy !== null} title="Send it back to Haley with what should be different">
        {busy === "changes" ? <Spinner /> : <Undo2 className="icon-sm" aria-hidden="true" />} Ask for changes
      </button>
      {showNote ? (
        <>
          <label htmlFor={noteId} className="sr-only">
            Decision note
          </label>
          <input
            id={noteId}
            className="input"
            placeholder="Note for the audit log and Haley (needed to ask for changes)"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void decide("approve");
            }}
          />
        </>
      ) : (
        <button className="btn btn-ghost btn-sm" onClick={() => setShowNote(true)}>
          <MessageSquareText className="icon-sm" aria-hidden="true" /> Add note
        </button>
      )}
    </div>
    </>
  );

  if (minimal) {
    return (
      <div className={`approval-inline ${leaving ? "leaving" : ""}`} aria-label={`Approval: ${action.description}`} role="group">
        <Facts facts={action.facts} />
        <Message text={action.message} />
        {approvers.length > 0 && <ApproversLine approvers={approvers} user={user} />}
        {controls}
      </div>
    );
  }

  return (
    <article
      className={`approval risk-${action.risk} ${compact ? "approval-compact" : ""} ${leaving ? "leaving" : ""}`}
      aria-label={`Approval: ${action.description}`}
    >
      <div className="approval-head">
        <div style={{ minWidth: 0, flex: 1 }}>
          <div className="row row-wrap" style={{ gap: 8 }}>
            <RiskPill risk={action.risk} message={Boolean(action.message)} />
            <h3 className="approval-title">{action.description}</h3>
          </div>
          <div className="approval-context">
            {ctx && !hideContext && (
              <>
                <span className="row" style={{ gap: 4 }}>
                  <Building className="icon-sm" aria-hidden="true" />
                  <Link to={`/clients/${action.org_id}`}>{ctx.org_name || "Unknown client"}</Link>
                </span>
                {ctx.ticket ? (
                  <span className="row" style={{ gap: 4, minWidth: 0 }}>
                    <TicketIcon className="icon-sm" aria-hidden="true" />
                    <Link to={`/tickets/${ctx.ticket.id}`} className="truncate">
                      #{ctx.ticket.number} {ctx.ticket.title}
                    </Link>
                  </span>
                ) : (
                  <span className="row" style={{ gap: 4, minWidth: 0 }}>
                    <Zap className="icon-sm" aria-hidden="true" />
                    <Link to={`/runs/${action.run_id}`} className="truncate">
                      {ctx.run_title}
                    </Link>
                  </span>
                )}
              </>
            )}
            <span>
              Requested <RelativeTime iso={action.created_at} />
            </span>
          </div>
        </div>
      </div>

      <div className="approval-body">
        <Facts facts={action.facts} />
        <Message text={action.message} />
        {action.policy_reason?.trim() && <PolicyReason reason={action.policy_reason} />}
        {approvers.length > 0 && <ApproversLine approvers={approvers} user={user} />}
        <Rationale text={action.rationale} />
        <div className="row row-wrap" style={{ gap: 12 }}>
          {!action.message && (
            <span className="row muted" style={{ gap: 5, fontSize: "var(--text-sm)" }}>
              <Wrench className="icon-sm" aria-hidden="true" /> Tool <code>{action.tool}</code>
            </span>
          )}
          {ctx && !hideContext && ctx.ticket && (
            <Link to={`/runs/${action.run_id}`} style={{ fontSize: "var(--text-sm)" }}>
              View run
            </Link>
          )}
        </div>
        <JsonDisclosure label="Input" value={action.input} />
      </div>

      {controls}
    </article>
  );
}

/** What would be sent, in full and as plain text: this is what's being approved. */
export function Message({ text }: { text?: string | null }) {
  if (!text) return null;
  return (
    <figure className="approval-message">
      <figcaption>Message to send</figcaption>
      <blockquote className="pre-wrap">{text}</blockquote>
    </figure>
  );
}

export function Rationale({ text }: { text: string }) {
  if (!text.trim()) return null;
  return (
    <div className="rationale">
      <div className="rationale-label">
        <Sparkles className="icon-sm" aria-hidden="true" /> Haley's explanation <span className="muted">· her words, not checked</span>
      </div>
      <Markdown source={text} />
    </div>
  );
}

/** What the record says: shown above Haley's explanation, which can be wrong about it. */
export function Facts({ facts = [] }: { facts?: ApprovalFact[] }) {
  if (!facts.length) return null;
  return (
    <ul className="approval-facts" aria-label="On record">
      {facts.map((f) => (
        <li key={f.text} className={f.level}>
          {f.level === "warn" ? <TriangleAlert className="icon-sm" aria-label="Check" /> : <Info className="icon-sm" aria-hidden="true" />}
          <span>{f.text}</span>
        </li>
      ))}
    </ul>
  );
}

/** Who a client rule lets decide this approval. */
export function ApproversLine({ approvers, user }: { approvers: string[]; user: string }) {
  const isMe = approvers.some((a) => a.toLowerCase() === user.trim().toLowerCase());
  return (
    <div className="approvers-line">
      <UserCheck className="icon-sm" aria-hidden="true" />
      <span>
        <strong>Needs approval from:</strong> {approvers.join(", ")}
        {user && !isMe && <span className="muted"> · you're signed in as {user}</span>}
      </span>
    </div>
  );
}

/** Why the client's policy held this call for a technician (server/src/agent/policy.ts). */
export function PolicyReason({ reason, compact, label = "Why this needs approval" }: { reason: string; compact?: boolean; label?: string }) {
  return (
    <div className={`policy-reason ${compact ? "compact" : ""}`}>
      <ShieldQuestion className="icon-sm" aria-hidden="true" />
      <span>
        <strong>{label}:</strong> {reason}
      </span>
    </div>
  );
}
