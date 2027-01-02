import { Hourglass } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import { api, errorMessage, type AccessGrant } from "../api";
import { usePoll } from "../hooks/usePoll";
import { useApp } from "../lib/app-context";
import { absoluteTime } from "../lib/format";
import { Allow } from "./Access";
import { ErrorBanner } from "./Feedback";
import { ConfirmModal } from "./Modal";
import { Pill } from "./Pill";
import { RelativeTime } from "./RelativeTime";
import { defaultStartLocal, localInputToIso, timeZone } from "./Schedules";

const SOON_MS = 3 * 86_400_000;
const overdue = (g: AccessGrant) => g.state === "active" && Date.parse(g.ends_at) <= Date.now();

function endedText(g: AccessGrant): string {
  const who = g.ended_by === "haley" ? "Haley" : g.ended_by;
  // Nobody took anything away, so "by" would be wrong.
  if (g.end_reason === "already_gone") return `They didn't have it${who ? `, checked by ${who}` : ""}`;
  const what = { removed: "Removed", kept: "Kept for good", replaced: "Given again without this end date" }[g.end_reason ?? "removed"];
  return who ? `${what} by ${who}` : what;
}

const names = (g: AccessGrant) => new Intl.ListFormat("en", { type: "disjunction" }).format(g.more_time_from);

type Ask = { grant: AccessGrant; what: "remove" | "keep" | "move" | "gone" };

