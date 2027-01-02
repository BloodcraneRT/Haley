import { useState } from "react";
import { api, errorMessage } from "../api";
import { usePoll } from "../hooks/usePoll";
import { useApp } from "../lib/app-context";
import { humanizeTool } from "../lib/format";
import { Allow } from "./Access";
import { ErrorBanner } from "./Feedback";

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
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Change</th>
                <th scope="col">Approved</th>
                <th scope="col">Turned down</th>
                <th scope="col">Ran without asking</th>
                <th scope="col">Failed</th>
                <th scope="col">Didn't hold</th>
                <th scope="col"><span className="sr-only">Rule</span></th>
              </tr>
            </thead>
            <tbody>
              {r.tools.map((t) => (
                <tr key={t.tool}>
                  <td>{humanizeTool(t.tool)}</td>
                  <td>{t.approved}</td>
                  <td>{t.turnedDown}</td>
                  <td>{t.automatic}</td>
                  <td>{t.failed}</td>
                  <td>{t.didNotHold}</td>
                  <td>
                    {t.suggest && (
                      <Allow role="technician">
                        <button className="btn btn-sm" disabled={busy !== null} onClick={() => void suggest(t.tool)}>Suggest letting it run</button>
                      </Allow>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
