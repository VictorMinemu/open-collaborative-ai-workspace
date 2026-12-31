import { z } from "zod";
import { Id, IsoDateTime, RelativePath } from "./common";
import { redactSecrets } from "./sensitive-data";
import { WorkBrowserApprovalRequest } from "./work-browser";

/**
 * Unified Session Event Protocol. Every runtime adapter maps its native events to this set
 * on the device; unknown events are forwarded as `runtime.raw`. All text passes redact() + contain()
 * before leaving the device (no secrets, no absolute paths). The server re-validates paths with
 * `RelativePath` and drops anything that is not repo-relative.
 */

/** Local runtimes; each uses the user's own subscription login on their device (no API keys). */
export const RuntimeId = z.enum(["claude-code", "codex"]);
export type RuntimeId = z.infer<typeof RuntimeId>;

/**
 * Permission modes a work session may request (the platform names; adapters map them to their runtime).
 *
 * `fullAccess` is the platform name for a runtime's bypass mode (Claude `bypassPermissions`, Codex
 * `approvalPolicy: "never"` + `danger-full-access`). It is reachable ONLY through ADR-0012's path: org policy ∩
 * device opt-in ∩ the asker's grain, checked server-side on every turn and again by the daemon. The runtime
 * literals themselves (`RUNTIME_BYPASS_LITERALS`) are never accepted by this enum, anywhere.
 */
export const PermissionMode = z.enum(["default", "acceptEdits", "plan", "auto", "fullAccess"]);
export type PermissionMode = z.infer<typeof PermissionMode>;

/** ADR-0178: the walls a turn waits at, none of which takes a right away. */
export const WorkPauseReason = z.enum(["usage", "account", "access"]);
export type WorkPauseReason = z.infer<typeof WorkPauseReason>;

/** The mode ladder (P-03): every cap (policy, device grant, per-turn) is a rank on it. */
export const PERMISSION_MODE_RANK: Readonly<Record<PermissionMode, number>> = {
  plan: 0,
  default: 1,
  acceptEdits: 2,
  auto: 3,
  fullAccess: 4,
};

/** The less permissive of two modes. */
export function minMode(a: PermissionMode, b: PermissionMode): PermissionMode {
  return PERMISSION_MODE_RANK[a] <= PERMISSION_MODE_RANK[b] ? a : b;
}

/** True when `mode` is at or below `cap`; a missing cap (`null`) allows nothing. */
export function modeWithin(mode: PermissionMode, cap: PermissionMode | null): boolean {
  return cap !== null && PERMISSION_MODE_RANK[mode] <= PERMISSION_MODE_RANK[cap];
}

/** Runtime-native bypass values. Never valid as a `PermissionMode`; seen only in what a runtime reports. */
export const RUNTIME_BYPASS_LITERALS: readonly string[] = [
  "bypassPermissions",
  "dontAsk",
  "danger-full-access",
  "dangerFullAccess",
];

/** A runtime's reported mode means full access (the platform name or a runtime bypass literal). */
export function isFullAccessReport(raw: string | null | undefined): boolean {
  if (!raw) return false;
  return raw === "fullAccess" || RUNTIME_BYPASS_LITERALS.includes(raw);
}

/** Fast mode as the runtime reports it (Claude `fast_mode_state`; Codex service tier). */
export const FastModeState = z.enum(["on", "off", "cooldown", "unavailable"]);
export type FastModeState = z.infer<typeof FastModeState>;

export const WorkSessionStatus = z.enum([
  "provisioning",
  "idle",
  "running",
  "waiting_approval",
  "host_offline",
  "completed",
  "failed",
  "archived",
]);
export type WorkSessionStatus = z.infer<typeof WorkSessionStatus>;

export const Usage = z.object({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheReadInputTokens: z.number().int().nonnegative().optional(),
  cacheCreationInputTokens: z.number().int().nonnegative().optional(),
});
export type Usage = z.infer<typeof Usage>;

/** What a human can decide on an approval request. */
export const ApprovalDecision = z.enum(["once", "session", "deny"]);
export type ApprovalDecision = z.infer<typeof ApprovalDecision>;

/** How an approval ended on the device: a decision, or `expired` when nobody answered in time (deny). */
export const ApprovalOutcome = z.union([ApprovalDecision, z.literal("expired")]);
export type ApprovalOutcome = z.infer<typeof ApprovalOutcome>;

const ev = <T extends string, S extends z.ZodRawShape>(type: T, shape: S) =>
  z.object({ type: z.literal(type), ...shape });

