import { BookOpen, Globe, Plus, Search, Sparkles } from "lucide-react";
import { useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { Allow } from "../components/Access";
import { api, type KbDraft } from "../api";
import { EmptyState, ErrorBanner, Loading } from "../components/Feedback";
import { PageHeader } from "../components/PageHeader";
import { RelativeTime } from "../components/RelativeTime";
import { usePoll } from "../hooks/usePoll";
import { useDebouncedQuery } from "../hooks/useDebouncedQuery";

/** Scope filter: "" = everything, "global" = MSP-wide runbooks only, otherwise an org id (its articles plus global ones). */
export function KbPage() {
  const [params, setParams] = useSearchParams();
  const scope = params.get("orgId") ?? "";
  const q = params.get("q") ?? "";
  const [includeGlobal, setIncludeGlobal] = useState(true);
  const show = params.get("show") ?? "";
  const orgs = usePoll(() => api.orgs(), []);
  const drafts = usePoll(() => api.kbDrafts(), []);
  const articles = usePoll(() => api.kb({ orgId: scope && scope !== "global" ? scope : undefined, q: q || undefined }), [scope, q]);

  const update = (key: string, value: string) => {
    setParams((current) => {
      const next = new URLSearchParams(current);
      if (value) next.set(key, value);
      else next.delete(key);
      return next;
    }, { replace: true });
  };
  const [search, setSearch] = useDebouncedQuery(q, (value) => update("q", value));

  // The API always mixes global articles into org-scoped results; narrow client-side.
  const list = (articles.data ?? []).filter((a) => {
    if (show === "unreviewed" && !(a.source === "agent" && !a.reviewed_at)) return false;
    if (scope === "global") return a.org_id === null;
    if (scope && !includeGlobal) return a.org_id === scope;
    return true;
  });

  return (
    <>
      <PageHeader
        title="Knowledge base"
        subtitle="Runbooks and client documentation. Haley searches it before troubleshooting. What she writes from tickets waits here for your review."
        actions={
          <Allow role="technician"><Link to={`/kb/new${scope && scope !== "global" ? `?orgId=${scope}` : ""}`} className="btn btn-primary">
            <Plus className="icon-sm" aria-hidden="true" /> New article
          </Link></Allow>
        }
      />
      <div className="segmented" role="group" aria-label="Show" style={{ marginBottom: 14 }}>
        {[
          ["", "Published"],
          ["drafts", `To review${drafts.data?.length ? ` (${drafts.data.length})` : ""}`],
          ["unreviewed", "Published, not reviewed"],
        ].map(([value, label]) => (
          <button key={value} type="button" aria-pressed={show === value} onClick={() => update("show", value)}>
            {label}
          </button>
        ))}
      </div>
      {show === "drafts" ? <DraftList drafts={drafts.data} error={drafts.error} reload={drafts.reload} /> : <>
      <div className="toolbar" role="search">
        <div className="input-with-icon">
          <Search className="icon" aria-hidden="true" />
          <label htmlFor="kb-search" className="sr-only">
            Search articles
          </label>
          <input id="kb-search" className="input" placeholder="Search titles, content and tags" value={search} onChange={(e) => setSearch(e.target.value)} />
        </div>
        <label htmlFor="kb-scope" className="sr-only">
          Scope
        </label>
        <select id="kb-scope" className="select" value={scope} onChange={(e) => update("orgId", e.target.value)}>
          <option value="">All articles</option>
          <option value="global">Global runbooks only</option>
          <optgroup label="Client">
            {orgs.data?.map((o) => (
              <option key={o.id} value={o.id}>
                {o.name}
              </option>
            ))}
          </optgroup>
        </select>
        {scope && scope !== "global" && (
          <label className="checkbox">
            <input type="checkbox" checked={includeGlobal} onChange={(e) => setIncludeGlobal(e.target.checked)} />
            Include global runbooks
          </label>
        )}
        <span className="spacer" />
        {articles.data && (
          <span className="muted num" style={{ fontSize: "var(--text-sm)" }}>
            {list.length} article{list.length === 1 ? "" : "s"}
          </span>
        )}
      </div>
      {articles.error && <ErrorBanner error={articles.error} onRetry={articles.reload} />}
      <div className="card">
        {articles.loading && !articles.data ? (
          <Loading />
        ) : list.length === 0 ? (
          q || scope || show ? (
            <EmptyState icon={<Search className="icon" />} title="No articles match" compact>
              Try other words, or widen the scope.
            </EmptyState>
          ) : (
            <EmptyState
              icon={<BookOpen className="icon" />}
              title="The knowledge base is empty"
              actions={
                <Allow role="technician"><Link to="/kb/new" className="btn btn-primary">
                  <Plus className="icon-sm" aria-hidden="true" /> Write the first article
                </Link></Allow>
              }
            >
              Add your MSP's runbooks (password resets, onboarding, offboarding) so Haley follows your procedures. She'll add client docs as she works.
            </EmptyState>
          )
        ) : (
          <ul className="list article-list">
            {list.map((a) => (
              <li key={a.id}>
                <Link to={`/kb/${a.id}`} className="list-row">
                  <span className="kind-icon" aria-hidden="true">
                    {a.org_id ? <BookOpen className="icon-sm" /> : <Globe className="icon-sm" />}
                  </span>
                  <span style={{ minWidth: 0, flex: 1 }}>
                    <span className="title" style={{ display: "block" }}>
                      {a.title}
                    </span>
                    <span className="meta row row-wrap" style={{ gap: 6, marginTop: 3 }}>
                      <span>{a.org_id ? a.org_name : "Global"}</span>
                      <span>·</span>
                      <span>
                        updated <RelativeTime iso={a.updated_at} />
                      </span>
                      {a.tags.map((t) => (
                        <span key={t} className="tag">
                          {t}
                        </span>
                      ))}
                    </span>
                  </span>
                  {a.source === "agent" && (
                    <span className="haley-badge">
                      <Sparkles className="icon-sm" aria-hidden="true" /> Written by Haley
                    </span>
                  )}
                </Link>
              </li>
            ))}
          </ul>
        )}
      </div>
      </>}
    </>
  );
}

function DraftList({ drafts, error, reload }: { drafts: KbDraft[] | undefined; error: Error | undefined; reload: () => void }) {
  if (error && !drafts) return <ErrorBanner error={error} onRetry={reload} />;
  return (
    <div className="card">
      {!drafts ? (
        <Loading />
      ) : drafts.length === 0 ? (
        <EmptyState icon={<BookOpen className="icon" />} title="Nothing to review" compact>
          Articles Haley writes from tickets, and her changes to yours, wait here until someone publishes them.
        </EmptyState>
      ) : (
        <ul className="list article-list">
          {drafts.map((d) => (
            <li key={d.id}>
              <Link to={`/kb/drafts/${d.id}`} className="list-row">
                <span className="kind-icon" aria-hidden="true">
                  {d.org_id ? <BookOpen className="icon-sm" /> : <Globe className="icon-sm" />}
                </span>
                <span style={{ minWidth: 0, flex: 1 }}>
                  <span className="title" style={{ display: "block" }}>
                    {d.title}
                  </span>
                  <span className="meta row row-wrap" style={{ gap: 6, marginTop: 3 }}>
                    <span>{d.org_name}</span>
                    <span>·</span>
                    <span>{d.article_id ? "Change to an article" : "New article"}</span>
                    {d.ticket && (
                      <>
                        <span>·</span>
                        <span>from #{d.ticket.number}</span>
                      </>
                    )}
                    <span>·</span>
                    <span>
                      written <RelativeTime iso={d.updated_at} />
                    </span>
                  </span>
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
