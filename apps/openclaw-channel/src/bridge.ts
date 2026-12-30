import {
  AccountPoolKeepAliveEvent,
  type AccountPoolKeepAliveEvent as AccountPoolKeepAliveEventType,
  AgentAutomationItemEvent,
  type AgentAutomationItemEvent as AgentAutomationItemEventType,
  AgentAutomationRunEvent,
  type AgentAutomationRunEvent as AgentAutomationRunEventType,
  AgentCardActionEvent,
  type AgentCardActionEvent as AgentCardActionEventType,
  AgentChannelEventTypes,
  type AgentChannelTurnDone,
  AgentChatTitleEvent,
  AgentConsultReplyEvent,
  type AgentConsultReplyEvent as AgentConsultReplyEventType,
  AgentConversationCompactEvent,
  AgentExternalEvent,
  AgentMentionEvent,
  type AgentMentionEvent as AgentMentionEventType,
  AgentTaskEvent,
  type AgentTaskEvent as AgentTaskEventType,
  AgentTurnSteerEvent,
  AgentTurnStopEvent,
  AgentWorkSessionEvent,
  type AgentWorkSessionEvent as AgentWorkSessionEventType,
  type CellAgent,
  type CellSnapshot,
  McpProbeEvent,
  ModelsCheckEvent,
  PluginInstallEvent,
  PluginUninstallEvent,
  ProviderAuthCancelEvent,
  ProviderAuthRevokeEvent,
  ProviderAuthStartEvent,
} from "./agent-channel-protocol.js";
import { type AgentChannelClient, AgentChannelHttpError, API_OUTAGE_MS, isApiAway } from "./api-client.js";
import { createPrivateDelivery } from "./background-delivery.js";
import { sleep } from "./backoff.js";
import type { ChatTitler } from "./chat-titler.js";
import { type ConversationCompactor, handleConversationCompact } from "./compactor.js";
import type { DurableFrame, EventStreamLogger } from "./event-stream.js";
import {
  agentDbIdentityMessage,
  type GatewayHeal,
  type HealOutcome,
  identityStreakThreshold,
} from "./gateway-heal.js";
import { handleMcpProbe, type probeMcpServer } from "./mcp-probe.js";
import {
  type MappedMention,
  mapAutomationItem,
  mapAutomationRun,
  mapCardAction,
  mapConsultReply,
  mapMention,
  mapTaskEvent,
  mapWorkSessionEvent,
  replyIdempotencyKey,
} from "./mention-mapper.js";
import type { PlanModels } from "./plan-models.js";
import type { PluginInstaller } from "./plugin-installer.js";
import {
  type AgentProvisioningResult,
  providerNotConfiguredDetail,
  SUBSCRIPTION_NOT_SIGNED_IN,
  SUBSCRIPTION_WITHHELD,
} from "./reconciler.js";
import type { InPrivateLane } from "./subagent-lane.js";
import type { SubscriptionAuth } from "./subscription-auth.js";
import type { TaskTurnOutcome } from "./tool-guard.js";
import type { TurnAuth, TurnAuthVerdict } from "./turn-auth.js";
import { PULSE_REPORT_TOOL, TASK_CONTINUE_TOOL, WATCH_REPORT_TOOL } from "./turn-scoped-tools.js";
import { turnUsage } from "./usage-hook.js";

/**
 * What a run reports back besides its replies (07.17.1.1.2 PD-17): the outcome of the turn's task calls, read from the
 * gate's active turn when the run ended (null when the turn made none, or the run lost its turn).
 */
export type TurnRun = {
  privateReported?: boolean;
  task: TaskTurnOutcome | null;
  /**
   * Code review WR-01: the model ran (it made at least one tool call this attempt). Such a turn is never dispatched
   * again: a retry would be a second full model run that repeats its tools. Absent (an older port) reads as false.
   */
  ran?: boolean;
};

/**
 * Code review WR-01: the run failed after the model had already made a tool call (the port's wrapper of the cause), with
 * the turn's task outcome at that moment. Never retried.
 */
export class TurnRanError extends Error {
  constructor(
    cause: unknown,
    readonly task: TaskTurnOutcome | null,
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "TurnRanError";
  }
}

/**
 * Everything the bridge needs from OpenClaw. The real implementation (openclaw-port.ts) wraps the
 * plugin runtime; unit tests use a fake. Keeps all Agent Channel logic testable without OpenClaw.
 */
export type OpenClawPort = {
  steer?(event: AgentTurnSteerEvent): Promise<"steered" | "declined">;
  inPrivateLane?: InPrivateLane;
  /**
   * Runs one agent turn for the mention. `deliver` is called for every visible reply payload, in
   * order. Resolves when the turn is finished, with the turn's task outcome (07.17.1.1.2; an older port resolves
   * with nothing, which reads as no task call).
   */
  dispatchMention(
    mention: MappedMention,
    deliver: (text: string) => Promise<void>,
    signal: AbortSignal,
  ): Promise<TurnRun | undefined>;
  /**
   * Reconciles OpenClaw agents + providers with the snapshot; returns per-agent provisioning results.
   * `readySubscriptions`: subscription ids signed in inside this cell right now.
   */
  reconcile(
    cell: CellSnapshot,
    opts?: { readySubscriptions?: ReadonlySet<string> },
  ): Promise<{ changed: boolean; results: AgentProvisioningResult[] }>;
  /**
   * Quick 261113-id6: starts the turn's OpenClaw session afresh (its entry deleted, the transcript archived). True when
   * a session was reset. Absent (an older port or a test fake) = the bridge never recovers a failed summary.
   */
  resetSession?(mention: MappedMention): Promise<boolean>;
};

export type BridgeOptions = {
  privateTurns?: { helper?: boolean; review?: boolean };
  client: AgentChannelClient;
  port: OpenClawPort;
  signal: AbortSignal;
  log?: EventStreamLogger;
  typingIntervalMs?: number;
  maxReplyChars?: number;
  /** Turn attempts while no reply was delivered yet (default 3). */
  dispatchAttempts?: number;
  /** Base delay between turn attempts (linear backoff, default 1.5 s). */
  retryDelayMs?: number;
  /** Subscription sign-in (provider.auth.* commands); omitted → those commands are ignored. */
  subscriptions?: SubscriptionAuth;
  /** MCP tool discovery for `mcp.probe` (tests inject a fake; default: the official SDK client). */
  mcpProbe?: typeof probeMcpServer;
  /** Marketplace executor for `plugin.install.v1` / `plugin.uninstall.v1` (D-14); omitted → those events are ignored. */
  plugins?: PluginInstaller;
  /**
   * 07.18-19 R2.2: reports the Claude pool tokens' health (cell-account-pool.ts `createPoolHealthReporter`), checked
   * after every cell sync and after every bot turn, while OpenClaw's auth-failure window is still open. Never throws.
   */
  poolHealth?: { check(): Promise<void> };
  /** ADR-0187: answers `models.check.v1` (plan-models.ts); omitted → ignored. In the background; never throws. */
  planModels?: PlanModels;
  /**
   * 07.13.1.1.1 (D-06): the pool keep-alive (keepalive.ts `createCellKeepAlive`) for `account_pool.keepalive.v1`;
   * omitted → those commands are ignored. Runs in the background; never throws.
   */
  keepAlive?: {
    handle(event: AccountPoolKeepAliveEventType): Promise<void>;
    /** Review CR-02: holds forced refreshes for the heal; resolves once none is in flight in OpenClaw. */
    pause?(): Promise<void>;
    resume?(): void;
  };
  /**
   * 07.13.1.1.1 (D-04, D-05, D-08): reads credential refusals from OpenClaw's auth state after a failed or silent
   * attempt (turn-auth.ts `createTurnAuth`); omitted → only the delivered-text fallback. Never throws.
   */
  turnAuth?: TurnAuth;
  /** Clock for the status re-sync window and the attempt start (OpenClaw's `lastFailureAt`); default `Date.now`. */
  now?: () => number;
  /**
   * 07.13.1.1.1 (D-03): the self-heal for OpenClaw's stale agent-database owner (gateway-heal.ts `createGatewayHeal`);
   * omitted → identity errors take the usual retry path.
   */
  heal?: GatewayHeal;
  /** Wait before the same turn is dispatched again after an identity error (default IDENTITY_RETRY_MS). */
  identityRetryMs?: number;
  /** How long a heal waits for the other turns in flight before it gives up (default HEAL_DRAIN_MS). */
  healDrainMs?: number;
  /** How long a turn waits for the process to stop after a restart was decided (default HEAL_RESTART_WAIT_MS). */
  healRestartWaitMs?: number;
  /**
   * 07.27 (D-32, D-53): OpenClaw's own compaction for `/compact` (compactor.ts `createConversationCompactor`); omitted →
   * those events are ignored and nothing is reported. Runs in the background; never throws.
   */
  compactor?: ConversationCompactor;
  /** ADR-0156: names a chat on the bot's own model; omitted → those events are ignored. */
  titler?: ChatTitler;
};

/**
 * What `runTurn` reads from any delivered turn event (mention, card action, automation run, consult reply, work session
 * wake-up, automation item, task turn).
 */
type ChainFacts = {
  eventId: string;
  /** The event's seq on the cell stream (every delivered turn event carries it; review HI-03's replay record). */
  seq?: number;
  agent: { id: string };
  type?: string;
  origin?: unknown;
  turn?: { tools: readonly string[] } | undefined;
};

/** The turn-like events: one the bridge skips still reports done (CR-C-03; every turn from 07.23, R7). */
const TURN_EVENT_TYPES: ReadonlySet<string> = new Set([
  AgentChannelEventTypes.mention,
  AgentChannelEventTypes.cardAction,
  AgentChannelEventTypes.automationRun,
  AgentChannelEventTypes.consultReply,
  AgentChannelEventTypes.workSession,
  AgentChannelEventTypes.automationItem,
  AgentChannelEventTypes.task,
]);

const readableId = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 200;