/**
 * 07.13.1.1.6 (D-03, ADR-0053): the bound of one thought (`assistant.thinking`). Devices cut a thought to 8 KiB first;
 * this bound only refuses oversized frames.
 */
export const ASSISTANT_THINKING_MAX_CHARS = 16_000;

// Device frames already have this outer budget. Keep the same ceiling when validating an event alone.
const eventText = z.string().max(256 * 1024);
const hostPath = /(?:^|[\s"'=:([>])(?:\/[^/\s]|[a-zA-Z]:[\\/]|\\\\)/;
const safeDiagnostic = (s: string) => !hostPath.test(s) && redactSecrets(s) === s;
const diagnostic = z.string().min(1).max(4096).refine(safeDiagnostic);
const nativeKey =
  /^(?:__proto__|constructor|prototype|authorization|cookie|password|private[_-]?key|secret|(?:access[_-]?)?token|api[_-]?key)$/i;

function safeNativeFields(value: unknown, depth = 0): boolean {
  if (depth > 32) return false;
  if (typeof value === "string") return safeDiagnostic(value);
  if (value === null || typeof value === "number" || typeof value === "boolean") return true;
  if (typeof value !== "object") return false;
  return Object.entries(value).every(
    ([key, v]) => !nativeKey.test(key) && safeDiagnostic(key) && safeNativeFields(v, depth + 1),
  );
}

/** Only complete diagnostics fit this fallback. Unknown wire types never reach it. */
export const RuntimeRawEvent = z.strictObject({
  type: z.literal("runtime.raw"),
  rawType: z
    .string()
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,199}$/)
    .refine(safeDiagnostic),
  data: z.unknown().refine((value) => {
    try {
      const json = JSON.stringify(value);
      return (
        !!json &&
        json.length <= 4096 &&
        new TextEncoder().encode(json).byteLength <= 4096 &&
        safeNativeFields(value)
      );
    } catch {
      return false;
    }
  }),
});

/** File changes describe a session's working tree only. They contain no file handles, bytes or grants. */
export const FileChangedEvent = z.strictObject({
  type: z.literal("file.changed"),
  path: RelativePath.refine((path) => !/[\p{Cc}]/u.test(path) && safeDiagnostic(path)),
  change: z.enum(["added", "modified", "deleted"]),
});

/** One initial checkout observation. The server consumes it before publishing session.started. */
export const CheckoutAdmission = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("commit"), baseSha: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/) }),
  z.strictObject({ kind: z.literal("unborn") }),
  z.strictObject({ kind: z.literal("non_git") }),
]);
export type CheckoutAdmission = z.infer<typeof CheckoutAdmission>;

/** Random identity of one live writer lease, never a revision or a filesystem identifier. */
export const CheckoutGeneration = z.uuid();
export type CheckoutGeneration = z.infer<typeof CheckoutGeneration>;

/** A device segment is evidence. Only the API writes the corresponding checkpoint.
 * Offsets count UTF-8 bytes, end exclusive. PostgreSQL JSONB cannot store NUL or lone surrogates. */
export const ASSISTANT_SEGMENT_BYTES = 8 * 1024;
const cleanUnicode = (text: string) => !text.includes("\0") && !/\p{Surrogate}/u.test(text);
const messageKey = z.string().min(1).max(256).refine(cleanUnicode).refine(safeDiagnostic);
const range = {
  attemptId: z.uuid(),
  messageId: messageKey,
  start: z.number().int().nonnegative(),
  end: z.number().int().positive(),
  text: z.string().min(1).max(ASSISTANT_SEGMENT_BYTES).refine(cleanUnicode),
};
function validRange(row: { start: number; end: number; text: string }) {
  const bytes = new TextEncoder().encode(row.text).byteLength;
  return (
    bytes <= ASSISTANT_SEGMENT_BYTES && bytes === row.end - row.start && redactSecrets(row.text) === row.text
  );
}
export const AssistantSegment = z
  .strictObject({ type: z.literal("assistant.segment"), ...range })
  .refine(validRange);
export type AssistantSegment = z.infer<typeof AssistantSegment>;
export const AssistantCheckpoint = z
  .strictObject({ type: z.literal("assistant.checkpoint"), ...range })
  .refine(validRange);
export type AssistantCheckpoint = z.infer<typeof AssistantCheckpoint>;
export const AssistantResend = z.strictObject({
  type: z.literal("assistant.resend"),
  sessionId: z.uuid(),
  attemptId: range.attemptId,
  messageId: messageKey,
  start: range.start,
});
export type AssistantResend = z.infer<typeof AssistantResend>;

/** A completed adapter result can be split only after redaction. The daemon adds the
 * active attempt. Device Link and browser payloads both require that binding. */
