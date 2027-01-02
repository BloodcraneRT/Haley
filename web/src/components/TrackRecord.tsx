import { useState } from "react";
import { api, errorMessage, type TrackRecord } from "../api";
import { usePoll } from "../hooks/usePoll";
import { useApp } from "../lib/app-context";
import { humanizeTool } from "../lib/format";
import { Allow } from "./Access";
import { ErrorBanner } from "./Feedback";

/** Only what happened, so a clean record reads as one. */
const counts = (t: TrackRecord["tools"][number]) =>
  ([[t.approved, "approved"], [t.turnedDown, "turned down"], [t.automatic, "ran without asking"], [t.failed, "failed"], [t.didNotHold, "didn't hold"], [t.undone, "undone"]] as const)
    .filter(([n]) => n > 0)
    .map(([n, what]) => `${n} ${what}`)
    .join(" · ");

/** What technicians decided about each kind of change for a client, and how it went. */
export function TrackRecordCard({ orgId, version, onSuggested }: { orgId: string; version: string; onSuggested: () => void }) {
  const { toast } = useApp();
  const record = usePoll(() => api.trackRecord(orgId), [orgId, version]);
  const [busy, setBusy] = useState<string | null>(null);
  const r = record.data;
  if (record.error && !r) return <ErrorBanner error={record.error} onRetry={record.reload} />;
  if (!r || (!r.tools.length && !r.reviews.checked)) return null;

  const suggest = async (tool: string) => {
    setBusy(tool);
    try {
      await api.suggestFromRecord(orgId, tool);
      toast("Added to the suggested rules. Nothing changes until an admin adds it.");
    } catch (err) {
      toast(errorMessage(err), "error");
    } finally {
      setBusy(null);
      void record.reload();
      onSuggested();
    }
  };

  return (
    <section className="card" aria-label="Track record" style={{ marginTop: 12 }}>
      <div className="card-header">
        <h3>Track record, last {r.days} days</h3>
      </div>
      {r.reviews.checked > 0 && (
        <div className="card-body">
          {r.reviews.right} of {r.reviews.checked} sampled ticket{r.reviews.checked === 1 ? "" : "s"} looked right to a technician.
        </div>
      )}
      {r.tools.length > 0 && (
        <ul className="list">
          {r.tools.map((t) => (
            <li key={t.tool} className="list-row handover-row">
              <span className="handover-text">
                {humanizeTool(t.tool)}
                <span className="meta" style={{ display: "block" }}>{counts(t)}</span>
              </span>
              {t.suggest && (
                <Allow role="technician">
                  <button className="btn btn-sm" disabled={busy !== null} onClick={() => void suggest(t.tool)}>Suggest letting it run</button>
                </Allow>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