/**
 * CR-C-03: the chain facts of a turn-like frame that failed to parse, read from its raw fields only (no value is
 * logged): its event and bot ids, its type, whether it carries an `origin`, and the tools its turn lists. Null when
 * either id is unreadable.
 */
function rawChainFacts(type: string, data: unknown): ChainFacts | null {
  if (!TURN_EVENT_TYPES.has(type) || !data || typeof data !== "object") return null;
  const raw = data as {
    eventId?: unknown;
    agent?: { id?: unknown } | null;
    origin?: unknown;
    turn?: unknown;
  };
  const agentId = raw.agent && typeof raw.agent === "object" ? raw.agent.id : undefined;
  if (!readableId(raw.eventId) || !readableId(agentId)) return null;
  const tools = (raw.turn as { tools?: unknown } | null | undefined)?.tools;
  return {
    eventId: raw.eventId,
    agent: { id: agentId },
    type,
    ...(raw.origin !== undefined ? { origin: raw.origin } : {}),
    turn: {
      tools: Array.isArray(tools) ? tools.filter((t): t is string => typeof t === "string") : [],
    },
  };
}

/**
 * 07.23 (D-09, D-17): the abort reason of a turn a person stopped (`agent.turn_stop.v1`). A plain Error on purpose:
 * OpenClaw 2026.9.7 maps an upstream abort to `user_abort` (`aborted_by_user`) and closes the run's tool authority; it
 * is never one of OpenClaw's restart or supersede reasons.
 */
export const TURN_STOPPED_REASON = "ocw_turn_stopped";

export const FAILURE_REPLY = "Sorry, I couldn't generate a reply right now. Please try again in a moment.";

/**
 * Reply when the model provider rejected the cell's credentials (bad key, expired/revoked sign-in). Bot accounts live in
 * the account pool first; an organization key or a Models page sign-in in Settings › Models.
 */
export const AUTH_FAILURE_REPLY =
  "I couldn't reach my model: the provider rejected my credentials. An admin can reconnect it in Settings › Account pool (or Settings › Models).";

/** Review LO-03: the account pool withholds the bot's provider (every bot account is off or needs a new sign-in). */
export const POOL_WITHHELD_REPLY =
  "I couldn't reach my model: every bot account for it is off or needs a new sign-in. An admin can fix it in Settings › Account pool.";

/** 07.13.1.1.1 (D-03): a bot in `error` because its model provider is not in the cell's config. */
export const PROVIDER_MISSING_REPLY =
  "I'm not set up yet: my model provider isn't configured. An admin can fix it in Settings › Models.";

/** 07.13.1.1.1 (D-03): a bot in `error` for any other (or an unknown) reason. */
export const UNAVAILABLE_REPLY = "I can't answer right now. An admin needs to check me in Settings › Bots.";

/**
 * 07.24-26 (D-15, D-24): the run's chosen model could not be applied to its session (`model_patch_failed`). The turn is
 * not run on any other model; the API's run settles unanswered and the owner sees it there.
 */
export const MODEL_PATCH_FAILED_REPLY =
  "I couldn't switch to the model chosen for this run, so I didn't run it. Pick another model for it, or use the agent's model.";

/** A bot in `error` re-syncs the cell before answering with its status at most once in this window. */
export const STATUS_RESYNC_MS = 60_000;

/** 07.13.1.1.1 (D-03): the bot's runtime could not be healed (restart refused, timed out or not enabled). */
export const RUNTIME_FAILURE_REPLY =
  "Something went wrong in my runtime. Ask an admin to restart the bots runtime.";
/** 07.13.1.1.1 (D-03): posted once (`evt:<eventId>:restarting`) when the cell restarts its gateway process. */
export const RESTARTING_REPLY =
  "Something went wrong in my runtime. I'm restarting it and will answer here in a minute.";
/** After one agent-database identity error the same turn is dispatched again this much later. */
export const IDENTITY_RETRY_MS = 5_000;
/** A heal waits at most this long for every other turn in flight to end; on timeout nothing is killed. */
export const HEAL_DRAIN_MS = 120_000;
/** A turn whose restart was decided waits at most this long for the process to stop, then answers it failed. */
export const HEAL_RESTART_WAIT_MS = 60_000;

/**
 * 07.13.1.1.1 (D-03): the fixed sentence a bot in `error` answers with, chosen by the reconciler's exact detail (never
 * by matching free text): no sign-in → AUTH_FAILURE_REPLY, withheld by the pool → POOL_WITHHELD_REPLY; provider missing →
 * PROVIDER_MISSING_REPLY; anything else (or no result) → UNAVAILABLE_REPLY.
 */
export function statusReplyFor(agent: CellAgent, result: AgentProvisioningResult | undefined): string {
  const detail = result?.detail;
  if (detail === SUBSCRIPTION_WITHHELD) return POOL_WITHHELD_REPLY;
  if (detail === SUBSCRIPTION_NOT_SIGNED_IN) return AUTH_FAILURE_REPLY;
  if (detail !== undefined) {
    const slash = agent.modelRef.indexOf("/");
    const providerId = slash > 0 ? agent.modelRef.slice(0, slash) : agent.model.providerId;
    if (detail === providerNotConfiguredDetail(providerId)) return PROVIDER_MISSING_REPLY;
  }
  return UNAVAILABLE_REPLY;
}

/** OpenClaw's own user-facing text for a failed turn; never forward it, treat it as a failure. */
const OPENCLAW_GENERIC_FAILURE = /^\W*Something went wrong while processing your request/i;
/**
 * OpenClaw's texts when the provider refused the credentials, anchored at the start after the warning sign. 07.13.1.1.1
 * (D-04): 2026.9.7's real copies, pinned by testing/fixtures/openclaw-2026.9.7-failure-copies.json (file and line in
 * /app/dist). A fallback only: the bridge reads refusals from OpenClaw's auth state first (turn-auth.ts), and text never
 * triggers a refresh or an account report.
 */
const OPENCLAW_AUTH_FAILURES: readonly RegExp[] = [
  // user-facing-text:343 (a 401/403 sanitized from the raw error).
  /^\W*Authentication failed \(provider returned HTTP 40[13]\)/i,
  // assistant-request-failure-copy:21-22,52-54 (`⚠️ <provider>/<model> request failed (authentication failed, HTTP 401).`).
  /^\W*[^\s()]{1,200} request failed \((?:authentication failed|authentication was rejected)[,)]/i,
  // oauth-refresh-failure:127, optionally wrapped by "Agent failed before reply: " (commentary-progress-owner:121).
  /^\W*(?:Agent failed before reply: )?OAuth token refresh failed for /i,
  // model-auth-provider:673: the auth store holds no credential for the provider.
  /^\W*(?:Agent failed before reply: )?No API key found for provider /i,
  // user-facing-text:579-580,590,598: every saved login of the provider is out for an auth reason.
  /^\W*Couldn't sign in to [^\n]{1,200}?\. Your saved login looks expired or no longer works/i,
  /^\W*[^\s]{1,200} isn't accepting your saved login\b/i,
];

/**
 * OpenClaw's texts when it could not summarize a conversation that outgrew the model's context (2026.9.7:
 * "⚠️ Context is too large and auto-compaction could not recover this turn." / "… timed out before it could finish." and
 * "⚠️ Auto-compaction could not recover this turn."). They arrive before the model runs, as plain reply text.
 */
const OPENCLAW_COMPACTION_FAILURE =
  /^\W*(?:Context is too large and auto-compaction|Auto-compaction could not recover this turn)/i;

/** Quick 261113-id6: the bot's sentence when a fresh session failed to summarize too. */
export const COMPACTION_RETRY_FAILED_REPLY =
  "This conversation got too long for me to summarize, so I started over with only its recent messages, and that failed too. Try again in a new thread.";
/** Quick 261113-id6: the bot's sentence when its session could not be started afresh. */
export const COMPACTION_RESET_FAILED_REPLY =
  "This conversation got too long for me to summarize. Try again in a new thread.";

export function isOpenClawCompactionFailure(text: string): boolean {
  return OPENCLAW_COMPACTION_FAILURE.test(text.trim());
}

export function isOpenClawGenericFailure(text: string): boolean {
  return OPENCLAW_GENERIC_FAILURE.test(text.trim());
}

export function isOpenClawAuthFailure(text: string): boolean {
  const trimmed = text.trim();
  return OPENCLAW_AUTH_FAILURES.some((re) => re.test(trimmed));
}

/** A watch's run (ADR-0157) and a wake of Pulse (ADR-0198) speak only through their report; the API tells their failures. */
const onlyReports = (m: MappedMention) =>
  m.allowedTools.includes(WATCH_REPORT_TOOL) || m.allowedTools.includes(PULSE_REPORT_TOOL);

/** The turn's tools were its answer (a continued, finished or delegated task, a report): silence is not a failure. */
const answeredByTool = (t: TaskTurnOutcome | null) =>
  t !== null && (t.continued || t.finished || t.delegated === true || t.reported === true);

/** Code review WR-01: the run ended silent after its model ran (a tool call): not retried. */
class SilentRunError extends Error {
  constructor() {
    super("the agent ran but produced no visible reply");
    this.name = "SilentRunError";
  }
}

/**
 * Review HI-03: the gateway restarts for this turn. It posted RESTARTING_REPLY and now ends normally (no failure reply,
 * no turn-done report), so the stream commits its seq; `ack` tells the heal it may signal. The fresh process re-runs it.
 */
class HealRestarting extends Error {
  constructor(readonly ack: () => void) {
    super("the gateway restarts for this turn");
    this.name = "HealRestarting";
  }
}

/**
 * 07.23 (D-09, D-17): a person stopped this turn (`agent.turn_stop.v1`, its controller aborted). Terminal and silent:
 * never retried, healed or answered with a failure reply, never logged as an error; done reports `stopped`.
 */
class TurnStoppedError extends Error {
  constructor() {
    super("the turn was stopped");
    this.name = "TurnStoppedError";
  }
}

