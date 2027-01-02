import { z } from "zod";
import type { FixState, Risk } from "../types.js";

export interface ToolContext {
  orgId: string;
  runId: string;
  ticketId: string | null;
}

export interface FixOutcome {
  state: FixState;
  /** One sentence for technicians and Haley, in Haley's words. */
  detail: string;
  /** What the device printed, if the system returns it. Cleaned before it's stored. */
  output?: string;
}

/** How to find out what became of a change that finishes after its API call returns. */
export type FixVerify<I = any> =
  | {
      /** Read just before the change and stored, so a newer result can be told from an old one. Must be JSON. */
      before: (input: I) => Promise<unknown>;
      look: (before: any) => Promise<FixOutcome>;
      giveUpMinutes: number;
    }
  | { /** Why this system can't tell us, as a sentence. */ unavailable: string };

/** Access that can be given until a date. The tool's input then has an optional `until`. */
export interface TimedAccess<I = any> {
  /**
   * Who gets access to what. `ids` is what `end` needs, as ids where the platform has them, so that renaming the group
   * can't send the removal elsewhere. `names` is every name of the group, for client rules. Throws when it can't be given.
   */
  key: (input: I) => Promise<{ ids: Record<string, string>; account: string; resource: string; names: string[] }>;
  /** Takes the access away. A 404 means there was nothing to take away. */
  end: (ids: Record<string, string>) => Promise<void>;
  /** The tool a client rule would name to forbid the removal. */
  endTool: string;
}

/** What a technician needs to put a simple change back. */
export interface UndoPlan {
  /** What `run` needs, as ids where the platform has them. Stored encrypted, and never shown. */
  data: Record<string, unknown>;
  /** What the undo does, as a sentence for the button's confirmation. */
  text: string;
  /** What it can't put back, when there's something. */
  limit?: string;
  account: string;
  /** Every name of the group it changes, for client rules. */
  groups?: string[];
}

export interface Undo<I = any> {
  /** Reads the state just before the change. Null when the change won't change anything. */
  plan: (input: I) => Promise<UndoPlan | null>;
  /** Reads what the change left behind, when `run` has to compare with it. */
  after?: (data: any) => Promise<Record<string, unknown>>;
  /** Puts it back. Throws UndoRefused when someone changed it since; with `check`, that's all it does. */
  run: (data: any, check?: boolean) => Promise<void>;
  /** It gives something back instead of taking it away. */
  gives: boolean;
  /** The tool that makes the opposite change, which client rules may name. */
  tool: string;
}

/** The state is no longer what the change left, so putting it back would overwrite someone's work. */
export class UndoRefused extends Error {}

/**
 * A capability Haley's agent can call. Connectors and built-ins both produce these;
 * the runner handles validation, approval policy, auditing and secret redaction.
 */
export interface HaleyTool<I = any> {
  name: string;
  description: string;
  input: z.ZodType;
  risk: Risk;
  /** Grants access to data or resources (group, mailbox, app membership); unattended mode wants an approver. */
  grantsAccess?: boolean;
  /** Takes a license or access away from someone, so it waits for a technician (see decide). */
  takesAway?: boolean;
  /**
   * Harmless whatever its input, so a clean track record may lead to a suggestion to run it without approval.
   * Leave it off anything that gives access, costs money, changes policy, or does different things by input, such as scripts.
   */
  routine?: true;
  /** For a tool that makes an account: its address. Changes approved with it count on that account being made. */
  creates?: (input: I) => string;
  /** One-line, human-readable summary shown to technicians in the approval queue. */
  describe?: (input: I) => string;
  /** Accounts the call affects when the input doesn't name them, e.g. a device's primary user. */
  resolveTargets?: (input: I) => Promise<string[]>;
  /** For a tool that changes who is in a group: every name that group goes by, so client rules can name it. */
  groupNames?: (input: I) => Promise<string[]>;
  /**
   * A hard safety rail that no autonomy level or client rule can relax:
   *  technician_only  always waits for a technician's approval (e.g. wiping a device)
   *  self_only        runs on its own only for the requester's own account; for anyone else a technician
   *                   approves (e.g. a Temporary Access Pass, which gets around the target's MFA)
   */
  rail?: "technician_only" | "self_only";
  /**
   * The tool shows someone's private information (who they write to, what their mail rules say). Viewers don't
   * see what it returned or what Haley wrote after it (see viewerPrivacy.ts).
   * A private `read` doesn't always run, as other reads do: only for a verified requester asking about their own
   * account, or for a technician. Otherwise a technician approves it. Needs `resolveTargets` and `describe`.
   */
  private?: boolean;
  /** Extra check on the actual input; returns a reason when the call must wait for a technician. */
  guard?: (input: I) => Promise<string | null>;
  /**
   * Why the call can't do any good as things stand, for Haley, so nobody is asked to approve it. Null when it can.
   * Not a safety check: when it fails, the call goes on to the policy as usual.
   */
  pointless?: (input: I) => Promise<string | null>;
  /** For changes that finish later (a script, a restart): how Haley's server checks the outcome. */
  verify?: FixVerify<I>;
  /** For a tool that gives access: lets it be given until a date. `run` returns `changed: false` if they already had it. */
  timed?: TimedAccess<I>;
  /** For simple changes that a technician can put back with one click. */
  undo?: Undo<I>;
  run: (input: I, ctx: ToolContext) => Promise<unknown>;
}