export const TERMINAL_CHUNK_BYTES = 8 * 1024;
export const TERMINAL_COMMAND_BYTES = 64 * 1024;
export const CommandOutput = z
  .strictObject({
    type: z.literal("command.output"),
    commandId: Id,
    origin: RuntimeId,
    attemptId: Id.optional(),
    stream: z.enum(["stdout", "stderr", "combined"]),
    offset: z.number().int().nonnegative().lt(TERMINAL_COMMAND_BYTES),
    text: z.string().min(1).max(TERMINAL_CHUNK_BYTES).refine(cleanUnicode).refine(safeDiagnostic),
    truncated: z.boolean(),
  })
  .refine((row) => {
    const size = new TextEncoder().encode(row.text).length;
    return (
      (row.origin === "codex") === (row.stream === "combined") &&
      size <= TERMINAL_CHUNK_BYTES &&
      row.offset + size <= TERMINAL_COMMAND_BYTES
    );
  });
export type CommandOutput = z.infer<typeof CommandOutput>;

/** Phase 07.42: where a connector call of a prompt is. `awaiting_approval` and `running` are open, the rest is final. */
export const WorkConnectorCallState = z.enum([
  "awaiting_approval",
  "running",
  "ok",
  "refused",
  "failed",
  "unknown",
]);
export type WorkConnectorCallState = z.infer<typeof WorkConnectorCallState>;

const command = { commandId: Id, origin: RuntimeId.optional(), attemptId: Id.optional() };

