import { ClipboardCheck } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import { api, errorMessage, type ReviewReason, type TicketReview } from "../api";
import { usePoll } from "../hooks/usePoll";
import { useApp } from "../lib/app-context";
import { Allow } from "./Access";
import { ErrorBanner } from "./Feedback";
import { Modal } from "./Modal";
import { RelativeTime } from "./RelativeTime";

const REASONS: Record<ReviewReason, string> = {
  wrong_fix: "The fix was wrong",
  not_fixed: "It isn't fixed",
  bad_reply: "The reply was wrong or unclear",
  not_allowed: "Haley shouldn't have done it",
  other: "Something else",
};
const MIN_NOTE = 10;

/** A sample of the tickets Haley resolved alone, for a technician to check afterwards. Shows nothing when there are none. */
export function Reviews({ ticketId, version, onChanged }: { ticketId?: string; version?: string; onChanged?: () => void }) {
  const { toast } = useApp();
  const reviews = usePoll(() => api.reviews(), [ticketId, version], 60_000);
  const [wrong, setWrong] = useState<TicketReview | null>(null);
  const [reason, setReason] = useState<ReviewReason>("wrong_fix");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);

  const shown = (reviews.data ?? []).filter((r) => !ticketId || r.ticket_id === ticketId);
  // On a ticket this is an extra, so a failed load shouldn't get in the way there.
  if (reviews.error && !reviews.data) return ticketId ? null : <ErrorBanner error={reviews.error} onRetry={reviews.reload} />;
  if (!shown.length) return null;

  const decide = async (review: TicketReview, input: Parameters<typeof api.decideReview>[1]) => {
    setBusy(true);
    try {
      await api.decideReview(review.id, input);
      toast(input.verdict === "right" ? `#${review.ticket.number} looks right.` : `Noted on #${review.ticket.number}. Reopen the ticket if it still needs work.`);
      setWrong(null);
    } catch (err) {
      toast(errorMessage(err), "error");
    } finally {
      setBusy(false);
      void reviews.reload();
      onChanged?.();
    }
  };

  return (
    <section className="card" aria-label="Check Haley's work">
      <div className="card-header">
        <ClipboardCheck className="icon-sm" aria-hidden="true" />
        <h2>Check Haley's work</h2>
        {!ticketId && <span className="count">{shown.length}</span>}
      </div>
      <ul className="list">
        {shown.map((r) => (
          <li key={r.id} className="list-row handover-row">
            <span className="handover-text">
              {ticketId ? "Haley resolved this ticket alone, and it was picked for a check." : <Link to={`/tickets/${r.ticket.id}`}>#{r.ticket.number} {r.ticket.title}</Link>}
              <span className="meta" style={{ display: "block" }}>
                {!ticketId && `${r.org_name} · `}Resolved <RelativeTime iso={r.resolved_at} />
              </span>
            </span>
            <Allow role="technician">
              <span className="row" style={{ gap: 6 }}>
                <button className="btn btn-sm" disabled={busy} onClick={() => void decide(r, { verdict: "right" })}>Looks right</button>
                <button
                  className="btn btn-sm btn-ghost"
                  disabled={busy}
                  onClick={() => {
                    setReason("wrong_fix");
                    setNote("");
                    setWrong(r);
                  }}
                >
                  Not right
                </button>
              </span>
            </Allow>
          </li>
        ))}
      </ul>
      <Modal
        open={wrong !== null}
        onClose={() => setWrong(null)}
        title={`What was wrong with #${wrong?.ticket.number ?? ""}?`}
        size="narrow"
        footer={
          <>
            <button className="btn" onClick={() => setWrong(null)}>Cancel</button>
            <button className="btn btn-primary" disabled={busy || note.trim().length < MIN_NOTE} onClick={() => wrong && void decide(wrong, { verdict: "not_right", reason, note: note.trim() })}>Save</button>
          </>
        }
      >
        <div className="stack">
          <label className="field">
            <span>What went wrong</span>
            <select className="select" value={reason} onChange={(e) => setReason(e.target.value as ReviewReason)}>
              {Object.entries(REASONS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
          <label className="field">
            <span>What should have happened</span>
            <textarea className="textarea" rows={3} maxLength={1000} value={note} onChange={(e) => setNote(e.target.value)} />
            <span className="help">Saved on the ticket. Haley may suggest a client note or a rule from it.</span>
          </label>
        </div>
      </Modal>
    </section>
  );
}