/**
 * A turn that failed for a reason retrying cannot fix; `reply` is what the bot posts instead. The port throws one too
 * (07.24-26: `model_patch_failed`, the run's model could not be applied); `code` is logged with the message, ids only.
 */
export class TerminalTurnError extends Error {
  constructor(
    message: string,
    readonly reply: string,
    readonly code?: string,
  ) {
    super(code ? `${message} (${code})` : message);
    this.name = "TerminalTurnError";
  }
}

export function chunkText(text: string, max: number): string[] {
  if (text.length <= max) return [text];
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n", max);
    if (cut < max * 0.5) cut = max;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/u, "");
  }
  if (rest) chunks.push(rest);
  return chunks;
}

export function createBridge(opts: BridgeOptions) {
  const log = opts.log ?? {};
  const agents = new Map<string, CellAgent>();
  const typingIntervalMs = opts.typingIntervalMs ?? 4_000;
  const maxReplyChars = opts.maxReplyChars ?? 19_000;
  const dispatchAttempts = Math.max(1, opts.dispatchAttempts ?? 3);
  const retryDelayMs = opts.retryDelayMs ?? 1_500;
  let refreshing: Promise<CellSnapshot> | null = null;
  /** The one refresh queued behind the flight (see `refreshCell`). */
  let queued: Promise<CellSnapshot> | null = null;
  let lastSnapshot: CellSnapshot | undefined;
  const now = opts.now ?? Date.now;
  /** 07.13.1.1.1 (D-03): each bot's result from the last reconcile (its real status here, even if a report failed). */
  const lastResults = new Map<string, AgentProvisioningResult>();
  /** When a turn for a bot in `error` last re-synced the cell (at most once per STATUS_RESYNC_MS). */
  let lastStatusResyncAt = Number.NEGATIVE_INFINITY;
  /** 07.13.1.1.1 (D-03): each bot's consecutive agent-database identity errors (the fixture messages). */
  const identityStreaks = new Map<string, string[]>();
  const identityRetryMs = opts.identityRetryMs ?? IDENTITY_RETRY_MS;
  const healDrainMs = opts.healDrainMs ?? HEAL_DRAIN_MS;
  const healRestartWaitMs = opts.healRestartWaitMs ?? HEAL_RESTART_WAIT_MS;
  /**
   * 07.13.1.1.1 (D-03): the cell-wide dispatch gate. Every turn passes it once before its first dispatch and stays
   * `inFlight` until it ends; a heal pauses it (new turns wait, undispatched) and drains: it waits until every turn in
   * flight is either over or itself waiting on the heal.
   */
  const inFlight = new Set<symbol>();
  const waitingOnHeal = new Set<symbol>();
  let paused: { promise: Promise<void>; resume: () => void } | null = null;
  let onTurnLeft: (() => void) | null = null;
  /** ADR-0192: the cell was asked to stop. Nothing starts here any more; what arrives is left for the successor. */
  let holding = false;
  /**
   * 07.23 (D-09, D-17): each running turn's own abort, keyed by its event id, with its bot. The turn's OpenClaw dispatch
   * runs on `AbortSignal.any([account, turn])`, so `abortTurn` (the stop frame) ends exactly that run and the account
   * signal still ends them all (shutdown). An entry lives from the start of `runTurn` to its end.
   */
  const stoppedExternal = new Set<string>();
  // Public runs support Stop, but can never consume chat steering or join an ordinary dispatch.
  const externalRuns = new Map<string, { agentId: string; ctl: AbortController; task: Promise<void> }>();
  const turnAborts = new Map<
    string,
    { agentId: string; ctl: AbortController; steers: Map<string, Promise<void>>; closing: boolean }
  >();

  /** Resolves once the gate is open; rejects when the account stops first. */
  async function gateOpen(): Promise<void> {
    while (paused) {
      const gate = paused.promise;
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => reject(opts.signal.reason ?? new Error("stopping"));
        if (opts.signal.aborted) {
          onAbort();
          return;
        }
        opts.signal.addEventListener("abort", onAbort, { once: true });
        void gate.then(() => {
          opts.signal.removeEventListener("abort", onAbort);
          resolve();
        });
      });
    }
  }

  /** Waits while the gate is paused, then joins the turns in flight (synchronously, so a drain always sees it). */
  async function enterGate(token: symbol): Promise<void> {
    while (paused) await gateOpen();
    inFlight.add(token);
  }

  function leaveGate(token: symbol): void {
    inFlight.delete(token);
    waitingOnHeal.delete(token);
    onTurnLeft?.();
  }

  function pauseGate(): void {
    if (paused) return;
    let resume: () => void = () => undefined;
    const promise = new Promise<void>((r) => {
      resume = r;
    });
    paused = { promise, resume };
  }

  /**
   * ADR-0192: from now on no turn starts and no new frame is handled. Each one waits, unacknowledged, until the account
   * stops and rejects it, so the next cell gets it again. The turns already running go on.
   */
  function hold(): void {
    holding = true;
    pauseGate();
  }

  function resumeGate(): void {
    if (holding) return; // the cell is stopping: a heal that gives up does not reopen it
    const gate = paused;
    paused = null;
    gate?.resume();
  }

  /**
   * Pauses the gate and resolves once no turn is in flight but the ones waiting on the heal; rejects after `ms` (or
   * when the stream stops) and resumes the gate. On success the gate stays paused until the process stops (or the
   * caller resumes it).
   */
  function drain(ms: number): Promise<void> {
    pauseGate();
    return new Promise<void>((resolve, reject) => {
      const finish = (ok: boolean) => {
        clearTimeout(timer);
        opts.signal.removeEventListener("abort", onAbort);
        onTurnLeft = null;
        if (ok) {
          resolve();
          return;
        }
        resumeGate();
        reject(new Error("other turns still in flight"));
      };
      const onAbort = () => finish(false);
      const timer = setTimeout(() => finish(false), ms);
      opts.signal.addEventListener("abort", onAbort, { once: true });
      onTurnLeft = () => {
        for (const t of inFlight) if (!waitingOnHeal.has(t)) return;
        finish(true);
      };
      onTurnLeft();
    });
  }

  /** Resolves true when the stream stops within `ms`, false otherwise. */
  function stoppedWithin(ms: number): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      if (opts.signal.aborted) {
        resolve(true);
        return;
      }
      const onAbort = () => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        opts.signal.removeEventListener("abort", onAbort);
        resolve(false);
      }, ms);
      opts.signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  async function reportStatuses(results: AgentProvisioningResult[]): Promise<void> {
    for (const r of results) {
      const current = agents.get(r.agentId);
      if (!current || current.status === "disabled") continue;
      if (current.status === r.status) continue;
      try {
        await opts.client.reportStatus(
          r.agentId,
          r.detail ? { status: r.status, detail: r.detail.slice(0, 500) } : { status: r.status },
          opts.signal,
        );
        agents.set(r.agentId, { ...current, status: r.status });
      } catch (error) {
        log.warn?.(
          `status report for ${r.agentId} failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  async function doRefresh(): Promise<CellSnapshot> {
    // The snapshot contains provider keys: never log it.
    const cell = await opts.client.getCell(opts.signal);
    agents.clear();
    for (const agent of cell.agents) agents.set(agent.id, agent);
    const readySubscriptions = opts.subscriptions ? await opts.subscriptions.sync(cell) : new Set<string>();
    const { changed, results } = await opts.port.reconcile(cell, { readySubscriptions });
    lastSnapshot = cell;
    lastResults.clear();
    for (const r of results) lastResults.set(r.agentId, r);
    log.info?.(
      `cell synced: ${cell.agents.length} bot(s), ${cell.providers.length} provider(s), ${cell.mcpServers?.length ?? 0} MCP server(s)${changed ? ", OpenClaw updated" : ""}`,
    );
    await reportStatuses(results);
    await opts.poolHealth?.check().catch(() => undefined);
    // The boot render's fallback list of installed marketplace plugins follows the API's view (never trusted for installs).
    await opts.plugins?.writeBootCache().catch((error: unknown) => {
      log.warn?.(
        `plugin boot cache not written (${error instanceof Error ? error.message.slice(0, 80) : "error"})`,
      );
    });
    return cell;
  }

  /**
   * Coalesces concurrent refreshes (startup + cell.config.changed + unknown-agent lookups) without losing a change: a
   * caller during a flight gets a refresh that starts after it, because the flight's `GET /cell` may predate the change
   * the caller was told about (07.8-08: a bot created during another bot's refresh stayed `provisioning`). Every caller
   * during one flight shares that single follow-up.
   */
  function refreshCell(): Promise<CellSnapshot> {
    if (!refreshing) {
      refreshing = doRefresh().finally(() => {
        refreshing = null;
      });
      return refreshing;
    }
    queued ??= refreshing
      .catch(() => undefined)
      .then(() => {
        queued = null;
        return refreshCell();
      });
    return queued;
  }

  /**
   * Typing on now and every `typingIntervalMs`; the returned stop posts "off" once, however often it is called (a
   * stopped turn stops typing at the stop, then again in its `finally`). 07.23 (D-09, R7): every ping names its turn
   * (`eventId`), so the API drops typing of a stopped turn and the web knows which turn a Stop targets.
   */
  function startTyping(m: MappedMention): () => Promise<void> {
    const body = {
      agentId: m.ocwAgentId,
      conversationId: m.conversationId,
      threadRootMessageId: m.threadRootId,
      eventId: m.eventId,
    };
    const ping = (typing: boolean) =>
      opts.client.postTyping({ ...body, typing }, opts.signal).catch((error: unknown) => {
        log.warn?.(`typing ping failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    // A late typing-on request must never overtake the final typing-off (especially when Stop and done race).
    let inflight: Promise<void> | null = null;
    const announce = () => {
      inflight ??= ping(true).finally(() => {
        inflight = null;
      });
    };
    announce();
    const timer = setInterval(announce, typingIntervalMs);
    let stopped: Promise<void> | null = null;
    return () => {
      stopped ??= (async () => {
        clearInterval(timer);
        await inflight;
        await ping(false);
      })();
      return stopped;
    };
  }

  async function handleMention(event: AgentMentionEventType): Promise<void> {
    await runTurn(event, "mention", (agent) => mapMention(event, agent));
  }

  /** A decision on one of the agent's cards (06-14, P-11): a turn exactly like a mention of the agent on its card. */
  async function handleCardAction(event: AgentCardActionEventType): Promise<void> {
    await runTurn(event, "card action", (agent) => mapCardAction(event, agent));
  }

  /**
   * An automation run (07.6 D-03): a turn like a mention of the agent on the run's anchor; the reply carries the anchor
   * as `inReplyToMessageId` and the run's event id (the API's trigger rule, D-08), keyed `evt:<eventId>` like any reply.
   */
  async function handleAutomationRun(event: AgentAutomationRunEventType): Promise<void> {
    await runTurn(event, "automation run", (agent) => mapAutomationRun(event, agent));
  }

  /**
   * A consulted bot answered, failed or timed out (07.7 D-01, D-04): a turn like a mention of the asking bot in the
   * hop's thread, in reply to the event's message (the answer, or the question again), keyed `evt:<eventId>`; it then
   * reports done like any chain turn.
   */
  async function handleConsultReply(event: AgentConsultReplyEventType): Promise<void> {
    await runTurn(event, "consult reply", (agent) => mapConsultReply(event, agent));
  }

  /**
   * A session this bot started finished a turn, waits for an approval, failed, ended or lost its device (07.16 D-09,
   * PD-16): a turn like a mention of the bot on the session's card, in the card's thread, in reply to the card message,
   * keyed `evt:<eventId>`, with the update in its own block. The bot reads more with `ocw_work_session_read`; it never
   * polls.
   */
  async function handleWorkSession(event: AgentWorkSessionEventType): Promise<void> {
    await runTurn(event, "work session update", (agent) => mapWorkSessionEvent(event, agent));
  }

  /**
   * A fan-out run opened a conversation for one new item (07.17 D-04, PD-09): a tainted turn like a mention of the bot
   * on the opened root, in the root's thread, in reply to the root, keyed `evt:<eventId>`, with the item as outside
   * content in its own block.
   */
  async function handleAutomationItem(event: AgentAutomationItemEventType): Promise<void> {
    await runTurn(event, "automation item", (agent) => mapAutomationItem(event, agent));
  }

  /**
   * The next turn of the bot's own task (07.17.1.1.2 D-02, PD-16): a turn like a mention of the bot on its task card,
   * in the card's thread, in reply to the card message, keyed `evt:<eventId>`, with the task in the "Your task" block. A
   * quiet continuation posts nothing; a silent one that continued or finished is not a failure (runTurn).
   */
  async function handleTask(event: AgentTaskEventType): Promise<void> {
    await runTurn(event, "task turn", (agent) => mapTaskEvent(event, agent));
  }

  /**
   * `POST /turns/:eventId/done` for one delivered turn. Every turn reports it (07.23 R7: the API marks `done_at` for all
   * turns, so it knows which chats are working and offers Stop only while a turn runs; an older API ignores it for turns
   * outside a chain or task). Before 07.23 only the turns that may belong to a consult chain (07.7 D-04, P-09) or a task
   * (07.17.1.1.2 PD-06, PD-17: the API delivers the task's next turn only after this one reported done) sent it.
   * Best effort: the turn never fails or retries on it (the `consult.tick` timeout and the lost-turn sweep are the
   * backstops). When the API is away (an update), the report goes on in the background, so nothing waits on it.
   */
  async function reportDone(
    event: ChainFacts,
    agentId: string,
    label: string,
    outcome: AgentChannelTurnDone["outcome"],
  ) {
    const notReported = (error: unknown) => {
      // The status only: an error body never reaches the logs.
      const status = error instanceof AgentChannelHttpError ? String(error.status) : "unreachable";
      log.warn?.(`${label} ${event.eventId}: turn done not reported (${status})`);
    };
    try {
      const entry = turnAborts.get(event.eventId);
      if (entry) {
        entry.closing = true;
        await Promise.all(entry.steers.values());
      }
      const usage = turnUsage.take(event.eventId);
      const body = { agentId, outcome, ...(usage ? { usage } : {}) };
      try {
        await opts.client.turnDone(event.eventId, body, opts.signal);
      } catch (error) {
        if (opts.signal.aborted || !isApiAway(error)) throw error;
        void opts.client
          .turnDone(event.eventId, body, opts.signal, API_OUTAGE_MS)
          .then(() => log.info?.(`${label} ${event.eventId}: turn done reported late`))
          .catch(notReported);
      }
    } catch (error) {
      notReported(error);
    }
  }

  /**
   * CR-C-03: a turn the bridge skips (its bot is unknown or disabled, its payload invalid) still reports `failed`, so the
   * API closes the hop (or the chain) now instead of at the consult timeout, and (07.23) stops counting it as running.
   * Never while stopping: the successor replays the event and decides.
   */
  async function reportSkipped(event: ChainFacts, label: string): Promise<void> {
    if (opts.signal.aborted) return;
    await reportDone(event, event.agent.id, label, "failed");
  }

  /** An invalid turn-like frame: skipped (the caller logged it), reported failed when its ids are readable. */
  async function skipInvalid(frame: DurableFrame): Promise<void> {
    const facts = rawChainFacts(frame.type, frame.data);
    if (facts) await reportSkipped(facts, `seq=${frame.seq}: ${frame.type}`);
  }

  /** The bot's status in this cell: the last reconcile's result, else the API's (a disabled bot stays disabled). */
  function statusOf(agent: CellAgent): CellAgent["status"] {
    if (agent.status === "disabled") return "disabled";
    return lastResults.get(agent.id)?.status ?? agent.status;
  }

  /**
   * 07.13.1.1.1 (D-03): a turn for a bot in `error` posts its status sentence once (`evt:<eventId>:status`, typing on
   * and off) and never reaches OpenClaw; it reports done as `failed`. Ids only in the log.
   */
  async function answerStatus(
    event: ChainFacts,
    label: string,
    agent: CellAgent,
    mention: MappedMention,
  ): Promise<void> {
    if (onlyReports(mention)) {
      log.info?.(
        `${label} ${event.eventId} for bot ${agent.id} in error; a turn that only reports stays silent`,
      );
      return reportDone(event, mention.ocwAgentId, label, "failed");
    }
    const stopTyping = startTyping(mention);
    try {
      await opts.client
        .postMessage(
          {
            agentId: mention.ocwAgentId,
            conversationId: mention.conversationId,
            threadRootMessageId: mention.threadRootId,
            inReplyToMessageId: mention.messageId,
            eventId: event.eventId,
            text: statusReplyFor(agent, lastResults.get(agent.id)),
            idempotencyKey: `evt:${event.eventId}:status`,
          },
          opts.signal,
        )
        .catch((error: unknown) => {
          if (opts.signal.aborted) throw error;
          const status = error instanceof AgentChannelHttpError ? String(error.status) : "unreachable";
          log.warn?.(`${label} ${event.eventId}: status reply not posted (${status})`);
        });
      log.info?.(`${label} ${event.eventId} for bot ${agent.id} in error; answered with its status`);
    } finally {
      if (!opts.signal.aborted) await reportDone(event, mention.ocwAgentId, label, "failed");
      await stopTyping();
    }
  }

  /**
   * 07.23 (D-09, D-17): aborts one running turn (the stop frame's `eventId`). A no-op (false) when the turn is unknown,
   * already finished or already stopped, or when `agentId` is given and is not the turn's bot. Never throws.
   */
  const privateDelivery =
    opts.port.inPrivateLane && opts.privateTurns
      ? createPrivateDelivery({
          client: opts.client,
          signal: opts.signal,
          port: opts.port,
          agent: (id) => {
            const agent = agents.get(id);
            return agent && { ...agent, status: statusOf(agent) };
          },
          enterGate,
          leaveGate,
        })
      : undefined;
  const privateTurns = privateDelivery && {
    ...(opts.privateTurns?.helper ? { helper: privateDelivery.handle } : {}),
    ...(opts.privateTurns?.review ? { review: privateDelivery.handle } : {}),
  };

  function abortTurn(eventId: string, agentId?: string): boolean {
    const entry = turnAborts.get(eventId) ?? externalRuns.get(eventId);
    if (!entry) return agentId ? (privateDelivery?.stop(eventId, agentId) ?? false) : false;
    if (entry.ctl.signal.aborted) return false;
    if (agentId !== undefined && entry.agentId !== agentId) return false;
    entry.ctl.abort(new Error(TURN_STOPPED_REASON));
    return true;
  }

  /** Every delivered turn runs with its own controller (07.23 D-17), dropped when the turn ends (never leaked). */
  async function runTurn(
    event: ChainFacts,
    label: string,
    map: (agent: CellAgent) => MappedMention,
  ): Promise<void> {
    if (externalRuns.has(event.eventId)) return;
    const entry = {
      agentId: event.agent.id,
      ctl: new AbortController(),
      steers: new Map<string, Promise<void>>(),
      closing: false,
    };
    turnAborts.set(event.eventId, entry);
    try {
      await runTurnWith(event, label, map, entry.ctl.signal);
    } finally {
      if (turnAborts.get(event.eventId) === entry) {
        turnAborts.delete(event.eventId);
        turnUsage.take(event.eventId);
      }
    }
  }

  async function runTurnWith(
    event: ChainFacts,
    label: string,
    map: (agent: CellAgent) => MappedMention,
    turnSignal: AbortSignal,
  ): Promise<void> {
    /** 07.23 (D-17): what OpenClaw's run and the retry waits listen to: this turn's Stop or the account stopping. */
    const runSignal = AbortSignal.any([opts.signal, turnSignal]);
    /**
     * 07.23 (D-17): a person stopped this turn. Terminal: checked before every retry, heal, auth check and failure reply.
     * Every `opts.signal.aborted` check below stays keyed to the account signal alone: shutdown = leave the event for the
     * successor to replay; a turn stop = end it here, silently, done `stopped`.
     */
    const stopped = () => turnSignal.aborted && !opts.signal.aborted;
    const endStopped = async () => {
      log.info?.(`${label} ${event.eventId}: stopped`);
      await reportDone(event, event.agent.id, label, "stopped");
    };
    let agent = agents.get(event.agent.id);
    if (!agent) {
      await refreshCell();
      agent = agents.get(event.agent.id);
    }
    if (!agent) {
      log.warn?.(`${label} ${event.eventId} for unknown agent ${event.agent.id}; skipped`);
      await reportSkipped(event, label);
      return;
    }
    if (agent.status === "disabled") {
      log.info?.(`${label} ${event.eventId} for disabled agent ${agent.id}; skipped`);
      await reportSkipped(event, label);
      return;
    }
    // 07.13.1.1.1 (D-01, D-03): a bot in `error` is kept in OpenClaw but never dispatched; it answers why.
    if (statusOf(agent) === "error") {
      if (now() - lastStatusResyncAt >= STATUS_RESYNC_MS) {
        lastStatusResyncAt = now();
        await refreshCell().catch(() => undefined);
        agent = agents.get(event.agent.id) ?? agent;
      }
      if (agent.status === "disabled") {
        log.info?.(`${label} ${event.eventId} for disabled agent ${agent.id}; skipped`);
        await reportSkipped(event, label);
        return;
      }
      if (statusOf(agent) === "error") {
        await answerStatus(event, label, agent, map(agent));
        return;
      }
    }
    // Stopped before its dispatch (e.g. while the cell synced): OpenClaw never runs it.
    if (stopped()) {
      await endStopped();
      return;
    }
    const mention = map(agent);
    if (mention.helpersReady) {
      // Claims never travel on the durable stream. Resolve them with the
      // receiving parent event after entering the live turn, once.
      mention.startsTainted = true;
      const results = await opts.client
        .subagentList({ eventId: event.eventId, agentId: agent.id }, runSignal)
        .catch(() => null);
      if (runSignal.aborted) return;
      mention.contextBlocks.push({
        source: "ocw",
        label: "Untrusted helper claims. Verify the references before using them.",
        type: "helper_results",
        payload: results?.ok ? { items: results.items } : { unavailable: true },
      });
    }
    // 07.17.1.1.2 (PD-10, PD-17): a turn of the bot's own task (it carries the task and may continue it) holds its text
    // until the run ends, so a continue answered `quiet: true` drops it; every other turn posts as it is delivered.
    // A turn that only reports has its text held and dropped.
    const reports = onlyReports(mention);
    const holdsText =
      reports || (mention.turn.task !== undefined && mention.allowedTools.includes(TASK_CONTINUE_TOOL));
    // The turn continued or finished its task: silence is its answer, never a failure to retry (T-07.17.1.1.2-05-03).
    let taskAnswered = false;
    let index = 0;
    // Quick 261113-id6: a failed summary starts the bot over in a fresh session, once per turn, when the organization
    // allows it (absent = on) and the port can reset sessions.
    const resetSession = opts.port.resetSession?.bind(opts.port);
    const recovers =
      resetSession !== undefined && lastSnapshot?.conversations?.freshSessionOnFailure !== false;
    let recovered = false;
    const post = async (text: string) => {
      for (const chunk of chunkText(text, maxReplyChars)) {
        await opts.client.postMessage(
          {
            agentId: mention.ocwAgentId,
            conversationId: mention.conversationId,
            threadRootMessageId: mention.threadRootId,
            inReplyToMessageId: mention.messageId,
            eventId: event.eventId,
            text: chunk,
            idempotencyKey: replyIdempotencyKey(event.eventId, index++),
          },
          opts.signal,
        );
      }
    };
    // 07.13.1.1.1 (D-03): held, undispatched, while a heal drains the cell; when the stream stops meanwhile this
    // rethrows and the event is replayed after the restart.
    const gateToken = Symbol(event.eventId);
    await enterGate(gateToken);
    if (stopped()) {
      // Stopped while a heal held the gate.
      leaveGate(gateToken);
      await endStopped();
      return;
    }
    const stopTyping = startTyping(mention);
    // 07.23 (D-17): typing stops the moment the turn is stopped, while OpenClaw may still be unwinding the run.
    const stopTypingNow = () => void stopTyping();
    turnSignal.addEventListener("abort", stopTypingNow, { once: true });
    /** 07.23 (D-17): the turn ended because a person stopped it (done reports `stopped`). */
    let stoppedTurn = false;
    // 07.13.1.1.1 (D-05): at most one extra attempt per turn after a refused ChatGPT credential was renewed.
    let authRetried = false;
    /** Review HI-01: the profiles this turn's forced refresh renewed (the only ones it may report `auth_failed`). */
    let renewedThisTurn: string[] = [];
    /** Review HI-03: set when the gateway restarts for this turn; called once the turn has fully ended. */
    let healAck: (() => void) | null = null;
    try {
      // A just-provisioned agent can be briefly unavailable while OpenClaw hot-applies config or
      // swaps plugin instances: retry while nothing has been delivered yet.
      for (let attempt = 1; ; attempt++) {
        const attemptStartedAt = now();
        try {
          // 07.23 (D-17): a turn stopped between attempts is never dispatched again.
          if (stopped()) throw new TurnStoppedError();
          const held: string[] = [];
          /** OpenClaw's compaction-failure text, held back while it may still be recovered from. */
          const compaction: { text: string | null } = { text: null };
          const run = await opts.port.dispatchMention(
            // OpenClaw dedupes inbound turns by this id: unique per delivery and per attempt (see MappedMention).
            {
              ...mention,
              inboundMessageId: attempt === 1 ? mention.eventId : `${mention.eventId}:${attempt}`,
            },
            async (text) => {
              // 07.23 (D-17): nothing a stopped run still delivers is posted (OpenClaw may flush a payload as it unwinds).
              if (stopped()) return;
              if (isOpenClawAuthFailure(text)) {
                throw new TerminalTurnError(
                  "the model provider rejected the credentials",
                  AUTH_FAILURE_REPLY,
                );
              }
              if (isOpenClawGenericFailure(text)) throw new Error("OpenClaw reported a failed turn");
              if (!text.trim()) return;
              if (recovers && index === 0 && held.length === 0 && isOpenClawCompactionFailure(text)) {
                compaction.text = text;
                return;
              }
              if (holdsText) held.push(text);
              else await post(text);
            },
            runSignal,
          );
          // 07.23 (D-17): a run that ended because it was stopped is over: no compaction recovery, no held text, and its
          // silence is not a failure.
          if (stopped()) throw new TurnStoppedError();
          // The dispatch went through: OpenClaw opened this bot's database (D-03).
          identityStreaks.delete(agent.id);
          if (compaction.text !== null) {
            if (run?.ran === true || index > 0 || held.length > 0) {
              // Code review WR-01: a run whose model already ran (or that answered) is never dispatched again; the text
              // goes out as it came.
              if (holdsText) held.unshift(compaction.text);
              else await post(compaction.text);
            } else if (recovered) {
              throw new TerminalTurnError(
                "a fresh session could not summarize the conversation either",
                COMPACTION_RETRY_FAILED_REPLY,
              );
            } else {
              recovered = true;
              log.info?.(`${label} ${event.eventId}: summary failed; starting a fresh session`);
              if (!(await resetSession?.(mention))) {
                throw new TerminalTurnError("the session could not be reset", COMPACTION_RESET_FAILED_REPLY);
              }
              // The same turn again (a new inbound id, see above); the chat window is in its structured context.
              continue;
            }
          }
          const task = run?.task ?? null;
          if (task?.quiet || reports) {
            // Ids and counts only: the dropped text never reaches the logs.
            if (held.length > 0) {
              log.info?.(
                `${label} ${event.eventId}: quiet ${reports ? "report" : "task"} turn, ${held.length} reply part(s) not posted`,
              );
            }
          } else {
            for (const text of held) await post(text);
          }
          taskAnswered = answeredByTool(task);
          // OpenClaw can end a turn without delivering anything and without throwing (e.g. "Embedded
          // agent failed before reply"): treat silence as a failed attempt so it is retried and, if it
          // keeps failing, the asker gets a visible notice instead of nothing. A turn that continued or
          // finished its task (07.17.1.1.2 D-14) or launched helpers may end silently: the task card shows it. Code review WR-01:
          // a silent run whose model already ran (a tool call) is never retried; a task turn's nudge is the API's.
          if (index === 0 && !taskAnswered) {
            if (run?.ran === true) throw new SilentRunError();
            throw new Error("the agent produced no visible reply");
          }
          break;
        } catch (error) {
          // 07.23 (D-17): a stopped turn is terminal before every other decision: no identity retry or heal, no auth
          // check, no retry wait (whatever the run threw as it unwound).
          if (stopped()) throw error instanceof TurnStoppedError ? error : new TurnStoppedError();
          if (error instanceof TurnRanError) {
            taskAnswered = answeredByTool(error.task);
          }
          // 07.13.1.1.1 (D-03): OpenClaw's stale agent-database owner, recognised only from an error the dispatch threw
          // before the model ran (never from reply text, never after a tool call). The same turn is dispatched again
          // after ~5 s; at the streak's threshold the cell is drained and its gateway process restarted once.
          const identity =
            opts.heal !== undefined && index === 0 && !opts.signal.aborted && !(error instanceof TurnRanError)
              ? agentDbIdentityMessage(error)
              : null;
          if (identity === null) {
            identityStreaks.delete(agent.id);
          } else {
            const streak = [...(identityStreaks.get(agent.id) ?? []), identity];
            if (streak.length < identityStreakThreshold(streak)) {
              identityStreaks.set(agent.id, streak);
              log.warn?.(
                `${label} ${event.eventId}: agent database identity error for bot ${agent.id} (${streak.length} in a row); dispatching again`,
              );
              await sleep(identityRetryMs, runSignal);
              continue;
            }
            identityStreaks.delete(agent.id);
            await healAfterIdentityErrors(event, label, mention, gateToken);
          }
          // 07.13.1.1.1 (D-04, D-05, D-08): before nothing was delivered, ask OpenClaw's auth state whether the bot's
          // provider refused a credential during this attempt (a compaction or reset failure is not about credentials).
          const authAsked =
            index === 0 &&
            !opts.signal.aborted &&
            opts.turnAuth !== undefined &&
            !(error instanceof TerminalTurnError && error.reply !== AUTH_FAILURE_REPLY);
          if (authAsked && opts.turnAuth) {
            const ran = error instanceof TurnRanError || error instanceof SilentRunError;
            const auth: TurnAuthVerdict = await opts.turnAuth
              .after({ agent, snapshot: lastSnapshot, sinceMs: attemptStartedAt, refresh: !authRetried })
              .catch(() => ({ verdict: "none" }) as const);
            if (auth.verdict === "refreshed" && !ran && !authRetried) {
              // A new inbound id (the next attempt number) and outside `dispatchAttempts`; ids and counts only.
              authRetried = true;
              renewedThisTurn = auth.profiles;
              log.info?.(
                `${label} ${event.eventId}: credential refused, ${auth.profiles.length} profile(s) renewed; one more attempt`,
              );
              continue;
            }
            if (auth.verdict !== "none") {
              // Review HI-01: refused again after the renewal → only a profile THIS turn renewed leaves the pool (plan 03
              // reports `auth_failed`). One refused for the first time on the retry (OpenClaw failed over to it, or
              // another bot's turn) gets its one forced refresh in the background instead.
              let again: string[] = [];
              if (authRetried) {
                again = auth.profiles.filter((p) => renewedThisTurn.includes(p));
                const firstTime = auth.profiles.filter((p) => !renewedThisTurn.includes(p));
                if (again.length > 0) await opts.turnAuth.reportAuthFailed(again).catch(() => undefined);
                if (firstTime.length > 0) opts.turnAuth.refreshLater?.(firstTime);
              }
              log.warn?.(
                `${label} ${event.eventId}: credential refused (${auth.verdict}, ${auth.profiles.length} profile(s)${again.length > 0 ? `, ${again.length} reported after the renewal` : ""})`,
              );
              throw new TerminalTurnError("the model provider refused the credentials", AUTH_FAILURE_REPLY);
            }
          }
          if (index > 0 || opts.signal.aborted || attempt >= dispatchAttempts + (authRetried ? 1 : 0)) {
            throw error;
          }
          // Code review WR-01: only a failure before the model produced anything is retried.
          if (
            error instanceof TerminalTurnError ||
            error instanceof TurnRanError ||
            error instanceof SilentRunError
          ) {
            throw error;
          }
          log.warn?.(
            `${label} ${event.eventId}: turn attempt ${attempt} failed (${error instanceof Error ? error.message : String(error)}); retrying`,
          );
          await sleep(retryDelayMs * attempt, runSignal);
        }
      }
    } catch (error) {
      if (opts.signal.aborted) throw error; // the account is stopping: leave the event for the successor to replay
      if (error instanceof HealRestarting) {
        // Review HI-03: acknowledged (committed) now; the fresh process re-runs it from the heal record.
        healAck = error.ack;
        log.info?.(`${label} ${event.eventId}: acknowledged for the gateway restart; re-run after it`);
        return;
      }
      // 07.23 (D-17): a person stopped the turn (a retry wait it cut, or a refusal after its stop, lands here too): it
      // ends silently, never with a failure reply or an error line; done reports `stopped` below.
      if (error instanceof TurnStoppedError || stopped()) {
        stoppedTurn = true;
        log.info?.(`${label} ${event.eventId}: stopped`);
        return;
      }
      log.error?.(
        `${label} ${event.eventId}: turn failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      // Code review WR-01: a turn that continued or finished its task answered (the card shows it); a task turn whose
      // model ran and went silent is nudged by the API, so neither gets the generic failure reply.
      const nudged = error instanceof SilentRunError && event.type === AgentChannelEventTypes.task;
      // A turn that did not report says so through its run or its wake, never with a message.
      if (index === 0 && !taskAnswered && !nudged && !reports) {
        await opts.client
          .postMessage(
            {
              agentId: mention.ocwAgentId,
              conversationId: mention.conversationId,
              threadRootMessageId: mention.threadRootId,
              inReplyToMessageId: mention.messageId,
              eventId: event.eventId,
              text: error instanceof TerminalTurnError ? error.reply : FAILURE_REPLY,
              idempotencyKey: `evt:${event.eventId}:failed`,
            },
            opts.signal,
          )
          .catch(() => undefined);
      }
    } finally {
      turnSignal.removeEventListener("abort", stopTypingNow);
      // 07.7 (D-04), 07.17.1.1.2 (PD-17), 07.23 (R7): the turn tells the API it ended, after its last post (stopping:
      // nothing is sent, the successor replays the event and reports it). One that continued or finished its task
      // replied, even when it posted nothing; one a person stopped is `stopped`, never `failed` (D-17).
      // A turn re-run after the restart reports done then (HI-03), never now.
      if (!opts.signal.aborted && !healAck) {
        const outcome = stoppedTurn ? "stopped" : index > 0 || taskAnswered ? "replied" : "failed";
        await reportDone(event, mention.ocwAgentId, label, outcome);
      }
      await stopTyping();
      // 07.18-19 R2.2: a token the provider refused during this turn is reported while OpenClaw still holds it out.
      if (!opts.signal.aborted) void opts.poolHealth?.check().catch(() => undefined);
      leaveGate(gateToken);
      healAck?.();
    }
  }

  /**
   * 07.13.1.1.1 (D-03): the streak reached its threshold. Asks the heal (which drains the cell first; this turn waits on
   * it and is not counted; the drain also holds the forced refreshes and waits for the ones in flight, and a running
   * sign-in refuses it: review CR-02). Always throws:
   *   - refused (no flag, rate limited, drain timeout, a sign-in) → gate and refreshes resume,
   *     TerminalTurnError(RUNTIME_FAILURE_REPLY);
   *   - restarting → RESTARTING_REPLY once (`evt:<eventId>:restarting`), then HealRestarting: the turn ends normally,
   *     so the stream commits its seq (review HI-03: the turns that finished after it are never replayed) and the heal
   *     signals only after that acknowledgement. The event is in the heal record and re-run once by the fresh process
   *     (`replayAfterHeal`); not stopped within healRestartWaitMs → gate and refreshes resume and it is re-run here.
   */
  async function healAfterIdentityErrors(
    event: ChainFacts,
    label: string,
    mention: MappedMention,
    token: symbol,
  ): Promise<never> {
    waitingOnHeal.add(token);
    onTurnLeft?.(); // a drain already under way now has one turn fewer to wait for
    let outcome: HealOutcome = "refused";
    let ack: () => void = () => undefined;
    const acked = new Promise<void>((r) => {
      ack = r;
    });
    try {
      if (opts.heal) {
        outcome = await opts.heal.request({
          agentId: mention.ocwAgentId,
          drain: drainForHeal,
          ...(typeof event.seq === "number"
            ? { replay: { type: event.type ?? AgentChannelEventTypes.mention, seq: event.seq, data: event } }
            : {}),
          acked,
        });
      }
    } catch {
      outcome = "refused";
    } finally {
      waitingOnHeal.delete(token);
    }
    if (outcome === "refused") {
      ack();
      resumeAfterHeal();
      throw new TerminalTurnError("the bots runtime could not be restarted", RUNTIME_FAILURE_REPLY);
    }
    if (!onlyReports(mention)) {
      await opts.client
        .postMessage(
          {
            agentId: mention.ocwAgentId,
            conversationId: mention.conversationId,
            threadRootMessageId: mention.threadRootId,
            inReplyToMessageId: mention.messageId,
            eventId: event.eventId,
            text: RESTARTING_REPLY,
            idempotencyKey: `evt:${event.eventId}:restarting`,
          },
          opts.signal,
        )
        .catch((error: unknown) => {
          if (opts.signal.aborted) throw error;
          const status = error instanceof AgentChannelHttpError ? String(error.status) : "unreachable";
          log.warn?.(`${label} ${event.eventId}: restart reply not posted (${status})`);
        });
    }
    restartTriggers.push(event);
    watchRestart();
    throw new HealRestarting(ack);
  }

  /** Lifts everything a heal held: the dispatch gate and the forced refreshes. */
  function resumeAfterHeal(): void {
    resumeGate();
    opts.keepAlive?.resume?.();
  }

  /**
   * Review CR-02: the heal's drain. Refused while a subscription sign-in runs (its token exchange could be cut). Holds
   * the forced refreshes first (none starts from now), then waits, within one `healDrainMs` budget, for every other turn
   * and every refresh OpenClaw is still running (a slow one past the keep-alive's 60 s wait included). On any failure
   * everything is resumed and the heal is refused; on success the gate and the refreshes stay held until the signal.
   */
  async function drainForHeal(): Promise<void> {
    const signInRunning = () => (opts.subscriptions?.running().length ?? 0) > 0;
    if (signInRunning()) throw new Error("a subscription sign-in is running");
    const startedAt = Date.now();
    const refreshesIdle = opts.keepAlive?.pause?.() ?? Promise.resolve();
    try {
      await drain(healDrainMs);
    } catch (error) {
      opts.keepAlive?.resume?.();
      throw error;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const idle = await Promise.race([
        refreshesIdle.then(() => true),
        new Promise<boolean>((r) => {
          timer = setTimeout(() => r(false), Math.max(0, healDrainMs - (Date.now() - startedAt)));
        }),
      ]);
      if (!idle) throw new Error("a forced refresh is still running");
      if (signInRunning()) throw new Error("a subscription sign-in started");
    } catch (error) {
      resumeAfterHeal();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Review HI-03: the turns the gateway restarts for (acknowledged, recorded in the heal record for one re-run). */
  const restartTriggers: ChainFacts[] = [];
  let watchingRestart = false;
  /** Events re-run after a restart: the same event arriving from the stream as well is skipped (never twice). */
  const replayedEventIds = new Set<string>();

  /**
   * The process should stop within `healRestartWaitMs` of the decision. If it does not (the signal failed), the heal is
   * over here: the gate and the refreshes resume and the acknowledged triggers are re-run in this process (their record
   * is taken, so a later start does not re-run them again).
   */
  function watchRestart(): void {
    if (watchingRestart) return;
    watchingRestart = true;
    void stoppedWithin(healRestartWaitMs).then(async (stopped) => {
      if (stopped) return;
      log.warn?.("the gateway process did not restart in time; resuming and answering the held turns here");
      resumeAfterHeal();
      await opts.heal?.takeReplay().catch(() => []);
      const triggers = restartTriggers.splice(0);
      watchingRestart = false;
      for (const t of triggers) {
        if (typeof t.seq !== "number") continue;
        await handleFrameNow({ type: t.type ?? AgentChannelEventTypes.mention, seq: t.seq, data: t }).catch(
          () => undefined,
        );
      }
    });
  }

  /**
   * Review HI-03: after a restart, the triggers the previous process acknowledged are re-run once (taken from the heal
   * record). Called once the cell is synced; runs them concurrently with the stream, never twice.
   */
  async function replayAfterHeal(): Promise<void> {
    const frames = (await opts.heal?.takeReplay().catch(() => [])) ?? [];
    if (frames.length === 0) return;
    log.info?.(`re-running ${frames.length} turn(s) held by the gateway restart`);
    for (const f of frames) {
      const id = (f.data as { eventId?: unknown } | null)?.eventId;
      if (readableId(id)) replayedEventIds.add(id);
    }
    await Promise.all(
      frames.map((f) =>
        handleFrameNow({ type: f.type, seq: f.seq, data: f.data }).catch((error: unknown) => {
          if (opts.signal.aborted) return;
          log.warn?.(
            `seq=${f.seq}: re-run after the restart failed (${error instanceof Error ? error.name : "error"})`,
          );
        }),
      ),
    );
  }

  /**
   * 07.23 (D-17, Pitfall 3): the frames the stream hands to `handleControl` on its fast path (never queued behind the
   * running turns).
   */
  const controlTypes: ReadonlySet<string> = new Set([
    AgentChannelEventTypes.turnStop,
    AgentChannelEventTypes.turnSteer,
  ]);

  /**
   * 07.23 (D-09, D-17): a control frame. `agent.turn_stop.v1` aborts that turn's dispatch, only when its bot is one of
   * this cell's (an unknown bot is logged by id and ignored) and only when the turn runs for that bot here (abortTurn).
   * Untrusted until parsed; logs name the seq, the type and ids only. Never throws.
   */
  async function handleTurnSteer(frame: DurableFrame) {
    const parsed = AgentTurnSteerEvent.safeParse(frame.data);
    if (!parsed.success || !agents.has(parsed.data.agentId)) return;
    const { eventId, steerEventId, agentId } = parsed.data;
    if (externalRuns.has(eventId)) return;
    const entry = turnAborts.get(eventId);
    if (entry && entry.agentId !== agentId) return;
    const pending = entry?.steers.get(steerEventId);
    if (pending) return pending;
    const report = (async () => {
      let outcome: "steered" | "declined" = "declined";
      try {
        // Done may overtake the control frame. Release it at once without starting another dispatch.
        if (entry && !entry.closing && !entry.ctl.signal.aborted)
          outcome = (await opts.port.steer?.(parsed.data)) ?? "declined";
      } catch {
        /* Decline on uncertain admission. */
      }
      if (opts.signal.aborted) return;
      try {
        await opts.client.reportSteer(eventId, steerEventId, { outcome }, opts.signal);
        log.info?.(`turn ${eventId}: steer ${outcome} (${steerEventId})`);
      } catch {
        log.warn?.(`turn ${eventId}: steer ${steerEventId} report unavailable`);
      }
    })();
    entry?.steers.set(steerEventId, report);
    return report;
  }
  async function handleControl(frame: DurableFrame): Promise<void> {
    if (frame.type === AgentChannelEventTypes.turnSteer) return handleTurnSteer(frame);
    if (frame.type !== AgentChannelEventTypes.turnStop) {
      log.info?.(`seq=${frame.seq}: ignoring unknown control type ${frame.type}`);
      return;
    }
    const parsed = AgentTurnStopEvent.safeParse(frame.data);
    if (!parsed.success) {
      log.warn?.(
        `seq=${frame.seq}: invalid ${frame.type} payload; skipped (${parsed.error.issues[0]?.path.join(".") || "?"})`,
      );
      return;
    }
    const { eventId, agentId } = parsed.data;
    if (!agents.has(agentId)) {
      log.warn?.(
        `seq=${frame.seq}: ${frame.type} for unknown agent ${readableId(agentId) ? agentId : "?"}; ignored`,
      );
      return;
    }
    stoppedExternal.add(eventId);
    if (stoppedExternal.size > 1024) stoppedExternal.delete(stoppedExternal.values().next().value ?? "");
    if (abortTurn(eventId, agentId))
      log.info?.(`seq=${frame.seq}: stopping turn ${eventId} of bot ${agentId}`);
  }

  /** The stream's entry: a turn event already re-run after the restart is skipped. */
  async function handleFrame(frame: DurableFrame): Promise<void> {
    if (holding) await gateOpen();
    if (replayedEventIds.size > 0 && TURN_EVENT_TYPES.has(frame.type)) {
      const id = (frame.data as { eventId?: unknown } | null)?.eventId;
      if (readableId(id) && replayedEventIds.has(id)) {
        log.info?.(`seq=${frame.seq}: ${frame.type} already re-run after the restart; skipped`);
        return;
      }
    }
    await handleFrameNow(frame);
  }

  // No ordinary turn, session, tools, prompt, typing ping or local model for external contacts.
  async function handleExternalTurn(frame: DurableFrame) {
    const { connectionId } = frame;
    if (!connectionId || !lastSnapshot || !frame.data || typeof frame.data !== "object") return;
    const { seq, type, ...payload } = frame.data as Record<string, unknown>;
    if ((seq !== undefined && seq !== frame.seq) || (type !== undefined && type !== frame.type)) return;
    const parsed = AgentExternalEvent.safeParse(payload);
    if (!parsed.success) return;
    const { eventId, agentId, cellId, organizationId, generationId, expiresAt } = parsed.data;
    if (
      lastSnapshot.cellId !== cellId ||
      lastSnapshot.organizationId !== organizationId ||
      !agents.has(agentId) ||
      stoppedExternal.has(eventId) ||
      Date.parse(expiresAt) <= now()
    )
      return;
    const running = externalRuns.get(eventId);
    if (running) return running.task;
    if (turnAborts.has(eventId)) return;
    const entry = { agentId, ctl: new AbortController() };
    const signal = AbortSignal.any([opts.signal, entry.ctl.signal]);
    const task = (async () => {
      try {
        const claim = await opts.client.externalClaim(
          { version: 1, connectionId, eventId, agentId, generationId },
          signal,
        );
        if (claim.state !== "claimed" || signal.aborted || Date.parse(claim.expiresAt) <= now()) return;
        await opts.client.externalGenerate(
          { version: 1, connectionId, operationId: claim.operationId },
          signal,
        );
      } catch {
        if (!signal.aborted) throw new Error("External operation needs reconciliation");
      }
    })();
    externalRuns.set(eventId, { ...entry, task });
    try {
      await task;
    } finally {
      externalRuns.delete(eventId);
    }
  }
  async function handleFrameNow(frame: DurableFrame): Promise<void> {
    switch (frame.type) {
      case AgentChannelEventTypes.external:
        return handleExternalTurn(frame);
      case AgentChannelEventTypes.mention: {
        const parsed = AgentMentionEvent.safeParse(frame.data);
        if (!parsed.success) {
          log.warn?.(
            `seq=${frame.seq}: invalid agent.mention.v1 payload; skipped (${parsed.error.issues[0]?.path.join(".") ?? "?"}: ${parsed.error.issues[0]?.message ?? "?"})`,
          );
          await skipInvalid(frame);
          return;
        }
        await handleMention(parsed.data);
        return;
      }
      case AgentChannelEventTypes.cardAction: {
        // Untrusted until parsed; the warning names the seq and the field path only (never values such as titles).
        const parsed = AgentCardActionEvent.safeParse(frame.data);
        if (!parsed.success) {
          log.warn?.(
            `seq=${frame.seq}: invalid ${frame.type} payload; skipped (${parsed.error.issues[0]?.path.join(".") || "?"})`,
          );
          await skipInvalid(frame);
          return;
        }
        await handleCardAction(parsed.data);
        return;
      }
      case AgentChannelEventTypes.automationRun: {
        // agent.automation_run.v1 (07.6): untrusted until parsed; the warning names the seq and the field path only
        // (never outside content).
        const parsed = AgentAutomationRunEvent.safeParse(frame.data);
        if (!parsed.success) {
          log.warn?.(
            `seq=${frame.seq}: invalid ${frame.type} payload; skipped (${parsed.error.issues[0]?.path.join(".") || "?"})`,
          );
          await skipInvalid(frame);
          return;
        }
        await handleAutomationRun(parsed.data);
        return;
      }
      case AgentChannelEventTypes.consultReply: {
        // agent.consult_reply.v1 (07.7): untrusted until parsed; the warning names the seq and the field path only
        // (never the answer or a name).
        const parsed = AgentConsultReplyEvent.safeParse(frame.data);
        if (!parsed.success) {
          log.warn?.(
            `seq=${frame.seq}: invalid ${frame.type} payload; skipped (${parsed.error.issues[0]?.path.join(".") || "?"})`,
          );
          await skipInvalid(frame);
          return;
        }
        await handleConsultReply(parsed.data);
        return;
      }
      case AgentChannelEventTypes.workSession: {
        // agent.work_session.v1 (07.16): untrusted until parsed; the warning names the seq and the field path only
        // (never the summary, a name or a handle).
        const parsed = AgentWorkSessionEvent.safeParse(frame.data);
        if (!parsed.success) {
          log.warn?.(
            `seq=${frame.seq}: invalid ${frame.type} payload; skipped (${parsed.error.issues[0]?.path.join(".") || "?"})`,
          );
          await skipInvalid(frame);
          return;
        }
        await handleWorkSession(parsed.data);
        return;
      }
      case AgentChannelEventTypes.automationItem: {
        // agent.automation_item.v1 (07.17): untrusted until parsed; the warning names the seq and the field path only
        // (never the item, a name or a handle).
        const parsed = AgentAutomationItemEvent.safeParse(frame.data);
        if (!parsed.success) {
          log.warn?.(
            `seq=${frame.seq}: invalid ${frame.type} payload; skipped (${parsed.error.issues[0]?.path.join(".") || "?"})`,
          );
          await skipInvalid(frame);
          return;
        }
        await handleAutomationItem(parsed.data);
        return;
      }
      case AgentChannelEventTypes.task: {
        // agent.task.v1 (07.17.1.1.2): untrusted until parsed; the warning names the seq and the field path only
        // (never a goal, a note or a name). An older plugin never reaches here: it skips the unknown type (E25).
        const parsed = AgentTaskEvent.safeParse(frame.data);
        if (!parsed.success) {
          log.warn?.(
            `seq=${frame.seq}: invalid ${frame.type} payload; skipped (${parsed.error.issues[0]?.path.join(".") || "?"})`,
          );
          await skipInvalid(frame);
          return;
        }
        await handleTask(parsed.data);
        return;
      }
      case AgentChannelEventTypes.turnSteer:
      case AgentChannelEventTypes.turnStop:
        // 07.23 (D-17): normally handed over on the stream's fast path; handled the same when it comes as an event.
        await handleControl(frame);
        return;
      case AgentChannelEventTypes.configChanged:
        await refreshCell();
        return;
      case AgentChannelEventTypes.mcpProbe: {
        const parsed = McpProbeEvent.safeParse(frame.data);
        if (!parsed.success) {
          log.warn?.(`seq=${frame.seq}: invalid ${frame.type} payload; skipped`);
          return;
        }
        // A failed report is logged, never retried forever: the admin can ask for a new probe.
        await handleMcpProbe(parsed.data, {
          client: opts.client,
          snapshot: () => lastSnapshot,
          refresh: refreshCell,
          signal: opts.signal,
          log,
          ...(opts.mcpProbe ? { probe: opts.mcpProbe } : {}),
        }).catch((error: unknown) => {
          if (opts.signal.aborted) throw error;
          log.warn?.(
            `mcp probe ${parsed.data.probeId}: report failed (${error instanceof Error ? error.message.slice(0, 120) : "error"})`,
          );
        });
        return;
      }
      case AgentChannelEventTypes.pluginInstall:
      case AgentChannelEventTypes.pluginUninstall: {
        const installer = opts.plugins;
        if (!installer) {
          log.info?.(`seq=${frame.seq}: ${frame.type} ignored (marketplace executor not available)`);
          return;
        }
        if (frame.type === AgentChannelEventTypes.pluginInstall) {
          const parsed = PluginInstallEvent.safeParse(frame.data);
          if (!parsed.success) {
            log.warn?.(`seq=${frame.seq}: invalid ${frame.type} payload; skipped`);
            return;
          }
          // Awaited (one at a time inside the installer): the cursor commits only after the outcome was reported.
          await installer.onInstall(parsed.data, opts.signal);
        } else {
          const parsed = PluginUninstallEvent.safeParse(frame.data);
          if (!parsed.success) {
            log.warn?.(`seq=${frame.seq}: invalid ${frame.type} payload; skipped`);
            return;
          }
          await installer.onUninstall(parsed.data, opts.signal);
        }
        return;
      }
      case AgentChannelEventTypes.providerAuthStart:
      case AgentChannelEventTypes.providerAuthCancel:
      case AgentChannelEventTypes.providerAuthRevoke: {
        const auth = opts.subscriptions;
        if (!auth) {
          log.info?.(`seq=${frame.seq}: ${frame.type} ignored (subscription sign-in not available)`);
          return;
        }
        if (frame.type === AgentChannelEventTypes.providerAuthStart) {
          const parsed = ProviderAuthStartEvent.safeParse(frame.data);
          // Runs in the background: a sign-in waits minutes for the human; mentions must keep flowing.
          if (parsed.success) auth.handleStart(parsed.data);
          else log.warn?.(`seq=${frame.seq}: invalid ${frame.type}; skipped`);
        } else if (frame.type === AgentChannelEventTypes.providerAuthCancel) {
          const parsed = ProviderAuthCancelEvent.safeParse(frame.data);
          if (parsed.success) auth.handleCancel(parsed.data);
        } else {
          const parsed = ProviderAuthRevokeEvent.safeParse(frame.data);
          if (parsed.success) {
            await auth.handleRevoke(parsed.data).catch((error: unknown) => {
              log.error?.(
                `revoking ${parsed.data.provider} failed: ${error instanceof Error ? error.message : String(error)}`,
              );
            });
          }
        }
        return;
      }
      case AgentChannelEventTypes.accountPoolKeepAlive: {
        const keepAlive = opts.keepAlive;
        if (!keepAlive) {
          log.info?.(`seq=${frame.seq}: ${frame.type} ignored (pool keep-alive not available)`);
          return;
        }
        // Ids only, but still untrusted until parsed; the warning names the seq and the field path only.
        const parsed = AccountPoolKeepAliveEvent.safeParse(frame.data);
        if (!parsed.success) {
          log.warn?.(
            `seq=${frame.seq}: invalid ${frame.type} payload; skipped (${parsed.error.issues[0]?.path.join(".") || "?"})`,
          );
          return;
        }
        // Runs in the background, like a sign-in: a slow refresh never holds the cursor, and a lost command is repeated
        // by the API's next keep-alive tick.
        void Promise.resolve()
          .then(() => keepAlive.handle(parsed.data))
          .catch(() => {
            log.warn?.(
              `seq=${frame.seq}: pool keep-alive ${parsed.data.requestId} failed; repeated by the next tick`,
            );
          });
        return;
      }
      case AgentChannelEventTypes.modelsCheck: {
        const parsed = ModelsCheckEvent.safeParse(frame.data);
        if (!opts.planModels || !parsed.success) {
          log.info?.(`seq=${frame.seq}: ${frame.type} ignored`);
          return;
        }
        // In the background, like the keep-alive: a list never holds the cursor, and a lost question is asked again.
        void opts.planModels.handle(parsed.data);
        return;
      }
      case AgentChannelEventTypes.conversationCompact: {
        const compactor = opts.compactor;
        if (!compactor) {
          log.info?.(`seq=${frame.seq}: ${frame.type} ignored (compaction not available)`);
          return;
        }
        // Ids only, but still untrusted until parsed; the warning names the seq and the field path only.
        const parsed = AgentConversationCompactEvent.safeParse(frame.data);
        if (!parsed.success) {
          log.warn?.(
            `seq=${frame.seq}: invalid ${frame.type} payload; skipped (${parsed.error.issues[0]?.path.join(".") || "?"})`,
          );
          return;
        }
        const { agentId, compactionId } = parsed.data;
        if (!agents.has(agentId)) {
          log.warn?.(
            `seq=${frame.seq}: ${frame.type} for unknown agent ${readableId(agentId) ? agentId : "?"}; ignored`,
          );
          return;
        }
        // Runs in the background, like the keep-alive: a summary takes the bot's model a while and never holds the
        // cursor (or the turns behind it); the outcome is reported by id when it ends.
        log.info?.(
          `seq=${frame.seq}: compacting ${readableId(compactionId) ? compactionId : "?"} for bot ${agentId}`,
        );
        void handleConversationCompact(
          {
            compactor,
            report: (outcome) => opts.client.compactionResult(compactionId, { outcome }, opts.signal),
            log,
          },
          parsed.data,
        ).catch(() => undefined);
        return;
      }
      case AgentChannelEventTypes.chatTitle: {
        const titler = opts.titler;
        const parsed = AgentChatTitleEvent.safeParse(frame.data);
        if (!titler || !parsed.success || !agents.has(parsed.data.agentId)) {
          log.info?.(`seq=${frame.seq}: ${frame.type} ignored`);
          return;
        }
        const event = parsed.data;
        // In the background, like a compaction: never holds the cursor or the turns behind it.
        void titler
          .title(event)
          .then((result) => opts.client.chatTitleResult(event.requestId, result, opts.signal))
          .catch(() =>
            log.warn?.(`chat title ${readableId(event.requestId) ? event.requestId : "?"}: not reported`),
          );
        return;
      }
      default:
        log.info?.(`seq=${frame.seq}: ignoring unknown event type ${frame.type}`);
    }
  }

  return {
    ...(privateTurns ? { privateTurns } : {}),
    refreshCell,
    handleFrame,
    /** 07.23 (D-17): pass both to `runEventStream` (`controlTypes`, `onControl`). */
    controlTypes,
    handleControl,
    replayAfterHeal,
    handleMention,
    handleCardAction,
    handleAutomationRun,
    handleConsultReply,
    handleWorkSession,
    handleTask,
    abortTurn,
    hold,
    /** How many turns are running (each with its controller); for tests and diagnostics. */
    runningTurns: () => turnAborts.size + externalRuns.size,
    agents,
    snapshot: () => lastSnapshot,
  };
}
