import { KeyRound, Plus } from "lucide-react";
import { useState, type FormEvent } from "react";
import { api, errorMessage, type IntakeKey } from "../api";
import { usePoll } from "../hooks/usePoll";
import { useApp } from "../lib/app-context";
import { CopyButton } from "./CopyButton";
import { EmptyState, ErrorBanner, Loading } from "./Feedback";
import { ConfirmModal, Modal } from "./Modal";
import { OrgSelect } from "./OrgSelect";
import { Pill } from "./Pill";
import { RelativeTime } from "./RelativeTime";
import { Switch } from "./Switch";

/** Keys for integrations that open tickets through POST /api/intake. */
export function IntakeKeysCard() {
  const { toast } = useApp();
  const data = usePoll(() => api.intakeKeys(), []);
  const orgs = usePoll(() => api.orgs(), []);
  const [adding, setAdding] = useState(false);
  const [created, setCreated] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<IntakeKey | null>(null);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState({ name: "", orgId: "", mayVouch: false });

  const act = async (work: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await work();
      return true;
    } catch (err) {
      toast(errorMessage(err), "error");
      return false;
    } finally {
      setBusy(false);
      void data.reload();
    }
  };
  const create = async (e: FormEvent) => {
    e.preventDefault();
    if (!draft.name.trim() || busy) return;
    await act(async () => {
      const made = await api.createIntakeKey({ name: draft.name.trim(), orgId: draft.orgId || null, mayVouch: draft.mayVouch });
      setAdding(false);
      setCreated(made.key);
      setDraft({ name: "", orgId: "", mayVouch: false });
    });
  };

  const d = data.data;
  const active = d?.keys.filter((k) => !k.revoked_at) ?? [];
  const clientName = (id: string) => orgs.data?.find((o) => o.id === id)?.name ?? "One client";
  return (
    <section className="card" aria-labelledby="intake-keys">
      <div className="card-header">
        <h2 id="intake-keys">Integration keys</h2>
        <span className="count">{active.length}</span>
        <span className="spacer" />
        <button className="btn btn-sm" onClick={() => setAdding(true)}>
          <Plus className="icon-sm" aria-hidden="true" /> New key
        </button>
      </div>
      {data.error && !d && <ErrorBanner error={data.error} onRetry={data.reload} />}
      {!d ? (
        !data.error && <Loading />
      ) : (
        <>
          {active.length === 0 ? (
            <EmptyState icon={<KeyRound className="icon" />} title="No keys yet" compact>
              Give each integration its own key. A key can open tickets and nothing else.
            </EmptyState>
          ) : (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th scope="col">Name</th>
                    <th scope="col">Client</th>
                    <th scope="col">Last used</th>
                    <th scope="col">
                      <span className="sr-only">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {active.map((k) => (
                    <tr key={k.id}>
                      <td className="cell-title">
                        {k.name} {k.may_vouch && <Pill tone="amber">Can verify requesters</Pill>}
                      </td>
                      <td>{k.org_id ? clientName(k.org_id) : "Any"}</td>
                      <td>{k.last_used_at ? <RelativeTime iso={k.last_used_at} /> : <span className="muted">Never</span>}</td>
                      <td className="col-actions">
                        <button className="btn btn-sm btn-ghost" onClick={() => setRevoking(k)} aria-label={`Revoke ${k.name}`}>
                          Revoke
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <div className="card-footer">
            <Switch
              id="intake-shared"
              checked={d.sharedToken}
              disabled={busy}
              label="Shared token opens tickets"
              onChange={(on) => void act(() => api.updateIntakeSettings({ sharedToken: on }))}
            />
            <label htmlFor="intake-shared">
              Let the shared <code>HALEY_API_TOKEN</code> open tickets too
              {d.sharedTokenLastUsedAt ? (
                <>
                  {" "}
                  (last used <RelativeTime iso={d.sharedTokenLastUsedAt} />)
                </>
              ) : (
                " (not used yet)"
              )}
            </label>
          </div>
        </>
      )}

      <Modal
        open={adding}
        onClose={() => { if (!busy) setAdding(false); }}
        title="New integration key"
        footer={
          <>
            <span className="spacer" />
            <button className="btn" onClick={() => setAdding(false)} disabled={busy}>
              Cancel
            </button>
            <button className="btn btn-primary" type="submit" form="intake-form" disabled={!draft.name.trim() || busy}>
              {busy ? "Creating…" : "Create key"}
            </button>
          </>
        }
      >
        <form id="intake-form" className="stack" onSubmit={create}>
          <div className="field">
            <label htmlFor="ik-name">Name</label>
            <input id="ik-name" className="input" value={draft.name} maxLength={80} onChange={(e) => setDraft({ ...draft, name: e.target.value })} placeholder="e.g. Monitoring alerts" />
          </div>
          <div className="field">
            <label htmlFor="ik-org">Client</label>
            <OrgSelect id="ik-org" orgs={orgs.data ?? []} value={draft.orgId} onChange={(orgId) => setDraft({ ...draft, orgId })} allLabel="Any client" />
          </div>
          <div className="row" style={{ gap: 10 }}>
            <Switch id="ik-vouch" checked={draft.mayVouch} onChange={(mayVouch) => setDraft({ ...draft, mayVouch })} label="Can verify requesters" />
            <label htmlFor="ik-vouch">This integration checks who the requester is. Haley will trust them as much as a verified email.</label>
          </div>
        </form>
      </Modal>
      <Modal
        open={created !== null}
        onClose={() => setCreated(null)}
        title="Copy the key now"
        footer={
          <>
            <span className="spacer" />
            <button className="btn btn-primary" onClick={() => setCreated(null)}>
              Done
            </button>
          </>
        }
      >
        <div className="stack">
          <p style={{ margin: 0 }}>
            Haley won't show it again. Send it as <code>Authorization: Bearer …</code> to <code>POST /api/intake</code>.
          </p>
          <code style={{ overflowWrap: "anywhere" }}>{created}</code>
          <div>
            <CopyButton value={created ?? ""} label="Copy key" />
          </div>
        </div>
      </Modal>
      <ConfirmModal
        open={revoking !== null}
        title={`Revoke ${revoking?.name ?? ""}?`}
        confirmLabel="Revoke"
        busy={busy}
        onClose={() => { if (!busy) setRevoking(null); }}
        onConfirm={async () => {
          if (revoking && (await act(() => api.revokeIntakeKey(revoking.id)))) setRevoking(null);
        }}
      >
        The integration using it can't open tickets any more. This can't be undone.
      </ConfirmModal>
    </section>
  );
}
