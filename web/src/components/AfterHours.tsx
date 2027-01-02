import { ArrowUp, Moon, X } from "lucide-react";
import { useMemo, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { api, errorMessage, TICKET_PRIORITIES, type AfterHoursPlan, type OrgDetail, type TicketDetail, type TicketPriority } from "../api";
import { useDraft } from "../hooks/useDraft";
import { usePoll } from "../hooks/usePoll";
import { useApp } from "../lib/app-context";
import { PRIORITY_META } from "../lib/format";
import { Allow, can } from "./Access";
import { Spinner } from "./Feedback";
import { Switch } from "./Switch";
import { defaultHours, hoursProblem, WeeklyHours } from "./WorkingHoursEditor";

function newPlan(): AfterHoursPlan {
  const { tz, days } = defaultHours();
  return { enabled: false, hours: { tz, days }, holidays: [], onCall: [], wakePriorities: ["urgent"], wakeVip: false, waitMinutes: 15, phone: "", wakingText: "", waitingText: "" };
}

/** Who Haley wakes for this client outside support hours, for what, and what the requester is told. */
export function AfterHours({ org, onSaved }: { org: OrgDetail; onSaved: () => void }) {
  const { toast, role } = useApp();
  const admin = can(role, "admin");
  const saved = useMemo(() => ({ plan: org.settings.afterHours ?? newPlan() }), [org.settings.afterHours]);
  const { draft, setDraft, dirty, reset } = useDraft(saved);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [holiday, setHoliday] = useState("");
  const directory = usePoll(() => api.technicians(), []);
  const plan = draft.plan;
  const set = (patch: Partial<AfterHoursPlan>) => {
    setDraft((d) => ({ plan: { ...d.plan, ...patch } }));
    setError(null);
  };
  const people = (directory.data?.technicians ?? []).filter((t) => t.active && t.role !== "viewer");
  const nameOf = (id: string) => directory.data?.technicians.find((t) => t.id === id)?.name ?? "Unknown";
  const unreachable = (id: string) => {
    const t = directory.data?.technicians.find((x) => x.id === id);
    return Boolean(t && !t.email && !t.pager_email && !t.slack_user_id && !t.teams_aad_id);
  };
  const awake = (p: TicketPriority) => plan.wakePriorities.includes(p);

  const save = async (e: FormEvent) => {
    e.preventDefault();
    const problem = hoursProblem(plan.hours) ?? (plan.enabled && !plan.onCall.length ? "Choose at least one person on call." : null);
    if (problem) return setError(problem);
    setBusy(true);
    try {
      await api.updateOrg(org.id, { settings: { afterHours: plan } });
      toast("After-hours plan saved.");
      onSaved();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="card" onSubmit={save} aria-labelledby="after-hours-title">
      <div className="card-header">
        <Moon className="icon-sm" aria-hidden="true" />
        <h2 id="after-hours-title">After hours</h2>
      </div>
      <fieldset className="card-body stack" disabled={!admin} style={{ border: 0, margin: 0, minWidth: 0 }}>
        <label className="row" style={{ gap: 8 }}>
          <Switch checked={plan.enabled} onChange={(enabled) => set({ enabled })} label="Wake someone outside support hours" disabled={!admin} />
          <span>{plan.enabled ? "Haley wakes the person on call" : "Off: tickets wait in the team's channel until someone looks"}</span>
        </label>
        {plan.enabled && (
          <>
            <fieldset className="hours-editor">
              <legend className="field-label">Support hours</legend>
              <WeeklyHours id="support" value={plan.hours} onChange={(hours) => set({ hours })} />
            </fieldset>
            <div className="field">
              <label htmlFor="ah-holiday">Closed on</label>
              <span className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                <input id="ah-holiday" className="input hours-time" style={{ width: "auto" }} type="date" value={holiday} onChange={(e) => setHoliday(e.target.value)} />
                <button type="button" className="btn btn-sm" disabled={!holiday || plan.holidays.includes(holiday)} onClick={() => { set({ holidays: [...plan.holidays, holiday].sort() }); setHoliday(""); }}>Add date</button>
                {plan.holidays.map((d) => (
                  <button type="button" key={d} className="btn btn-sm btn-ghost" aria-label={`Remove ${d}`} onClick={() => set({ holidays: plan.holidays.filter((h) => h !== d) })}>{d} <X className="icon-sm" aria-hidden="true" /></button>
                ))}
              </span>
            </div>
            <div className="field">
              <label htmlFor="ah-add">On call, first asked first</label>
              <ol className="stack-sm" style={{ margin: 0, paddingLeft: 20 }}>
                {plan.onCall.map((id, i) => (
                  <li key={id}>
                    <span className="row" style={{ gap: 6 }}>
                      {nameOf(id)}
                      {i > 0 && <button type="button" className="btn btn-sm btn-ghost btn-icon" aria-label={`Ask ${nameOf(id)} earlier`} onClick={() => set({ onCall: plan.onCall.map((x, j) => (j === i - 1 ? id : j === i ? plan.onCall[i - 1] : x)) })}><ArrowUp className="icon-sm" /></button>}
                      <button type="button" className="btn btn-sm btn-ghost btn-icon" aria-label={`Remove ${nameOf(id)}`} onClick={() => set({ onCall: plan.onCall.filter((x) => x !== id) })}><X className="icon-sm" /></button>
                    </span>
                    {unreachable(id) && <p className="error-text">Haley can't reach them: they have no email, pager address or chat account.</p>}
                  </li>
                ))}
              </ol>
              <select id="ah-add" className="select" value="" onChange={(e) => e.target.value && set({ onCall: [...plan.onCall, e.target.value] })}>
                <option value="">Add someone…</option>
                {people.filter((t) => !plan.onCall.includes(t.id)).map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
              </select>
              <span className="help">
                They get a Slack or Teams message and an email. Haley doesn't call or text, so check that one of those makes a sound at night: add a pager address and send a test on <Link to="/technicians">Technicians</Link>.
              </span>
            </div>
            <div className="field">
              <span className="field-label" id="ah-wakes">What wakes them</span>
              <span className="row" role="group" aria-labelledby="ah-wakes" style={{ gap: 14, flexWrap: "wrap" }}>
                {TICKET_PRIORITIES.map((p) => (
                  <label key={p} className="row" style={{ gap: 6 }}>
                    <input type="checkbox" checked={awake(p)} onChange={() => set({ wakePriorities: awake(p) ? plan.wakePriorities.filter((x) => x !== p) : [...plan.wakePriorities, p] })} /> {PRIORITY_META[p].label}
                  </label>
                ))}
                <label className="row" style={{ gap: 6 }}>
                  <input type="checkbox" checked={plan.wakeVip} onChange={(e) => set({ wakeVip: e.target.checked })} /> Any VIP requester
                </label>
              </span>
              <span className="help">Only tickets that were escalated to a person, or that wait for an approval. At most 5 a day for this client, and 2 for one requester.</span>
            </div>
            <div className="field">
              <label htmlFor="ah-wait">Minutes before the next person is asked</label>
              <input id="ah-wait" className="input hours-time" type="number" min={5} max={120} value={plan.waitMinutes} onChange={(e) => set({ waitMinutes: Number(e.target.value) })} />
            </div>
            <div className="field">
              <label htmlFor="ah-phone">Emergency number <span className="muted">(optional)</span></label>
              <input id="ah-phone" className="input" type="tel" value={plan.phone} onChange={(e) => set({ phone: e.target.value })} />
              <span className="help">Given to requesters whose ticket waits, or when nobody on call answers.</span>
            </div>
            <div className="field">
              <label htmlFor="ah-waking">What the requester is told when someone is woken</label>
              <textarea id="ah-waking" className="textarea" rows={3} maxLength={500} value={plan.wakingText} onChange={(e) => set({ wakingText: e.target.value })} placeholder="It's outside our support hours, so I've alerted the person on call. They'll follow up with you here." />
            </div>
            <div className="field">
              <label htmlFor="ah-waiting">What they're told when it waits</label>
              <textarea id="ah-waiting" className="textarea" rows={3} maxLength={500} value={plan.waitingText} onChange={(e) => set({ waitingText: e.target.value })} placeholder="It's outside our support hours, so our team will pick this up when they're back." />
              <span className="help">Haley adds when support opens again, and the emergency number.</span>
            </div>
          </>
        )}
        {error && <p className="error-text" role="alert">{error}</p>}
        {admin && dirty && (
          <span className="row" style={{ gap: 8 }}>
            <button className="btn btn-primary" type="submit" disabled={busy}>{busy && <Spinner />} Save</button>
            <button className="btn" type="button" onClick={() => { reset(); setError(null); }} disabled={busy}>Discard</button>
          </span>
        )}
      </fieldset>
    </form>
  );
}

const WAITING = {
  asking: "Haley is trying to reach the person on call.",
  unanswered: "Nobody on call has answered.",
  unreached: "Haley couldn't reach anyone on call.",
  waiting: "Nobody was woken for this, so it waits until support opens.",
};

/** On a ticket that needs someone outside support hours, until somebody has it. */
export function NightBanner({ ticketId, page, onChanged }: { ticketId: string; page: TicketDetail["page"]; onChanged: () => void }) {
  const { toast } = useApp();
  const [busy, setBusy] = useState(false);
  if (!page) return null;
  const take = async () => {
    setBusy(true);
    try {
      await api.takeTicket(ticketId);
      toast(page.kind === "escalated" ? "It's yours. Nobody else will be asked." : "Nobody else will be asked. Decide the change below.");
    } catch (err) {
      toast(errorMessage(err), "error");
    } finally {
      setBusy(false);
      onChanged();
    }
  };
  return (
    <div className="banner banner-warn" role="status">
      <Moon className="icon" aria-hidden="true" />
      <span className="spacer"><strong>Outside support hours.</strong> {WAITING[page.state]}</span>
      <Allow role="technician"><button className="btn btn-sm btn-primary" disabled={busy} onClick={() => void take()}>I've got it</button></Allow>
    </div>
  );
}