export function defineTool<S extends z.ZodType>(tool: {
  name: string;
  description: string;
  input: S;
  risk: Risk;
  grantsAccess?: boolean;
  /** Takes a license or access away from someone, so it waits for a technician (see decide). */
  takesAway?: boolean;
  routine?: true;
  creates?: (input: z.infer<S>) => string;
  describe?: (input: z.infer<S>) => string;
  resolveTargets?: (input: z.infer<S>) => Promise<string[]>;
  groupNames?: (input: z.infer<S>) => Promise<string[]>;
  rail?: "technician_only" | "self_only";
  private?: boolean;
  guard?: (input: z.infer<S>) => Promise<string | null>;
  pointless?: (input: z.infer<S>) => Promise<string | null>;
  verify?: FixVerify<z.infer<S>>;
  timed?: TimedAccess<z.infer<S>>;
  undo?: Undo<z.infer<S>>;
  run: (input: z.infer<S>, ctx: ToolContext) => Promise<unknown>;
}): HaleyTool<z.infer<S>> {
  return tool as HaleyTool<z.infer<S>>;
}

/**
 * Wrap a tool result that carries credentials (e.g. a temporary password).
 * The runner stores `secrets` encrypted for technicians and only shows `visible` to the model.
 */
export class SensitiveResult {
  constructor(
    readonly visible: unknown,
    readonly secrets: Record<string, string>,
    /** Whose secret this is when the input doesn't name the account (e.g. the device owner for a BitLocker key). */
    readonly owners?: string[],
  ) {}
}

export class ConnectorError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "ConnectorError";
  }
}

export interface VerificationResult {
  /** code_sent: a one-time code went to the user's phone on file; confirm it with checkCode. */
  outcome: "approved" | "denied" | "timeout" | "unavailable" | "code_sent" | "wrong_code";
  /** Human-readable detail, e.g. "Approved on iPhone 15" or "No push-capable device enrolled". */
  detail: string;
}

/**
 * Out-of-band identity check against something only the real user has: a push to their registered MFA
 * device, or a one-time code sent to the phone number already on their account.
 */
export interface Verifier {
  /** Short method name recorded on the ticket, e.g. "Duo push" or "SMS code". */
  method: string;
  kind: "push" | "code";
  verify(userEmail: string, context: { reason: string; ticketNumber: number | null }): Promise<VerificationResult>;
  /** Code-based methods: check what the user typed back. */
  checkCode?(userEmail: string, code: string): Promise<VerificationResult>;
}

export interface Connector {
  integrationId: string;
  provider: string;
  label: string;
  tools: HaleyTool[];
  /** Present on identity-verification providers (Duo, Okta, Microsoft Authenticator). */
  verifier?: Verifier;
  /** Microsoft 365: scan the tenant and suggest client settings. */
  discover?: () => Promise<unknown>;
  test(): Promise<string>;
}

/** Persists sandbox tenant state between requests. */
export interface StateStore<T> {
  load(): T | null;
  save(state: T): void;
}

export interface ProviderField {
  key: string;
  label: string;
  help?: string;
  secret?: boolean;
  multiline?: boolean;
  /** On or off, stored as "true" or left out. */
  toggle?: boolean;
  placeholder?: string;
  optional?: boolean;
}

export interface ProviderInfo {
  id: string;
  name: string;
  description: string;
  fields: ProviderField[];
  setupSteps: string[];
  capabilities: string[];
  /** Whether a simulated tenant is available for trying the provider without credentials. */
  supportsSandbox: boolean;
  /** "directory" providers give Haley tools; "channel" providers let end users reach Haley; "verification" providers do MFA step-up. */
  kind: "directory" | "channel" | "verification";
  /** Shown prominently in the connect dialog (e.g. undocumented APIs). */
  warning?: string;
}
