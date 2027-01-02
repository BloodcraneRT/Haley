import { useEffect, useState } from "react";
import type { Action, Run } from "../api";

/** "m365_get_user" reads as "get user" for the steps that don't describe themselves. */
export function stepLabel(a: Pick<Action, "description" | "tool">): string {
  const label = a.description === a.tool ? a.tool.replace(/^(m365|gws|psa|ninja|syncro|s1|itglue|hudu)_/, "").replace(/_/g, " ") : a.description;
  return label.charAt(0).toUpperCase() + label.slice(1);
}

const clock = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

/** What Haley is doing right now and for how long, so a slow run doesn't look stuck. */
export function RunProgress({ run, actions }: { run: Run; actions: Action[] }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  if (run.status === "queued") return <span className="run-progress">Waiting for her turn. She's busy with other work.</span>;
  const steps = actions.filter((a) => a.run_id === run.id);
  const last = steps.at(-1);
  // Time spent waiting for a technician isn't hers.
  const since = Math.max(...[run.created_at, ...steps.map((a) => a.decided_at ?? "")].map((at) => Date.parse(at) || 0));
  const working = last?.status === "approved" && Boolean(last.started_at);
  return (
    <span className="run-progress">
      {!last ? (now - since < 15_000 ? "Reading the ticket." : "Working out where to start. This can take a minute or two.") : working ? `Now: ${stepLabel(last)}.` : `Thinking. Last step: ${stepLabel(last)}.`}{" "}
      <span aria-hidden="true" className="muted">
        {steps.length > 0 && `${steps.length} step${steps.length === 1 ? "" : "s"} · `}
        {clock(now - since)}
      </span>
    </span>
  );
}
