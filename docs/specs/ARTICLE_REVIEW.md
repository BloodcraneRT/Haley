# Spec: hold Haley's articles for review

Status: **built** (migration 24). Changes made while building are in the last section.

## The problem

`save_knowledge_article` publishes at once. On a ticket, Haley's article is shaped by what the requester wrote, and every later ticket for that client can find and follow it. She can also overwrite a technician's article, and no earlier copy is kept.

Two protections exist already: a ticket can't change a global article, and plan runs save nothing. Short client notes (`remember_for_client`) already wait for a technician when they come from an end user's ticket. Articles should too.

## What changes

1. What Haley writes from a ticket waits as a **draft**. Nobody's search finds it, including hers, until a technician publishes it.
2. A technician sees the draft next to the current article, edits it if needed, then publishes or discards it.
3. Every published change keeps the earlier copy, and a technician can restore one.

| Who writes | New article | Change to an article |
|---|---|---|
| Technician, in the dashboard | Published | Published, earlier copy kept |
| Haley, on a ticket | Draft | Draft |
| Haley, on a task or schedule, for this client | Published | Published with the earlier copy kept if Haley wrote it. **Draft if a technician wrote or edited it** |
| Haley, on a task or schedule, global | Draft | Draft |

- Ticket articles wait even when a technician opened the ticket, because its history can include other people's text.
- Recurring reports such as "Group inventory" keep updating by themselves, or each one would need a click every week.
- Global articles reach every client, so they always wait.
- No setting turns this off.

## Design

**Drafts live in their own table,** not as a status on the article. Article search, the technician copilot, ticket suggestions and the client report all read `kb_articles`, so none of them can show a draft by mistake.

```sql
-- migration 24
CREATE TABLE kb_drafts (
  id TEXT PRIMARY KEY,
  article_id TEXT REFERENCES kb_articles(id) ON DELETE CASCADE,  -- null for a new article
  org_id TEXT REFERENCES orgs(id) ON DELETE CASCADE,             -- null for a global one
  title TEXT NOT NULL, body TEXT NOT NULL, tags TEXT NOT NULL,
  run_id TEXT, ticket_id TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE kb_versions (
  article_id TEXT NOT NULL REFERENCES kb_articles(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  title TEXT NOT NULL, body TEXT NOT NULL, tags TEXT NOT NULL,
  author TEXT NOT NULL, saved_at TEXT NOT NULL,
  PRIMARY KEY (article_id, version)
);
ALTER TABLE kb_articles ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE kb_articles ADD COLUMN updated_by TEXT NOT NULL DEFAULT '';  -- who wrote the current text
ALTER TABLE kb_articles ADD COLUMN edited_by TEXT;     -- last person to write or publish it; null if only Haley has
ALTER TABLE kb_articles ADD COLUMN reviewed_at TEXT;
```

**Saving.** `saveArticle` copies the current row to `kb_versions` before each update, in one transaction. The newest 20 versions of each article are kept. Deleting an article deletes its versions, as the confirmation will say.

**The tool** decides between draft and published by the table above and tells Haley which happened. A second save in the same ticket replaces that ticket's draft for the same article or title. Two tickets that propose the same change make two drafts.

**Her own view.** No run sees drafts or their titles, because a title can carry an instruction too.

**Publishing.** The request names the version the technician compared against. If the article changed since, it's refused (409) and the page shows the new comparison. Publishing sets `edited_by`, so a later change from a task waits as well.

**Possible credentials.** The draft page marks lines that match the existing `SECRET_LIKE` check. It's a warning, not a block: a runbook may mention passwords without containing one.

**Articles already live.** They stay live. Those written by Haley with no review show "Written by Haley, not reviewed", with a filter and a **Mark as reviewed** button. Nobody is made to clear a backlog.

## Pages

- **Knowledge base:** a "To review" tab with a count, and the same count in the side menu. Each row shows the client, the title, new or change, the ticket it came from, and its age.
- **Draft:** the comparison, the source ticket, and Publish, Edit and publish, and Discard.
- **Article:** a History list with Restore. Restoring makes a new version, so it can be undone.
- **Ticket:** the run step reads "Draft saved for review" and links to it.

## Routes

All need an entry in `server/src/auth/access.ts`. Viewers can read, technicians can do everything here.

- `GET /api/kb-drafts`, `GET /api/kb-drafts/:id`
- `POST /api/kb-drafts/:id/publish` (with optional edits), `DELETE /api/kb-drafts/:id`
- `GET /api/kb/:id/versions`, `POST /api/kb/:id/versions/:version/restore`
- `POST /api/kb/:id/reviewed`

Each change is audited with the technician's name: `kb.draft_created`, `kb.draft_published`, `kb.draft_discarded`, `kb.restored`, `kb.reviewed`.

## Phases

1. Versions and restore. Useful alone, and it protects against overwriting.
2. Drafts, the tool's rules and the review pages.
3. The "not reviewed" filter and docs.

## Tests that matter

- A ticket's article isn't found by search, the copilot or the next ticket until published.
- A ticket can't get a draft published, and can't reach another client's article or draft by id.
- A task's change to an article a technician edited becomes a draft; a change to Haley's own report is published and the earlier copy kept.
- Publishing against an outdated version is refused.
- A failed save leaves both the article and its history unchanged.

## Not included

- Reminders by email or chat about waiting drafts. The count is enough to start with.
- Writing approved articles to IT Glue or Hudu. Both stay read-only.
- Having a model review drafts.

## To confirm

- Should global articles written by a task wait too? Assumed yes.
- Should tickets a technician opened be treated like any other? Assumed yes.

## Changes while building

- Publishing sends the whole text the technician was looking at, so a draft Haley rewrites in the meantime can't slip in unread.
- "Reviewed" belongs to the current text. When a task updates Haley's own report, it shows as not reviewed again.
- Saving text that hasn't changed makes no new version. When a person does it, it counts as a review.
- The client report doesn't mention drafts, since clients read it. It already counts only published articles.
- For existing articles, the last editor comes from the audit log where there is one. Articles written by hand with no such entry count as a technician's.
