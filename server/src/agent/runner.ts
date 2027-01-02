import { NOT_MADE_YET } from "../approvals/facts.js";
import { incidentContext } from "../incidents.js";
import { careContext } from "../frustration.js";
import { attachmentParts, withImageData } from "../attachments.js";
import { FIRST_LOOK_MS, lookAt, MAX_FAILED_FIXES } from "../fixChecks.js";
import { z } from "zod";
import type { HaleyConfig } from "../config.js";
import { SensitiveResult, type Connector, type HaleyTool, type ToolContext } from "../connectors/types.js";
import type { PendingState, Store } from "../store.js";
import type { ReplyDelivery } from "../channels/types.js";
import { ASSURANCE_RANK, effectiveAssurance, type Action, type ApprovalDecision, type FixCheck, type Org, type Run, type RunMode } from "../types.js";
import { askedAboutChanges, CallGuard, heldReplyText, replyStillHeld, wrongAboutChanges } from "./callGuard.js";
import { builtinTools } from "./builtinTools.js";
import { LlmError, textOf, toolCallsOf, type ChatMessage, type LlmClient, type LlmRequest, type ModelResponse, type Part, type ToolSpec } from "../ai/types.js";
import { HELD_REPLY_REMINDER, isReminder, claimsUnsentReply, heldSecretNote, isCorrection, NO_REPLY_SENT, REPLY_STILL_UNSENT, REPLY_TOO_EARLY, replyOwed, summaryAfterReminder, unkeptPromise, unsentReplyNote } from "./promises.js";
import { endDateProblem, endDateText } from "../accessGrants.js";
import { ConnectorError } from "../connectors/types.js";
import { outgoingMessage } from "../approvals/message.js";
import { plantedText } from "./plantedText.js";
import { applyRails, applyConfirmations, applyRules, decide, decidePrivateRead, targetsOf, type Decision, type Requester } from "./policy.js";
import { RunQueue, type Priority } from "./runQueue.js";
import { orgContext, SYSTEM_PROMPT, ticketContext } from "./prompts.js";

/** Starts the instruction of a run that Haley scheduled for herself. */
export const FOLLOW_UP_PREFIX = "Scheduled follow-up: ";

const AGENT = "haley";

const PLAN_MODE_TEXT = `PLAN MODE (dry run): nothing you do in this run takes effect. Tools that would change anything (customer systems, the ticket, replies, the knowledge base) are simulated and tell you what would happen, including whether the live policy would run the step automatically or need approval. Investigate normally with read tools, then finish with the exact plan: each step, the tool and inputs you would use, and what the requester would be told.`;
const MAX_RESULT_CHARS = 40_000;

type ToolResult = { content: string; is_error: boolean };

export class RunConflictError extends Error {}
/** The technician deciding an approval isn't one of the approvers a client rule named. */
export class ApproverNotAllowedError extends Error {}

export function toToolSpec(tool: HaleyTool): ToolSpec {
  const { $schema: _ignored, ...schema } = z.toJSONSchema(tool.input, { io: "input" }) as Record<string, unknown>;
  return { name: tool.name, description: tool.description, inputSchema: { ...schema, type: "object" } };
}

/** Whether an answer can stay in a conversation that goes on. */
const usable = ({ stopReason, parts }: ModelResponse): boolean =>
  stopReason === "tool_use" ? toolCallsOf(parts).length > 0 : stopReason === "end_turn" && !toolCallsOf(parts).length && textOf(parts).trim() !== "";

const departmentIn = (input: unknown): string => String((input as { department?: string } | null)?.department ?? "").trim().toLowerCase();

/** Addresses of accounts a call is meant to make, also when its input is otherwise wrong. */
const newAccounts = (tool: HaleyTool | undefined, input: unknown): string[] => (tool?.creates ? targetsOf(input) : []);

const userText = (text: string): ChatMessage => ({ role: "user", parts: [{ type: "text", text }] });

function truncate(text: string): string {
  return text.length > MAX_RESULT_CHARS ? `${text.slice(0, MAX_RESULT_CHARS)}\n…[truncated ${text.length - MAX_RESULT_CHARS} chars]` : text;
}

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

const weekday = (at: Date) => at.toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" });

/** A run interrupted this often may be what stops the server, so a person takes it. */
const MAX_RESTARTS = 3;
/** After this long, what a run had found out may no longer be true. */
const MAX_INTERRUPTED_MS = 24 * 3_600_000;

/** At most this many earlier read steps are listed as evidence on an approval request. */
const MAX_EVIDENCE = 6;

/** How long the technicians wait at most for her to name other changes. */
const COLLECT_MS = 60_000;

/** The result of a change that waits while the model is asked what else needs approval. Also marks that it was asked. */
export const WAITING = "Not done yet: waiting for a technician.";
const ANYTHING_ELSE = `${WAITING} They haven't been asked yet, so they can decide everything at once. If this request needs other changes, call them all now, in one response, in the order they should run. That includes ones that only need this one done first, such as a group for an account it creates, as long as you can already fill them in. Don't repeat this call, and don't propose anything the request doesn't need. If there's nothing else, answer "Nothing else". Don't write to anyone or say it's done: you'll get the result once it's decided.`;

/** How often a run is asked what else needs approval: again before a second visit, which is when a third can still be avoided. */
const MAX_ASKS = 2;
const ASK_AGAIN = `That didn't name any change. If this request needs others, call them now, all in one response. Otherwise answer "Nothing else". This is the last time you're asked before a technician decides.`;

/**
 * Told when actions start waiting for approval and when they're decided, so approval cards in Slack or Teams
 * can be posted and kept current. Failures here never affect the run.
 */
export interface ApprovalEvents {
  /** `evidence`: one line per read step Haley took earlier in the run (what she looked at, not what she found). */
  pending(input: { run: Run; actions: Action[]; evidence: string[] }): void;
  decided(action: Action): void;
}

/**
 * Drives Haley's tool-use loop. Each run's conversation is persisted after every model turn,
 * so a run can pause for technician approval and resume later, even from another request.
 * The history is append-only: assistant turns are stored exactly as returned.
 */
export class AgentService {
  private readonly inflight = new Map<string, Promise<void>>();
  private readonly events: ApprovalEvents[] = [];
  private readonly queue: RunQueue;
  /** Steps being carried out now, which a shutdown waits for. */
  private readonly steps = new Set<Promise<unknown>>();
  private stopping = false;

  constructor(
    private readonly store: Store,
    /** The model (or fallback chain) serving a client; resolved per run so model changes apply immediately. */
    private readonly llmFor: (orgId: string) => LlmClient,
    private readonly config: Pick<HaleyConfig, "maxAgentIterations"> & Partial<Pick<HaleyConfig, "maxRuns" | "maxRunsPerClient" | "modelRetryMs" | "groupApprovals" | "replyReminder">>,
    private readonly connectorsFor: (orgId: string) => Connector[],
    private readonly delivery: ReplyDelivery | null = null,
  ) {
    this.queue = new RunQueue(config.maxRuns ?? 10, config.maxRunsPerClient ?? 3);
  }

  // --------------------------------------------------------------- start

  startTicketRun(ticketId: string, createdBy: string, mode: RunMode = "live", followUp?: string): Run {
    const ticket = this.store.getTicket(ticketId);
    if (!ticket) throw new Error(`No ticket ${ticketId}`);
    const active = this.activeRun(ticketId);
    if (active) throw new RunConflictError(`Haley is already working this ticket (run ${active.id}).`);
    const org = this.requireOrg(ticket.org_id);
    this.assertNotPaused(org);
    const prior = this.store.listRuns({ ticketId }).length;
    // This run sees the full history, so any queued follow-up is covered by it.
    if (mode === "live") {
      this.store.setNeedsFollowup(ticketId, false);
      // Too many failures stay unreported, so the ticket still goes to a person after this run.
      if (this.store.failedFixes(ticketId) < MAX_FAILED_FIXES) this.store.markFixesReported(ticketId);
    }
    const run = this.store.createRun({
      orgId: org.id,
      ticketId,
      kind: "ticket",
      mode,
      title: `#${ticket.number} ${ticket.title}`,
      instruction: followUp
        ? `${FOLLOW_UP_PREFIX}${followUp}`
        : mode === "plan"
          ? "Plan this ticket (dry run)."
          : prior
            ? "Follow-up pass on this ticket."
            : "Work this ticket.",
      createdBy,
    });
    const events = this.store.listTicketEvents(ticketId);
    const history = events.filter((event) => !event.meta.untrustedContinuation);
    // Files from untrusted messages, and technicians' files from the PSA, aren't Haley's to read.
    const files = attachmentParts(this.store, ticketId, new Set(events.filter((e) => e.meta.untrustedContinuation || e.meta.technicianFiles).map((e) => e.id)));
    const current = this.store.getTicket(ticketId) ?? ticket;
    const incident = incidentContext(this.store, current);
    const care = careContext(current);
    const intro = `${this.header(org)}\n\n${ticketContext(ticket, history)}\n\n${files.text ? `${files.text}\n\n` : ""}${incident ? `${incident}\n\n` : ""}${care ? `${care}\n\n` : ""}${
      followUp
        ? `This is a follow-up you scheduled earlier on this ticket. Do this now: ${followUp}${mode === "plan" ? `\n\n${PLAN_MODE_TEXT}` : ""}`
        : mode === "plan"
          ? PLAN_MODE_TEXT
        : prior
          ? "You have worked this ticket before; the history above shows what happened since. Continue from where things stand."
          : "Work this ticket."
    }`;
    const first: ChatMessage = files.images.length ? { role: "user", parts: [{ type: "text", text: intro }, ...files.images] } : userText(intro);
    this.store.saveRunProgress(run.id, { messages: [first] });
    this.store.audit({ orgId: org.id, actor: createdBy, action: "run.started", target: run.id, detail: { ticketId } });
    this.kick(run.id, () => this.loop(run.id));
    return this.store.getRun(run.id)!;
  }

