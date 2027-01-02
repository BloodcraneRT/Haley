import { Undo2 } from "lucide-react";
import { useState } from "react";
import { api, errorMessage, type Action } from "../api";
import { useApp } from "../lib/app-context";
import { absoluteTime } from "../lib/format";
import { Allow } from "./Access";
import { ConfirmModal } from "./Modal";

/** Puts a simple change back, or says who did. Shows nothing for changes that can't be undone. */
export function UndoChange({ action, onDone }: { action: Action; onDone: () => void }) {
  const { toast } = useApp();
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const { undo } = action;
  if (!undo) return null;
  if (undo.undone_at) return <span className="muted" style={{ fontSize: "var(--text-sm)" }}>Undone by {undo.undone_by}, {absoluteTime(undo.undone_at)}</span>;
  if (!undo.available) return null;

  const run = async () => {
    setBusy(true);
    try {
      await api.undoAction(action.id);
      toast("Undone. The requester hasn't been told.");
    } catch (err) {
      toast(errorMessage(err), "error");
    } finally {
      setBusy(false);
      setAsking(false);
      onDone();
    }
  };

  return (
    <Allow role="technician">
      <button className="btn btn-sm" onClick={() => setAsking(true)} aria-label={`Undo: ${action.description}`}>
        <Undo2 className="icon-sm" aria-hidden="true" /> Undo
      </button>
      <ConfirmModal open={asking} title="Undo this change?" confirmLabel="Undo" busy={busy} onConfirm={() => void run()} onClose={() => setAsking(false)}>
        {undo.text}
        {undo.limit && ` ${undo.limit}`}
      </ConfirmModal>
    </Allow>
  );
}
