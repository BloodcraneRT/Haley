import { Check, HandHelping, KeyRound, MessageCircleWarning } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import { api, errorMessage, type HandoverItem, type TicketHandover } from "../api";
import { useApp } from "../lib/app-context";
import { Allow } from "./Access";
import { Spinner } from "./Feedback";
import { ConfirmModal } from "./Modal";
import { RelativeTime } from "./RelativeTime";
import { RevealSecretButton } from "./RevealSecret";

export const hasHandover = (h: TicketHandover | undefined): h is TicketHandover => Boolean(h && (h.replySince || h.credentials.length));

/** What Haley couldn't deliver on this ticket: it stays here until a technician has passed it on. */
export function HandoverBox({ handover, requester, onChanged }: { handover: TicketHandover; requester: string; onChanged: () => void }) {
  const { toast, refreshStats } = useApp();
  const [busy, setBusy] = useState<string | null>(null);
  const [asking, setAsking] = useState<{ key: string; label: string; question: string; work: () => Promise<unknown> } | null>(null);

  const mark = async (key: string, work: () => Promise<unknown>) => {
    setBusy(key);
    try {
      await work();
      refreshStats();
    } catch (err) {
      toast(errorMessage(err), "error");
    } finally {
      setBusy(null);
      setAsking(null);
      onChanged();
    }
  };
  const button = (key: string, label: string, question: string, work: () => Promise<unknown>) => (
    <Allow role="technician">
      <button className="btn btn-sm" onClick={() => setAsking({ key, label, question, work })} disabled={busy !== null}>
        {busy === key ? <Spinner /> : <Check className="icon-sm" aria-hidden="true" />} {label}
      </button>
    </Allow>
  );

  return (
    <section className="card handover" aria-labelledby="handover-title">
      <div className="card-header">
        <HandHelping className="icon-sm" aria-hidden="true" />
        <h2 id="handover-title">Your part</h2>
        <span className="muted" style={{ fontSize: "var(--text-sm)" }}>Haley couldn't deliver this herself</span>
      </div>
      <ul className="list">
        {handover.replySince && (
          <li className="list-row handover-row">
            <MessageCircleWarning className="icon-sm" aria-hidden="true" />
            <span className="handover-text">
              <strong>Tell {requester || "the requester"}.</strong> The last reply below reached nobody (<RelativeTime iso={handover.replySince} />).
            </span>
            {button("reply", "I've told them", `${requester || "The requester"} has the answer, and this reminder goes away.`, () => api.markTold(handover.ticketId))}
          </li>
        )}
        {handover.credentials.map((c) => (
          <li key={c.actionId} className="list-row handover-row">
            <KeyRound className="icon-sm" aria-hidden="true" />
            <span className="handover-text">
              <strong>Hand over the credentials:</strong> {c.description}
            </span>
            <RevealSecretButton actionId={c.actionId} />
            {button(c.actionId, "I've handed it over", "Its owner has the credentials, and this reminder goes away.", () => api.markHandedOver(c.actionId))}
          </li>
        ))}
      </ul>
      <ConfirmModal open={asking !== null} title={`${asking?.label ?? ""}?`} confirmLabel="Yes, it's done" safe busy={busy !== null} onConfirm={() => asking && void mark(asking.key, asking.work)} onClose={() => setAsking(null)}>
        {asking?.question} This can't be undone.
      </ConfirmModal>
    </section>
  );
}

/** The same for every ticket, on the dashboard. */
export function HandoverList({ items }: { items: HandoverItem[] }) {
  return (
    <section className="card handover" aria-labelledby="handovers-title">
      <div className="card-header">
        <HandHelping className="icon-sm" aria-hidden="true" />
        <h2 id="handovers-title">Your part</h2>
        <span className="count">{items.length}</span>
        <span className="muted" style={{ fontSize: "var(--text-sm)" }}>Haley couldn't deliver these herself</span>
      </div>
      <ul className="list">
        {items.slice(0, 8).map((h) => {
          const n = h.credentials.length;
          const parts = [n ? `${n === 1 ? "credentials" : `${n} sets of credentials`} to hand over` : "", h.replySince ? "a reply that reached nobody" : ""].filter(Boolean);
          const where = h.ticket ?? h.run!;
          return (
            <li key={where.id}>
              <Link to={h.ticket ? `/tickets/${h.ticket.id}` : `/runs/${h.run!.id}`} className="list-row">
                <span style={{ flex: 1, minWidth: 0 }}>
                  <span className="title truncate" style={{ display: "block" }}>
                    {h.ticket && <span className="ticket-number">#{h.ticket.number}</span>} {where.title}
                  </span>
                  <span className="meta">
                    {where.org_name} · {parts.join(" and ")}
                  </span>
                </span>
              </Link>
            </li>
          );
        })}
      </ul>
      {items.length > 8 && <p className="muted card-body" style={{ fontSize: "var(--text-sm)" }}>And {items.length - 8} more.</p>}
    </section>
  );
}