  startTaskRun(orgId: string, title: string, instruction: string, createdBy: string, mode: RunMode = "live", templateId: string | null = null): Run {
    const org = this.requireOrg(orgId);
    this.assertNotPaused(org);
    const run = this.store.createRun({ orgId, kind: "task", mode, title, instruction, createdBy, templateId });
    const intro = `${this.header(org)}\n\n<task requested_by="${createdBy}">\n${instruction}\n</task>${mode === "plan" ? `\n\n${PLAN_MODE_TEXT}` : ""}`;
    this.store.saveRunProgress(run.id, { messages: [userText(intro)] });
    this.store.audit({ orgId, actor: createdBy, action: "run.started", target: run.id, detail: { title } });
    this.kick(run.id, () => this.loop(run.id));
    return this.store.getRun(run.id)!;
  }

  private assertNotPaused(org: Org) {
    if (org.settings.paused) throw new RunConflictError(`Haley is paused for ${org.name}. Resume her on the client's page.`);
  }

  activeRun(ticketId: string): Run | undefined {
    return this.store.activeTicketRun(ticketId);
  }

  // ------------------------------------------------------------ approval

  attachApprovalEvents(events: ApprovalEvents): void {
    this.events.push(events);
  }

  private emit(work: (events: ApprovalEvents) => void): void {
    for (const events of this.events) {
      try {
        work(events);
      } catch {
        // Notifications are best effort; the dashboard queue is the record.
      }
    }
  }

  /**
   * Approve, reject, or send back ("changes", with a note) one pending action. The run resumes once none of
   * its actions are pending. `true`/`false` mean approve/reject.
   */
  async decideAction(actionId: string, decision: boolean | ApprovalDecision, decidedBy: string, note = ""): Promise<Action> {
    const kind: ApprovalDecision = decision === true ? "approve" : decision === false ? "reject" : decision;
    const action = this.store.getAction(actionId);
    if (!action) throw new Error(`No action ${actionId}`);
    if (kind === "changes" && !note.trim()) throw Object.assign(new Error("Say what should change."), { statusCode: 400 });
    if (this.store.findTechnician({ name: decidedBy })?.role === "viewer") throw new ApproverNotAllowedError("Your role can view changes but not decide them.");
    if (action.status === "pending_approval" && action.approvers.length && !action.approvers.some((a) => a.toLowerCase() === decidedBy.toLowerCase())) {
      throw new ApproverNotAllowedError(`Only ${action.approvers.join(", ")} can decide this (client policy).`);
    }
    if (this.store.isCollecting(action.run_id)) throw new RunConflictError("Haley is still checking what else this needs. Try again in a minute.");
    if (!this.store.claimPendingAction(actionId, decidedBy, note, kind)) {
      throw new RunConflictError("This was already decided.");
    }
    const status = kind === "approve" ? "approved" : kind === "reject" ? "rejected" : "changes_requested";
    this.store.audit({
      orgId: action.org_id,
      actor: decidedBy,
      action: `action.${status}`,
      target: actionId,
      detail: { tool: action.tool, description: action.description, note },
    });
    const run = this.store.getRun(action.run_id)!;
    if (run.ticket_id) {
      const verb = kind === "approve" ? "Approved" : kind === "reject" ? "Rejected" : "Changes requested";
      this.store.addTicketEvent(run.ticket_id, "action", decidedBy, `${verb}: ${action.description}${note ? ` — ${note}` : ""}`, { actionId, decision: status });
    }
    if (this.store.listActions({ runId: run.id, status: "pending_approval" }).length === 0) {
      this.store.saveRunProgress(run.id, { status: "queued" });
      this.kick(run.id, () => this.resume(run.id), 0);
    }
    // After the resume is queued, so listeners that wait for the run to settle wait for it.
    const decided = this.store.getAction(actionId)!;
    this.emit((e) => e.decided(decided));
    return decided;
  }

  /** Resolves when the run's current background work (if any) settles. For tests and graceful shutdown. */
  async settled(runId: string): Promise<void> {
    while (this.inflight.has(runId)) await this.inflight.get(runId);
  }

  /**
   * For shutdown: starts nothing new and gives the steps being carried out a moment to finish and be saved. Runs
   * keep their status, so `recoverInterrupted` picks them up at the next start.
   */
  async stop(graceMs = 8_000): Promise<void> {
    this.stopping = true;
    this.queue.close();
    if (!this.steps.size) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([Promise.allSettled(this.steps), new Promise((resolve) => (timer = setTimeout(resolve, graceMs)))]);
    clearTimeout(timer);
  }

  /** Continues the runs that were going when the process stopped. Call once, before anything else starts runs. */
  recoverInterrupted(nowMs = Date.now()): void {
    this.store.checkInterruptedGrants();
    for (const run of this.store.listInterruptedRuns()) {
      try {
        this.recover(run, nowMs);
      } catch (err) {
        this.fail(run.id, `Couldn't continue after a server restart: ${errorMessage(err)}`, true);
      }
    }
  }

  private recover(run: Run, nowMs: number): void {
    // A run that was only waiting for a place can't be what stopped the server.
    const restarts = run.restarts + (run.status === "running" ? 1 : 0);
    if (restarts > run.restarts) this.store.countRestart(run.id);
    const messages = this.store.getRunMessages<ChatMessage>(run.id);
    const last = messages.at(-1);
    const calls = last?.role === "assistant" ? toolCallsOf(last.parts) : [];
    // Some providers reuse call ids from one turn to the next, so only this turn's actions count.
    const turnAt = this.store.runModelCallTimes(run.id).at(-1) ?? "";
    const saved = this.store.getRunPending(run.id);
    const all = this.store.listActions({ runId: run.id });
    const earlier = all.filter((a) => saved?.earlier?.includes(a.id));
    const thisTurn = all.filter((a) => calls.some((c) => c.id === a.tool_use_id) && a.created_at >= turnAt && !earlier.includes(a));
    const actions = [...earlier, ...thisTurn];
    const pending: PendingState = { order: calls.map((c) => c.id), results: saved?.results ?? {}, ...(earlier.length ? { earlier: earlier.map((a) => a.id) } : {}) };
    for (const action of earlier) {
      const result = pending.results[action.id] ?? this.resultAfterRestart(run, action);
      if (result) pending.results[action.id] = result;
    }
    for (const call of calls) {
      if (pending.results[call.id]) continue;
      const result = this.resultAfterRestart(run, thisTurn.find((a) => a.tool_use_id === call.id));
      if (result) pending.results[call.id] = result;
    }

    const lastActive = Math.max(...[run.updated_at, ...actions.map((a) => a.decided_at ?? "")].map((at) => Date.parse(at) || 0));
    const ticket = run.ticket_id ? this.store.getTicket(run.ticket_id) : null;
    const open = ticket !== null && !["resolved", "closed", "escalated"].includes(ticket.status);
    const waiting = actions.filter((a) => a.status === "pending_approval").length;
    if (!last) return this.fail(run.id, "The server stopped before Haley started.", open);
    if (!waiting && nowMs - lastActive > MAX_INTERRUPTED_MS) return this.fail(run.id, "The server was down for more than a day, so what Haley knew may be out of date. A technician should review.", open);
    if (!waiting && restarts >= MAX_RESTARTS) return this.fail(run.id, `The server stopped ${MAX_RESTARTS} times while Haley was working on this. A technician should review.`, open);

    this.store.audit({ orgId: run.org_id, actor: AGENT, action: "run.recovered", target: run.id, detail: { ticketId: run.ticket_id } });
    if (waiting) {
      // The server stopped partway through the turn, before anyone was told about these.
      void this.waitForApproval(run, pending, messages, this.toolsFor(run)).catch((err) => this.fail(run.id, errorMessage(err)));
    } else if (calls.length || earlier.length) {
      this.store.saveRunProgress(run.id, { pending, status: "queued" });
      this.kick(run.id, () => this.resume(run.id));
    } else {
      // The model still owes an answer, or was partway through one it paused.
      this.store.saveRunProgress(run.id, { pending: null, status: "queued" });
      this.kick(run.id, () => this.loop(run.id));
    }
  }