export const SessionEvent = z.discriminatedUnion("type", [
  ev("session.started", {
    checkout: CheckoutAdmission.optional(),
    checkoutGeneration: CheckoutGeneration.optional(),
    startCommandId: z.uuid().optional(),
    runtime: RuntimeId.optional(),
    /** Runtime-native session id; the server stores it to resume after a daemon restart. */
    runtimeSessionId: z.string().max(256).optional(),
    runtimeVersion: z.string().max(64).optional(),
    model: z.string().max(200).optional(),
    permissionMode: z.string().max(32).optional(),
  }).refine(
    (event) =>
      (event.checkout === undefined) === (event.startCommandId === undefined) &&
      (event.checkoutGeneration === undefined || event.checkout !== undefined),
  ),
  /**
   * The effective settings the runtime applied (D-07): after a `session.configure`, after every runtime-side
   * change (Claude `system/init`, Codex `thread/settings/updated`) and at start. Values are the runtime's own
   * bounded strings, not enums (Codex effort is an open set).
   */
  ev("session.settings", {
    model: z.string().max(200).nullable().optional(),
    permissionMode: z.string().max(32).optional(),
    effort: z.string().max(32).nullable().optional(),
    contextWindow: z.number().int().positive().nullable().optional(),
    fastMode: z.boolean().nullable().optional(),
    fastModeState: FastModeState.nullable().optional(),
    fastModeReason: z.string().max(64).nullable().optional(),
    serviceTier: z.string().max(64).nullable().optional(),
  }),
  ev("session.state", { status: WorkSessionStatus }),
  ev("prompt.started", {
    promptId: z.string().min(1).max(128),
    /**
     * 07.13.1.1.6 (D-02, ADR-0053): written by the API only, on the stored event of a prompt that was steered
     * (`steeredInto` set) and starts as its own turn (the web's "Ran as the next turn"); a device's value is dropped.
     */
    fromSteer: z.literal(true).optional(),
    /** ADR-0178: written by the API only: a turn that waited goes on; a device's value is dropped. */
    resumed: z.literal(true).optional(),
  }),
  /**
   * 07.13.1.1.4 (D-03, ADR-0051; the PRD's `execution.steered`): the device confirms that `promptId`, sent with
   * `delivery: "steer"`, joined the running turn of `intoPromptId`. Device-written and persisted; the API stores it only
   * when it names a prompt the API steered into that turn. A steer that could not join runs as its own turn
   * (`prompt.started`) and never sends it; the steered prompt then ends with the turn (`prompt.completed`, zero usage).
   * Old webs ignore it.
   */
  ev("prompt.steered", {
    promptId: z.string().min(1).max(128),
    intoPromptId: z.string().min(1).max(128),
  }),
  /** Ephemeral (never persisted with a seq). */
  z
    .strictObject({
      type: z.literal("assistant.delta"),
      messageId: z.string().max(256),
      text: eventText,
      attemptId: range.attemptId.optional(),
      start: range.start.optional(),
      end: range.end.optional(),
    })
    .refine((row) => {
      if (!row.attemptId) return row.start === undefined && row.end === undefined;
      return (
        row.start !== undefined &&
        row.end !== undefined &&
        messageKey.safeParse(row.messageId).success &&
        cleanUnicode(row.text) &&
        validRange({ start: row.start, end: row.end, text: row.text })
      );
    }),
  AssistantCheckpoint,
  z
    .strictObject({
      type: z.literal("assistant.message"),
      messageId: z.string().max(256),
      text: eventText,
      attemptId: range.attemptId.optional(),
    })
    .refine(
      (row) => !row.attemptId || (messageKey.safeParse(row.messageId).success && cleanUnicode(row.text)),
    ),
  /**
   * 07.13.1.1.6 (D-03, ADR-0053): one finished thought of the running turn (a Claude Code thinking block, a Codex
   * reasoning summary; never raw reasoning), after `contain()`/`redact()` on the device like assistant text. Empty text
   * = the runtime thought without showing it (redacted or omitted thinking), shown as "Thinking". Persisted like
   * `assistant.message`; older daemons send none and older webs ignore it.
   */
  ev("assistant.thinking", {
    promptId: z.string().min(1).max(128),
    text: z.string().max(ASSISTANT_THINKING_MAX_CHARS),
  }),
  z.strictObject({
    type: z.literal("tool.requested"),
    toolUseId: z.string().min(1).max(256).refine(safeDiagnostic),
    name: z.string().min(1).max(200).refine(safeDiagnostic),
    summary: diagnostic,
  }),
  ev("tool.started", { toolUseId: z.string().max(256), name: z.string().max(200), summary: eventText }),
  ev("tool.completed", {
    toolUseId: z.string().max(256),
    ok: z.boolean(),
    summary: eventText,
    /** Truncated on the device. */
    output: z.string().max(64_000).optional(),
  }),
  z.strictObject({ type: z.literal("command.started"), ...command, summary: diagnostic }),
  CommandOutput,
  z
    .strictObject({
      type: z.literal("command.completed"),
      ...command,
      // A structured SDK result reports success or failure without an exit status.
      exitCode: z.number().int().min(-2147483648).max(2147483647).nullable(),
      ok: z.boolean().optional(),
    })
    .refine((row) => row.exitCode !== null || row.ok !== undefined),
  FileChangedEvent,
  ev("approval.requested", {
    approvalId: z.uuid(),
    tool: z.string().max(200),
    summary: eventText,
    /** Repo-relative paths (the server drops anything else). */
    paths: z.array(z.string().max(1024)).max(200),
    /**
     * 07.13 (PD-10): a browser approval's kind, origin and tool, filled by the device. The API stores and shows it but
     * never trusts it to decide who may answer: that comes from its own state (the session's grant, the loaded
     * sign-in's member, the in-flight prompt's author). Absent on every other approval.
     */
    browser: WorkBrowserApprovalRequest.optional(),
  }),
  // An adapter reports an outcome. Only the API may issue the approval.resolve command.
  z.strictObject({
    type: z.literal("approval.resolved"),
    approvalId: Id,
    decision: ApprovalOutcome,
    promptId: Id.optional(),
  }),
  ev("prompt.completed", {
    promptId: z.string().min(1).max(128),
    usage: Usage,
    costUsd: z.number().optional(),
    /** The turn failed (the prompt is marked failed). */
    isError: z.boolean().optional(),
    /** The turn was interrupted by a user (the prompt is marked cancelled). */
    interrupted: z.boolean().optional(),
    /**
     * 07.13.1.1.6 review WR-02 (D-02, ADR-0053): written by the API only, on the stored event of a prompt that ends as a
     * steer that never ran (steered, never joined nor started: the web's "Steer failed / cancelled"); a device's value
     * is dropped. Absent = a turn or a joined steer, whatever its usage.
     */
    steerEnded: z.literal(true).optional(),
    /** ADR-0203: written by the API only: a Stop came before the runtime had this message, so it was never sent. */
    unsent: z.literal(true).optional(),
    /** ADR-0178: written by the API only: the turn did not end, it waits for this and goes on by itself. */
    paused: WorkPauseReason.optional(),
  }),
  ev("session.error", { message: eventText }),
  /**
   * Phase 07.11 (D-03, PD-07): emitted by the daemon to a session whose new turn waits for a runtime update on its
   * device (`waiting`, once per hold), then `done` (with the new version) or `failed` when the update ends. Persisted
   * so the session timeline shows it after a reload; carries no path.
   */
  ev("runtime.update", {
    runtime: RuntimeId,
    phase: z.enum(["waiting", "done", "failed"]),
    version: z.string().max(64).optional(),
    /**
     * Phase 07.17.1 (PD-18): present when the hold is the OCW runtime's own restart; `runtime` stays the held
     * session's runtime. Old webs ignore it.
     */
    subject: z.literal("ocw-runtime").optional(),
  }),
  /**
   * Phase 07.18 (D-08, PD-14): the session moved to another pool account (or the device's own login, a null label).
   * Written by the API only (`SERVER_ONLY_SESSION_EVENTS`); labels only, never a token. Old webs ignore it.
   */
  ev("account.switched", {
    fromLabel: z.string().max(120).nullable(),
    toLabel: z.string().max(120).nullable(),
    reason: z.enum(["limit", "unavailable"]),
    until: IsoDateTime.nullable(),
  }),
  /**
   * Phase 07.13.1.1 (D-03, D-11, PD-04): the session changed owner through Assign to me (`work_sessions.created_by`
   * moved from one person to another). Written by the API only (`SERVER_ONLY_SESSION_EVENTS`); ids only, names come
   * from the directory. The original creator stays in the history (this line and the `work_session.created` audit).
   * Old webs ignore it.
   */
  ev("session.owner_changed", { fromUserId: Id, toUserId: Id }),
  /**
   * Phase 07.42 (ADR-0117 §3): a connector call of the running prompt, again at every change of its state, and a connect
   * card in the timeline. Written by the API only (`SERVER_ONLY_SESSION_EVENTS`); ids and a state only, so a new field
   * is refused. Each reader fetches the service, the action and the account over their own route
   * (`WorkConnectorCallView`). Old webs ignore them.
   */
  z.strictObject({
    type: z.literal("connector.call"),
    callId: Id,
    state: WorkConnectorCallState,
    approvalId: Id.optional(),
  }),
  z.strictObject({ type: z.literal("connector.card"), cardId: Id }),
  ev("runtime.thread_reset", { projectName: z.string().max(200), runtime: RuntimeId }),
  /**
   * ADR-0158: the session moved to another agent between turns (`model` null = its default). Written by the API only;
   * what comes before it happened in the previous agent's thread. Old webs ignore it.
   */
  ev("runtime.switched", { from: RuntimeId, to: RuntimeId, model: z.string().max(200).nullable() }),
  /**
   * ADR-0200: the agent's earlier conversation could not be opened again, so the session goes on in a new one of the same
   * agent and its next prompt carries the session's history. Written by the API only. Old webs ignore it.
   */
  ev("runtime.thread_renewed", { runtime: RuntimeId }),
  RuntimeRawEvent,
]);
export type SessionEvent = z.infer<typeof SessionEvent>;
export type SessionEventType = SessionEvent["type"];
export type RuntimeRawEvent = Extract<SessionEvent, { type: "runtime.raw" }>;

