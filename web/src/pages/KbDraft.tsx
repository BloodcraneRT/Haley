import { Check, ChevronRight, Pencil, Trash } from "lucide-react";
import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { api, ApiError, errorMessage } from "../api";
import { Changes } from "../components/Changes";
import { EmptyState, ErrorBanner, Loading, Spinner } from "../components/Feedback";
import { Markdown } from "../components/Markdown";
import { ConfirmModal } from "../components/Modal";
import { PageHeader } from "../components/PageHeader";
import { RelativeTime } from "../components/RelativeTime";
import { usePoll } from "../hooks/usePoll";
import { useApp } from "../lib/app-context";
import { ArticleEditor } from "./KbArticle";

/** Something Haley wrote that nobody can find until a technician publishes it. */
export function KbDraftPage() {
  const { id = "" } = useParams();
  const navigate = useNavigate();
  const { toast, refreshStats, role } = useApp();
  const canEdit = role !== "viewer";
  const draft = usePoll(() => api.kbDraft(id), [id]);
  const [editing, setEditing] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (draft.error instanceof ApiError && draft.error.status === 404) {
    return (
      <div className="card">
        <EmptyState title="Draft not found" actions={<Link to="/kb?show=drafts" className="btn">Back to drafts</Link>}>
          Someone may have published or discarded it.
        </EmptyState>
      </div>
    );
  }
  if (!draft.data) return draft.error ? <ErrorBanner error={draft.error} onRetry={draft.reload} /> : <Loading />;
  const d = draft.data;

  const publish = async (text: { title: string; body: string; tags: string[] }) => {
    if (!text.title) return setError("Title is required.");
    setBusy(true);
    setError(null);
    try {
      const article = await api.publishDraft(d.id, { ...text, articleVersion: d.article?.version ?? null });
      toast("Article published.");
      refreshStats();
      navigate(`/kb/${article.id}`, { replace: true });
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
      // The article moved on: show the comparison with the new text.
      if (err instanceof ApiError && err.status === 409) void draft.reload();
    }
  };

  const discard = async () => {
    setBusy(true);
    try {
      await api.discardDraft(d.id);
      toast("Draft discarded.");
      refreshStats();
      navigate("/kb?show=drafts", { replace: true });
    } catch (err) {
      toast(errorMessage(err), "error");
      setBusy(false);
    }
  };

  return (
    <>
      <PageHeader
        docTitle={d.title}
        breadcrumb={
          <>
            <Link to="/kb?show=drafts">To review</Link>
            <ChevronRight className="icon-sm" aria-hidden="true" />
            <span className="truncate">{d.org_name}</span>
          </>
        }
        title={d.title}
        subtitle={
          <span className="row row-wrap" style={{ gap: 8 }}>
            <span>{d.article ? "Change to an article" : "New article"} for {d.org_id ? d.org_name : "every client"}</span>
            <span>·</span>
            <span>
              Haley wrote it <RelativeTime iso={d.updated_at} />
            </span>
            {d.ticket && <Link to={`/tickets/${d.ticket.id}`}>Ticket #{d.ticket.number}</Link>}
            <Link to={`/runs/${d.run_id}`}>View source run</Link>
          </span>
        }
        actions={
          canEdit &&
          !editing && (
            <>
              <button className="btn btn-danger-ghost" disabled={busy} onClick={() => setConfirmDiscard(true)}>
                <Trash className="icon-sm" aria-hidden="true" /> Discard
              </button>
              <button className="btn" disabled={busy} onClick={() => setEditing(true)}>
                <Pencil className="icon-sm" aria-hidden="true" /> Edit first
              </button>
              <button className="btn btn-primary" disabled={busy} onClick={() => publish({ title: d.title, body: d.body, tags: d.tags })}>
                {busy ? <Spinner /> : <Check className="icon-sm" aria-hidden="true" />} Publish
              </button>
            </>
          )
        }
      />
      {error && !editing && (
        <p className="error-text" role="alert">
          {error}
        </p>
      )}
      {d.possibleSecrets.length > 0 && (
        <div className="banner banner-warn" role="status" style={{ marginBottom: 16 }}>
          <span>
            This may contain a password, key or code. Check before publishing: <code>{d.possibleSecrets.slice(0, 3).join(" / ")}</code>
          </span>
        </div>
      )}
      {d.article && (
        <section className="card card-pad" style={{ marginBottom: 16 }} aria-labelledby="draft-changes">
          <div className="section-title">
            <h2 id="draft-changes">
              Changes from <Link to={`/kb/${d.article.id}`}>the current article</Link>
            </h2>
          </div>
          {d.article.title !== d.title && (
            <p className="secondary">
              Title changes from “{d.article.title}”.
            </p>
          )}
          <Changes before={d.article.body} after={d.body} />
        </section>
      )}
      {editing ? (
        <ArticleEditor
          initial={d}
          scopeField={null}
          busy={busy}
          error={error}
          submitLabel="Publish"
          onSubmit={publish}
          onCancel={() => {
            setEditing(false);
            setError(null);
          }}
        />
      ) : (
          <article className="card card-pad" style={{ padding: "24px 28px" }}>
            {d.article && <div className="section-title"><h2>How it will look</h2></div>}
            <Markdown source={d.body} className="md-article" />
          </article>
      )}
      <ConfirmModal open={confirmDiscard} title="Discard this draft?" confirmLabel="Discard draft" busy={busy} onConfirm={discard} onClose={() => setConfirmDiscard(false)}>
        What Haley wrote will be deleted. {d.article ? "The current article stays as it is." : "This can't be undone."}
      </ConfirmModal>
    </>
  );
}