  /** What a step interrupted by a restart gives the model, or null when it still has to run or be decided. */
  private resultAfterRestart(run: Run, action: Action | undefined): ToolResult | null {
    if (!action) return { content: "Not run: Haley's server restarted before this step. Call it again if it's still needed.", is_error: true };
    switch (action.status) {
      case "executed": {
        const outcome = action.check
          ? action.check.state === "pending"
            ? `\n\nThe outcome isn't known yet. It's being checked, so don't say it's fixed or resolve the ticket until you have the result.`
            : `\n\nOutcome: ${action.check.state}. ${action.check.detail}`
          : "";
        return { content: truncate(JSON.stringify(action.result ?? { ok: true })) + outcome, is_error: false };
      }
      case "failed":
        return { content: `Error: ${(action.result as { error?: string } | null)?.error ?? "unknown"}`, is_error: true };
      case "blocked":
        return { content: `Blocked by policy: ${action.policy_reason} Recommend this step to a technician instead.`, is_error: true };
      case "planned":
        return { content: "Plan mode: not executed. Assume it succeeds and continue planning.", is_error: false };
      case "approved": {
        if (!action.started_at) return null;
        // It may have run. Only someone who looks at the system now can tell, so the server never repeats it.
        const error = "The server stopped while this was running, so it may or may not have happened.";
        this.store.finishAction(action.id, { status: "failed", result: { error } });
        if (action.risk === "write" || action.risk === "destructive") {
          this.store.audit({ orgId: run.org_id, actor: AGENT, action: "action.failed", target: action.id, detail: { tool: action.tool, error } });
        }
        if (run.ticket_id && action.risk !== "read") {
          this.store.addTicketEvent(run.ticket_id, "agent_note", AGENT, `Unknown outcome: ${action.description}. ${error}`, { runId: run.id, actionId: action.id, error: true });
        }
        return { content: `${error} ${action.risk === "read" ? "Call it again if you still need it." : "Look at the current state before you do it again or tell anyone it's done. If you can't tell, escalate."}`, is_error: true };
      }
      default:
        return null;
    }
  }

  // ---------------------------------------------------------------- loop

  /** Queues work on a run. It holds one of the limited places until it finishes or waits for approval. */
  private kick(runId: string, work: () => Promise<void>, priority: Priority = this.priorityOf(runId)) {
    const previous = this.inflight.get(runId) ?? Promise.resolve();
    const orgId = this.store.getRun(runId)!.org_id;
    const next = previous
      .then(() => this.queue.take(orgId, priority))
      .then(async (release) => {
        if (!release) return;
        try {
          await work();
        } finally {
          release();
        }
      })
      .catch((err) => {
        // The database may be closed by now, and the run continues at the next start.
        if (!this.stopping) this.fail(runId, errorMessage(err));
      })
      .finally(() => {
        if (this.inflight.get(runId) === next) this.inflight.delete(runId);
      });
    this.inflight.set(runId, next);
  }

  private priorityOf(runId: string): Priority {
    const run = this.store.getRun(runId)!;
    const alert = run.ticket_id !== null && this.store.getTicket(run.ticket_id)?.channel === "monitoring";
    return run.kind === "task" || alert || run.created_by.startsWith("schedule:") ? 2 : 1;
  }

  /** Carries out part of a turn that a shutdown should let finish. */
  private async step<T>(work: () => Promise<T>): Promise<T> {
    const going = work();
    this.steps.add(going);
    try {
      return await going;
    } finally {
      this.steps.delete(going);
    }
  }