/** Access that ends on a date: what's overdue or uncertain first. Shows nothing when there is none. */
export function AccessGrants({ orgId, ticketId, soonOnly = false, version, onChanged }: { orgId?: string; ticketId?: string; soonOnly?: boolean; version?: string; onChanged?: () => void }) {
  const { toast } = useApp();
  const grants = usePoll(() => api.accessGrants({ orgId, ticketId }), [orgId, ticketId, version], 30_000);
  const [ask, setAsk] = useState<Ask | null>(null);
  const [until, setUntil] = useState("");
  const [busy, setBusy] = useState(false);

  const shown = (grants.data ?? []).filter((g) => !soonOnly || g.state === "check" || Date.parse(g.ends_at) < Date.now() + SOON_MS);
  // Silence would read as "no temporary access".
  if (grants.error && !grants.data) return <ErrorBanner error={grants.error} onRetry={grants.reload} />;
  if (!shown.length) return null;

  const act = async () => {
    if (!ask) return;
    const end = ask.what === "move" ? localInputToIso(until) : null;
    if (ask.what === "move" && !end) return toast("Choose a date and time.", "error");
    setBusy(true);
    try {
      if (ask.what === "remove") await api.removeAccessGrant(ask.grant.id);
      else if (ask.what === "gone") await api.confirmAccessGone(ask.grant.id);
      else if (ask.what === "keep") await api.keepAccessGrant(ask.grant.id);
      else await api.moveAccessGrant(ask.grant.id, end!);
      toast({ remove: "Access removed.", keep: "Access kept for good.", gone: "Noted that they don't have it.", move: "End date changed." }[ask.what]);
      setAsk(null);
    } catch (err) {
      toast(errorMessage(err), "error");
    } finally {
      setBusy(false);
      void grants.reload();
      onChanged?.();
    }
  };

  const open = (grant: AccessGrant, what: Ask["what"]) => {
    // Starts from the current end, in the browser's time zone; a date that has passed is no use.
    const ends = new Date(grant.ends_at);
    setUntil(ends.getTime() > Date.now() ? new Date(ends.getTime() - ends.getTimezoneOffset() * 60_000).toISOString().slice(0, 16) : defaultStartLocal());
    setAsk({ grant, what });
  };

  return (
    <section className="card" aria-label="Temporary access">
      <div className="card-header">
        <Hourglass className="icon-sm" aria-hidden="true" />
        <h2>Temporary access</h2>
        <span className="count">{shown.length}</span>
      </div>
      <ul className="list">
        {shown.map((g) => (
          <li key={g.id} className="list-row handover-row">
            <span className="handover-text">
              <strong>{g.account}</strong>{g.resource && ` in ${g.resource}`}
              <span className="meta" style={{ display: "block" }}>
                {g.state === "ended" ? (
                  <>{endedText(g)} {g.ended_at && <RelativeTime iso={g.ended_at} />}</>
                ) : (
                  <>{overdue(g) ? "Should have ended" : "Ends"} {absoluteTime(g.ends_at)}{g.approved_by ? ` · approved by ${g.approved_by}` : ""}</>
                )}
                {!orgId && !ticketId && ` · ${g.org_name}`}
                {!ticketId && g.ticket && <> · <Link to={`/tickets/${g.ticket.id}`}>#{g.ticket.number}</Link></>}
              </span>
              {g.state === "check" && <span className="meta" style={{ display: "block" }}>{g.last_error ?? "The change may or may not have worked."} Check whether they have it, and whether they should.</span>}
              {overdue(g) && (g.paused || g.last_error) && <span className="meta" style={{ display: "block" }}>{g.paused ? "The client is paused, so Haley hasn't removed it." : `Haley couldn't remove it: ${g.last_error}`}</span>}
            </span>
            {overdue(g) && <Pill tone="red">Overdue</Pill>}
            {g.state === "check" && <Pill tone="amber">Check this</Pill>}
            {g.state !== "ended" && (
              <Allow role="technician">
                <span className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                  <button className="btn btn-sm" onClick={() => open(g, "remove")}>Remove now</button>
                  {/* An earlier date is anyone's to set, but there's none once the date has passed. */}
                  {g.state === "active" && <button className="btn btn-sm btn-ghost" disabled={g.more_time_from.length > 0 && overdue(g)} onClick={() => open(g, "move")}>Change date</button>}
                  {g.state === "check" && <button className="btn btn-sm btn-ghost" onClick={() => open(g, "gone")}>They don't have it</button>}
                  <button className="btn btn-sm btn-ghost" disabled={g.more_time_from.length > 0} onClick={() => open(g, "keep")}>Keep</button>
                  {g.more_time_from.length > 0 && <span className="meta">Only {names(g)} can give more time (client policy).</span>}
                </span>
              </Allow>
            )}
          </li>
        ))}
      </ul>
      <ConfirmModal
        open={ask !== null}
        title={ask?.what === "remove" ? "Remove this access now?" : ask?.what === "keep" ? "Keep this access for good?" : ask?.what === "gone" ? "They don't have this access?" : "Change when this access ends"}
        confirmLabel={ask?.what === "remove" ? "Remove access" : ask?.what === "keep" ? "Keep access" : ask?.what === "gone" ? "I checked" : "Save date"}
        safe={ask?.what === "move" || ask?.what === "gone"}
        busy={busy}
        onConfirm={() => void act()}
        onClose={() => setAsk(null)}
      >
        {ask && (
          <>
            {ask.what === "remove" && `${ask.grant.account} loses access to ${ask.grant.resource}.`}
            {ask.what === "keep" && `${ask.grant.account} keeps ${ask.grant.resource} and nobody is reminded again. Check that whoever agreed to it still does.`}
            {ask.what === "gone" && `You looked in the admin center, and ${ask.grant.account} isn't in ${ask.grant.resource}.`}
            {ask.what === "move" && (
              <label className="field">
                <span>{ask.grant.account} has {ask.grant.resource} until</span>
                <input className="input" type="datetime-local" value={until} onChange={(e) => setUntil(e.target.value)} />
                <span className="help">{timeZone}{ask.grant.more_time_from.length > 0 && `. Only an earlier date: ${names(ask.grant)} can give more time.`}</span>
              </label>
            )}
          </>
        )}
      </ConfirmModal>
    </section>
  );
}
