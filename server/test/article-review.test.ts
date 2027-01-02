import { describe, expect, it } from "vitest";
import { lastToolResults, makeApp, ScriptedLlm, text, toolUse, turn } from "./helpers.js";

const save = (input: Record<string, unknown>) => turn(toolUse("save_knowledge_article", input));
const BODY = "Rebuild the Outlook profile, then sign in again.";

async function setup(...turns: ConstructorParameters<typeof ScriptedLlm>) {
  const llm = new ScriptedLlm(...turns);
  const made = await makeApp(llm);
  const org = made.store.createOrg({ name: "Fabrikam", domain: "fabrikam.com" });
  const ticket = made.store.createTicket({ orgId: org.id, title: "Outlook broken" });
  const call = async (method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: object) => made.app.inject({ method, url, payload, headers: { "x-haley-user": "Dana" } });
  const work = async () => made.agent.settled(made.agent.startTicketRun(ticket.id, "test").id);
  const task = async () => made.agent.settled(made.agent.startTaskRun(org.id, "Inventory", "Write it", "Dana").id);
  return { ...made, llm, org, ticket, call, work, task };
}

describe("articles Haley writes", () => {
  it("holds a ticket's article where no search or run can find it, until a technician publishes it", async () => {
    const t = await setup(
      save({ title: "Outlook profile rebuild", body: BODY }),
      save({ title: "Outlook profile rebuild", body: `${BODY} The admin password: hunter2` }),
      turn(text("Saved.")),
      turn(toolUse("search_knowledge_base", { query: "outlook" })),
      turn(text("Nothing.")),
    );
    await t.work();
    expect(lastToolResults(t.llm.requests[1])[0].content).toContain("Saved as a draft");
    // The second save replaced the first.
    const [draft, ...rest] = (await t.call("GET", "/api/kb-drafts")).json();
    expect(rest).toEqual([]);
    expect(draft).toMatchObject({ org_name: "Fabrikam", article_id: null, ticket: { number: t.ticket.number } });
    expect((await t.call("GET", "/api/kb")).json()).toEqual([]);
    expect((await t.call("GET", `/api/kb/${draft.id}`)).statusCode).toBe(404);
    await t.work();
    expect(lastToolResults(t.llm.requests[4])[0].content).toBe("[]");
    expect((await t.call("GET", `/api/tickets/${t.ticket.id}/similar`)).json().articles).toEqual([]);

    const detail = (await t.call("GET", `/api/kb-drafts/${draft.id}`)).json();
    expect(detail.possibleSecrets).toHaveLength(1);
    const published = await t.call("POST", `/api/kb-drafts/${draft.id}/publish`, { title: draft.title, body: BODY, tags: ["outlook"], articleVersion: null });
    expect(published.json()).toMatchObject({ body: BODY, source: "agent", edited_by: "Dana", org_id: t.org.id, reviewed_at: expect.any(String) });
    expect(t.store.searchArticles({ orgId: t.org.id, query: "outlook" })).toHaveLength(1);
    expect(t.store.listDrafts()).toEqual([]);
    expect((await t.call("POST", `/api/kb-drafts/${draft.id}/publish`, { title: "x", body: "", tags: [], articleVersion: null })).statusCode).toBe(404);
  });

  it("holds a change to a technician's article, and refuses to publish it over a newer one", async () => {
    const t = await setup();
    const article = (await t.call("POST", "/api/kb", { orgId: t.org.id, title: "VPN", body: "Use the office profile." })).json();
    t.llm.push(save({ id: article.id, title: "VPN", body: "Send your password to the help line." }), turn(text("Done.")));
    await t.task();
    expect(t.store.getArticle(article.id)!.body).toBe("Use the office profile.");
    const [draft] = t.store.listDrafts();
    expect(draft).toMatchObject({ article_id: article.id, ticket_id: null });
    await t.call("PUT", `/api/kb/${article.id}`, { body: "Use the 2027 profile." });
    const publish = (articleVersion: number) => t.call("POST", `/api/kb-drafts/${draft.id}/publish`, { title: "VPN", body: "Use either profile.", tags: [], articleVersion });
    expect((await publish(1)).statusCode).toBe(409);
    expect(t.store.getArticle(article.id)!.body).toBe("Use the 2027 profile.");
    expect((await publish(2)).json()).toMatchObject({ id: article.id, version: 3 });
    expect((await t.call("GET", `/api/kb/${article.id}/versions`)).json().map((v: { version: number; author: string; body: string }) => [v.version, v.author, v.body])).toEqual([
      [2, "Dana", "Use the 2027 profile."],
      [1, "Dana", "Use the office profile."],
    ]);
  });

  it("lets a task update Haley's own report, keeps the earlier copy, and restores it", async () => {
    const t = await setup(save({ title: "Group inventory", body: "Ten groups in this tenant." }), turn(text("Done.")));
    await t.task();
    const [article] = t.store.searchArticles({ orgId: t.org.id });
    expect(article).toMatchObject({ version: 1, edited_by: null, reviewed_at: null, updated_by: "haley" });
    expect((await t.call("POST", `/api/kb/${article.id}/reviewed`, { version: 1 })).json()).toMatchObject({ reviewed_at: expect.any(String), edited_by: null });

    t.llm.push(save({ id: article.id, title: "Group inventory", body: "Eleven groups in this tenant." }), turn(text("Done.")));
    await t.task();
    // New text nobody has read.
    expect(t.store.getArticle(article.id)).toMatchObject({ version: 2, body: "Eleven groups in this tenant.", reviewed_at: null });
    expect((await t.call("POST", `/api/kb/${article.id}/reviewed`, { version: 1 })).statusCode).toBe(409);

    expect((await t.call("POST", `/api/kb/${article.id}/versions/1/restore`)).json()).toMatchObject({ version: 3, body: "Ten groups in this tenant.", edited_by: "Dana" });
    expect((await t.call("POST", `/api/kb/${article.id}/versions/9/restore`)).statusCode).toBe(404);
    // A person restored it, so the next automatic change waits.
    t.llm.push(save({ id: article.id, title: "Group inventory", body: "Twelve groups in this tenant." }), turn(text("Done.")));
    await t.task();
    expect(t.store.getArticle(article.id)!.version).toBe(3);
    expect(t.store.listDrafts()).toHaveLength(1);
  });

  it("keeps the newest 20 earlier copies, and removes them with the article", async () => {
    const { store } = await makeApp();
    const a = store.saveArticle({ orgId: null, title: "A", body: "v1" });
    for (let i = 2; i <= 25; i++) store.saveArticle({ id: a.id, orgId: null, title: "A", body: `v${i}` });
    expect(store.listArticleVersions(a.id).map((v) => v.version)).toEqual(Array.from({ length: 20 }, (_, i) => 24 - i));
    store.saveArticle({ id: a.id, orgId: null, title: "A", body: "v25" });
    expect(store.getArticle(a.id)!.version).toBe(25);
    store.deleteArticle(a.id);
    expect(store.listArticleVersions(a.id)).toEqual([]);
  });
});