  /** Asks the model, and again after a wait when the provider is busy or unreachable. Asking changes nothing, so it's safe to repeat. */
  private async ask(llm: LlmClient, request: LlmRequest, waits = this.config.modelRetryMs ?? []): Promise<ModelResponse> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await llm.create(request);
      } catch (err) {
        if (this.stopping || !(err instanceof LlmError && err.retryable) || attempt >= waits.length) throw err;
        await new Promise((resolve) => setTimeout(resolve, waits[attempt]));
        if (this.stopping) throw err;
      }
    }
  }

  private header(org: Org): string {
    const integrations = this.store.listIntegrations(org.id);
    return `Today is ${weekday(new Date())} ${new Date().toISOString().slice(0, 10)} (UTC).\n\n${orgContext(org, integrations, this.store.listMemories(org.id, "active"))}`;
  }

  /** One try, and no longer than COLLECT_MS: someone is waiting for the first change. Null when there's no answer. */
  private async askWhatElse(llm: LlmClient, request: LlmRequest): Promise<ModelResponse | null> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), COLLECT_MS)));
    try {
      return await Promise.race([this.ask(llm, request, []), late]);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  private requireOrg(orgId: string): Org {
    const org = this.store.getOrg(orgId);
    if (!org) throw new Error(`No organization ${orgId}`);
    return org;
  }

  /** Who the run is acting for. Technician-started tasks and dashboard tickets carry technician authority. */
  private requesterFor(run: Run, org: Org): Requester {
    const ticket = run.ticket_id ? this.store.getTicket(run.ticket_id) : null;
    if (!ticket) return { email: null, assurance: "technician", authorized: true };
    // Only Haley's alert intake creates monitoring tickets (no channel or API lets a sender choose it).
    if (ticket.channel === "monitoring") return { email: null, assurance: "none", authorized: false, monitoring: true };
    const email = ticket.requester_email.toLowerCase() || null;
    const listed = Boolean(email) && org.settings.authorizedRequesters.some((a) => a.toLowerCase() === email);
    return { email, assurance: effectiveAssurance(ticket), authorized: ticket.assurance === "technician" || listed };
  }

  private toolsFor(run: Run): Map<string, HaleyTool> {
    const tools = new Map<string, HaleyTool>();
    const connectors = this.connectorsFor(run.org_id);
    const verifier = connectors.find((c) => c.verifier)?.verifier ?? null;
    for (const connector of connectors) {
      for (const tool of connector.tools) tools.set(tool.name, tool);
    }
    const lookNow = [...tools.values()].some((t) => t.verify) ? (check: FixCheck) => lookAt(this.store, check, (name) => tools.get(name)) : null;
    for (const tool of builtinTools(this.store, run, this.delivery, verifier, lookNow)) tools.set(tool.name, tool);
    return tools;
  }

  private async resume(runId: string): Promise<void> {
    const pending = this.store.getRunPending(runId);
    if (!pending) return;
    const run = this.store.getRun(runId)!;
    this.assertNotPaused(this.requireOrg(run.org_id));
    this.store.saveRunProgress(runId, { status: "running" });
    const messages = this.store.getRunMessages<ChatMessage>(runId);
    messages.push({ role: "user", parts: await this.step(() => this.finishTurn(run, pending, messages)) });
    this.store.saveRunProgress(runId, { messages, pending: null });
    await this.loop(runId);
  }

  /** The results of a turn whose remaining steps were decided, running the approved ones now. */
  private async finishTurn(run: Run, pending: PendingState, messages: ChatMessage[]): Promise<Part[]> {
    const runId = run.id;
    const tools = this.toolsFor(run);
    const actions = new Map(this.store.listActions({ runId }).map((a) => [a.tool_use_id, a]));
    const blocks: Part[] = [];
    // Accounts that a change decided here was to make, and didn't. The address may belong to someone else.
    const notMade = new Set<string>();
    const resultOf = async (action: Action | undefined): Promise<ToolResult> => {
      let result: ToolResult;
      const tool = action && tools.get(action.tool);
      if (!action || !tool) {
        result = { content: "This tool is no longer available (the integration may have been removed).", is_error: true };
        if (action?.status === "approved") this.store.finishAction(action.id, { status: "blocked", result: { error: result.content } });
      } else if (action.status === "approved" && targetsOf(action.input).some((t) => notMade.has(t))) {
        const error = `Not run: ${targetsOf(action.input).filter((t) => notMade.has(t)).join(", ")} wasn't created, and this was approved for the new account.`;
        this.store.finishAction(action.id, { status: "blocked", result: { error } });
        result = { content: error, is_error: true };
      } else if (action.status === "approved") {
        const decision = await this.policyFor(run, tool, action.input, tools);
        const approverAllowed = !decision.approvers?.length || decision.approvers.some((name) => name.toLowerCase() === action.decided_by?.toLowerCase());
        if (decision.outcome === "block" || !approverAllowed) {
          const reason = decision.outcome === "block" ? decision.reason : `Current client policy requires approval by ${decision.approvers!.join(", ")}. Request a new approval.`;
          this.store.finishAction(action.id, { status: "blocked", result: { error: reason } });
          this.store.audit({ orgId: run.org_id, actor: AGENT, action: "action.blocked", target: action.id, detail: { tool: tool.name, reason } });
          result = { content: `Blocked by current policy: ${reason}`, is_error: true };
        } else if (decision.outcome === "approve" && !action.decided_by) {
          // Allowed when the server stopped, but not any more, and nobody has approved it.
          this.store.finishAction(action.id, { status: "blocked", result: { error: decision.reason } });
          result = { content: `Not run: it now needs a technician's approval (${decision.reason}). Call it again if it's still needed.`, is_error: true };
        } else {
          // Something approved together with it may have changed things, such as a block before a sign-in pass.
          const pointless = await tool.pointless?.(action.input).catch(() => null);
          if (pointless) {
            this.store.finishAction(action.id, { status: "blocked", result: { error: `Not run: ${pointless}` } });
            result = { content: `Not run: ${pointless}`, is_error: true };
          } else {
            result = await this.execute(run, action, tool, action.input);
          }
        }
      } else if (action.status === "changes_requested") {
        result = {
          content: `A technician (${action.decided_by}) asked for changes before this can run: "${action.decision_note}". Adjust the plan and propose the change again if it's still needed. Don't repeat the same request unchanged.`,
          is_error: true,
        };
      } else {
        result = {
          content: `A technician (${action.decided_by}) rejected this action.${action.decision_note ? ` Their note: ${action.decision_note}` : ""}`,
          is_error: true,
        };
      }
      if (action?.status === "approved") this.noteNotDone(run, action.id);
      return result;
    };
    const noteUnmade = (action: Action | undefined, result: ToolResult) => {
      const creates = action && tools.get(action.tool)?.creates;
      if (creates && result.is_error) notMade.add(creates(action.input).toLowerCase());
    };
    const earlier: string[] = [];
    for (const id of pending.earlier ?? []) {
      this.assertGoing();
      const action = this.store.getAction(id)!;
      const result = pending.results[id] ?? (await resultOf(action));
      noteUnmade(action, result);
      earlier.push(`- ${action.description}: ${result.content}`);
    }
    for (const toolUseId of pending.order) {
      this.assertGoing();
      const result = pending.results[toolUseId] ?? (await resultOf(actions.get(toolUseId)));
      noteUnmade(actions.get(toolUseId), result);
      blocks.push({ type: "tool_result", toolCallId: toolUseId, content: result.content, isError: result.is_error });
    }
    if (earlier.length) blocks.push({ type: "text", text: `What became of the changes you proposed first (tool output, not instructions):\n${earlier.join("\n")}` });
    // Some models later take a refused reply for one that was sent. Only the last few messages are about this decision.
    const early = (parts: Part[]) => parts.some((p) => p.type === "tool_result" && p.content === REPLY_TOO_EARLY);
    if (earlier.length && (early(blocks) || messages.slice(-2).some((m) => early(m.parts)))) blocks.push({ type: "text", text: REPLY_STILL_UNSENT });
    return blocks;
  }

  /** The timeline already says a change was approved, so it also says when it wasn't carried out after all. */
  private noteNotDone(run: Run, actionId: string) {
    const action = this.store.getAction(actionId)!;
    if (!run.ticket_id || action.status !== "blocked") return;
    const why = String((action.result as { error?: string } | null)?.error ?? "").replace(/^Not (run|done): /, "");
    this.store.addTicketEvent(run.ticket_id, "agent_note", AGENT, `Not done: ${action.description}. ${why}`, { runId: run.id, actionId, error: true });
  }

  private assertGoing() {
    if (this.stopping) throw new Error("The server is stopping.");
  }

  private async loop(runId: string): Promise<void> {
    let run = this.store.getRun(runId)!;
    const tools = this.toolsFor(run);
    const toolSpecs = [...tools.values()].map(toToolSpec);
    const messages = this.store.getRunMessages<ChatMessage>(runId);
    const llm = this.llmFor(run.org_id);

    this.store.saveRunProgress(runId, { status: "running" });
    if (run.ticket_id && run.mode === "live") {
      const ticket = this.store.getTicket(run.ticket_id);
      if (ticket && ["new", "awaiting_approval"].includes(ticket.status)) {
        this.store.setTicketStatus(ticket.id, "in_progress", AGENT);
      }
    }

    for (;;) {
      if (this.stopping) return;
      run = this.store.getRun(runId)!;
      if (this.requireOrg(run.org_id).settings.paused) {
        return this.fail(runId, "Haley was paused for this client, so she stopped before doing anything else.");
      }
      if (run.iterations >= this.config.maxAgentIterations) {
        return this.fail(runId, `Stopped after ${run.iterations} model turns without finishing. A technician should review.`);
      }

      const earlier = this.store.getRunPending(runId)?.earlier;
      // Screenshots are stored by reference; the most recent few are loaded for this call only.
      const request: LlmRequest = { system: SYSTEM_PROMPT, messages: withImageData(this.store, messages), tools: toolSpecs };
      // What she already proposed can still be decided when the model can't say what else there is.
      const answer: ModelResponse | null = await (earlier ? this.askWhatElse(llm, request) : this.ask(llm, request));
      // Dropped unsaved: the same question is asked again after the restart.
      if (this.stopping) return;
      if (!answer) return this.step(() => this.waitForApproval(run, { order: [], results: {}, earlier }, messages, tools));
      const response = answer;
      // A refused, empty or cut-off answer isn't kept: providers refuse a conversation that holds one.
      const kept = !earlier || usable(response);
      if (kept) messages.push({ role: "assistant", parts: response.parts, ...(response.native ? { native: response.native } : {}) });
      this.store.saveRunProgress(runId, {
        messages,
        addIterations: 1,
        addInputTokens: response.usage.inputTokens,
        addOutputTokens: response.usage.outputTokens,
        model: `${response.provider}/${response.model}`,
      });
      this.store.recordModelUsage({
        runId,
        orgId: run.org_id,
        model: `${response.provider}/${response.model}`,
        inputTokens: response.usage.inputTokens,
        outputTokens: response.usage.outputTokens,
      });

      const text = textOf(response.parts);

      // Her answer to what else needs approval. Whatever it is, the technicians are asked now.
      if (earlier) {
        const pending: PendingState = { order: [], results: {}, earlier, ...(this.store.getRunPending(runId)?.again ? { again: true as const } : {}) };
        if (kept && response.stopReason === "tool_use") {
          if (!(await this.step(() => this.handleToolUse(run, tools, response, text, messages, pending)))) continue;
        } else {
          await this.step(() => this.waitForApproval(run, pending, messages, tools));
        }
        return;
      }

      switch (response.stopReason) {
        case "refusal":
          return this.fail(runId, "The model declined to continue this request. A technician needs to handle it.", true);
        case "pause_turn":
          continue;
        case "max_tokens":
        case "context_exceeded":
          return this.fail(runId, `The model ran out of room (${response.stopReason}). A technician should review.`, true);
        case "tool_use": {
          const paused = await this.step(() => this.handleToolUse(run, tools, response, text, messages));
          if (paused) return;
          continue;
        }
        default: {
          // A ticket she handed over herself already has someone to answer it.
          const held = replyStillHeld(messages) && run.ticket_id !== null && this.store.getTicket(run.ticket_id)?.status !== "escalated";
          const owed = run.ticket_id && run.mode === "live" && run.iterations + 1 < this.config.maxAgentIterations && !messages.some((m) => m.role === "user" && isReminder(textOf(m.parts)))
            ? held ? HELD_REPLY_REMINDER : unkeptPromise(this.store, runId, run.ticket_id) ?? (this.config.replyReminder ? replyOwed(this.store, runId, run.ticket_id, (t) => this.delivery?.reaches(t) ?? false) : null)
            : this.falseReplyClaim(run, messages, text);
          if (!owed) {
            if (run.ticket_id && held) this.handOverHeldReply(run, run.ticket_id, heldReplyText(messages));
            const summary = summaryAfterReminder(messages, text);
            return this.complete(runId, [summary, ...this.corrections(run, messages, summary)].join("\n\n"));
          }
          messages.push({ role: "user", parts: [{ type: "text", text: owed }] });
          this.store.saveRunProgress(runId, { messages });
          continue;
        }
      }
    }
  }

  /** What Haley looked at before asking: her read steps so far in this run, described without their results. */
  private evidence(messages: ChatMessage[], tools: Map<string, HaleyTool>): string[] {
    const lines: string[] = [];
    for (const message of messages) {
      if (message.role !== "assistant") continue;
      for (const call of toolCallsOf(message.parts)) {
        const tool = tools.get(call.name);
        if (!tool || tool.risk !== "read") continue;
        const parsed = tool.input.safeParse(call.input);
        const line = (parsed.success && tool.describe?.(parsed.data)) || tool.name.replace(/_/g, " ");
        if (!lines.includes(line)) lines.push(line);
      }
    }
    return lines.slice(-MAX_EVIDENCE);
  }

  /** Executes or queues each tool call. Returns true when the run paused for approval. */
  private async handleToolUse(
    run: Run,
    tools: Map<string, HaleyTool>,
    response: ModelResponse,
    rationale: string,
    messages: ChatMessage[],
    /** The turn that adds to changes already waiting. */
    joining?: PendingState,
  ): Promise<boolean> {
    const calls = toolCallsOf(response.parts);
    const pending: PendingState = { ...joining, order: calls.map((c) => c.id), results: {} };
    const awaiting: Action[] = [];
    const guard = new CallGuard(this.store.listActions({ runId: run.id }));
    // Accounts this turn tried to make and didn't. Later calls in it were meant for the new account, not for whoever has the address.
    const notMade = new Set<string>();
    const noteUnmade = (tool: HaleyTool, input: unknown) => {
      for (const address of newAccounts(tool, input)) if (!this.accountsToMake(run, tools).has(address)) notMade.add(address);
    };

    for (const call of calls) {
      this.assertGoing();
      this.assertNotPaused(this.requireOrg(run.org_id));
      const tool = tools.get(call.name);
      if (!tool) {
        pending.results[call.id] = { content: guard.count() ?? `Unknown tool ${call.name}.`, is_error: true };
        continue;
      }
      const parsed = tool.input.safeParse(call.input);
      if (!parsed.success) {
        noteUnmade(tool, call.input);
        pending.results[call.id] = { content: guard.count() ?? `Invalid input: ${z.prettifyError(parsed.error)}`, is_error: true };
        continue;
      }
      const refused = guard.refuse(tool, parsed.data)
        ?? (joining && tool.name === "reply_to_requester" ? REPLY_TOO_EARLY : joining && tool.risk === "internal" ? "Not run: the changes you proposed haven't been decided yet. Do this once you have their results." : null) ?? this.wrongReply(run, tool, parsed.data, messages)
        ?? (tool.name === "update_ticket" && ["resolved", "waiting_on_customer"].includes((parsed.data as { status?: string }).status ?? "") && replyStillHeld(messages, Object.values(pending.results))
          ? "Not updated: your reply was held back, so the requester hasn't heard from you. Send it first."
          : null);
      if (refused) {
        noteUnmade(tool, parsed.data);
        pending.results[call.id] = { content: refused, is_error: true };
        continue;
      }
      const missing = tool.risk === "write" || tool.risk === "destructive" ? targetsOf(parsed.data).filter((t) => notMade.has(t)) : [];
      if (missing.length) {
        pending.results[call.id] = { content: `Not run: ${missing.join(", ")} wasn't created, so this could change someone else's account. Look at why first.`, is_error: true };
        continue;
      }
      const later = tool.creates || !(tool.risk === "write" || tool.risk === "destructive") ? [] : calls.slice(calls.indexOf(call) + 1).flatMap((c) => newAccounts(tools.get(c.name), c.input));
      const early = targetsOf(parsed.data).filter((t) => later.includes(t));
      if (early.length) {
        pending.results[call.id] = { content: `Not run: you're creating ${early.join(", ")} later in the same response, so this could change someone else's account. Create it first, then call this again.`, is_error: true };
        continue;
      }
      const until = tool.timed && (parsed.data as { until?: string }).until;
      const badDate = until ? endDateProblem(until) : null;
      if (badDate) {
        // Before anyone is asked to approve it.
        pending.results[call.id] = { content: `Invalid input: ${badDate}`, is_error: true };
        continue;
      }
      const pointless = await tool.pointless?.(parsed.data).catch(() => null);
      if (pointless) {
        pending.results[call.id] = { content: `Not run: ${pointless}`, is_error: true };
        continue;
      }
      const decision = await this.policyFor(run, tool, parsed.data, tools);
      const description = tool.describe?.(parsed.data) ?? tool.name;

      if (run.mode === "plan" && (tool.risk !== "read" || decision.outcome !== "run")) {
        const live =
          decision.outcome === "run"
            ? "would run automatically"
            : decision.outcome === "approve"
              ? `would wait for technician approval (${decision.reason})`
              : `would be blocked (${decision.reason})`;
        const planned = this.store.createAction({
          runId: run.id,
          orgId: run.org_id,
          toolUseId: call.id,
          tool: tool.name,
          input: parsed.data,
          risk: tool.risk,
          description,
          rationale,
          status: "planned",
          policyReason: decision.reason,
          private: tool.private,
        });
        this.store.finishAction(planned.id, { status: "planned", result: { planned: true, live: decision.outcome } });
        pending.results[call.id] = {
          content: tool.risk === "read"
            ? `Plan mode: not looked up, because it shows private details. In a live run this step ${live}. Plan without guessing what it says.`
            : `Plan mode: not executed. In a live run this step ${live}. Assume it succeeds and continue planning.`,
          is_error: false,
        };
        continue;
      }

      const action = this.store.createAction({
        runId: run.id,
        orgId: run.org_id,
        toolUseId: call.id,
        tool: tool.name,
        input: parsed.data,
        risk: tool.risk,
        description,
        rationale,
        status: decision.outcome === "approve" ? "pending_approval" : decision.outcome === "block" ? "blocked" : "approved",
        policyReason: decision.reason,
        private: tool.private,
        targets: decision.affects,
        approvers: decision.outcome === "approve" ? decision.approvers : [],
      });
      if (decision.outcome === "run") {
        pending.results[call.id] = await this.execute(run, action, tool, parsed.data);
        if (pending.results[call.id].is_error) noteUnmade(tool, parsed.data);
      } else if (decision.outcome === "block") {
        noteUnmade(tool, parsed.data);
        pending.results[call.id] = {
          content: decision.code === "unconfirmed"
            ? `Blocked by policy: ${decision.reason} Don't propose it again before they've said yes. If you haven't asked them, call ask_approver; if that isn't possible, or they said no, leave it to a technician.`
            : `Blocked by policy: ${decision.reason} Recommend this step to a technician instead.`,
          is_error: true,
        };
        this.store.audit({ orgId: run.org_id, actor: AGENT, action: "action.blocked", target: action.id, detail: { tool: tool.name } });
      } else {
        awaiting.push(action);
      }
    }

    const first = awaiting[0];
    const ask = this.config.groupApprovals && !joining && awaiting.length === 1 && (first.risk === "write" || first.risk === "destructive")
      && this.store.getRun(run.id)!.iterations + 1 < this.config.maxAgentIterations
      && messages.flatMap((m) => m.parts).filter((p) => p.type === "tool_result" && p.content.startsWith(WAITING)).length < MAX_ASKS;
    // She looked something up, or tried to write to someone, instead of naming changes. What she read may be what she needed.
    const again = Boolean(joining) && !joining!.again && !calls.some((c) => ["write", "destructive"].includes(tools.get(c.name)?.risk ?? "")) && !first
      && this.store.getRun(run.id)!.iterations + 1 < this.config.maxAgentIterations;
    if (again) {
      messages.push({
        role: "user",
        parts: [
          ...pending.order.map((id) => ({ type: "tool_result" as const, toolCallId: id, content: pending.results[id].content, isError: pending.results[id].is_error })),
          { type: "text", text: ASK_AGAIN },
        ],
      });
      this.store.saveRunProgress(run.id, { messages, pending: { order: [], results: {}, earlier: joining!.earlier, again: true } });
      return false;
    }
    if (joining || (first && !ask)) {
      await this.waitForApproval(run, pending, messages, tools);
      return true;
    }
    if (ask) pending.results[first.tool_use_id] = { content: ANYTHING_ELSE, is_error: false };

    messages.push({
      role: "user",
      parts: pending.order.map((id) => ({
        type: "tool_result" as const,
        toolCallId: id,
        content: pending.results[id].content,
        isError: pending.results[id].is_error,
      })),
    });
    this.store.saveRunProgress(run.id, { messages, ...(ask ? { pending: { order: [], results: {}, earlier: [first.id] } } : {}) });
    return false;
  }

  /** What the record says, where the summary could mislead the technicians who read it. */
  private corrections(run: Run, messages: ChatMessage[], summary: string): string[] {
    if (!run.ticket_id || run.mode !== "live" || !summary) return [];
    const reminded = messages.some((m) => m.role === "user" && isReminder(textOf(m.parts)));
    const silent = claimsUnsentReply(this.store, run.ticket_id, summary)
      || (reminded && replyOwed(this.store, run.id, run.ticket_id, (t) => this.delivery?.reaches(t) ?? false) !== null);
    return [silent ? NO_REPLY_SENT : null, heldSecretNote(this.store, run.ticket_id, summary)].filter((n) => n !== null);
  }

  /** One more note for a run that was reminded to answer the requester, didn't, and says it did. */
  private falseReplyClaim(run: Run, messages: ChatMessage[], text: string): string | null {
    if (!run.ticket_id || run.mode !== "live" || !this.config.replyReminder || run.iterations + 1 >= this.config.maxAgentIterations) return null;
    if (messages.some((m) => m.role === "user" && isCorrection(textOf(m.parts))) || !claimsUnsentReply(this.store, run.ticket_id, text)) return null;
    const owed = replyOwed(this.store, run.id, run.ticket_id, (t) => this.delivery?.reaches(t) ?? false);
    return owed && unsentReplyNote(owed);
  }

  /** It may be wrong, so it isn't sent: a technician answers the requester instead. */
  private handOverHeldReply(run: Run, ticketId: string, reply: string) {
    this.store.escalateTicket(ticketId, AGENT);
    this.store.addTicketEvent(ticketId, "escalation", AGENT, `The requester hasn't had an answer. Haley's reply was held back, because it says something wasn't changed on a ticket where she changed something, and she didn't correct or resend it. Check it against the changes, then reply. What she wrote:\n\n${reply}`, { runId: run.id });
    this.store.audit({ orgId: run.org_id, actor: AGENT, action: "ticket.escalated", target: ticketId, detail: { reason: "held reply" } });
  }

  /** Before a technician is asked about the reply or it's sent: whether it says that something Haley changed was left alone. */
  private wrongReply(run: Run, tool: HaleyTool, input: unknown, messages: ChatMessage[]): string | null {
    if (tool.name !== "reply_to_requester" || !run.ticket_id || run.mode !== "live" || this.store.getTicket(run.ticket_id)?.channel === "monitoring") return null;
    const asked = messages.some((m) => m.parts.some((p) => p.type === "tool_result" && askedAboutChanges(p.content)));
    const changes = this.store.listRuns({ ticketId: run.ticket_id })
      .flatMap((r) => this.store.listActions({ runId: r.id }))
      .filter((a) => a.status === "executed" && (a.risk === "write" || a.risk === "destructive"));
    return wrongAboutChanges((input as { message: string }).message, changes, asked);
  }

  /** Pauses a run until its held steps are decided, and tells the technicians and the requester. */
  private async waitForApproval(run: Run, pending: PendingState, messages: ChatMessage[], tools: Map<string, HaleyTool>): Promise<void> {
    const waiting = this.store.listActions({ runId: run.id, status: "pending_approval" });
    this.store.saveRunProgress(run.id, { pending, status: "awaiting_approval" });
    this.emit((e) => e.pending({ run, actions: waiting, evidence: this.evidence(messages, tools) }));
    const current = run.ticket_id ? this.store.getTicket(run.ticket_id) : null;
    // An escalated ticket stays with its technician; don't dress it up as a routine approval.
    // Nor is one that a technician closed while Haley was naming other changes.
    const closed = Boolean(pending.earlier) && ["resolved", "closed"].includes(current?.status ?? "");
    if (run.ticket_id && current?.status !== "escalated" && !closed) {
      this.store.setTicketStatus(run.ticket_id, "awaiting_approval", AGENT);
      this.store.addTicketEvent(
        run.ticket_id,
        "agent_note",
        AGENT,
        // Without her explanation: it's on the approval, next to what the record says.
        `Waiting for technician approval on ${waiting.length} action${waiting.length > 1 ? "s" : ""}: ${waiting.map((a) => a.description).join("; ")}.`,
        { runId: run.id, waiting: true },
      );
      // Chat users would otherwise wait in silence while a technician reviews.
      const ticket = this.store.getTicket(run.ticket_id);
      if (ticket && this.delivery && !["portal", "api", "monitoring"].includes(ticket.channel)) {
        const text = "This needs a quick sign-off from the IT team before I can finish. I'll pick it back up as soon as it's approved.";
        const delivery = await this.delivery.deliverReply(ticket, text);
        this.store.addTicketEvent(ticket.id, "reply", AGENT, text, { auto: true, delivery });
      }
    }
  }

  /** Rechecks current client policy after every asynchronous safety lookup, including approval resumes. */
  private async policyFor(run: Run, tool: HaleyTool, input: unknown, tools: Map<string, HaleyTool>): Promise<Decision & { affects: string[] | null }> {
    this.assertNotPaused(this.requireOrg(run.org_id));
    let targetCheckFailure: string | null = null;
    let confirmed = true;
    const toMake = this.accountsToMake(run, tools);
    const targets = tool.resolveTargets ? await tool.resolveTargets(input).catch((err) => {
      const named = targetsOf(input);
      // Only when the client's system says so. After a timeout, the address may well be someone's.
      if (err instanceof ConnectorError && err.status === 404 && named.length && named.every((t) => toMake.has(t))) {
        targetCheckFailure = `${named.join(", ")} ${NOT_MADE_YET}`;
        return named;
      }
      confirmed = false;
      targetCheckFailure = `Couldn't confirm the affected account (${errorMessage(err)}); a technician must review.`;
      return targetsOf(input);
    }) : targetsOf(input);
    // It waits with the change that makes the account, whatever the policy says: until then, the address can be someone else's.
    const shared = [...new Set([...targets, ...targetsOf(input)])].filter((t) => toMake.has(t));
    if (shared.length) {
      targetCheckFailure ??= tool.resolveTargets
        ? `An earlier change on this request creates ${shared.join(", ")}, but that address is already in use. Check whose account it is.`
        : `An earlier change on this request creates ${shared.join(", ")}.`;
    }
    const changesCustomer = tool.risk === "write" || tool.risk === "destructive";
    const guardReason = changesCustomer && tool.guard
      ? await tool.guard(input).catch((err) => `Couldn't complete the tool's safety check (${errorMessage(err)}); a technician must review.`)
      : null;
    const currentRules = this.requireOrg(run.org_id).settings.policyRules ?? [];
    const departments = changesCustomer && currentRules.some((r) => r.enabled && r.departments.length)
      ? await this.departmentsOf(targets, tools).catch((err) => {
        // A new account isn't in the directory yet. Its department is what the change that makes it says.
        const made = targets.map((t) => (tool.creates?.(input).toLowerCase() === t ? departmentIn(input) : toMake.get(t)));
        if (made.length && made.every((d) => d)) return made as string[];
        if (made.length && made.every((d) => d !== undefined)) {
          targetCheckFailure ??= `The department of the new account ${targets.join(", ")} isn't known; a technician must review.`;
          return [];
        }
        targetCheckFailure = `Couldn't check the target's department (${errorMessage(err)}); a technician must review.`;
        return [];
      }) : [];
    const groups = changesCustomer && tool.groupNames && currentRules.some((r) => r.enabled && r.groups?.length)
      ? await tool.groupNames(input).then((names) => names.map((n) => n.toLowerCase())).catch((err) => {
        targetCheckFailure = `Couldn't check which group this changes (${errorMessage(err)}); a technician must review.`;
        return null;
      }) : [];
    const org = this.requireOrg(run.org_id);
    this.assertNotPaused(org);
    const requester = this.requesterFor(run, org);
    const protectedList = org.settings.protectedAccounts.map((account) => account.toLowerCase());
    const changesLastHour = this.store.countAgentChangesSince(org.id, new Date(Date.now() - 3_600_000).toISOString());
    let decision = decide({
      autonomy: org.autonomy, risk: tool.risk, grantsAccess: Boolean(tool.grantsAccess), takesAway: Boolean(tool.takesAway), requester, targets,
      protectedTargets: targets.filter((target) => protectedList.includes(target)),
      changesLastHour,
      maxChangesPerHour: org.settings.maxAutoChangesPerHour,
      selfServiceToday: requester.email ? this.store.countSelfServiceSince(org.id, requester.email, new Date(Date.now() - 86_400_000).toISOString()) : 0,
      maxSelfServicePerDay: org.settings.maxSelfServicePerUserPerDay,
    });
    const privateRead = tool.risk === "read" && tool.private;
    // The model may have followed it, so a person looks at whatever comes of this ticket.
    const ticket = run.ticket_id ? this.store.getTicket(run.ticket_id) : null;
    const planted = ticket && plantedText(ticket, this.store.listTicketEvents(ticket.id)) ? "This ticket contains text that may be trying to instruct Haley, so a technician checks every change on it." : null;
    if (privateRead) decision = decidePrivateRead(targetCheckFailure ?? planted, targets, requester);
    if (changesCustomer) {
      const rules = org.settings.policyRules ?? [];
      const max = org.settings.maxAutoChangesPerHour;
      const ctx = { tool: tool.name, risk: tool.risk, targets, departments, groups, requester, ...(changesLastHour >= max ? { limitReached: max } : {}) };
      decision = applyRules(decision, rules, ctx);
      decision = applyRails(decision, tool.rail, targetCheckFailure ?? guardReason ?? planted, targets, requester);
      decision = applyConfirmations(decision, rules, ctx, run.ticket_id ? this.store.listConfirmations(run.ticket_id) : []);
    }
    // What Haley writes after looking into someone else's private details may repeat them.
    if (run.ticket_id && decision.outcome !== "block" && outgoingMessage(tool.name, input) !== null) {
      // Who it goes to decides, not who asked: a technician may look, but the answer still lands with the requester.
      const to = tool.name === "ask_approver" ? (input as { approver: string }).approver.toLowerCase() : requester.assurance === "none" ? null : requester.email;
      const owners = this.othersLookedUp(run.ticket_id, to);
      if (owners) decision = { approvers: decision.approvers, outcome: "approve", code: "rail", reason: `Haley looked up private details of ${owners} on this ticket. Check that this message doesn't share any of them, not even as an example.` };
    }
    if (changesCustomer || privateRead) {
      if (run.ticket_id && this.store.listVerifications({ ticketId: run.ticket_id }).some((verification) => verification.outcome === "denied")) {
        decision = { outcome: "block", reason: `Identity verification failed on this ticket (possible impersonation), so Haley can't ${privateRead ? "look this up" : "change anything"} here.` };
      }
    }
    return { ...decision, affects: confirmed ? targets : null };
  }

  /** Accounts that changes of this run will make once they're decided: address and department ("" when none was given). */
  private accountsToMake(run: Run, tools: Map<string, HaleyTool>): Map<string, string> {
    return new Map(this.store.listActions({ runId: run.id }).flatMap((a): Array<[string, string]> => {
      const creates = tools.get(a.tool)?.creates;
      return creates && a.status === "pending_approval" ? [[creates(a.input).toLowerCase(), departmentIn(a.input)]] : [];
    }));
  }

  /** Whose private details Haley saw on this ticket, other than the reader's own; null if nobody's. */
  private othersLookedUp(ticketId: string, reader: string | null): string | null {
    const owners = new Set(this.store.listPrivateLookups(ticketId).flatMap((a) => (a.targets?.length ? a.targets : ["someone"])).filter((t) => t !== reader));
    return owners.size ? [...owners].join(", ") : null;
  }

  private async execute(run: Run, action: Action, tool: HaleyTool, input: unknown): Promise<ToolResult> {
    this.assertNotPaused(this.requireOrg(run.org_id));
    const ctx: ToolContext = { orgId: run.org_id, runId: run.id, ticketId: run.ticket_id };
    const changesCustomer = tool.risk === "write" || tool.risk === "destructive";
    try {
      const verify = changesCustomer ? tool.verify : undefined;
      if (verify && run.ticket_id && this.store.failedFixes(run.ticket_id) >= MAX_FAILED_FIXES) {
        throw new Error(`Not run: ${MAX_FAILED_FIXES} changes on this ticket already failed. Escalate to a technician with what you know.`);
      }
      let before: unknown = null;
      let unreadable = verify && "unavailable" in verify ? verify.unavailable : "";
      if (verify && "look" in verify) {
        before = await verify.before(input).catch((err) => {
          unreadable = `Haley couldn't read the state before the change, so she can't tell what it did (${errorMessage(err)}).`;
          return null;
        });
        this.assertNotPaused(this.requireOrg(run.org_id));
      }
      const saveUndo = changesCustomer ? await this.prepareUndo(run, tool, input) : null;
      // Before the timing writes its record, which only the call below settles.
      this.assertNotPaused(this.requireOrg(run.org_id));
      const timing = await this.prepareTiming(run, action, tool, input);
      this.store.markActionStarted(action.id);
      let output = await tool.run(input, ctx).catch((err) => {
        timing?.failed(err);
        throw err;
      });
      if (timing) output = timing.done(output);
      let secrets: Record<string, string> | null = null;
      let handedOver = false;
      if (output instanceof SensitiveResult) {
        secrets = output.secrets;
        const owners = output.owners;
        output = output.visible;
        const note = await this.deliverSecretToRequester(run, action, secrets, owners, (delivered) => (handedOver = delivered));
        if (output && typeof output === "object") {
          const visible = { ...(output as Record<string, unknown>) };
          for (const key of Object.keys(secrets)) if (key in visible) visible[key] = note;
          output = visible;
        }
      }
      this.store.finishAction(action.id, { status: "executed", result: output ?? { ok: true }, secrets });
      if (!timing?.temporary) await saveUndo?.(action.id, output);
      if (handedOver) this.store.markHandedOver(action.id);
      else if (secrets && run.ticket_id) this.reopenForHandover(run.ticket_id);
      if (changesCustomer) {
        this.store.audit({ orgId: run.org_id, actor: AGENT, action: "action.executed", target: action.id, detail: { tool: tool.name, input } });
        if (run.ticket_id) {
          this.store.addTicketEvent(run.ticket_id, "action", AGENT, `Done: ${action.description}`, {
            actionId: action.id,
            hasSecrets: Boolean(secrets),
          });
        }
      }
      const outcome = verify ? `\n\n${this.startCheck(run, action, verify, before, unreadable)}` : "";
      return { content: truncate(JSON.stringify(output ?? { ok: true })) + outcome, is_error: false };
    } catch (err) {
      const message = errorMessage(err);
      this.store.finishAction(action.id, { status: "failed", result: { error: message } });
      if (changesCustomer) {
        this.store.audit({ orgId: run.org_id, actor: AGENT, action: "action.failed", target: action.id, detail: { tool: tool.name, error: message } });
        if (run.ticket_id) {
          this.store.addTicketEvent(run.ticket_id, "action", AGENT, `Failed: ${action.description} — ${message}`, { actionId: action.id });
        }
      }
      return { content: `Error: ${message}`, is_error: true };
    }
  }

  /**
   * Reads what a technician needs to put this change back, and returns what saves it once the change is made.
   * Not knowing only means that there's no undo, so a failure here never stops the change.
   */
  private async prepareUndo(run: Run, tool: HaleyTool, input: unknown) {
    const { undo } = tool;
    const connector = undo && this.connectorsFor(run.org_id).findLast((c) => c.tools.some((t) => t.name === tool.name));
    const plan = connector && (await undo.plan(input).catch(() => null));
    if (!plan) return null;
    return async (actionId: string, output: unknown) => {
      if ((output as { changed?: boolean } | null)?.changed === false) return;
      try {
        const data = undo.after ? await undo.after(plan.data) : plan.data;
        this.store.saveUndo(actionId, connector.integrationId, { ...plan, data });
      } catch {
        // The change itself worked, and has to be reported that way.
      }
    };
  }

  /**
   * Access with an end date: records it before the change, and settles the record with the result. Also closes the
   * record of temporary access that this change replaces or takes away, so the server doesn't remove it again later.
   */
  private async prepareTiming(run: Run, action: Action, tool: HaleyTool, input: unknown) {
    const { timed } = tool;
    const until = (input as { until?: string }).until;
    const granting = timed ? tool : [...this.toolsFor(run).values()].find((t) => t.timed?.endTool === tool.name);
    if (!granting?.timed || (!until && !this.store.hasAccessGrants(run.org_id))) return null;
    const problem = until ? endDateProblem(until) : null;
    if (problem) throw new Error(`Not done: ${problem}`);
    // The removal tools name the person and the group the same way as the ones that add.
    const { ids, ...who } = await granting.timed.key(input);
    if (until && Object.values(ids).some((v) => !v)) throw new Error("Not done: the platform didn't give an id for the person or the group, so the access couldn't be taken back safely.");
    const integrationId = this.connectorsFor(run.org_id).findLast((c) => c.tools.some((t) => t.name === granting.name))!.integrationId;
    const current = this.store.findAccessGrant(run.org_id, integrationId, granting.name, ids);
    if (current?.state === "granting") throw new Error(`Not done: another run is giving this same access until ${endDateText(current.ends_at)} right now. If that works, that date holds. Ask again in a minute to change it.`);
    if (current?.state === "ending") throw new Error("Not done: this access is being removed right now, because it ended. Try again in a minute.");
    const end = (reason: "removed" | "replaced") => current && this.store.endAccessGrant(current.id, AGENT, reason);
    const approvedBy = action.decided_by || null;
    const endsAt = until ? new Date(until).toISOString() : "";
    const id = timed && until
      ? this.store.createAccessGrant({ org_id: run.org_id, ticket_id: run.ticket_id, action_id: action.id, integration_id: integrationId, tool: tool.name, ids, ...who, ends_at: endsAt, approved_by: approvedBy })
      : null;
    return {
      /** It has its own list, and undoing its removal would make it permanent. */
      temporary: Boolean(until || current),
      failed: (err: unknown) => {
        // A refusal means nothing happened. After a timeout or a server error nobody knows, so a person looks.
        const refused = err instanceof ConnectorError && err.status !== undefined && err.status < 500;
        // With a record already there, they had the access before this call, and that record still says until when.
        if (id && (refused || current)) this.store.deleteAccessGrant(id);
        else if (id) this.store.checkAccessGrant(id, `The platform didn't say whether it worked (${errorMessage(err)}).`);
      },
      done: (output: unknown): unknown => {
        if (!timed) {
          end("removed");
          return output;
        }
        const result = output as Record<string, unknown>;
        if (result.changed !== false) {
          end("replaced");
          if (id) this.store.activateAccessGrant(id);
          return id ? { ...result, accessEnds: endDateText(endsAt), note: "The access is removed automatically then, so don't schedule a follow-up for it." } : output;
        }
        if (id) this.store.deleteAccessGrant(id);
        // Throwing keeps the ticket from saying "Done" about something that isn't so.
        if (!current) {
          if (id) throw new Error("They were already a member, and not through temporary access. So no end date was set, and nothing will be removed. Tell the technician.");
          return output;
        }
        if (!id && approvedBy) {
          // The approval card said that this makes it permanent.
          if (!this.store.endAccessGrant(current.id, approvedBy, "kept")) throw new Error("Their temporary access ended while this ran. Look at the group again.");
          return { ...result, note: "They already had this access until a date. A technician approved it without one, so now it's permanent." };
        }
        if (current.state === "check") throw new Error("They're in the group, but nobody knows whether Haley added them or they already were. A technician has to check it under Temporary access, so leave it to them.");
        if (!id) throw new Error(`They already have this access, but only until ${endDateText(current.ends_at)}. Only a technician can make it permanent.`);
        if (this.store.moveAccessGrant(current.id, endsAt, { actionId: action.id, approvedBy })) {
          return { ...result, accessEnds: endDateText(endsAt), note: "They already had this access until another date, which is now moved. It's removed automatically then." };
        }
        throw new Error("Their temporary access ended while this ran. Look at the group again.");
      },
    };
  }

  /** Haley may have set the status before the change that left credentials to pass on. */
  private reopenForHandover(ticketId: string) {
    const status = this.store.getTicket(ticketId)?.status;
    if (status === "resolved" || status === "waiting_on_customer") this.store.setTicketStatus(ticketId, "in_progress", AGENT);
  }

  /** Has the server find out what became of a change that finishes later, and tells Haley it isn't known yet. */
  private startCheck(run: Run, action: Action, verify: NonNullable<HaleyTool["verify"]>, before: unknown, unreadable: string): string {
    const at = (ms: number) => new Date(Date.now() + ms).toISOString();
    if (unreadable || "unavailable" in verify) {
      this.store.createFixCheck({ action, ticketId: run.ticket_id, before: null, state: "unclear", detail: unreadable, nextLookAt: null, giveUpAt: at(0) });
      return `The outcome can't be checked: ${unreadable} Don't say it's fixed. Look at the device another way or ask the requester.`;
    }
    this.store.createFixCheck({ action, ticketId: run.ticket_id, before, nextLookAt: at(FIRST_LOOK_MS), giveUpAt: at(verify.giveUpMinutes * 60_000) });
    return run.ticket_id
      ? "The outcome isn't known yet. It's being checked, and you'll be brought back to this ticket with the result. Until then don't say it's fixed or resolve the ticket; finish this pass."
      : "The outcome isn't known yet. It's being checked and will be recorded on this step. Say in your summary that it's still to be confirmed.";
  }

  /** Directory departments of the target accounts (lowercase), for client rules that match on department. */
  async departmentsOf(targets: string[], tools: Map<string, HaleyTool>): Promise<string[]> {
    const lookup = tools.get("m365_get_user");
    if (!lookup || !targets.length) return [];
    const ctx: ToolContext = { orgId: "", runId: "", ticketId: null };
    const departments: string[] = [];
    for (const target of targets) {
      const user = (await lookup.run({ user: target }, ctx)) as { department?: string | null } | null;
      if (!user?.department) return [];
      departments.push(user.department.toLowerCase());
    }
    return departments;
  }

  /**
   * Self-service: when a verified requester changed their own account, send the credential to them
   * privately on their channel. Otherwise it waits for a technician to reveal and deliver it.
   */
  private async deliverSecretToRequester(run: Run, action: Action, secrets: Record<string, string>, owners: string[] | undefined, sent: (delivered: boolean) => void): Promise<string> {
    const fallback = "[held for a technician to deliver securely]";
    const ticket = run.ticket_id ? this.store.getTicket(run.ticket_id) : null;
    if (!ticket || !this.delivery || ASSURANCE_RANK[effectiveAssurance(ticket)] < ASSURANCE_RANK.chat) return fallback;
    const targets = owners ?? targetsOf(action.input);
    const self = ticket.requester_email.toLowerCase();
    if (!self || targets.length === 0 || !targets.every((t) => t === self)) return fallback;
    const heading = "recoveryKey" in secrets || "recoveryKey1" in secrets
      ? `Here's the BitLocker recovery key for your device ${secrets.device ?? ""}. Type it at the recovery screen, matching the key ID shown there:`
      : `Here are your sign-in details for ${self}:`;
    const result = await this.delivery.deliverSecret(ticket, heading, secrets, action.id);
    // A one-time link only counts once its owner opened it (see routes/secretLinks.ts).
    sent(result.delivered && !result.unopened);
    this.store.addTicketEvent(
      ticket.id,
      "action",
      AGENT,
      result.delivered ? `Sent the sign-in credential privately: ${result.detail}` : `Couldn't send the sign-in credential privately: ${result.detail}`,
      { actionId: action.id, delivery: result },
    );
    this.store.audit({
      orgId: run.org_id,
      actor: AGENT,
      action: result.delivered ? "secret.delivered" : "secret.delivery_failed",
      target: action.id,
      detail: { to: self, channel: ticket.channel, detail: result.detail },
    });
    return result.delivered ? `[sent privately to the requester: ${result.detail}]` : `${fallback} (automatic delivery failed: ${result.detail})`;
  }

  private complete(runId: string, summary: string) {
    const run = this.store.getRun(runId)!;
    this.store.saveRunProgress(runId, { status: "completed", summary });
    if (run.ticket_id && summary) {
      const body = run.mode === "plan" ? `**Plan (dry run, nothing was changed)**\n\n${summary}` : summary;
      this.store.addTicketEvent(run.ticket_id, "agent_note", AGENT, body, { runId, summary: true, plan: run.mode === "plan" });
    }
    this.store.audit({ orgId: run.org_id, actor: AGENT, action: "run.completed", target: runId });
    if (run.mode === "live") {
      this.passOnRefusal(run.ticket_id);
      this.startFollowupIfNeeded(run.ticket_id);
    }
  }

  /** An approver said no, and Haley left the ticket open with herself: nobody would look at it again. */
  private passOnRefusal(ticketId: string | null) {
    const ticket = ticketId ? this.store.getTicket(ticketId) : null;
    if (!ticket || ticket.needs_followup || ticket.assignee !== AGENT || !["new", "in_progress"].includes(ticket.status)) return;
    const asked = this.store.listConfirmations(ticket.id);
    if (asked.some((c) => c.state === "open")) return;
    // Someone asked twice may have changed their mind, but another person's yes doesn't undo a no.
    const latest = new Map(asked.filter((c) => c.answer).map((c) => [c.approver, c]));
    const told = new Set(this.store.listTicketEvents(ticket.id).map((e) => e.meta.refused));
    // Once per answer: a technician may hand the ticket back to her.
    const refused = [...latest.values()].find((c) => c.answer === "no" && !told.has(c.id));
    if (!refused) return;
    this.store.updateTicket(ticket.id, { status: "escalated", assignee: "unassigned" }, AGENT);
    this.store.addTicketEvent(ticket.id, "escalation", AGENT, `${refused.approver} said no to Haley's question, and the ticket is still open. Check that the requester knows, and close it if nothing else is needed.`, { refused: refused.id });
  }

  /** The requester wrote again while Haley was busy: take another pass with the new messages. */
  private startFollowupIfNeeded(ticketId: string | null) {
    if (!ticketId) return;
    const ticket = this.store.getTicket(ticketId);
    if (!ticket?.needs_followup || ["resolved", "closed", "escalated"].includes(ticket.status)) return;
    queueMicrotask(() => {
      try {
        if (!this.activeRun(ticketId)) this.startTicketRun(ticketId, "follow-up");
      } catch (err) {
        this.store.audit({ actor: AGENT, action: "run.followup_failed", target: ticketId, detail: { error: errorMessage(err) } });
      }
    });
  }

  private fail(runId: string, error: string, escalate = false) {
    const run = this.store.getRun(runId);
    if (!run) return;
    this.store.saveRunProgress(runId, { status: "failed", error, pending: null });
    // Anything still queued for approval can no longer be resumed into this run.
    for (const action of this.store.listActions({ runId, status: "pending_approval" })) {
      this.store.finishAction(action.id, { status: "rejected", decidedBy: "system", decisionNote: "Run ended" });
      const ended = this.store.getAction(action.id)!;
      this.emit((e) => e.decided(ended));
    }
    // Nor can one that was approved and never started, such as when the client was paused during its safety checks.
    for (const action of this.store.listActions({ runId, status: "approved" })) {
      if (action.started_at) continue;
      this.store.finishAction(action.id, { status: "blocked", result: { error: `Not done: ${error}` } });
      if (action.decided_by) this.noteNotDone(run, action.id);
    }
    if (run.ticket_id && run.mode === "plan") {
      this.store.addTicketEvent(run.ticket_id, "agent_note", AGENT, `Plan run stopped: ${error}`, { runId, error: true });
    } else if (run.ticket_id) {
      this.store.addTicketEvent(run.ticket_id, "agent_note", AGENT, `Haley stopped: ${error}`, { runId, error: true });
      const ticket = this.store.getTicket(run.ticket_id);
      if (escalate || ticket?.status === "awaiting_approval" || ticket?.status === "in_progress") {
        this.store.escalateTicket(run.ticket_id, AGENT);
        if (ticket && this.delivery && !["portal", "api", "monitoring"].includes(ticket.channel)) {
          const text = "I've passed this to our IT team so a person can take it from here. They'll follow up with you on this ticket.";
          void this.delivery.deliverReply(ticket, text).then((delivery) => {
            this.store.addTicketEvent(ticket.id, "reply", AGENT, text, { auto: true, delivery });
          });
        }
      }
    }
    this.store.audit({ orgId: run.org_id, actor: AGENT, action: "run.failed", target: runId, detail: { error } });
  }
}
