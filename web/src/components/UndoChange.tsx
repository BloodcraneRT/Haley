import { Undo2 } from "lucide-react";
import { useState } from "react";
import { api, ApiError, errorMessage, type Action } from "../api";
import { useApp } from "../lib/app-context";
import { Allow } from "./Access";
import { ConfirmModal } from "./Modal";
import { RelativeTime } from "./RelativeTime";

/** Puts a simple change back, or says who did. Shows nothing for changes that can't be undone. */
export function UndoChange({ action, onDone }: { action: Action; onDone: () => void }) {
  const { toast } = useApp();
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  /** Who at the client has to agree first, in the server's words. */
  const [needed, setNeeded] = useState<string | null>(null);
  const { undo } = action;
  if (!undo) return null;
  if (undo.undone_at) return <span className="muted" style={{ fontSize: "var(--text-sm)" }}>Undone by {undo.undone_by} <RelativeTime iso={undo.undone_at} /></span>;
  if (!undo.available) return null;

  /** False when the server refused, which the person has been told. */
  const ask = async (options: Parameters<typeof api.undoAction>[1]): Promise<boolean> => {
    setBusy(true);
    try {
      await api.undoAction(action.id, options);
      return true;
    } catch (err) {
      if (err instanceof ApiError && err.status === 428) setNeeded(err.message);
      else toast(errorMessage(err), "error");
      return err instanceof ApiError && err.status === 428 && Boolean(options?.check);
    } finally {
      setBusy(false);
    }
  };

  // Client rules and who's asking are checked first, so nobody confirms something they can't do.
  const open = async () => {
    setNeeded(null);
    if (await ask({ check: true })) setAsking(true);
  };
  const run = async () => {
    const done = await ask({ agreed: needed !== null });
    if (done) toast("Undone. The requester hasn't been told, and the ticket's status is the same.");
    setAsking(false);
    onDone();
  };

  return (
    <Allow role="technician">
      {/* Not `disabled` while it checks: that would lose the focus the dialog gives back. */}
      <button className="btn btn-sm" aria-disabled={busy} onClick={() => !busy && void open()} aria-label={`Undo: ${action.description}`}>
        <Undo2 className="icon-sm" aria-hidden="true" /> Undo
      </button>
      <ConfirmModal open={asking} title="Undo this change?" confirmLabel={needed ? "They agreed, undo" : "Undo"} busy={busy} onConfirm={() => void run()} onClose={() => setAsking(false)}>
        {undo.text}
        {undo.limit && ` ${undo.limit}`}
        {needed && <p><strong>{needed}</strong></p>}
      </ConfirmModal>
    </Allow>
  );
}