/** These server projections are deliberately outside the device event union. Never put content in a denial. */
const member = { sessionId: Id, userId: Id };
const file = { ...member, fileId: Id };
export const ServerSessionAction = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("participant.joined"), ...member }),
  z.strictObject({ type: z.literal("participant.left"), ...member }),
  z.strictObject({ type: z.literal("participant.typing"), ...member, typing: z.boolean() }),
  z.strictObject({ type: z.literal("file.requested"), ...file }),
  z.strictObject({ type: z.literal("file.shared"), ...file }),
  z.strictObject({ type: z.literal("file.downloaded"), ...file }),
  z.strictObject({ type: z.literal("artifact.created"), sessionId: Id, artifactId: Id }),
  z.strictObject({ type: z.literal("session.followed"), ...member }),
  z.strictObject({ type: z.literal("permission.denied"), ...member }),
]);
export type ServerSessionAction = z.infer<typeof ServerSessionAction>;

/** Event types that are never persisted (ephemeral `eph` frames only). */
export const EPHEMERAL_SESSION_EVENTS: ReadonlySet<SessionEventType | "participant.typing"> = new Set([
  "assistant.delta",
  "command.output",
  "participant.typing",
]);

/**
 * Event types only the API writes (07.18 PD-14, 07.13.1.1 PD-04). The API appends them to `ws:<id>` itself; one a
 * device sends is dropped, so a device cannot fake an account switch or an owner change.
 */
export const SERVER_ONLY_SESSION_EVENTS: ReadonlySet<SessionEventType> = new Set([
  "assistant.checkpoint",
  "runtime.thread_reset",
  "runtime.switched",
  "runtime.thread_renewed",
  "account.switched",
  "session.owner_changed",
  "connector.call",
  "connector.card",
]);
