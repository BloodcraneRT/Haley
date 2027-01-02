import { Check, ListChecks, X } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import { api, ApiError, errorMessage, type Action, type Approval } from "../api";
import { useApp } from "../lib/app-context";
import { can } from "./Access";
import { ApprovalCard, ApproversLine, Facts, Message, PolicyReason, Rationale } from "./ApprovalCard";
import { Disclosure, JsonDisclosure } from "./Disclosure";
import { Spinner } from "./Feedback";
import { RiskPill } from "./Pill";

/** Waiting changes by the run that asked for them, in the order they came. */
export function byRun<T extends Action>(actions: T[]): T[][] {
  const groups = new Map<string, T[]>();
  for (const a of actions) groups.set(a.run_id, [...(groups.get(a.run_id) ?? []), a]);
  return [...groups.values()];
}

/**
 * Changes Haley asked for together, decided with one click. What the record says about all of them is shown once;
 * what differs stays beside its change. Each is still decided and audited on its own.
 */
export function ApprovalGroup({ actions: waiting, hideContext, onDecided }: { actions: Array<Action | Approval>; hideContext?: boolean; onDecided: (ids: string[]) => void }) {
  const { toast, refreshStats, user, role } = useApp();
  const [apart, setApart] = useState(false);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState<"approve" | "reject" | null>(null);
  const [problems, setProblems] = useState<Record<string, string>>({});
  // The page refreshes while they're being decided. The card keeps what was clicked until that's finished.
  const [deciding, setDeciding] = useState<typeof waiting | null>(null);
  const actions = deciding ?? waiting;

  if (actions.length === 1 || apart) {
    return (
      <>
        {actions.map((a) => (
          <ApprovalCard key={a.id} action={a} hideContext={hideContext} problem={problems[a.id]} onDecided={() => onDecided([a.id])} />
        ))}
      </>
    );
  }

  const [first] = actions;
  const shared = (first.facts ?? []).filter((f) => actions.every((a) => a.facts?.some((x) => x.text === f.text)));
  const sameReason = actions.every((a) => a.policy_reason === first.policy_reason);
  const sameWords = actions.every((a) => a.rationale === first.rationale);
  const ctx = "org_name" in first ? first : null;
  const n = actions.length;
  // A client rule may leave some to other people. Those stay on the list when the rest are approved.
  const allowed = actions.filter((a) => !a.approvers?.length || a.approvers.some((name) => name.toLowerCase() === user.trim().toLowerCase()));
  const mine = allowed.length ? allowed : actions;

  const decideAll = async (decision: "approve" | "reject") => {
    setBusy(decision);
    setDeciding(actions);
    setProblems({});
    const decided: string[] = [];
    const refused: Record<string, string> = {};
    // One at a time, in her order. One that's refused doesn't stop the others, and stays on the list.
    for (const a of mine) {
      try {
        await (decision === "approve" ? api.approve(a.id, note.trim()) : api.reject(a.id, note.trim()));
        decided.push(a.id);
      } catch (err) {
        // Someone else decided it first, so it's no longer waiting.
        if (err instanceof ApiError && err.status === 409) decided.push(a.id);
        refused[a.id] = errorMessage(err);
      }
    }
    setProblems(refused);
    const left = actions.filter((a) => a.id in refused);
    if (left.length) {
      toast(`${mine.length - left.length} of ${mine.length} ${decision === "approve" ? "approved" : "rejected"}. ${left.map((a) => `${a.description}: ${refused[a.id]}`).join(" ")}`, "error");
    } else {
      toast(decision === "approve" ? `Approved ${mine.length} change${mine.length === 1 ? "" : "s"}.${mine.length < n ? "" : " Haley will continue."}` : `Rejected ${mine.length} change${mine.length === 1 ? "" : "s"}.`);
    }
    refreshStats();
    onDecided(decided);
    setBusy(null);
    setDeciding(null);
  };

  return (
    <article className={`approval ${actions.some((a) => a.risk === "destructive") ? "risk-destructive" : ""}`} aria-label={`Approval: ${n} related changes`}>
      <div className="approval-head">
        <div style={{ minWidth: 0, flex: 1 }}>
          <h3 className="approval-title">{n} related changes</h3>
          {ctx && !hideContext && (
            <div className="approval-context">
              <Link to={`/clients/${first.org_id}`}>{ctx.org_name || "Unknown client"}</Link>
              {ctx.ticket ? (
                <Link to={`/tickets/${ctx.ticket.id}`} className="truncate">
                  #{ctx.ticket.number} {ctx.ticket.title}
                </Link>
              ) : (
                <Link to={`/runs/${first.run_id}`} className="truncate">{ctx.run_title}</Link>
              )}
            </div>
          )}
        </div>
      </div>
      <div className="approval-body">
        <Facts facts={shared} />
        {sameReason && first.policy_reason?.trim() && <PolicyReason reason={first.policy_reason} />}
        {sameWords && <Rationale text={first.rationale} />}
        <ol className="approval-group">
          {actions.map((a) => (
            <li key={a.id}>
              <div className="row row-wrap" style={{ gap: 8 }}>
                <RiskPill risk={a.risk} message={Boolean(a.message)} />
                <strong>{a.description}</strong>
              </div>
              <Facts facts={(a.facts ?? []).filter((f) => !shared.includes(f) && !shared.some((s) => s.text === f.text))} />
              <Message text={a.message} />
              {!sameReason && a.policy_reason?.trim() && <PolicyReason reason={a.policy_reason} compact />}
              {a.approvers?.length > 0 && <ApproversLine approvers={a.approvers} user={user} />}
              {problems[a.id] && <p className="error-text approval-denied" role="alert">{problems[a.id]}</p>}
              {!sameWords && a.rationale.trim() && (
                <Disclosure summary="Haley's explanation">
                  <Rationale text={a.rationale} />
                </Disclosure>
              )}
              <JsonDisclosure label="Input" value={a.input} />
            </li>
          ))}
        </ol>
      </div>
      {!can(role, "technician") ? (
        <p className="muted" style={{ margin: 0 }}>A technician decides this.</p>
      ) : (
        <>
          <div className="approval-actions">
            <button className="btn btn-approve" onClick={() => void decideAll("approve")} disabled={busy !== null}>
              {busy === "approve" ? <Spinner /> : <Check className="icon-sm" aria-hidden="true" />} {mine.length < n ? `Approve ${mine.length} of ${n}` : `Approve all ${n}`}
            </button>
            <button className="btn" onClick={() => void decideAll("reject")} disabled={busy !== null}>
              {busy === "reject" ? <Spinner /> : <X className="icon-sm" aria-hidden="true" />} {mine.length < n ? `Reject ${mine.length} of ${n}` : "Reject all"}
            </button>
            <button className="btn" onClick={() => setApart(true)} disabled={busy !== null} title="Approve, reject or ask for changes one at a time">
              <ListChecks className="icon-sm" aria-hidden="true" /> Decide one by one
            </button>
            <input className="input" aria-label="Note for all of them" placeholder="Note for the audit log and Haley" value={note} onChange={(e) => setNote(e.target.value)} />
          </div>
        </>
      )}
    </article>
  );
}
