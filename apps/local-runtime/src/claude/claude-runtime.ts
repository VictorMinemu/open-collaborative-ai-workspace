import {
  BACKGROUND_ENDED_MESSAGE,
  CONNECTOR_BRIDGE_SERVER,
  compareRuntimeVersions,
  LEFTOVER_UNSURE_MESSAGE,
  MESSAGE_SKIPPED_MESSAGE,
  OCW_MCP_SERVER,
  STOP_UNPROVEN_MESSAGE,
} from "@ocw/contracts";
import { createClaudeConnectorsServer } from "../connectors/claude-server.js";
import { CONNECTOR_STATUS_TEXT } from "../connectors/tools.js";
import {
  assertWorkerLaunch,
  assertWorkerMode,
  assertWorkerProxy,
  type FolderAdapterGrant,
  workerEnv,
} from "../local-folders/adapter-guard.js";
import { createClaudeOcwServer } from "../ocw-mcp/claude-server.js";
import { workspaceToolLabel } from "../ocw-mcp/tools.js";
import type { ConnectorBridgeHandle, ConnectorBridgeSnapshot, WorkspaceMcpHandle } from "../runtime.js";
import { projectReservesWorkspace } from "./tool-policy.js";
// Claude Code runtime adapter (Claude Agent SDK, streaming-input mode).
//
// Security invariants (AGENTS.md, ADR-0012):
// - `bypassPermissions` only through ADR-0012's path: the platform mode `fullAccess`, authorized by the server
//   (org policy ∩ device opt-in ∩ grain) AND by this device's own opt-in (`allowFullAccess()`, re-read on every
//   start, change and turn). Only then is the CLI launched with `permissionMode: "bypassPermissions"` +
//   `allowDangerouslySkipPermissions`; every other process is launched with `disableBypassPermissionsMode` and
//   without it. Entering or leaving fullAccess (also a per-turn cap below it) relaunches the CLI between turns
//   with `resume` (P-11), so no process keeps bypass availability outside an authorized fullAccess turn;
// - a runtime report of bypassPermissions that nobody authorized (e.g. repo settings) aborts the session (D-03);
// - settings change between turns only (setModel / setPermissionMode / applyFlagSettings with scalar keys,
//   never `permissions`); each turn runs at min(configured mode, the prompt's cap) (P-07);
// - settings / unknown slash commands are refused before they can reach the CLI (D-13 backstop);
// - secret paths are denied three times over: settings deny rules, a PreToolUse hook and canUseTool; the deny
//   rules and the hook stay in Full access too (bypass can skip canUseTool) (D-04);
// - user/local Claude settings are not loaded, so personal allow-rules cannot skip cloud approvals;
// - OCW_* variables (device token) are stripped from the Claude Code process environment;
// - billing: runs on the device's own Claude Code login (subscription) through the installed CLI, or on the pool token
//   the platform gave this session (07.18 D-02, `claude/pool-env.ts`: in memory only, every competing credential
//   stripped, the base URL / proxy / CA pinned in the flag settings); ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN are
//   stripped unless `useApiKey` is set, and always with a pool token;
// - one update authority (07.11 D-12): every CLI process the daemon launches (sessions, catalog, titles) runs with
//   DISABLE_AUTOUPDATER=1, so the CLI never updates itself behind the daemon's update gate;
// - runtime updates never cut a turn (07.11 D-03a): `retireIdle()` closes only the CLI processes of sessions with
//   no turn in flight; such a session is `dormant` and relaunches with `resume` on its next prompt or settings change.

import { spawn } from "node:child_process";
import { randomUUID, type UUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import {
  type CanUseTool,
  getSessionMessages,
  type HookCallback,
  type McpServerConfig,
  type McpServerStatus,
  type ModelInfo,
  type Options,
  type PermissionResult,
  type SDKMessage,
  type SDKUserMessage,
  query as sdkQuery,
} from "@anthropic-ai/claude-agent-sdk";
import {
  type ApprovalDecision,
  MODEL_PROXY_RENEW_BEFORE_MS,
  minMode,
  PERMISSION_MODE_RANK,
  PermissionMode,
  type PromptPayload,
  type RuntimeCatalog,
  type RuntimeInfo,
  SESSION_RENAME_REFUSAL_TEXT,
  SESSION_SETTLE_REFUSAL_TEXT,
  type SessionEvent,
  type SessionSettingsPatch,
  slashDisposition,
  WORK_BROWSER_MCP_SERVER,
  WORK_BROWSER_REFUSAL_TEXT,
  WORK_SESSION_MCP_SERVER,
  type WorkSessionStatus,
} from "@ocw/contracts";
import { AsyncQueue } from "../async-queue.js";
import { browserMcpServer } from "../browser/claude-server.js";
import type { SessionBrowserTools } from "../browser/manager.js";
import { adapterCheckout, type CheckoutBinding } from "../checkout.js";
import type { CliNotes } from "../cli-notes.js";
import { CliRun, Halt, STOP_TIMES, type StopTimes } from "../cli-run.js";
import { ocwHome } from "../config.js";
import { filterEnv, findExecutable } from "../exec-path.js";
import { errorMessage, type Logger, silentLogger } from "../logger.js";
import { MODEL_PROXY_MIN_CLI } from "../model-proxy-cli.js";
import {
  ACCOUNT_SWITCH_FAILED_MESSAGE,
  type AccountSignal,
  type AgentRuntime,
  catalogWithoutFastMode,
  type EventSink,
  type FullAccessGateOptions,
  PROXY_RENEWAL_FAILED_MESSAGE,
  type ProxyCredential,
  type RuntimeAccount,
  type RuntimeCapabilities,
  RuntimeError,
  type SessionSkillsDelivery,
  type SessionToolsHandle,
  type StartSessionOptions,
  sameSkills,
  type TitleRequest,
} from "../runtime.js";
import { redact } from "../sanitize.js";
import { sessionMcpServer } from "../session-tools/claude-server.js";
import { RUNTIME_VERSION } from "../version.js";
import { collectClaudeCatalog, ONE_M_CONTEXT, runtimeModelId } from "./catalog.js";
import { detectClaudeCode } from "./detect.js";
import { claudeLimitSignal, claudeResetsAt, claudeUsage } from "./limits.js";
import { ClaudeEventMapper } from "./mapper.js";
import {
  PERSONAL_SETUP_PINS,
  personalRulesIgnored,
  personalSetupLock,
  personalSetupUnsuitable,
} from "./personal-setup.js";
import {
  POOL_REFUSED_PROJECT_CREDENTIALS,
  poolChildEnv,
  poolFlagEnv,
  projectOverridesAuth,
} from "./pool-env.js";
import { CLAUDE_PROXY_MODEL_DISCOVERY_VARS, proxyChildEnv, proxyFlagEnv } from "./proxy-env.js";
import { generateClaudeTitle } from "./title.js";
import {
  extractPaths,
  FOLDER_CLAUDE_TOOLS,
  folderToolDenyReason,
  READ_ONLY_CLAUDE_TOOLS,
  readOnlyDenyReason,
  readOnlyDenyRules,
  secretDenyReason,
  secretDenyRules,
  summarizeToolInput,
} from "./tool-policy.js";

export const APPROVAL_TIMEOUT_MS = 10 * 60 * 1000;
const STOP_GRACE_MS = 5_000;
/** How long `interrupt` waits for a CLI that does not answer. The Stop itself goes on. */
const STOP_ANSWER_MS = 1_000;

/** 07.18 (A-01 fallback): a resume under the next account failed; never a silent fresh start (shared with Codex). */
export { ACCOUNT_SWITCH_FAILED_MESSAGE };
/** 07.18 (T-07.18-06-03): the init says a project credential won over the pool token. */
export const PROJECT_CREDENTIALS_WON_MESSAGE =
  "This project's Claude settings choose their own credentials; the pool account is not used here";

/** The subset of the SDK `Query` the adapter uses; lets tests inject a fake. */
export interface QueryHandle extends AsyncIterable<SDKMessage> {
  interrupt(): Promise<unknown>;
  close(): void;
  /** Next response's model (streaming input only); undefined = the runtime default. sdk.d.ts:2887-2893 */
  setModel(model?: string): Promise<void>;
  /** sdk.d.ts:2858-2864. Never `bypassPermissions` outside ADR-0012's path (Plan 06). */
  setPermissionMode(mode: SdkPermissionMode): Promise<void>;
  /**
   * Flag settings layer (sdk.d.ts:2920-2944). Only scalar keys: a `permissions` key would REPLACE the secret deny
   * rules and `disableBypassPermissionsMode` passed at start (T-03.2-02-01), so the type does not even allow it.
   */
  applyFlagSettings(settings: {
    effortLevel?: SdkEffortLevel | null;
    fastMode?: boolean | null;
  }): Promise<void>;
  initializationResult(): Promise<{ models: ModelInfo[] }>;
  getContextUsage(opts?: { detail?: "summary" | "full" }): Promise<{ maxTokens: number; model: string }>;
  /** 07.13 (PD-07): the dynamic MCP servers between turns (sdk.d.ts:3198); only for our `ocw_browser` and `ocw_session`. */
  setMcpServers?(servers: Record<string, McpServerConfig>): Promise<unknown>;
  /** 07.13 (A-4): the servers the CLI runs and where each came from (`source`, sdk.d.ts:3016, 1260). */
  mcpServerStatus?(): Promise<McpServerStatus[]>;
  /**
   * 07.13.1.1.4 review CR-02: drops a send still waiting in the CLI's command queue, by its uuid (the control request
   * `cancel_async_message`, sdk.d.ts:3865-3871; the SDK 0.3.282 runtime's `Query.cancelAsyncMessage`, untyped there).
   * true = withdrawn, it never runs; false = already dequeued for execution (the CLI runs it). Absent on older SDKs.
   */
  cancelAsyncMessage?(uuid: string): Promise<boolean>;
  /**
   * ADR-0202: moves one running foreground command or helper to the background (sdk.d.ts:3206-3225). It keeps running
   * and its call returns at once. false = the CLI knows no such task (yet); rejects when background tasks are off.
   */
  backgroundTasks?(toolUseId?: string): Promise<boolean>;
  /** Ends a background task. The CLI does not go on by itself then, as it does when the task ends in any other way. */
  stopTask?(taskId: string): Promise<void>;
  /** ADR-0135: the permission rules the CLI applies (`list_permission_rules`, untyped on the SDK's `Query`). */
  listPermissionRules?(): Promise<unknown>;
}

type SdkPermissionMode = NonNullable<Options["permissionMode"]>;
type SdkEffortLevel = NonNullable<Options["effort"]>;

/** What the session runs with (platform values; `model` is the catalog id, without the `[1m]` suffix). */
interface RuntimeSettings {
  model: string | null;
  contextWindow: number | null;
  effort: string | null;
  fastMode: boolean;
  permissionMode: PermissionMode;
}

export type QueryFn = (params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => QueryHandle;

export interface ClaudeCodeRuntimeOptions extends FullAccessGateOptions {
  queryFn?: QueryFn;
  approvalTimeoutMs?: number;
  /**
   * Claude Code executable. Defaults to the `claude` on PATH (the user's installed CLI, so the
   * session uses the same subscription login as the terminal); falls back to the SDK's bundled CLI.
   */
  claudePath?: string;
  /** Let ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN through to the CLI (metered API billing). Default false. */
  useApiKey?: boolean;
  logger?: Logger;
  detect?: () => Promise<RuntimeInfo>;
  /** Working directory of the throw-away catalog query. Default: the OCW home. */
  catalogCwd?: string;
  /** 07.13.1.1.4 review WR-04: how long a steer the CLI kept may take to start its own turn (default 30 s). */
  ownTurnStartMs?: number;
  /** ADR-0202: how long a steer waits behind a running command before that command goes to the background (default 5 s). */
  steerMoveMs?: number;
  /** How long a resuming CLI may take to say whether it has the conversation (default 20 s). */
  resumeAnswerMs?: number;
  stopTimes?: StopTimes;
  /** ADR-0205: what the next daemon has to know of the CLIs that this one starts. */
  notes?: CliNotes;
  /** Whether anything of a conversation is saved on this computer, in whatever project (the SDK's own reader). */
  hasSaved?: (runtimeSessionId: string) => Promise<boolean>;
}

/** ADR-0202: most calls end by themselves in this time, so only a long one is moved for a steer. */
export const STEER_MOVE_MS = 5_000;
/** The CLI registers a command as movable seconds after it starts, and answers false until then. */
const STEER_MOVE_RETRY_MS = 1_000;
/** The foreground tools Claude Code can move to the background. */
const MOVABLE_TOOLS: ReadonlySet<unknown> = new Set(["Bash", "PowerShell", "Agent", "Task"]);

/** After this the session is taken as resumed, as every start was before: what the CLI says later ends it. */
const RESUME_ANSWER_MS = 20_000;

/** 07.13.1.1.4 review WR-04: a steer the CLI kept for its own turn that has not started by then ends failed. */
export const OWN_TURN_START_MS = 30_000;
/** 07.13.1.1.4 review WR-04: the CLI never started a steer it kept (at most once: it is never sent again). */
export const OWN_STEER_NOT_STARTED_MESSAGE =
  "Claude Code did not start the steered prompt, so it was not run. Send it again.";
/** 07.13.1.1.4 review CR-03: a steer the CLI started on its own could not get the turn's settings (mode, account). */
export const OWN_STEER_REFUSED_MESSAGE =
  "The steered prompt was stopped: it could not run with the session's current settings. Send it again.";

/** How long a collected catalog is reused (P-05: the daemon re-sends it on every handshake). */
export const CATALOG_TTL_MS = 10 * 60 * 1000;

type ApprovalOutcome = Exclude<ApprovalDecision, "session"> | "expired";

type TurnCompleted = Extract<SessionEvent, { type: "prompt.completed" }>;

interface PendingApproval {
  settle(outcome: ApprovalOutcome, comment?: string): void;
}

interface SteerItem {
  prompt: PromptPayload;
  into: string;
  state: "pending" | "joined" | "own";
  /**
   * 07.13.1.1.6 (D-05; review CR-02): the CLI replayed it once already: the replay it writes when it takes the message
   * from its input and holds it. That replay never joins: the request after it may not carry the steer.
   */
  receiptSeen: boolean;
  /**
   * 07.13.1.1.6 (D-05; review CR-02): a top-level tool result arrived after its receipt replay (so the CLI wrote it
   * while holding the steer, and collects its queue after that round): a replay of it now is the fold. A tool result
   * read before the receipt (written before the CLI read the steer, read late by the daemon) never sets it.
   */
  afterStep: boolean;
  /**
   * How it joined: a listed uuid on a frame the SDK documents (`echo`), the CLI's word that it started the message
   * (`started`, ADR-0202), or the fold replay (`replay`).
   */
  joinedBy?: "echo" | "started" | "replay";
  /** Stop was pressed before the CLI ran it: ended cancelled, or its own turn interrupted as it starts (WR-04). */
  stop?: boolean;
  /** The one `cancel_async_message` asked for it (review CR-02): true = withdrawn, false = the CLI has it, null = unknown. */
  withdrawal?: Promise<boolean | null>;
}

/**
 * 07.18: the pool account a session runs on (null = the device's own login). Memory only. `token`: a pool setup-token
 * (`CLAUDE_CODE_OAUTH_TOKEN`, 07.18 D-02); `proxy` (07.18.1 D-04): a model proxy credential and the proxy's base URL.
 */
type SessionAccount =
  | { kind: "token"; ref: string; label: string; oauthToken: string }
  | { kind: "proxy"; ref: string; label: string; token: string; expiresAt: string; baseUrl: string };

interface Session {
  checkout?: CheckoutBinding;
  /** The current CLI process and what hangs from it (ADR-0203); null once it is closed. */
  run: CliRun | null;
  /** The Stop at work; null while nobody pressed it. */
  halt: Halt<TurnCompleted> | null;
  /** Until its start is over: resolved by `stop`, which ends the start there. */
  starting: PromiseWithResolvers<void> | null;
  /** The running turn's message, until the CLI says that it took it. */
  untaken: string | null;
  /** The id that message went out with. Not the prompt's own when the CLI had given it back before; null = not sent. */
  sentAs: string | null;
  /** The CLI's background tasks now, and those that were there when the turn began. */
  tasks: ReadonlySet<string>;
  earlierTasks: ReadonlySet<string>;
  folder?: FolderAdapterGrant;
  /** ADR-0186: reads its project and nothing else, whatever a later message or setting says. */
  readOnly: boolean;
  id: string;
  cwd: string;
  /**
   * 07.18 (D-02): the pool token this session runs on (07.18.1: or the proxy credential); null = the device's own
   * login. Never logged or written.
   */
  account: SessionAccount | null;
  /** The account ref the current CLI process was launched with; differs from `account.ref` until the next turn. */
  launchedAccountRef: string | null;
  /** 07.18.1: what the current CLI process was launched on (the device's own login, a pool token or the proxy). */
  launchedKind: "own" | "token" | "proxy";
  /** 07.18.1 (D-04): the expiry (ms) of the proxy credential the current process was launched with; null otherwise. */
  launchedProxyExpiresAt: number | null;
  /** The current process was launched for an account switch and has not reported its init yet (A-01). */
  accountSwitching: boolean;
  /** 07.18 (PD-05): where limits and usage of the account go; a no-op when the daemon passed none. */
  onAccountSignal: (signal: AccountSignal) => void;
  /** A limit was already reported for the running turn (once per turn, PD-24). */
  limitReported: boolean;
  /** The last reset time a `rate_limit_event` named, for limits that carry none. */
  lastResetsAt: string | null;
  /** Runtime session id given at start (resume), used when no init has reported one yet. */
  resumeId: string | null;
  /** The model id last handed to the CLI (catalog id, possibly with `[1m]`); relaunches keep it. */
  runtimeModel: string | undefined;
  /** The current CLI process was launched in bypass mode (authorized fullAccess only). */
  bypass: boolean;
  /** Queries closed by a relaunch or a retirement: their end is not the session's end. */
  retired: WeakSet<QueryHandle>;
  /**
   * The CLI process was retired while idle (07.11 D-03a): no query runs, the session lives on. The next prompt or
   * settings change wakes it with `resume` (so it runs on the binary installed now).
   */
  dormant: boolean;
  input: AsyncQueue<SDKUserMessage>;
  q: QueryHandle | null;
  mapper: ClaudeEventMapper;
  sink: EventSink;
  abort: AbortController;
  queue: PromptPayload[];
  running: PromptPayload | null;
  /**
   * 07.13.1.1.4 (D-05, ADR-0051): steers sent into a running turn (`into` = its prompt), in send order. `pending` =
   * not echoed yet; `joined` = an SDK message of that turn echoed it (ends with the turn); `own` = the turn ended
   * without it and the CLI still holds it, so it runs as its own next turn.
   */
  steering: SteerItem[];
  /** ADR-0202: the main agent's calls without a result yet, in order: tool use id → its message and whether it can move. */
  calls: Map<string, { message: unknown; movable: boolean }>;
  /** The main agent's message still being written; its calls are not moved, since a later one may wait for them. */
  writing: unknown;
  /** Task ids of running commands and helpers by tool use id, as the CLI announced them. */
  taskOf: Map<string, string>;
  /** Tool use ids of the calls moved to the background for a steer that still run: Stop ends them, updates wait. */
  moved: Set<string>;
  /** The next look at what holds a steer back. */
  moveTimer: NodeJS.Timeout | null;
  /** ADR-0202: the sends this process says left its queue, by uuid; null = it says nothing about its queue. */
  begun: Set<string> | null;
  /** Stop ended a prompt the CLI had not read: the turn of the CLI's own that it cut short is no error either. */
  cutShort: boolean;
  /** Steers the CLI gave back, now waiting to run as turns: it would drop the same `uuid` a second time, silently. */
  withdrawn: Set<string>;
  /**
   * 07.13.1.1.4 review CR-03, WR-04: the `own` steer that is `running` while the CLI has not started its turn yet. Its
   * `prompt.started` and per-turn setup wait for the turn's first message; the timer ends it if that never comes.
   */
  ownWait: { item: SteerItem; timer: NodeJS.Timeout } | null;
  interruptRequested: boolean;
  approvals: Map<string, PendingApproval>;
  status: WorkSessionStatus | null;
  stopping: boolean;
  done: Promise<void>;
  /** The settings as last authorized by the platform (session.configure / start). */
  configured: RuntimeSettings;
  /** What the runtime currently runs (the permission mode may be lowered for one turn, P-07). */
  applied: RuntimeSettings;
  /** Changes received during a turn, merged (last value wins), applied before the next one (D-14). */
  pending: SessionSettingsPatch | null;
  /** Serialises control requests (settings changes, the per-turn mode) on this session. */
  applying: Promise<void>;
  /** 07.13 (PD-07): the session's Work Zone browser; null = none. Offered only while the manager says `available`. */
  browser: SessionBrowserTools | null;
  /** The current CLI process has the in-process `ocw_browser` server (at launch or through `setMcpServers`). */
  browserRegistered: boolean;
  /** A configured (non-sdk) server named `ocw_browser` runs in this session (A-4): its tools are always denied. */
  browserShadowed: boolean;
  /** Queries whose MCP servers were already checked for a shadowing `ocw_browser` (once per launch). */
  browserChecked: WeakSet<QueryHandle>;
  /** Our in-process servers as the current CLI process last got them, by name: the one instance each call may use. */
  servers: Record<string, McpServerConfig>;
  /** Stops listening to the manager's `onAvailableChange`. */
  browserUnsubscribe: () => void;
  /** 07.13.1.1 (PD-08): the session's `ocw_session` tools; null = none. Offered only while the relay says `offered`. */
  workspace: WorkspaceMcpHandle | null;
  workspaceRegistered: string | null;
  workspaceShadowed: boolean;
  workspaceUnsubscribe: () => void;
  /** 07.42 (D-01): the session's connector tools (`ocw_connectors`); null = none. */
  connectors: ConnectorBridgeHandle | null;
  /** The digest of the tool set the current CLI process has (null = the server is not registered). */
  connectorsRegistered: string | null;
  /** A configured (non-sdk) server named `ocw_connectors` runs in this session: its tools are always denied. */
  connectorsShadowed: boolean;
  /**
   * The grant digest each running sub-agent of this process started under (null = none, or not known). The CLI routes a
   * call by the server's name, so an agent left in the background by one author's prompt would reach the server of the
   * next author's.
   */
  connectorAgents: Map<string, string | null>;
  /** Stops listening to the bridge relay's `onChange`. */
  connectorsUnsubscribe: () => void;
  sessionTools: SessionToolsHandle | null;
  /** The description of the `ocw_session` server the current CLI process has (null = not registered). */
  sessionRegistered: string | null;
  /** A configured (non-sdk) server named `ocw_session` runs in this session (Pitfall 8): its tools are always denied. */
  sessionShadowed: boolean;
  /** Stops listening to the relay's `onChange`. */
  sessionUnsubscribe: () => void;
  /**
   * 07.27 (D-23, D-47): the session's skills (the extracted bundle the daemon keeps), loaded as one local plugin by
   * every launch from now on; null = none. `setSkills` changes it between turns.
   */
  skills: SessionSkillsDelivery | null;
  /** The skills the current CLI process was launched with (set by `launchOptions`). */
  launchedSkills: SessionSkillsDelivery | null;
  /** `setSkills` calls waiting for their skills to be in effect (the next launch, or no process at all). */
  skillsWaiters: Array<() => void>;
  /** ADR-0135: the latest turn was written by the device's owner, so it may use their own Claude Code setup. */
  personalSetup: boolean;
  /** Whether the current CLI process was launched with that setup (set by `launchOptions`). */
  launchedPersonal: boolean;
  /** The process whose CLI said that it ignores the owner's saved approvals; no other one with their setup gets a message. */
  personalConfirmed: QueryHandle | null;
  /** The process that answered `setPermissionMode`, so `applied.permissionMode` is no longer only what was asked at launch. */
  modeConfirmed: QueryHandle | null;
  /** The CLI did not confirm that it ignores the owner's saved approvals: this session runs without their setup. */
  personalRefused: boolean;
}

/**
 * Variables describing an enclosing Claude Code session (set when the daemon itself is launched
 * from a Claude Code terminal). Inheriting them would make the child think it is nested.
 */
const PARENT_SESSION_VARS =
  /^(CLAUDECODE|CLAUDE_PID|CLAUDE_AGENT_SDK_VERSION|CLAUDE_CODE_(ENTRYPOINT|SESSION_ID|SESSION_ATTENDED|CHILD_SESSION|EXECPATH|MESSAGING_.*))$/;

/** API credentials that would silently switch billing from the user's subscription to the API. */
export const CLAUDE_API_KEY_VARS: readonly string[] = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"];

/**
 * Environment for the Claude Code child process: never leak daemon credentials (OCW_*), and by
 * default strip Anthropic API keys so the session runs on the local Claude Code login
 * (Pro/Max subscription). `useApiKey` opts back in. The CLI's own background updater is always off
 * (07.11 D-12): the daemon is the only update authority for the processes it launches. The user's own
 * interactive CLI keeps its updater (nothing outside this env changes).
 */
export function childEnv(
  env: NodeJS.ProcessEnv = process.env,
  useApiKey = false,
): Record<string, string | undefined> {
  return {
    ...filterEnv(
      env,
      (k) =>
        k.startsWith("OCW_") ||
        PARENT_SESSION_VARS.test(k) ||
        (!useApiKey && CLAUDE_API_KEY_VARS.includes(k)),
    ),
    DISABLE_AUTOUPDATER: "1",
  };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The SDK's `uuid` is a canonical UUID; the API's prompt ids always are (07.13.1.1.4). */
function isUuid(id: string): id is UUID {
  return UUID_RE.test(id);
}

/**
 * The user message of a prompt. 07.13.1.1.4 (D-05, ADR-0051): `uuid` = the prompt id (UUIDs only), so the CLI's echo
 * (`user_message_uuid(s)`) names which sends a turn consumed; a steer adds `priority: "next"` (taken at the next tool
 * boundary). Never `"now"`: it cancels in-flight tools. The CLI takes each `uuid` once; `again` = it has had this one.
 */
function toUserMessage(
  prompt: PromptPayload,
  { priority, again }: { priority?: "next"; again?: boolean } = {},
): SDKUserMessage {
  const content =
    prompt.images && prompt.images.length > 0
      ? [
          ...prompt.images.map((img) => ({
            type: "image" as const,
            source: { type: "base64" as const, media_type: img.mediaType, data: img.dataBase64 },
          })),
          { type: "text" as const, text: prompt.text },
        ]
      : prompt.text;
  return {
    type: "user",
    message: { role: "user", content },
    parent_tool_use_id: null,
    ...(isUuid(prompt.promptId) ? { uuid: again ? randomUUID() : prompt.promptId } : {}),
    ...(priority ? { priority } : {}),
  };
}

export class ClaudeCodeRuntime implements AgentRuntime {
  readonly id = "claude-code" as const;

  get capabilities(): RuntimeCapabilities {
    return {
      // 07.13.1.1.4 (D-05): a steer rides the live streaming input with priority "next".
      workspaceMcp: servesOurMcp,
      connectorBridge: servesOurMcp,
      supportsSteer: true,
      supportsResume: true,
      // `auto` confirmed by the 2.1.289 settings fixture (setPermissionMode("auto") → init permissionMode "auto").
      // `fullAccess` only while this device's opt-in is on (ADR-0012).
      supportsPermissionModes: [
        "default",
        "acceptEdits",
        "plan",
        "auto",
        ...(this.allowFullAccess() ? (["fullAccess"] as const) : []),
      ],
      supportsImages: true,
      supportsAccounts: ["token", "proxy"],
      modelProxyMinCli: MODEL_PROXY_MIN_CLI["claude-code"],
    };
  }

  private readonly sessions = new Map<string, Session>();
  private readonly queryFn: QueryFn;
  private readonly approvalTimeoutMs: number;
  private readonly log: Logger;
  /** Re-resolved by `refreshInstall()` (an update may install the CLI where none was found at start). */
  private claudePath: string | null;
  private readonly allowFullAccess: () => boolean;
  private readonly ownTurnStartMs: number;
  private readonly steerMoveMs: number;
  private readonly resumeAnswerMs: number;
  private readonly hasSaved: (runtimeSessionId: string) => Promise<boolean>;
  private readonly stopTimes: StopTimes;
  private readonly notes: CliNotes | null;
  private readonly runs = new WeakMap<Options, CliRun>();
  private catalogCache: { at: number; value: RuntimeCatalog } | null = null;
  private catalogInFlight: Promise<RuntimeCatalog | null> | null = null;
  /** 07.18.1 (D-12): the pool's device-scoped catalog credential (model list only). Memory only, never logged. */
  private catalogCredential: ProxyCredential | null = null;
  /** Review clients WR-04: the server says the pool serves Claude Code on this device (`account.sources`). */
  private poolServes = false;

  constructor(private readonly opts: ClaudeCodeRuntimeOptions = {}) {
    this.queryFn = opts.queryFn ?? ((params) => sdkQuery(params));
    this.approvalTimeoutMs = opts.approvalTimeoutMs ?? APPROVAL_TIMEOUT_MS;
    this.log = opts.logger ?? silentLogger;
    this.claudePath = opts.claudePath ?? findExecutable("claude");
    this.allowFullAccess = opts.allowFullAccess ?? (() => false);
    this.ownTurnStartMs = opts.ownTurnStartMs ?? OWN_TURN_START_MS;
    this.steerMoveMs = opts.steerMoveMs ?? STEER_MOVE_MS;
    this.resumeAnswerMs = opts.resumeAnswerMs ?? RESUME_ANSWER_MS;
    this.stopTimes = opts.stopTimes ?? STOP_TIMES;
    this.notes = opts.notes ?? null;
    this.hasSaved = opts.hasSaved ?? (async (id) => (await getSessionMessages(id, { limit: 1 })).length > 0);
  }

  detect(): Promise<RuntimeInfo> {
    if (this.opts.detect) return this.opts.detect();
    return detectClaudeCode({
      ...(this.claudePath ? { claudePath: this.claudePath } : {}),
      useApiKey: this.opts.useApiKey ?? false,
    });
  }

  /**
   * The models, efforts, context windows and fast-mode support this login really has (D-08 … D-11), from one
   * throw-away query that never sends a turn. Cached for 10 minutes; null when the CLI is missing or signed out.
   */
  async catalog(): Promise<RuntimeCatalog | null> {
    // The modes follow the device opt-in at the moment of asking, not when the catalog was collected.
    const value = await this.collectCatalog();
    return value && { ...value, permissionModes: [...this.capabilities.supportsPermissionModes] };
  }

  private async collectCatalog(): Promise<RuntimeCatalog | null> {
    if (this.catalogCache && Date.now() - this.catalogCache.at < CATALOG_TTL_MS)
      return this.catalogCache.value;
    if (this.catalogInFlight) return this.catalogInFlight;
    this.catalogInFlight = (async () => {
      const info = await this.detect();
      if (!info.installed) return null;
      // 07.18-19 R1.8: a device without its own login describes what a live pool session's account offers.
      // 07.18.1 (D-12): or, first, what the pool offers through the proxy with its catalog credential.
      const viaCatalog = info.loggedIn ? null : this.usableCatalogCredential();
      const pool = info.loggedIn || viaCatalog ? null : this.readyPoolAccount();
      if (!info.loggedIn && !pool && !viaCatalog) return null;
      const cwd = this.opts.catalogCwd ?? ocwHome();
      await mkdir(cwd, { recursive: true });
      const collected = await collectClaudeCatalog(this.queryFn, {
        claudePath: this.claudePath,
        ...(viaCatalog ? catalogCredentialEnv(viaCatalog) : this.credentialEnv(pool)),
        cwd,
        runtimeVersion: info.version,
        permissionModes: [...this.capabilities.supportsPermissionModes],
      });
      // 07.18.1 (D-06): through the proxy, fast mode is never offered (it would spend the account's usage credits).
      // Review clients WR-04: nor on a signed-in device the pool serves: every Claude pool session on this daemon runs
      // through the proxy, so the device login's fast mode would be a control that does nothing there.
      const value =
        viaCatalog || pool?.kind === "proxy" || this.poolServes
          ? catalogWithoutFastMode(collected)
          : collected;
      this.catalogCache = { at: Date.now(), value };
      for (const s of this.sessions.values()) this.syncImageInput(s);
      return value;
    })().finally(() => {
      this.catalogInFlight = null;
    });
    return this.catalogInFlight;
  }

  /**
   * A session title from the small model (D-18): a separate one-shot query (claude/title.ts), never a session's
   * own query, input queue or mapper. The init must report the alias or the catalog row's resolved model.
   */
  async generateTitle(req: TitleRequest): Promise<string> {
    const catalog = await this.collectCatalog();
    const row = catalog?.models.find((m) => m.id === req.model);
    // 07.18-19 R1.8: a pool session's title runs on that session's own token, never the device owner's login.
    const own = req.sessionId ? (this.sessions.get(req.sessionId)?.account ?? null) : null;
    return generateClaudeTitle(this.queryFn, {
      claudePath: this.claudePath,
      ...this.credentialEnv(own),
      prompt: req.prompt,
      model: req.model,
      resolvedModel: row?.resolvedModel ?? null,
      signal: req.signal,
      ...(req.namingRules ? { namingRules: req.namingRules } : {}),
    });
  }

  /**
   * 07.18-19 R1.8: a pool token is in memory (a live session runs on one), so a signed-out device has a catalog.
   * 07.18.1 (D-12): or the pool's catalog credential is (and has not expired).
   */
  catalogReadyWithoutLogin(): boolean {
    return this.readyPoolAccount() !== null || this.usableCatalogCredential() !== null;
  }

  /**
   * 07.18.1 (D-12, discretion item): the daemon hands over the pool's catalog credential while the pool serves Claude
   * Code on this device (null withdraws it). A change between having one and not drops the cached catalog, so the next
   * collection describes the right account.
   */
  setCatalogCredential(cred: ProxyCredential | null, poolServes = false): void {
    if ((cred === null) !== (this.catalogCredential === null) || poolServes !== this.poolServes) {
      this.catalogCache = null;
    }
    this.catalogCredential = cred;
    this.poolServes = poolServes;
  }

  private usableCatalogCredential(): ProxyCredential | null {
    const c = this.catalogCredential;
    return c && Date.parse(c.expiresAt) > Date.now() ? c : null;
  }

  /** The account of the most recently started live pool session, or null. Never copied, logged or kept elsewhere. */
  private readyPoolAccount(): SessionAccount | null {
    let found: SessionAccount | null = null;
    for (const s of this.sessions.values()) if (s.account && !s.stopping) found = s.account;
    return found;
  }

  /**
   * The child env and flag-settings env of a session's process or a side query (catalog, title): a pool token's
   * (`poolChildEnv` + `poolFlagEnv`), a proxy credential's (07.18.1: `proxyChildEnv` + `proxyFlagEnv`), else the
   * device's own login as before (no flag env).
   */
  private credentialEnv(account: SessionAccount | null): {
    env: Record<string, string | undefined>;
    flagEnv?: Record<string, string>;
  } {
    if (!account) return { env: childEnv(process.env, this.opts.useApiKey ?? false) };
    if (account.kind === "proxy") {
      return {
        env: proxyChildEnv(childEnv(process.env, false), account.token),
        flagEnv: proxyFlagEnv(process.env, account.baseUrl),
      };
    }
    return {
      env: poolChildEnv(childEnv(process.env, false), account.oauthToken),
      flagEnv: poolFlagEnv(process.env),
    };
  }

  hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  /** Sessions with a turn running, waiting on an approval or prompts queued (07.11 D-03). Sends nothing. */
  activeTurns(): number {
    let n = 0;
    for (const s of this.sessions.values()) if (isBusy(s)) n++;
    return n;
  }

  /**
   * Closes the CLI process of every session with no turn in flight (07.11 D-03a), exactly as `relaunch()` closes
   * one, without ending the session: no state, no error. Each wakes lazily with `resume` on its next prompt or
   * settings change. Never interrupts; a session that got busy meanwhile is left alone.
   */
  async retireIdle(): Promise<number> {
    const candidates = [...this.sessions.values()].filter((s) => !s.dormant && !s.stopping && !isBusy(s));
    const retired = await Promise.all(
      candidates.map((s) =>
        // Serialized with settings changes and the per-turn mode, so no control request hits a closing query.
        this.serially(s, async () => {
          if (s.dormant || s.stopping || isBusy(s)) return false;
          await this.closeQuery(s);
          s.q = null;
          s.dormant = true;
          this.log.info("claude-code process retired while idle", { sessionId: s.id });
          return true;
        }),
      ),
    );
    return retired.filter(Boolean).length;
  }

  /** After an update: find the CLI again (unless configured) and collect a fresh catalog next time. */
  refreshInstall(): void {
    this.claudePath = this.opts.claudePath ?? findExecutable("claude");
    this.catalogCache = null;
  }

  async start(options: StartSessionOptions, sink: EventSink): Promise<void> {
    assertWorkerLaunch(options, this.id);
    if (this.sessions.has(options.sessionId)) {
      throw new RuntimeError(`session ${options.sessionId} already running`, "session_exists");
    }
    const mode = PermissionMode.safeParse(options.permissionMode);
    // The widened platform enum (auto, fullAccess) must never reach the runtime before this adapter supports
    // the mode: anything outside its own capability list is refused first (T-03.2-01-01).
    if (!mode.success || !this.capabilities.supportsPermissionModes.includes(mode.data)) {
      throw new RuntimeError(
        `permission mode not allowed: ${String(options.permissionMode)}`,
        "permission_mode_rejected",
      );
    }
    if (!existsSync(options.cwd) || !statSync(options.cwd).isDirectory()) {
      throw new RuntimeError("project directory not found on this device", "runtime_unavailable");
    }
    if (options.readOnly && (mode.data !== "plan" || options.folderIsolation))
      throw new RuntimeError("a read-only session cannot run in this mode", "permission_mode_rejected");
    const servesMcp =
      !options.folderIsolation &&
      !options.readOnly &&
      (options.workspaceMcp || options.connectors) &&
      servesOurMcp(
        await this.detect().then(
          (info) => (info.installed ? info.version : null),
          () => null,
        ),
      );
    const workspace = (servesMcp && options.workspaceMcp) || null;
    const connectors = (servesMcp && options.connectors) || null;
    const account = sessionAccountOf(options.account);
    // 07.18 (E16, A-06): a project apiKeyHelper would win over the token and cannot be pinned: no pool token there.
    // 07.18.1 (A5 not probed): the same rule for a proxy credential.
    if (account && projectOverridesAuth(options.cwd)) {
      throw new RuntimeError(POOL_REFUSED_PROJECT_CREDENTIALS, "runtime_unavailable");
    }

    const input = new AsyncQueue<SDKUserMessage>();
    const abort = new AbortController();
    const starting = Promise.withResolvers<void>();
    const session: Session = {
      id: options.sessionId,
      checkout: adapterCheckout(options),
      run: null,
      halt: null,
      starting,
      untaken: null,
      sentAs: null,
      tasks: new Set(),
      earlierTasks: new Set(),
      folder: options.folderIsolation,
      readOnly: options.readOnly === true,
      cwd: options.cwd,
      account,
      launchedAccountRef: account?.ref ?? null,
      launchedKind: account?.kind ?? "own",
      launchedProxyExpiresAt: account?.kind === "proxy" ? Date.parse(account.expiresAt) : null,
      accountSwitching: false,
      onAccountSignal: options.onAccountSignal ?? (() => undefined),
      limitReported: false,
      lastResetsAt: null,
      resumeId: options.resumeRuntimeSessionId ?? null,
      runtimeModel: options.model,
      bypass: mode.data === "fullAccess",
      retired: new WeakSet(),
      dormant: false,
      input,
      mapper: new ClaudeEventMapper(
        (name) =>
          this.currentConnectors(session)?.tools.some(
            (t) => name === `mcp__${CONNECTOR_BRIDGE_SERVER}__${t.name}`,
          ) === true,
      ),
      sink,
      abort,
      queue: [],
      running: null,
      steering: [],
      calls: new Map(),
      writing: null,
      taskOf: new Map(),
      moved: new Set(),
      moveTimer: null,
      begun: null,
      cutShort: false,
      withdrawn: new Set(),
      ownWait: null,
      interruptRequested: false,
      approvals: new Map(),
      status: null,
      stopping: false,
      q: null,
      done: Promise.resolve(),
      configured: {
        model: options.model ?? null,
        contextWindow: null,
        effort: null,
        fastMode: false,
        permissionMode: mode.data,
      },
      applied: {
        model: options.model ?? null,
        contextWindow: null,
        effort: null,
        fastMode: false,
        permissionMode: mode.data,
      },
      pending: null,
      applying: Promise.resolve(),
      browser: (!options.readOnly && options.browser) || null,
      browserRegistered: false,
      browserShadowed: false,
      browserChecked: new WeakSet(),
      browserUnsubscribe: () => undefined,
      servers: {},
      workspace,
      workspaceRegistered: null,
      workspaceShadowed: false,
      workspaceUnsubscribe: () => undefined,
      connectors,
      connectorsRegistered: null,
      connectorsShadowed: false,
      connectorAgents: new Map(),
      connectorsUnsubscribe: () => undefined,
      sessionTools: (!options.readOnly && options.sessionTools) || null,
      sessionRegistered: null,
      sessionShadowed: false,
      sessionUnsubscribe: () => undefined,
      skills: (!options.readOnly && options.skills) || null,
      launchedSkills: null,
      skillsWaiters: [],
      personalSetup: options.personalSetup === true,
      launchedPersonal: false,
      personalConfirmed: null,
      modeConfirmed: null,
      personalRefused: false,
    };
    // Start-time effort / fast mode / context window go through the same between-turn path (first turn).
    const initial: SessionSettingsPatch = {};
    if (options.effort !== undefined) initial.effort = options.effort;
    // Fast mode is off unless asked for (no control request for the default). 07.18.1 (D-06): never through the proxy.
    if (options.fastMode === true && account?.kind !== "proxy") initial.fastMode = true;
    if (options.contextWindow !== undefined) initial.contextWindow = options.contextWindow;
    if (Object.keys(initial).length > 0) session.pending = initial;

    this.syncImageInput(session);
    if (session.checkout) await session.checkout.waitForWriter();
    const sdkOptions = this.launchOptions(session, mode.data, session.resumeId);
    session.servers = sdkOptions.mcpServers ?? {};
    let q = this.queryFn({ prompt: input, options: sdkOptions });
    session.q = q;
    session.run = this.runs.get(sdkOptions) ?? null;
    this.sessions.set(session.id, session);
    if (session.resumeId && !session.folder && (await this.neverSaved(q, session.resumeId, starting.promise)))
      q = await this.startAnew(session, mode.data);
    session.starting = null;
    if (session.stopping) {
      await this.kill(session);
      throw new RuntimeError("session is stopping", "invalid_state");
    }
    if (session.browser) {
      session.browserUnsubscribe = session.browser.onAvailableChange(() => this.onOurServersChange(session));
    }
    if (session.workspace)
      session.workspaceUnsubscribe = session.workspace.onChange(() => this.onOurServersChange(session));
    if (session.connectors)
      session.connectorsUnsubscribe = session.connectors.onChange(() => this.onOurServersChange(session));
    if (session.sessionTools) {
      session.sessionUnsubscribe = session.sessionTools.onChange(() => this.onOurServersChange(session));
    }
    this.emit(session, { type: "session.state", status: "idle" });
    session.done = this.consume(session, q);
    // The first turn waits behind this (`serially`), the start does not.
    void this.serially(session, () => this.confirmPersonalSetup(session)).catch((err: unknown) => {
      session.dormant = true;
      this.log.warn("claude-code could not start again without the owner's setup", {
        sessionId: session.id,
        error: redact(errorMessage(err)).slice(0, 300),
      });
    });
    if (session.folder) {
      try {
        await q.initializationResult();
        session.folder.check();
      } catch (error) {
        q.close();
        throw error;
      }
    }
  }

  /**
   * Claude Code saves a conversation with its first turn, so a session whose process was lost before that has nothing to
   * resume. The CLI says so as it starts, before it reads any message, and ends. What is saved is read as well: a
   * conversation that exists is never replaced by a new one, whatever the CLI says.
   */
  private async neverSaved(q: QueryHandle, id: string, stopped: Promise<void>): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    try {
      const missing = await Promise.race([
        q.initializationResult().then(
          () => false,
          (err: unknown) => errorMessage(err).includes(`No conversation found with session ID: ${id}`),
        ),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), this.resumeAnswerMs);
        }),
        stopped.then(() => false),
      ]);
      return missing && !(await this.isSaved(id));
    } finally {
      clearTimeout(timer);
    }
  }

  /** What cannot be read counts as saved: a conversation that exists is never given up. */
  private async isSaved(id: string): Promise<boolean> {
    try {
      return await this.hasSaved(id);
    } catch (err) {
      this.log.warn("could not read whether a conversation is saved", { error: redact(errorMessage(err)) });
      return true;
    }
  }

  /** The same session in a new conversation, reported before the session is ready: its first message then carries the
   * history (ADR-0200), as when Codex has no thread to resume. */
  private async startAnew(s: Session, mode: PermissionMode): Promise<QueryHandle> {
    this.log.info("claude-code had no conversation to resume; starting a new one", { sessionId: s.id });
    const old = s.q as QueryHandle;
    s.retired.add(old);
    // Its own queue: two processes reading one would take each other's messages.
    s.input.close();
    old.close();
    s.abort.abort();
    if (s.stopping) return old;
    if (s.checkout) await s.checkout.waitForWriter();
    if (s.stopping) return old;
    s.resumeId = null;
    s.abort = new AbortController();
    s.input = new AsyncQueue<SDKUserMessage>();
    const runtimeSessionId = randomUUID();
    const options = this.launchOptions(s, mode, null);
    options.sessionId = runtimeSessionId;
    s.servers = options.mcpServers ?? {};
    const q = this.queryFn({ prompt: s.input, options });
    s.q = q;
    s.run = this.runs.get(options) ?? null;
    this.emit(s, { type: "session.started", runtime: "claude-code", runtimeSessionId });
    return q;
  }

  /**
   * The CLI launch options for `mode`, the ONLY place bypass can be requested (ADR-0012): `fullAccess` with the
   * device gate open → `bypassPermissions` + `allowDangerouslySkipPermissions`, keeping the secret deny rules, the
   * PreToolUse hook and canUseTool (D-04); anything else → bypass disabled outright.
   */
  private launchOptions(s: Session, mode: PermissionMode, resume: string | null): Options {
    // A session that can only read has no supervisor, whatever folder it reads.
    const supervised = s.checkout?.physical.git === true && !s.readOnly;
    const run = new CliRun(
      s.cwd,
      supervised,
      this.stopTimes,
      undefined,
      this.notes && { of: this.notes, sessionId: s.id },
    );
    const bypass = mode === "fullAccess";
    if (bypass && !this.allowFullAccess()) {
      throw new RuntimeError("Full access is not enabled on this device", "permission_mode_rejected");
    }
    if (s.folder) assertWorkerMode(s.folder, { permissionMode: mode, model: s.configured.model });
    const credential =
      s.folder && s.account?.kind === "proxy"
        ? {
            env: proxyChildEnv(workerEnv(), s.account.token),
            flagEnv: proxyFlagEnv({}, s.folder.baseUrl),
          }
        : this.credentialEnv(s.account);
    const personal = this.usesPersonalSetup(s);
    s.launchedPersonal = personal;
    // Bind tool callbacks to the process that received them. A retired process
    // cannot reuse a session approval or the new process's authority.
    const current = (): boolean =>
      o.abortController === s.abort &&
      !s.abort.signal.aborted &&
      !s.stopping &&
      !s.dormant &&
      !!s.q &&
      !s.retired.has(s.q) &&
      (!s.bypass || this.bypassAuthorized(s));
    const o: Options = {
      cwd: s.cwd,
      permissionMode: bypass ? "bypassPermissions" : sdkPermissionMode(mode),
      allowDangerouslySkipPermissions: bypass,
      includePartialMessages: true,
      canUseTool: this.makeCanUseTool(s, current),
      hooks: {
        PreToolUse: [{ hooks: [this.makePreToolUseHook(s, current)] }],
        ...(s.connectors ? this.connectorAgentHooks(s) : {}),
      },
      // No UI can answer free-form questions yet; the model must ask in its reply instead.
      disallowedTools: ["AskUserQuestion"],
      // 07.13.1.1.6 (D-05, ADR-0053): the CLI writes a folded steer back (a replayed user frame) only with this flag,
      // so its receipt shows at the fold, not at the turn's end. The mapper drops every replay.
      extraArgs: { "replay-user-messages": null },
      // Project settings + CLAUDE.md. User settings could carry personal allow-rules that would bypass the platform
      // approval gate, so they load only in the device owner's own turns and with those rules off (ADR-0135).
      // ADR-0186: a read-only session loads no settings at all, since a project's hooks are commands.
      settingSources: s.folder || s.readOnly ? [] : personal ? ["user", "project"] : ["project"],
      ...(personal ? { managedSettings: personalSetupLock(s.cwd, credential.env) } : {}),
      ...(s.folder ? { tools: [...FOLDER_CLAUDE_TOOLS], strictMcpConfig: true, mcpServers: {} } : {}),
      ...(s.readOnly ? { tools: [...READ_ONLY_CLAUDE_TOOLS], strictMcpConfig: true, mcpServers: {} } : {}),
      settings: {
        permissions: bypass
          ? { deny: secretDenyRules() }
          : {
              deny: [...secretDenyRules(), ...(s.readOnly ? readOnlyDenyRules() : [])],
              disableBypassPermissionsMode: "disable",
            },
        // The device owner's own notes about this folder are loaded without any setting source.
        ...(s.readOnly ? { autoMemoryEnabled: false } : {}),
        // 07.18 (D-13, A-06): the flag layer beats project settings, so a repository cannot redirect the token.
        // 07.18.1 (D-04): for a proxy credential it pins the proxy's base URL; the credential itself never goes here.
        ...(credential.flagEnv ? { env: credential.flagEnv } : {}),
        ...(personal ? PERSONAL_SETUP_PINS : {}),
      },
      env: {
        ...credential.env,
        ...(s.readOnly ? { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" } : {}),
        ...run.env,
      },
      abortController: s.abort,
      stderr: (data: string) => {
        if (!s.workspace && !s.connectors) this.log.debug(`[claude-code ${s.id}] ${redact(data.trimEnd())}`);
      },
    };
    // 07.13 (PD-07), 07.13.1.1 (PD-08): our in-process servers (`ocw_browser` while the manager offers it,
    // `ocw_session` while the relay does), always together; project servers stay as they are.
    const ours = this.ourServers(s, true);
    s.workspaceRegistered = OCW_MCP_SERVER in ours ? (s.workspace?.snapshot()?.generation ?? null) : null;
    s.connectorsRegistered = this.wantedConnectors(s, true);
    s.browserRegistered = WORK_BROWSER_MCP_SERVER in ours;
    s.sessionRegistered = this.wantedSession(s);
    if (Object.keys(ours).length > 0) o.mcpServers = ours;
    // 07.27 (D-23): the workspace skills as one local plugin (`/ocw:<name>`), only when the session has some; MCP
    // discovery off (a bundle never brings servers). The repository's own skills still load (`settingSources`).
    if (s.skills) o.plugins = [{ type: "local", path: s.skills.dir, skipMcpDiscovery: true }];
    s.launchedSkills = s.skills;
    if (s.runtimeModel) o.model = s.runtimeModel;
    // The session controls choose the model: without a choice it is the runtime's default, not the owner's setting.
    else if (personal) o.model = "default";
    if (resume) o.resume = resume;
    if (this.claudePath) o.pathToClaudeCodeExecutable = this.claudePath;
    const checkout = s.checkout;
    // The SDK may invoke this after launchOptions returns. A retired query
    // must not claim its replacement's permission to spawn.
    let used = false;
    o.spawnClaudeCodeProcess = (request) => {
      if (used || s.stopping || o.abortController !== s.abort || s.abort.signal.aborted)
        throw new RuntimeError("checkout_unavailable", "runtime_unavailable");
      used = true;
      const launch = { ...request, cwd: request.cwd ?? s.cwd };
      const child = checkout
        ? checkout.spawn(launch)
        : spawn(launch.command, launch.args, {
            cwd: launch.cwd,
            env: launch.env,
            stdio: ["pipe", "pipe", "pipe"],
            signal: launch.signal,
            windowsHide: true,
          });
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => o.stderr?.(chunk));
      return run.own(child);
    };
    this.runs.set(o, run);
    return o;
  }

  /**
   * P-11: bypass availability is fixed when the CLI starts, so entering or leaving fullAccess replaces the process
   * between turns: the current query is closed (its end is not reported as the session's end), a new one resumes
   * the same runtime session with the launch options of `mode`, and the flag settings it ran with are re-applied.
   */
  private async relaunch(
    s: Session,
    mode: PermissionMode,
    reason = "a permission mode change",
  ): Promise<void> {
    const options = this.launchOptions(s, mode, s.mapper.runtimeSessionId ?? s.resumeId);
    await this.closeQuery(s);
    s.dormant = true;
    if (s.stopping) throw new RuntimeError("session is stopping", "invalid_state");
    await this.launch(s, mode, options);
    this.log.info(`claude-code relaunched for ${reason}`, {
      sessionId: s.id,
      fullAccess: s.bypass,
    });
  }

  /**
   * Wakes a dormant session (07.11 D-03a): a new CLI process resuming the same runtime session in `mode`, with the
   * flag settings it ran with re-applied, exactly like `relaunch()` minus the close. Callers pass the mode the next
   * step needs, so waking never costs a second launch.
   */
  private async wake(s: Session, mode: PermissionMode): Promise<void> {
    const options = this.launchOptions(s, mode, s.mapper.runtimeSessionId ?? s.resumeId);
    if (s.stopping) throw new RuntimeError("session is stopping", "invalid_state");
    await this.launch(s, mode, options);
    this.log.info("claude-code woke a retired session", { sessionId: s.id, fullAccess: s.bypass });
  }

  /** Closes the current query so that its end is not the session's end (relaunch, retirement). */
  private async closeQuery(s: Session): Promise<void> {
    s.servers = {};
    this.forgetCalls(s);
    const old = s.q;
    if (old) s.retired.add(old);
    s.input.close();
    try {
      old?.close();
    } catch {
      // already closed
    }
    await s.done.catch(() => undefined);
    // Also invalidate an SDK transport that never reached its first spawn.
    if (s.checkout) s.abort.abort();
  }

  /** Starts a new query for the session with `options` and re-applies its scalar flag settings. */
  private async launch(s: Session, mode: PermissionMode, options: Options): Promise<void> {
    if (s.checkout) await s.checkout.waitForWriter();
    if (s.stopping) throw new RuntimeError("session is stopping", "invalid_state");
    if (s.halt?.closing) throw new RuntimeError("the turn was stopped", "invalid_state");
    // The old query may have taken time to close after constructing its replacement.
    if (mode === "fullAccess" && !this.allowFullAccess()) {
      throw new RuntimeError("Full access is not enabled on this device", "permission_mode_rejected");
    }
    s.abort = new AbortController();
    options.abortController = s.abort;
    s.input = new AsyncQueue<SDKUserMessage>();
    s.servers = options.mcpServers ?? {};
    s.connectorAgents.clear();
    const q = this.queryFn({ prompt: s.input, options });
    s.dormant = false;
    s.q = q;
    s.tasks = new Set();
    s.run = this.runs.get(options) ?? null;
    s.accountSwitching = accountSwitch(s);
    s.launchedAccountRef = s.account?.ref ?? null;
    s.launchedKind = s.account?.kind ?? "own";
    s.launchedProxyExpiresAt = s.account?.kind === "proxy" ? Date.parse(s.account.expiresAt) : null;
    s.bypass = mode === "fullAccess";
    s.applied.permissionMode = mode;
    this.syncImageInput(s);
    s.done = this.consume(s, q);
    // Before anything else that may fail, so no process with the owner's setup is left running unconfirmed. When it is
    // replaced here, the replacement already has its flag settings.
    await this.confirmPersonalSetup(s);
    if (s.q !== q) return;
    const flags: { effortLevel?: SdkEffortLevel | null; fastMode?: boolean } = {};
    if (s.applied.effort !== null) flags.effortLevel = s.applied.effort as SdkEffortLevel;
    // 07.18.1 (D-06): a process launched through the proxy never gets fast mode back (usage credits). Review clients
    // IN-06: the session's own choice stays in `configured`, so a later launch on another login applies it again.
    s.applied.fastMode = s.account?.kind === "proxy" ? false : s.configured.fastMode;
    if (s.applied.fastMode) flags.fastMode = true;
    if (Object.keys(flags).length > 0) await q.applyFlagSettings(flags);
  }

  /** ADR-0135: the owner's setup, only in the owner's turns and only when nothing in it speaks against it. */
  private usesPersonalSetup(s: Session): boolean {
    return (
      s.personalSetup &&
      !s.personalRefused &&
      !s.folder &&
      !s.readOnly &&
      !personalSetupUnsuitable(this.credentialEnv(s.account).env)
    );
  }

  /**
   * ADR-0135: before a process launched with the owner's setup reads any message, the CLI itself must say that their
   * saved approvals do not count. Without that answer the process is replaced by one without the setup, for good in
   * this session. Runs inside `serially`, so no turn overtakes it.
   */
  private async confirmPersonalSetup(s: Session): Promise<void> {
    const q = s.q;
    if (!s.launchedPersonal || !q || s.personalConfirmed === q || s.dormant || s.stopping) return;
    if (await personalRulesIgnored(q)) {
      s.personalConfirmed = q;
      return;
    }
    if (s.stopping || s.q !== q || s.dormant) return;
    s.personalRefused = true;
    this.log.warn("claude-code did not confirm that saved approvals are off: the owner's setup is not used", {
      sessionId: s.id,
    });
    await this.relaunch(s, s.applied.permissionMode, "a setup that cannot be confirmed");
  }

  async prompt(sessionId: string, prompt: PromptPayload): Promise<void> {
    const s = this.get(sessionId);
    requirePromptMode(prompt);
    if (s.folder) assertWorkerMode(s.folder, prompt);
    refuseSlashCommand(prompt.text);
    if (s.stopping) throw new RuntimeError("session is stopping", "invalid_state");
    if (s.running) {
      s.queue.push(prompt);
      return;
    }
    await this.dispatch(s, prompt);
  }

  /**
   * 07.13.1.1.4 (D-05, D-07, ADR-0051): the prompt rides the live streaming input with `priority: "next"`, so the CLI
   * folds it into the running turn at its next tool boundary (or, after a text-only reply, keeps it for its own turn).
   * The echo confirms the join (`consume`). It runs as a normal prompt instead when no turn is live (the main message
   * not pushed yet, a retired or closing process), prompts already wait in the adapter, it carries images, it is a
   * slash command, or its author's cap is below the running turn's mode (P-07). A pending approval is left alone.
   */
  async steer(sessionId: string, prompt: PromptPayload): Promise<void> {
    const s = this.get(sessionId);
    requirePromptMode(prompt);
    if (s.running && s.bypass && !this.bypassAuthorized(s)) {
      throw new RuntimeError("Full access is not enabled on this device", "permission_mode_rejected");
    }
    if (s.folder) assertWorkerMode(s.folder, prompt);
    refuseSlashCommand(prompt.text);
    if (s.stopping) throw new RuntimeError("session is stopping", "invalid_state");
    if (s.checkout) await s.checkout.assertCurrent();
    const running = s.running;
    const live =
      running !== null &&
      !s.dormant &&
      !s.input.isClosed &&
      s.ownWait === null &&
      s.mapper.currentPromptId === running.promptId;
    const configured = s.configured.permissionMode;
    const cap = minMode(configured, prompt.permissionMode ?? configured);
    // Review CR-03: a held settings change or another account for the next turn would not reach a steer the CLI runs
    // as a turn of its own, so the steer waits for a normal turn instead (set up by `dispatch`).
    // ADR-0135: neither would another person's message, which must not run beside the owner's setup (or without it).
    // ADR-0203: a turn that is being stopped takes nothing more; what is sent now runs after it.
    const held =
      s.interruptRequested ||
      s.pending !== null ||
      accountRelaunchNeeded(s) ||
      (prompt.personalSetup === true) !== s.personalSetup;
    if (
      !live ||
      held ||
      s.queue.length > 0 ||
      (prompt.images?.length ?? 0) > 0 ||
      slashDisposition(prompt.text, "claude-code") !== null ||
      PERMISSION_MODE_RANK[cap] < PERMISSION_MODE_RANK[s.applied.permissionMode]
    ) {
      return this.prompt(sessionId, prompt);
    }
    s.steering.push({
      prompt,
      into: running.promptId,
      state: "pending",
      receiptSeen: false,
      afterStep: false,
    });
    s.folder?.check();
    s.input.push(toUserMessage(prompt, { priority: "next" }));
    this.moveLater(s, this.steerMoveMs);
  }

  /**
   * ADR-0202: Claude Code reads a steer only between tool calls, so one long command or helper would hold it back until
   * it ends. A steer still unread after `steerMoveMs` moves what the main agent waits for to the background: nothing
   * is cancelled or run again, the agent gets control back and reads the steer. Looks again until it is read.
   */
  private moveLater(s: Session, ms: number): void {
    if (s.moveTimer || s.folder || s.readOnly || !s.q?.backgroundTasks) return;
    s.moveTimer = setTimeout(() => {
      s.moveTimer = null;
      void this.moveBlockingCalls(s).catch((err: unknown) =>
        this.log.warn("claude-code could not move a call for a steer", {
          sessionId: s.id,
          error: redact(errorMessage(err)).slice(0, 200),
        }),
      );
    }, ms);
    s.moveTimer.unref?.();
  }

  private async moveBlockingCalls(s: Session): Promise<void> {
    const q = s.q;
    const waits = () =>
      s.q === q &&
      !s.dormant &&
      !s.stopping &&
      !s.interruptRequested &&
      s.steering.some((item) => item.state === "pending" && item.into === s.running?.promptId);
    if (!q?.backgroundTasks || !waits()) return;
    // A person's answer comes first: nothing changes under an open request.
    if (s.approvals.size === 0) {
      const calls = [...s.calls];
      for (const [at, [id, call]] of calls.entries()) {
        if (!call.movable || s.moved.has(id) || call.message === s.writing) continue;
        // Calls of one message may run in order: moving this one would start the next before it is done.
        if (calls.slice(at + 1).some(([, later]) => later.message === call.message)) continue;
        // Known before the CLI answers: the call's result can arrive first.
        s.moved.add(id);
        let moved = false;
        try {
          moved = await q.backgroundTasks(id);
        } finally {
          if (!moved) s.moved.delete(id);
          this.rest(s);
        }
        if (moved) this.log.info("claude-code call moved to the background for a steer", { sessionId: s.id });
        if (!waits()) return;
      }
    }
    this.moveLater(s, Math.min(this.steerMoveMs, STEER_MOVE_RETRY_MS));
  }

  /** ADR-0202: which calls the main agent waits for, from the CLI's own frames. */
  private noteCalls(s: Session, message: SDKMessage): void {
    const m = message as unknown as Record<string, unknown>;
    if (m.type === "system" && typeof m.tool_use_id === "string") {
      if (m.subtype === "task_started" && typeof m.task_id === "string")
        s.taskOf.set(m.tool_use_id, m.task_id);
      else if (m.subtype === "task_notification") {
        s.taskOf.delete(m.tool_use_id);
        s.moved.delete(m.tool_use_id);
      }
      return;
    }
    if (m.parent_tool_use_id != null) return;
    if (m.type === "stream_event") {
      const event = m.event as { type?: unknown; message?: { id?: unknown } } | undefined;
      if (event?.type === "message_start") s.writing = event.message?.id ?? null;
      else if (event?.type === "message_stop") s.writing = null;
      return;
    }
    if (m.type === "result") {
      s.calls.clear();
      s.writing = null;
      return;
    }
    const body = m.message as { id?: unknown; content?: unknown } | undefined;
    if (!Array.isArray(body?.content)) return;
    for (const block of body.content as Array<Record<string, unknown>>) {
      if (m.type === "assistant" && block.type === "tool_use" && typeof block.id === "string")
        s.calls.set(block.id, { message: body.id, movable: MOVABLE_TOOLS.has(block.name) });
      else if (m.type === "user" && block.type === "tool_result") s.calls.delete(String(block.tool_use_id));
    }
  }

  /** The process that ran them is gone. */
  private forgetCalls(s: Session): void {
    if (s.moveTimer) clearTimeout(s.moveTimer);
    s.moveTimer = null;
    s.writing = null;
    s.calls.clear();
    s.taskOf.clear();
    s.moved.clear();
    s.begun = null;
    s.cutShort = false;
  }

  /**
   * Settings between turns (D-07, D-14): applied at once while idle, otherwise held (merged) and applied before the
   * next turn's user message is pushed. The effective values are reported as `session.settings`; the next
   * `system/init` refines them (D-15).
   */
  async configure(sessionId: string, patch: SessionSettingsPatch): Promise<void> {
    const s = this.get(sessionId);
    if (s.folder) assertWorkerMode(s.folder, patch);
    if (s.readOnly && patch.permissionMode !== undefined && patch.permissionMode !== "plan")
      throw new RuntimeError("a read-only session cannot change its mode", "settings_rejected");
    if (s.stopping) throw new RuntimeError("session is stopping", "invalid_state");
    if (
      patch.permissionMode !== undefined &&
      !this.capabilities.supportsPermissionModes.includes(patch.permissionMode)
    ) {
      throw new RuntimeError(`permission mode ${patch.permissionMode} is not supported`, "settings_rejected");
    }
    s.pending = { ...(s.pending ?? {}), ...patch };
    if (s.running) {
      // Review CR-03: steers still in the CLI's queue are withdrawn and run as normal turns after this change; one the
      // CLI already took joins this turn (or gets the change when its own turn starts, `prepareOwnTurn`).
      await this.withdrawSteers(s, "settings");
      return;
    }
    await this.serially(s, async () => {
      // A retired CLI wakes directly in the mode being set, so the change costs one launch.
      if (s.dormant) await this.wake(s, s.pending?.permissionMode ?? s.configured.permissionMode);
      await this.applyPending(s, true);
    });
  }

  /**
   * 07.18 (D-08, PD-03): the session's next turns run on `account` (null = the device's own login). The same ref
   * changes nothing now; another one is applied before the next turn (never inside one): the CLI is closed and
   * relaunched with `resume` under the new env, and a retired session wakes directly under it (one launch). A failed
   * resume fails that turn with `ACCOUNT_SWITCH_FAILED_MESSAGE` (A-01).
   * 07.18.1 (D-04, D-09): a proxy account is kept as the newest credential (memory only); the process is relaunched
   * only when its own credential runs low (`accountRelaunchNeeded`), never because the server picked another account.
   */
  async useAccount(sessionId: string, account: RuntimeAccount | null): Promise<void> {
    const s = this.get(sessionId);
    if (s.folder) assertWorkerProxy(s.folder, account);
    if (s.stopping) throw new RuntimeError("session is stopping", "invalid_state");
    const next = sessionAccountOf(account);
    if (next && projectOverridesAuth(s.cwd)) {
      throw new RuntimeError(POOL_REFUSED_PROJECT_CREDENTIALS, "runtime_unavailable");
    }
    await this.serially(s, async () => {
      s.account = next;
    });
  }

  /**
   * 07.27 (D-47): the session's skills from now on (null = none). They load only with a new CLI process, so a change is
   * applied between turns, never inside one: while idle the process is retired at once (the next prompt wakes it with
   * the new plugin, `resume` keeps the conversation); during a turn it is retired when the turn ends, or relaunched
   * before the next queued prompt. Resolves once no process runs with other skills.
   */
  async setSkills(sessionId: string, skills: SessionSkillsDelivery | null): Promise<void> {
    const s = this.get(sessionId);
    if (s.stopping) throw new RuntimeError("session is stopping", "invalid_state");
    s.skills = !s.readOnly && skills && skills.names.length > 0 ? skills : null;
    const inEffect = new Promise<void>((resolve) => s.skillsWaiters.push(resolve));
    if (s.running) return inEffect;
    await this.serially(s, () => this.retireForSkills(s));
    return inEffect;
  }

  /** A process launched with other skills than the session's is closed (idle only); waiters resolve once none is. */
  private async retireForSkills(s: Session): Promise<void> {
    if (!s.dormant && !s.stopping && !isBusy(s) && !sameSkills(s.skills, s.launchedSkills)) {
      await this.closeQuery(s);
      s.q = null;
      s.dormant = true;
      this.log.info("claude-code process retired for a skills change", { sessionId: s.id });
    }
    this.settleSkills(s);
  }

  private settleSkills(s: Session): void {
    if (!s.stopping && !s.dormant && !sameSkills(s.skills, s.launchedSkills)) return;
    for (const resolve of s.skillsWaiters.splice(0)) resolve();
  }

  /**
   * ADR-0203: the turn ends once nothing it started runs. This answers as soon as the CLI took the question, or after a
   * moment when it does not: the turn's end says the rest. Asked again meanwhile, it closes the whole CLI.
   */
  async interrupt(sessionId: string): Promise<void> {
    const s = this.get(sessionId);
    if (!s.running) return;
    if (s.halt) {
      s.halt.force();
      return;
    }
    s.interruptRequested = true;
    this.settleAllApprovals(s, "deny", "Interrupted");
    // Review WR-04: Stop also stops every steer the CLI has not run yet (a joined one ends with the interrupted turn).
    if (s.ownWait) s.ownWait.item.stop = true;
    for (const item of s.steering) if (item.state !== "joined") item.stop = true;
    let answered = 0;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, STOP_ANSWER_MS);
      this.halt(s, async () => {
        await this.askToStop(s);
        if (answered++ > 0) return;
        await this.withdrawSteers(s, "stop");
        clearTimeout(timer);
        resolve();
      });
    });
  }

  /** Stops the running turn for whoever decided it: a person, or this adapter. */
  private halt(s: Session, ask: () => Promise<void> = () => this.askToStop(s)): void {
    s.interruptRequested = true;
    if (s.halt) return;
    const halt = new Halt<TurnCompleted>();
    s.halt = halt;
    const failed = (err: unknown) =>
      this.log.error("stop failed", { sessionId: s.id, error: errorMessage(err) });
    void halt
      .drive(
        () => void ask().catch(failed),
        () => this.closeStopped(s, halt),
        this.stopTimes,
      )
      .catch(failed);
  }

  private async askToStop(s: Session): Promise<void> {
    // ADR-0202: an interrupt ends what the CLI runs now, and it would then run a prompt that still waits in its queue.
    const waiting = s.running;
    const unread = !s.ownWait && this.unread(s) ? s.sentAs : null;
    const withdrawn = unread !== null && (await this.withdrawSend(s, unread)) === true;
    try {
      await s.q?.interrupt();
    } catch (err) {
      this.log.warn("interrupt failed", { sessionId: s.id, error: errorMessage(err) });
    }
    if (withdrawn && waiting && s.running === waiting && !s.stopping) await this.endUnread(s, waiting);
  }

  /**
   * ADR-0202: the CLI has not read the running prompt yet: it still works on a turn of its own (a background command
   * that ended starts one). Only its own word counts, so an older CLI, which says nothing, is never "unread".
   */
  private unread(s: Session): boolean {
    return s.running !== null && s.sentAs !== null && s.begun !== null && !s.begun.has(s.sentAs);
  }

  /**
   * Stop took the prompt back before the CLI read it: it ends cancelled, with what was steered into it, once nothing
   * runs that was started meanwhile (ADR-0207).
   */
  private async endUnread(s: Session, prompt: PromptPayload): Promise<void> {
    const ended = { type: "prompt.completed", promptId: prompt.promptId } as const;
    const ev = { ...ended, usage: { inputTokens: 0, outputTokens: 0 }, isError: true, interrupted: true };
    const { halt, q } = s;
    if (halt && q) {
      // The CLI's own result came first, and ends this prompt.
      if (halt.confirmed) return;
      halt.confirmed = true;
      const done = await halt.unlessForced(this.endTurnWork(s, q));
      if (s.halt !== halt) return;
      if (!done) {
        halt.completed = ev;
        halt.force();
        return;
      }
    }
    s.mapper.currentPromptId = null;
    s.cutShort = true;
    this.emit(s, ev);
    await this.settleSteers(s, ev, []);
    await this.onTurnComplete(s);
  }

  /** What the CLI says about its queue. A prompt it starts only after Stop is stopped then. */
  private noteQueue(s: Session, message: SDKMessage): void {
    if ((message as { type?: unknown }).type !== "command_lifecycle") return;
    const { state, command_uuid: id } = message as { state?: unknown; command_uuid?: unknown };
    s.begun ??= new Set();
    if (state === "queued" || typeof id !== "string" || s.begun.has(id)) return;
    s.begun.add(id);
    s.cutShort = false;
    if (state !== "started" || !s.interruptRequested || !s.running || s.sentAs !== id) return;
    s.q
      ?.interrupt()
      .catch((err: unknown) =>
        this.log.warn("interrupt failed", { sessionId: s.id, error: errorMessage(err) }),
      );
  }

  /** After the CLI stopped the turn: ends what the turn left at work. False: that is not certain (`CliRun.endTurn`). */
  private async endTurnWork(s: Session, q: QueryHandle): Promise<boolean> {
    if (!s.run) return true;
    // ADR-0202: a call that was moved for a steer would have ended with its turn, whichever turn that was.
    const moved = [...s.moved].flatMap((id) => s.taskOf.get(id) ?? []);
    const tasks = new Set([...[...s.tasks].filter((task) => !s.earlierTasks.has(task)), ...moved]);
    try {
      for (const task of tasks) await q.stopTask?.(task);
      s.moved.clear();
    } catch (err) {
      this.log.warn("a background task did not stop", { sessionId: s.id, error: redact(errorMessage(err)) });
      return false;
    }
    return s.run.endTurn();
  }

  /**
   * The CLI did not end the turn, or what the turn left cannot be told apart: all of it is closed, and the turn ends
   * only once nothing of it runs. The next message wakes the session with its conversation.
   */
  private async closeStopped(s: Session, halt: Halt<TurnCompleted>): Promise<void> {
    const prompt = s.running;
    let older = false;
    // A process that was on its way when Stop was pressed is closed as well.
    for (let run = s.run; run; run = s.run === run ? null : s.run) {
      older ||= run.older;
      if (s.q) s.retired.add(s.q);
      await run.close({
        held: halt.held,
        stuck: () => {
          this.log.warn("something of a stopped turn may still run", { sessionId: s.id });
          this.emit(s, { type: "session.error", message: STOP_UNPROVEN_MESSAGE });
        },
      });
    }
    halt.held();
    await this.closeQuery(s);
    if (s.stopping || s.running !== prompt || !prompt) return;
    s.q = null;
    s.run = null;
    s.dormant = true;
    this.settleSkills(s);
    // Stopped before Claude Code saved anything, there is no conversation to resume.
    const id = s.mapper.runtimeSessionId ?? s.resumeId;
    if (id && !(await this.isSaved(id))) s.mapper.runtimeSessionId = s.resumeId = null;
    if (older) this.emit(s, { type: "session.error", message: BACKGROUND_ENDED_MESSAGE });
    const end = halt.completed;
    if (s.ownWait) clearTimeout(s.ownWait.timer);
    s.ownWait = null;
    s.mapper.currentPromptId = null;
    this.emit(s, end ?? steerCompleted(prompt.promptId, { isError: true, interrupted: true }));
    for (const item of s.steering.splice(0)) {
      const joined = item.state === "joined" && end;
      this.emit(
        s,
        steerCompleted(item.prompt.promptId, {
          isError: joined ? end.isError === true : true,
          interrupted: true,
        }),
      );
    }
    await this.onTurnComplete(s);
  }

  resolveApproval(
    sessionId: string,
    approvalId: string,
    decision: ApprovalDecision,
    comment?: string,
  ): boolean {
    const folder = this.sessions.get(sessionId)?.folder;
    if (folder) {
      if (decision === "session") return false;
      folder.check();
    }
    const s = this.sessions.get(sessionId);
    const pending = s?.approvals.get(approvalId);
    if (!s || s.stopping || !pending) return false;
    // Older peers can still name session scope. The provider gets this call only.
    pending.settle(decision === "session" ? "once" : decision, comment);
    return true;
  }

  async stop(sessionId: string): Promise<void> {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    s.stopping = true;
    if (s.starting) {
      // `start` ends the process.
      s.starting.resolve();
      this.sessions.delete(sessionId);
      return;
    }
    s.queue.length = 0;
    this.settleSkills(s);
    this.settleAllApprovals(s, "deny", "Session stopped");
    // A frozen CLI answers nothing, so nothing here waits for it longer than the grace.
    const grace = new Promise<false>((r) => setTimeout(() => r(false), STOP_GRACE_MS).unref());
    if (s.running && !s.halt) {
      s.interruptRequested = true;
      await Promise.race([this.askToStop(s), grace]);
    }
    if (s.dormant) {
      // No process to close: the retired query already ended without reporting.
      await s.applying;
      this.finish(s, null);
      this.sessions.delete(sessionId);
      return;
    }
    s.input.close();
    const { q, halt } = s;
    if (halt?.closing) await Promise.race([s.done, grace]);
    else {
      halt?.end();
      if (!(await Promise.race([s.done.then(() => true), grace]))) {
        await this.kill(s);
        await s.done.catch(() => undefined);
      }
    }
    if (q && s.retired.has(q)) this.finish(s, null);
    s.browserUnsubscribe();
    s.servers = {};
    s.workspaceUnsubscribe();
    s.connectorsUnsubscribe();
    s.sessionUnsubscribe();
    this.sessions.delete(sessionId);
  }

  /** ADR-0203: a CLI that does not end by itself. What it had started may outlive it, so that ends as well. */
  private async kill(s: Session): Promise<void> {
    const { q, abort } = s;
    const stuck = Promise.withResolvers<void>();
    await Promise.race([s.run?.close({ force: true, stuck: stuck.resolve }), stuck.promise]);
    abort.abort();
    try {
      q?.close();
    } catch {
      // already closed
    }
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.sessions.keys()].map((id) => this.stop(id)));
  }

  // -------------------------------------------------------------------------------------------

  private get(sessionId: string): Session {
    const s = this.sessions.get(sessionId);
    if (!s) throw new RuntimeError(`unknown session ${sessionId}`, "unknown_session");
    return s;
  }

  private emit(s: Session, event: SessionEvent): void {
    if (event.type === "session.state") {
      if (s.status === event.status) return;
      s.status = event.status;
    } else if (event.type === "command.started" || event.type === "approval.resolved") s.run?.look();
    try {
      s.sink(event);
    } catch (err) {
      this.log.error("event sink failed", { sessionId: s.id, error: errorMessage(err) });
    }
  }

  private async dispatch(s: Session, prompt: PromptPayload): Promise<void> {
    s.running = prompt;
    s.sentAs = null;
    s.interruptRequested = false;
    s.limitReported = false;
    this.emit(s, { type: "prompt.started", promptId: prompt.promptId });
    this.emit(s, { type: "session.state", status: "running" });
    // Held settings first: a failure is reported and dropped, the turn still runs with the previous values.
    // Then the turn's mode = min(configured, the author's cap) (P-07): if it cannot be set, the turn fails
    // instead of running at a higher mode.
    const capped = await this.serially(s, async () => {
      s.personalSetup = prompt.personalSetup === true;
      if (s.dormant) {
        // 07.11 D-03a: the retired CLI wakes directly in this turn's mode (held mode change and cap included).
        const configured = s.pending?.permissionMode ?? s.configured.permissionMode;
        const mode = prompt.permissionMode ? minMode(configured, prompt.permissionMode) : configured;
        try {
          await this.wake(s, mode);
        } catch (err) {
          if (!s.stopping) {
            this.emit(s, {
              type: "session.error",
              message: `Claude Code could not be restarted for this turn: ${redact(errorMessage(err)).slice(0, 300)}`,
            });
          }
          return false;
        }
      } else if (accountRelaunchNeeded(s)) {
        // 07.18 (PD-03): another account for this turn: a new CLI resumes the session under it, in this turn's mode.
        // 07.18.1 (D-04): or a fresh proxy credential replaces one with less than 4 h left (Pitfall 8).
        const configured = s.pending?.permissionMode ?? s.configured.permissionMode;
        const mode = prompt.permissionMode ? minMode(configured, prompt.permissionMode) : configured;
        const renewal = !accountSwitch(s);
        try {
          await this.relaunch(s, mode, renewal ? "a proxy credential renewal" : "an account change");
        } catch (err) {
          this.log.warn("claude-code could not resume under the next account", {
            sessionId: s.id,
            error: redact(errorMessage(err)).slice(0, 300),
          });
          // No process runs now: the next turn tries to resume again (never a silent fresh start).
          s.dormant = true;
          // Review clients IN-02: a renewal changed no account, and says so.
          const message = renewal ? PROXY_RENEWAL_FAILED_MESSAGE : ACCOUNT_SWITCH_FAILED_MESSAGE;
          if (!s.stopping) this.emit(s, { type: "session.error", message });
          return false;
        }
      } else if (!sameSkills(s.skills, s.launchedSkills)) {
        // 07.27 (D-47): skills changed during the last turn with this prompt queued behind it: a new CLI resumes the
        // session with the new plugin before this turn.
        const configured = s.pending?.permissionMode ?? s.configured.permissionMode;
        const mode = prompt.permissionMode ? minMode(configured, prompt.permissionMode) : configured;
        try {
          await this.relaunch(s, mode, "a skills change");
        } catch (err) {
          this.log.warn("claude-code could not resume with the new skills", {
            sessionId: s.id,
            error: redact(errorMessage(err)).slice(0, 300),
          });
          s.dormant = true;
          this.settleSkills(s);
          if (!s.stopping) {
            this.emit(s, {
              type: "session.error",
              message: "Claude Code could not be restarted with the new skills for this turn.",
            });
          }
          return false;
        }
      } else if (this.usesPersonalSetup(s) !== s.launchedPersonal) {
        // ADR-0135: this turn's author is the device's owner and the last one's was not, or the other way round.
        const configured = s.pending?.permissionMode ?? s.configured.permissionMode;
        const mode = prompt.permissionMode ? minMode(configured, prompt.permissionMode) : configured;
        try {
          await this.relaunch(s, mode, "a turn by another person");
        } catch (err) {
          this.log.warn("claude-code could not resume for another person's turn", {
            sessionId: s.id,
            error: redact(errorMessage(err)).slice(0, 300),
          });
          s.dormant = true;
          if (!s.stopping) {
            this.emit(s, {
              type: "session.error",
              message: "Claude Code could not be restarted for this turn.",
            });
          }
          return false;
        }
      }
      if (s.launchedPersonal && s.personalConfirmed !== s.q) {
        // Every launch confirms its process or replaces it. Should one ever slip through, it is closed, never used.
        await this.closeQuery(s);
        s.dormant = true;
        this.settleSkills(s);
        if (!s.stopping) {
          this.emit(s, {
            type: "session.error",
            message: "Claude Code could not be restarted for this turn.",
          });
        }
        return false;
      }
      this.settleSkills(s);
      // 07.13 (PD-07), 07.13.1.1: our servers offered (or withdrawn, or with new naming rules) as this turn's grants
      // say, before its message is sent.
      await this.syncServers(s);
      await this.applyPending(s, false);
      try {
        await this.syncMode(s, prompt.permissionMode);
        if (s.checkout) await s.checkout.assertCurrent();
        await s.run?.begin();
        s.earlierTasks = s.tasks;
        return true;
      } catch (err) {
        this.emit(s, {
          type: "session.error",
          message: `Permission mode could not be set for this turn: ${redact(errorMessage(err)).slice(0, 300)}`,
        });
        return false;
      }
    });
    // finish() / stop() completes the prompt (a session still dormant only failed to wake: completed below).
    if (s.stopping || s.running !== prompt || s.halt?.closing || (s.input.isClosed && !s.dormant)) return;
    if (!capped || s.interruptRequested || (s.bypass && !this.bypassAuthorized(s))) {
      this.emit(s, {
        type: "prompt.completed",
        promptId: prompt.promptId,
        usage: { inputTokens: 0, outputTokens: 0 },
        isError: true,
        ...(s.interruptRequested ? { interrupted: true } : {}),
      });
      await this.onTurnComplete(s);
      return;
    }
    s.mapper.currentPromptId = prompt.promptId;
    s.folder?.check();
    const message = toUserMessage(prompt, { again: s.withdrawn.delete(prompt.promptId) });
    s.untaken = s.sentAs = message.uuid ?? null;
    s.input.push(message);
  }

  /** Runs `fn` after every earlier control request of this session (never two at once). */
  private serially<T>(s: Session, fn: () => Promise<T>): Promise<T> {
    const run = s.applying.then(fn);
    s.applying = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** Applies the held change. `strict`: reject with `settings_rejected` (configure while idle). */
  private async applyPending(s: Session, strict: boolean): Promise<void> {
    const patch = s.pending;
    s.pending = null;
    if (!patch || Object.keys(patch).length === 0) return;
    const before = JSON.stringify(s.applied);
    try {
      await this.applyPatch(s, patch);
    } catch (err) {
      const message = redact(errorMessage(err)).slice(0, 500);
      this.emit(s, { type: "session.error", message: `Settings change not applied: ${message}` });
      // Whatever was applied before the failure is still reported (the runtime runs it now).
      if (JSON.stringify(s.applied) !== before) this.emitSettings(s);
      if (strict) throw new RuntimeError(message, "settings_rejected");
      return;
    }
    this.emitSettings(s);
  }

  /** One control request per kind of change; `configured` / `applied` follow each successful step. */
  private async applyPatch(s: Session, patch: SessionSettingsPatch): Promise<void> {
    // A requested downgrade survives an unrelated model or effort rejection.
    // A queued turn must never inherit the old higher ceiling as a fallback.
    if (
      patch.permissionMode !== undefined &&
      PERMISSION_MODE_RANK[patch.permissionMode] < PERMISSION_MODE_RANK[s.configured.permissionMode]
    ) {
      s.configured.permissionMode = patch.permissionMode;
      if (!s.running) await this.syncMode(s, undefined);
    }
    const q = s.q;
    if (!q) throw new Error("runtime not started");
    if (patch.model !== undefined || patch.contextWindow !== undefined) {
      const model = patch.model !== undefined ? patch.model : s.configured.model;
      const window = patch.contextWindow !== undefined ? patch.contextWindow : s.configured.contextWindow;
      const target = await this.resolveModel(model, window, patch.contextWindow !== undefined);
      await q.setModel(target.runtimeModel ?? (s.launchedPersonal ? "default" : undefined));
      s.runtimeModel = target.runtimeModel;
      s.configured.model = s.applied.model = model;
      s.configured.contextWindow = target.requested;
      s.applied.contextWindow = target.reported;
      this.syncImageInput(s);
    }
    const flags: { effortLevel?: SdkEffortLevel | null; fastMode?: boolean } = {};
    if (patch.effort !== undefined) flags.effortLevel = patch.effort as SdkEffortLevel | null;
    // 07.18.1 (D-06): a session through the proxy keeps fast mode off whatever is asked (usage credits). Review clients
    // WR-04, IN-06: the key is dropped from what is applied (as Codex drops it) and the choice is kept for a later
    // launch on another login; the rest of the patch applies.
    const proxied = s.account?.kind === "proxy";
    if (proxied && patch.fastMode !== undefined) s.configured.fastMode = patch.fastMode;
    const fastMode = proxied ? undefined : patch.fastMode;
    if (fastMode !== undefined) flags.fastMode = fastMode;
    if (Object.keys(flags).length > 0) {
      await q.applyFlagSettings(flags);
      if (patch.effort !== undefined) s.configured.effort = s.applied.effort = patch.effort;
      if (fastMode !== undefined) s.configured.fastMode = s.applied.fastMode = fastMode;
    }
    if (patch.permissionMode !== undefined && patch.permissionMode !== s.configured.permissionMode) {
      const previous = s.configured.permissionMode;
      s.configured.permissionMode = patch.permissionMode;
      if (!s.running) {
        try {
          await this.syncMode(s, undefined);
        } catch (err) {
          s.configured.permissionMode = previous;
          throw err;
        }
      }
    }
  }

  /**
   * The model id for `setModel` and the window it gives (D-10). A window is selected by re-selecting the model with
   * or without `[1m]`, only where the catalog lists both values; a model's fixed window is accepted as a no-op
   * choice; anything else is `settings_rejected`. `requested` is what the platform asked for (null = default),
   * `reported` the window the runtime will run (from the catalog; null when unknown).
   */
  private async resolveModel(
    model: string | null,
    contextWindow: number | null,
    windowRequested: boolean,
  ): Promise<{ runtimeModel: string | undefined; requested: number | null; reported: number | null }> {
    const catalog = windowRequested ? await this.catalog().catch(() => null) : this.cachedCatalog();
    const id = model ?? catalog?.models.find((m) => m.isDefault)?.id ?? null;
    const entry = id ? catalog?.models.find((m) => m.id === id) : undefined;
    const selectable = entry !== undefined && entry.contextWindows.length > 1;
    if (windowRequested && contextWindow !== null) {
      const fixed = entry?.defaultContextWindow === contextWindow;
      if (!fixed && !(selectable && entry.contextWindows.includes(contextWindow))) {
        throw new RuntimeError(
          `context window ${contextWindow} is not offered for ${id ?? "the default model"}`,
          "settings_rejected",
        );
      }
    }
    // A window kept across a model change only where the new model offers it too.
    const requested =
      selectable && contextWindow !== null && entry.contextWindows.includes(contextWindow)
        ? contextWindow
        : null;
    const oneM = requested === ONE_M_CONTEXT;
    return {
      runtimeModel:
        id && (model !== null || oneM) ? runtimeModelId(id, oneM ? ONE_M_CONTEXT : null) : undefined,
      requested: windowRequested ? contextWindow : requested,
      reported: requested ?? entry?.defaultContextWindow ?? null,
    };
  }

  private cachedCatalog(): RuntimeCatalog | null {
    return this.catalogCache?.value ?? null;
  }

  /**
   * Puts the runtime in `min(configured mode, cap)` (P-07); no request when it is known to run that mode. A turn in
   * fullAccess needs the device gate open right now; crossing the fullAccess boundary relaunches the CLI (P-11).
   */
  private async syncMode(s: Session, cap: PermissionMode | undefined): Promise<void> {
    const target = cap ? minMode(s.configured.permissionMode, cap) : s.configured.permissionMode;
    const full = target === "fullAccess";
    if (full && !this.allowFullAccess()) {
      throw new RuntimeError("Full access is not enabled on this device", "permission_mode_rejected");
    }
    if (full !== s.bypass) await this.relaunch(s, target);
    // The launch mode in applied is optimistic: Claude (2.1.358) starts in default whatever mode it was launched with,
    // and only reports that after receiving input. So before its message is sent, the first turn of a process in any
    // other mode confirms it, and every Full access turn does.
    const q = s.q;
    const settled = !s.running || target === "default" || (!full && s.modeConfirmed === q);
    if (target === s.applied.permissionMode && settled) return;
    if (!q) throw new Error("runtime not started");
    await q.setPermissionMode(full ? "bypassPermissions" : sdkPermissionMode(target));
    s.modeConfirmed = q;
    s.applied.permissionMode = target;
  }

  private emitSettings(s: Session): void {
    const a = s.applied;
    const ev: Extract<SessionEvent, { type: "session.settings" }> = {
      type: "session.settings",
      permissionMode: a.permissionMode,
      effort: a.effort,
      fastMode: a.fastMode,
    };
    // null model = the runtime default: the next init reports which one it is.
    if (a.model) ev.model = a.model;
    if (a.contextWindow !== null) ev.contextWindow = a.contextWindow;
    this.emit(s, ev);
  }

  private async consume(s: Session, q: QueryHandle): Promise<void> {
    try {
      for await (const message of q) {
        if (s.retired.has(q)) break;
        this.noteCalls(s, message);
        this.noteQueue(s, message);
        // Review CR-03: the first message after a result while a kept steer waits is that steer's own turn starting.
        // 07.13.1.1.6 (D-05): a replay of another send is not (the CLI replays every user message it takes), nor is
        // what the CLI says about its queue, except that it started this very steer (ADR-0202).
        if (s.ownWait && !aboutOther(message, s.ownWait.item.prompt.promptId)) this.startOwnTurn(s);
        if (this.skipped(s, message)) {
          const { promptId } = s.running!;
          s.mapper.currentPromptId = null;
          this.emit(s, { type: "session.error", message: MESSAGE_SKIPPED_MESSAGE });
          this.emit(s, steerCompleted(promptId, { isError: true, interrupted: s.interruptRequested }));
          await this.onTurnComplete(s);
          continue;
        }
        if (message.type === "system" && message.subtype === "background_tasks_changed")
          s.tasks = new Set(message.tasks.map((task) => task.task_id));
        if (isInit(message)) {
          s.accountSwitching = false;
          if (hasOurServers(s) && !s.browserChecked.has(q)) {
            s.browserChecked.add(q);
            void this.checkShadows(s, q);
          }
          if (s.account && projectCredentialWon(message)) {
            this.emit(s, { type: "session.error", message: PROJECT_CREDENTIALS_WON_MESSAGE });
          }
        }
        if (!this.reportAllowed(s, message)) {
          this.emit(s, {
            type: "session.error",
            message: "The runtime reported an unauthorized permission mode. Session stopped.",
          });
          s.stopping = true;
          s.abort.abort();
          q.close();
          break;
        }
        // 07.18 (PD-05): limits and usage go out before this message's events (so before the turn's prompt.completed).
        this.noteAccount(s, message);
        // 07.13.1.1.6 (D-05; review CR-02): a step ended after a pending steer's receipt replay; its next replay is the fold.
        if (endsStep(message)) {
          for (const item of s.steering) {
            if (item.state === "pending" && item.receiptSeen) item.afterStep = true;
          }
        }
        // 07.13.1.1.4 (D-05): an echo of a pending steer, before this message's events (so before prompt.completed).
        this.noteSteerEcho(s, message);
        // ADR-0202: a result before the CLI read the running prompt (or got it) ends a turn of the CLI's own, not that
        // prompt.
        const pushed = s.mapper.currentPromptId;
        const other =
          message.type === "result" &&
          s.running !== null &&
          (pushed !== s.running.promptId || (this.unread(s) && !echoedUuids(message).includes(s.sentAs!)));
        if (other) s.mapper.currentPromptId = null;
        const mapped = s.mapper.map(message);
        if (other) s.mapper.currentPromptId = pushed;
        for (const ev of mapped) {
          // Session state is owned by the adapter (prompt lifecycle + approvals), not the SDK.
          if (ev.type === "session.state") continue;
          // An interrupted turn ends with an error result; that is expected, not a session error.
          if (ev.type === "session.error" && (s.interruptRequested || s.cutShort)) continue;
          if (ev.type === "prompt.completed" && other) {
            this.emit(s, ev);
            continue;
          }
          if (ev.type === "prompt.completed") {
            if (s.interruptRequested) ev.interrupted = true;
            const { halt } = s;
            if (halt && !s.stopping) {
              halt.confirmed = true;
              const ended = await halt.unlessForced(this.endTurnWork(s, q));
              // `endUnread` ended the turn meanwhile, and with it this Stop.
              if (s.halt !== halt) continue;
              if (!ended) {
                halt.completed = ev;
                halt.force();
                // Leaving this loop ends the CLI.
                await halt.whenHeld();
                return;
              }
            }
            this.emit(s, ev);
            await this.settleSteers(s, ev, echoedUuids(message));
            void this.onTurnComplete(s).catch((err: unknown) =>
              this.log.error("next turn failed", { sessionId: s.id, error: errorMessage(err) }),
            );
            continue;
          }
          if (
            (ev.type === "session.started" || ev.type === "session.settings") &&
            ev.permissionMode === "bypassPermissions"
          )
            ev.permissionMode = "fullAccess";
          if (ev.type === "session.settings") this.noteReported(s, ev);
          this.emit(s, ev);
        }
        if (message.type === "result") s.cutShort = false;
      }
      await this.cliEnded(s, q, "Claude Code process exited unexpectedly");
    } catch (err) {
      await this.cliEnded(s, q, errorMessage(err));
    }
  }

  /** The session ends with its CLI, once nothing runs of what the cut turn had started (ADR-0205). */
  private async cliEnded(s: Session, q: QueryHandle, why: string): Promise<void> {
    if (s.retired.has(q)) return; // replaced by a relaunch: not the session's end
    const left = await s.run?.ended();
    if (s.retired.has(q)) return;
    if (left === "unknown" && !s.stopping)
      this.emit(s, { type: "session.error", message: LEFTOVER_UNSURE_MESSAGE });
    if (s.run?.lostBackground && !s.stopping)
      this.emit(s, { type: "session.error", message: BACKGROUND_ENDED_MESSAGE });
    this.finish(s, s.stopping ? null : this.endMessage(s, why));
  }

  /**
   * Whether the CLI dropped the running turn's message. A message that it takes is `queued` first. One that it drops is
   * only replayed (same process) or `completed` at once (resumed process), and no result follows.
   */
  private skipped(s: Session, message: SDKMessage): boolean {
    // Not in the SDK's types.
    const { type, command_uuid, state } = message as {
      type: string;
      command_uuid?: unknown;
      state?: unknown;
    };
    const told = type === "command_lifecycle";
    // A CLI that does not tell of its queue also replays what it takes.
    const dropped = told ? state === "completed" : s.begun !== null;
    if (!s.untaken || (told ? command_uuid : replayedUuid(message)) !== s.untaken) return false;
    if (told || dropped) s.untaken = null;
    return dropped && !!s.running;
  }

  /** 07.18 (D-07, D-09, PD-24): one limit per turn (with the last known reset) and every usage reading. */
  private noteAccount(s: Session, message: SDKMessage): void {
    const resetsAt = claudeResetsAt(message);
    if (resetsAt) s.lastResetsAt = resetsAt;
    const usage = claudeUsage(message);
    if (usage) this.signal(s, { kind: "usage", usage });
    const limit = claudeLimitSignal(message);
    if (!limit || s.limitReported) return;
    s.limitReported = true;
    this.signal(s, {
      kind: "limited",
      promptId: s.running?.promptId ?? null,
      reason: limit.reason,
      resetsAt: limit.resetsAt ?? s.lastResetsAt,
    });
  }

  private signal(s: Session, signal: AccountSignal): void {
    // 07.18.1 (Pitfall 4), review clients WR-03: the proxy owns the limits and usage of a process launched through it,
    // whatever account the newest prompt brought (the running CLI stays on the proxy until the next relaunch).
    if (s.launchedKind === "proxy") return;
    try {
      s.onAccountSignal(signal);
    } catch (err) {
      this.log.error("account signal failed", { sessionId: s.id, error: errorMessage(err) });
    }
  }

  /** A process launched for an account switch that ends before its init could not resume there (A-01). */
  private endMessage(s: Session, fallback: string): string {
    return s.accountSwitching ? ACCOUNT_SWITCH_FAILED_MESSAGE : fallback;
  }

  /** The running process is an authorized fullAccess launch and the device opt-in is still on. */
  private bypassAuthorized(s: Session): boolean {
    return (
      s.bypass &&
      s.applied.permissionMode === "fullAccess" &&
      s.configured.permissionMode === "fullAccess" &&
      (s.running?.permissionMode ?? "fullAccess") === "fullAccess" &&
      this.allowFullAccess()
    );
  }

  private reportAllowed(s: Session, message: SDKMessage): boolean {
    if (message.type !== "system" || (message.subtype !== "init" && message.subtype !== "status"))
      return true;
    const raw: unknown = message.permissionMode;
    if (raw === undefined) return true;
    if (raw === "bypassPermissions") return this.bypassAuthorized(s);
    const mode = PermissionMode.safeParse(raw);
    if (!mode.success || mode.data === "fullAccess") return false;
    const configured = s.configured.permissionMode;
    const cap = minMode(configured, s.running?.permissionMode ?? configured);
    return PERMISSION_MODE_RANK[mode.data] <= PERMISSION_MODE_RANK[cap];
  }

  /**
   * 07.13.1.1.4 (D-05): a running turn's message echoing a pending steer joins it (`prompt.steered`, once).
   * 07.13.1.1.6 (D-05, ADR-0053; review CR-02): an echo is a listed `user_message_uuid(s)` on a frame the SDK documents
   * it on (`echoedUuids`), or the fold replay: the CLI's replay of the steer after its receipt replay and a top-level
   * tool result written after that receipt (pushed → receipt → step → fold). The receipt replay alone never joins.
   * ADR-0202: a recent CLI replays a steer once, at the fold, and says `command_lifecycle` `started` for its uuid as
   * the model gets it. That is the join; the replay order stays for a CLI without that frame.
   */
  private noteSteerEcho(s: Session, message: SDKMessage): void {
    const turn = s.running?.promptId;
    if (!turn || s.steering.length === 0) return;
    const uuids = echoedUuids(message);
    const replayed = replayedUuid(message);
    const begun = startedUuid(message);
    if (uuids.length === 0 && replayed === null && begun === null) return;
    for (const item of s.steering) {
      if (item.state !== "pending" || item.into !== turn) continue;
      const id = item.prompt.promptId;
      const echoed = uuids.includes(id) || begun === id;
      if (!echoed && replayed === id && !item.afterStep) {
        item.receiptSeen = true;
        continue;
      }
      if (!echoed && replayed !== id) continue;
      item.state = "joined";
      item.joinedBy = begun === id ? "started" : echoed ? "echo" : "replay";
      this.emit(s, { type: "prompt.steered", promptId: item.prompt.promptId, intoPromptId: turn });
    }
  }

  /**
   * 07.13.1.1.4 (D-03, D-05; review CR-02, WR-03): the running turn ended (`ev`, from `result`). Its joined steers end
   * with it (zero usage, the turn's flags), except a fold-replay join the result's `user_message_uuids` leaves out (review
   * CR-02): the CLI is asked once, and one it still held ends failed, never run; `own` steers the result echoes ran
   * inside it (the CLI coalesced them):
   * started and ended too. Every other steer was not taken into this turn, and only the CLI knows whether it still
   * holds it (`queued_turn_count` is a snapshot, never proof). It is asked once by uuid (`cancel_async_message`):
   * - withdrawn: it can never run, so it goes back to the head of the adapter's queue as a normal turn (`dispatch`
   *   sets it up), or ends cancelled after Stop, or failed after an account limit (never on the limited account; the
   *   API re-runs it with the turn);
   * - the CLI has it (false), or the answer is unknown: it is the CLI's own next turn (`own`), never sent again.
   */
  private async settleSteers(
    s: Session,
    ev: Extract<SessionEvent, { type: "prompt.completed" }>,
    uuids: readonly string[],
  ): Promise<void> {
    if (s.steering.length === 0) return;
    const end = { isError: ev.isError === true, interrupted: ev.interrupted === true };
    const stopped = s.interruptRequested;
    const limited = s.limitReported;
    const keep: SteerItem[] = [];
    const untaken: SteerItem[] = [];
    const unlisted: SteerItem[] = [];
    for (const item of s.steering) {
      const id = item.prompt.promptId;
      if (item.state === "joined") {
        if (item.into !== ev.promptId) keep.push(item);
        // Review CR-02: a fold-replay join the result's list contradicts is checked with the CLI before it ends.
        else if (item.joinedBy === "replay" && uuids.length > 0 && !uuids.includes(id)) unlisted.push(item);
        else this.emit(s, steerCompleted(id, end));
      } else if (item.state === "own" && uuids.includes(id)) {
        // Review WR-01: the CLI ran it inside this turn: it joined this turn (the API accepts the join while the steer
        // is in flight), never a turn of its own after it.
        this.emit(s, { type: "prompt.steered", promptId: id, intoPromptId: ev.promptId });
        this.emit(s, steerCompleted(id, end));
      } else if (item.state === "own") {
        keep.push(item);
      } else {
        untaken.push(item);
      }
    }
    s.steering = keep;
    for (const item of unlisted) {
      // Withdrawn = the CLI still held it, so the model never read it: it ends failed and is never run (at most once;
      // the API already moved it into this turn, so it cannot go back to the queue). Otherwise the CLI no longer holds
      // it: the fold took it, and it ends with the turn.
      if ((await this.withdraw(s, item)) === true) {
        this.log.warn("claude-code withdrew a steer its fold replay had confirmed", { sessionId: s.id });
        this.emit(s, steerCompleted(item.prompt.promptId, { isError: true, interrupted: stopped }));
      } else {
        this.emit(s, steerCompleted(item.prompt.promptId, end));
      }
    }
    const requeue: PromptPayload[] = [];
    for (const item of untaken) {
      if ((await this.withdraw(s, item)) !== true) {
        item.state = "own";
        if (stopped) item.stop = true;
        s.steering.push(item);
      } else if (stopped || limited) {
        this.emit(s, steerCompleted(item.prompt.promptId, { isError: true, interrupted: stopped }));
      } else {
        requeue.push(item.prompt);
      }
    }
    for (const prompt of requeue) s.withdrawn.add(prompt.promptId);
    s.queue.unshift(...requeue);
  }

  /** Review CR-02: asks the CLI once to drop `item` from its queue (memoised: every caller reads the same answer). */
  private withdraw(s: Session, item: SteerItem): Promise<boolean | null> {
    item.withdrawal ??= this.withdrawSend(s, item.prompt.promptId);
    return item.withdrawal;
  }

  private async withdrawSend(s: Session, promptId: string): Promise<boolean | null> {
    const q = s.q;
    if (!q?.cancelAsyncMessage || !isUuid(promptId)) return null;
    try {
      return (await q.cancelAsyncMessage(promptId)) === true;
    } catch (err) {
      this.log.warn("claude-code could not withdraw a message", {
        sessionId: s.id,
        error: redact(errorMessage(err)).slice(0, 200),
      });
      return null;
    }
  }

  /**
   * Review CR-03, WR-04: withdraws the steers the CLI still queues while a turn runs. After a held settings change
   * (`settings`) a withdrawn steer goes back to the head of the adapter's queue, so it runs as a normal turn with the
   * change; after Stop (`stop`) it ends cancelled, and so does a kept steer still waiting for its own turn. One the CLI
   * already took is left alone (it joins, or `prepareOwnTurn` / the stop flag handle its own turn).
   */
  private async withdrawSteers(s: Session, reason: "settings" | "stop"): Promise<void> {
    const items = s.steering.filter((item) => item.state === "pending");
    const waiting = reason === "stop" ? s.ownWait?.item : undefined;
    if (waiting) items.push(waiting);
    const requeue: PromptPayload[] = [];
    for (const item of items) {
      if ((await this.withdraw(s, item)) !== true) continue;
      const cancelled = steerCompleted(item.prompt.promptId, { isError: true, interrupted: true });
      if (s.ownWait?.item === item) {
        clearTimeout(s.ownWait.timer);
        s.ownWait = null;
        s.mapper.currentPromptId = null;
        this.emit(s, cancelled);
        await this.onTurnComplete(s);
        continue;
      }
      const at = s.steering.indexOf(item);
      if (at < 0 || item.state !== "pending") continue; // the turn's end took it meanwhile (`settleSteers`)
      s.steering.splice(at, 1);
      if (reason === "stop") this.emit(s, cancelled);
      else requeue.push(item.prompt);
    }
    for (const prompt of requeue) s.withdrawn.add(prompt.promptId);
    s.queue.unshift(...requeue);
  }

  /** ADR-0202: a call that was moved for a steer is still its turn's work. The CLI's own turn comes after it. */
  private rest(s: Session): void {
    if (!s.running && s.moved.size === 0) s.run?.over();
  }

  private async onTurnComplete(s: Session): Promise<void> {
    s.running = null;
    this.rest(s);
    s.interruptRequested = false;
    s.halt?.end();
    s.halt = null;
    // 07.13.1.1.4 (D-05): a steer the CLI kept runs now as its own turn; it is already in the CLI, so nothing is pushed.
    // Review CR-03, WR-04: it is announced and set up when its turn's first message arrives (`startOwnTurn`), and ends
    // failed if that never comes.
    const own = s.stopping ? -1 : s.steering.findIndex((item) => item.state === "own");
    if (own >= 0) {
      const [item] = s.steering.splice(own, 1);
      if (item) {
        s.running = item.prompt;
        s.sentAs = item.prompt.promptId;
        s.limitReported = false;
        s.mapper.currentPromptId = item.prompt.promptId;
        const timer = setTimeout(() => this.ownTurnNeverStarted(s, item), this.ownTurnStartMs);
        timer.unref?.();
        s.ownWait = { item, timer };
        return;
      }
    }
    const next = s.queue.shift();
    if (next && !s.stopping) {
      await this.dispatch(s, next);
      return;
    }
    this.emit(s, { type: "session.state", status: "idle" });
    // A change received during the turn with no prompt behind it is applied now, not at some later prompt.
    if (s.pending && !s.stopping) await this.serially(s, () => this.applyPending(s, false));
    // 07.27 (D-47): and new skills retire the process now (the next prompt wakes it with them).
    if (s.skillsWaiters.length > 0 && !s.stopping) await this.serially(s, () => this.retireForSkills(s));
  }

  /**
   * Review CR-03: the turn of the kept steer began (its first SDK message). It is announced now (so the daemon's
   * relays switch to its grants), then set up as `dispatch` sets up any turn (`prepareOwnTurn`). After Stop it is
   * interrupted at once and ends cancelled.
   */
  private startOwnTurn(s: Session): void {
    const wait = s.ownWait;
    if (!wait) return;
    clearTimeout(wait.timer);
    s.ownWait = null;
    const { item } = wait;
    this.emit(s, { type: "prompt.started", promptId: item.prompt.promptId });
    this.emit(s, { type: "session.state", status: "running" });
    s.run?.beganByItself();
    s.earlierTasks = s.tasks;
    if (item.stop) {
      // Pressed while it waited: that question came before the turn, so it is asked again at once.
      if (s.halt) void this.askToStop(s);
      else this.halt(s);
      return;
    }
    void this.prepareOwnTurn(s, item).catch((err: unknown) =>
      this.log.error("steered turn setup failed", { sessionId: s.id, error: errorMessage(err) }),
    );
  }

  /**
   * Review CR-03: what `dispatch` does before a turn, for a turn the CLI started by itself: our servers offered as this
   * turn's grants say, the held change applied, and the mode set to min(configured, the steer author's cap). What
   * needs a new process cannot happen inside a running turn (leaving Full access, another account): that turn is
   * interrupted and reported instead, so it never runs above what `dispatch` would allow. Raising into Full access is
   * never done here; the turn keeps the lower mode it runs.
   */
  private async prepareOwnTurn(s: Session, item: SteerItem): Promise<void> {
    const refused = await this.serially(s, async () => {
      if (s.running !== item.prompt) return false;
      if (accountRelaunchNeeded(s)) return true;
      await this.syncServers(s);
      await this.applyPending(s, false);
      const configured = s.configured.permissionMode;
      const target = minMode(configured, item.prompt.permissionMode ?? configured);
      if (s.bypass && (target !== "fullAccess" || !this.bypassAuthorized(s))) return true;
      if (target === "fullAccess" || target === s.applied.permissionMode) return false;
      try {
        await s.q?.setPermissionMode(sdkPermissionMode(target));
        s.applied.permissionMode = target;
        return false;
      } catch {
        return true;
      }
    });
    if (!refused || s.running !== item.prompt) return;
    this.emit(s, { type: "session.error", message: OWN_STEER_REFUSED_MESSAGE });
    this.halt(s);
  }

  /** Review WR-04: the CLI never started the steer it kept: it ends (failed, or cancelled after Stop), never re-sent. */
  private ownTurnNeverStarted(s: Session, item: SteerItem): void {
    if (s.ownWait?.item !== item) return;
    s.ownWait = null;
    s.mapper.currentPromptId = null;
    this.emit(s, steerCompleted(item.prompt.promptId, { isError: true, interrupted: item.stop === true }));
    if (!item.stop) this.emit(s, { type: "session.error", message: OWN_STEER_NOT_STARTED_MESSAGE });
    void this.onTurnComplete(s).catch((err: unknown) =>
      this.log.error("next turn failed", { sessionId: s.id, error: errorMessage(err) }),
    );
  }

  /**
   * The runtime's own report (init) is authoritative for the mode it runs: e.g. leaving plan mode through
   * ExitPlanMode changes it without us (D-15). The server compares it with the authorized mode (Plan 04).
   */
  private noteReported(s: Session, ev: Extract<SessionEvent, { type: "session.settings" }>): void {
    const mode = PermissionMode.safeParse(ev.permissionMode);
    if (mode.success) s.applied.permissionMode = mode.data;
  }

  private finish(s: Session, error: string | null): void {
    this.forgetCalls(s);
    s.browserUnsubscribe();
    s.servers = {};
    s.workspaceUnsubscribe();
    s.connectorsUnsubscribe();
    s.sessionUnsubscribe();
    this.settleAllApprovals(s, "deny", "Session ended");
    // Review WR-01: a kept steer whose turn never started was never taken: nothing is reported for it.
    const unstarted = s.ownWait?.item.prompt ?? null;
    if (s.ownWait) clearTimeout(s.ownWait.timer);
    s.ownWait = null;
    if (s.running && s.running !== unstarted) {
      this.emit(s, {
        type: "prompt.completed",
        promptId: s.running.promptId,
        usage: { inputTokens: 0, outputTokens: 0 },
        isError: true,
        ...(s.interruptRequested ? { interrupted: true } : {}),
      });
    }
    s.running = null;
    s.halt?.end();
    s.halt = null;
    // 07.13.1.1.4, review WR-01: a joined steer ends with the process (failed, like its turn). One the runtime never
    // took (pending, or kept for its own turn) ends with no event: the session's end puts it back in the API's queue,
    // like any prompt sent but never started.
    for (const item of s.steering) {
      if (item.state !== "joined") continue;
      this.emit(
        s,
        steerCompleted(item.prompt.promptId, { isError: true, interrupted: s.interruptRequested }),
      );
    }
    s.steering = [];
    if (error) {
      this.emit(s, { type: "session.error", message: error });
      this.emit(s, { type: "session.state", status: "failed" });
    } else {
      this.emit(s, { type: "session.state", status: "completed" });
    }
    if (!s.stopping) this.sessions.delete(s.id);
  }

  private settleAllApprovals(s: Session, outcome: ApprovalOutcome, comment: string): void {
    for (const pending of [...s.approvals.values()]) pending.settle(outcome, comment);
  }

  // ------------------------------------------------------------------ our in-process servers (07.13 PD-07, 07.13.1.1 PD-08)

  /**
   * The manager's availability or the relay's offer (or rules) changed: while idle the servers are re-registered now,
   * else before the next turn (never inside a running one).
   */
  private onOurServersChange(s: Session): void {
    if (s.stopping || s.running || s.dormant || !this.sessions.has(s.id)) return;
    void this.serially(s, () => this.syncServers(s));
  }

  /**
   * The `ocw_session` registration key now (the offered tools and each one's description, 07.13.1.1.2 D-06), or null
   * when nothing is offered (or the server is shadowed). A different key re-registers between turns.
   */
  private wantedSession(s: Session): string | null {
    const handle = s.sessionTools;
    if (!handle?.offered || s.sessionShadowed) return null;
    const tools = handle.tools();
    if (tools.length === 0) return null;
    return JSON.stringify(tools.map((tool) => [tool, handle.description(tool)]));
  }

  /**
   * Every server of ours that is on: `ocw_browser` while the manager says `available`, `ocw_session` while the relay
   * offers it. The SDK replaces the whole dynamic set on `setMcpServers`, so every call passes both (Pitfall 8).
   * A server that did not change keeps its instance; a new process (`launching`) gets new ones.
   */
  private ourServers(s: Session, launching = false): Record<string, McpServerConfig> {
    const out: Record<string, McpServerConfig> = {};
    const add = (name: string, unchanged: boolean, create: () => McpServerConfig) => {
      out[name] = (!launching && unchanged && s.servers[name]) || create();
    };
    const { browser, sessionTools } = s;
    const snapshot = this.wantedWorkspace(s);
    if (snapshot) {
      add(OCW_MCP_SERVER, snapshot.generation === s.workspaceRegistered, () => {
        const server = createClaudeOcwServer(snapshot, {
          version: RUNTIME_VERSION,
          current: () =>
            !s.stopping &&
            !s.dormant &&
            s.servers[OCW_MCP_SERVER] === server &&
            s.workspaceRegistered === snapshot.generation &&
            this.wantedWorkspace(s) === snapshot,
          readOnly: () => s.applied.permissionMode === "plan",
        });
        return server;
      });
    }
    const wantConnectors = this.wantedConnectors(s, launching);
    if (wantConnectors !== null) {
      add(CONNECTOR_BRIDGE_SERVER, wantConnectors === s.connectorsRegistered, () => {
        const server = createClaudeConnectorsServer({
          version: RUNTIME_VERSION,
          digest: wantConnectors,
          current: () =>
            !s.stopping && !s.dormant && s.servers[CONNECTOR_BRIDGE_SERVER] === server
              ? this.currentConnectors(s)
              : null,
        });
        return server;
      });
    }
    if (browser?.available) {
      add(WORK_BROWSER_MCP_SERVER, s.browserRegistered, () =>
        browserMcpServer(browser, { version: RUNTIME_VERSION }),
      );
    }
    const wantSession = this.wantedSession(s);
    if (sessionTools && wantSession !== null) {
      add(WORK_SESSION_MCP_SERVER, wantSession === s.sessionRegistered, () =>
        sessionMcpServer(sessionTools, { version: RUNTIME_VERSION }),
      );
    }
    return out;
  }

  /**
   * Offers or withdraws our in-process servers on the running process with `setMcpServers` (never a relaunch), as the
   * manager and the relay say now. Failures are logged; the manager and the relay refuse calls on their own.
   */
  private wantedWorkspace(s: Session) {
    const snapshot = s.workspace?.snapshot();
    if (!snapshot || s.workspaceShadowed || projectReservesWorkspace(s.cwd)) return null;
    return snapshot;
  }

  /** Whether `ocw_connectors` may be ours in this session: no configured server, running or declared, has that name. */
  private bridgesConnectors(s: Session): boolean {
    return (
      s.connectors !== null &&
      !s.connectorsShadowed &&
      !projectReservesWorkspace(s.cwd, CONNECTOR_BRIDGE_SERVER)
    );
  }

  /**
   * 07.42 (D-02): the digest of the tool set to register now, or null for no server. A grant ends with its turn, so
   * between turns the registered set stays (every call is refused) and the next turn with the same set registers
   * nothing again.
   */
  private wantedConnectors(s: Session, launching = false): string | null {
    if (!this.bridgesConnectors(s)) return null;
    const snapshot = s.connectors?.snapshot();
    if (snapshot) return snapshot.tools.length > 0 ? snapshot.digest : null;
    return s.running || launching ? null : s.connectorsRegistered;
  }

  /** The grant a call may use now: the live one, while its tool set is the one the CLI lists. */
  private currentConnectors(s: Session): ConnectorBridgeSnapshot | null {
    const snapshot = s.connectors?.snapshot();
    return snapshot?.digest === s.connectorsRegistered && this.bridgesConnectors(s)
      ? (snapshot ?? null)
      : null;
  }

  /**
   * Notes which grant each sub-agent starts under. While an agent of another grant still runs, a new one may be its
   * child, and the hook does not say: it belongs to nobody then.
   */
  private connectorAgentHooks(s: Session): NonNullable<Options["hooks"]> {
    const started: HookCallback = async (input) => {
      if (input.hook_event_name !== "SubagentStart") return {};
      const digest = this.currentConnectors(s)?.digest ?? null;
      const alone = [...s.connectorAgents.values()].every((other) => other === digest);
      s.connectorAgents.set(input.agent_id, alone ? digest : null);
      return {};
    };
    const stopped: HookCallback = async (input) => {
      if (input.hook_event_name === "SubagentStop") s.connectorAgents.delete(input.agent_id);
      return {};
    };
    return { SubagentStart: [{ hooks: [started] }], SubagentStop: [{ hooks: [stopped] }] };
  }

  private async syncServers(s: Session): Promise<void> {
    const q = s.q;
    if (!hasOurServers(s) || !q || s.dormant || s.stopping || !q.setMcpServers) return;
    const wantBrowser = s.browser?.available === true;
    const wantSession = this.wantedSession(s);
    const wantWorkspace = this.wantedWorkspace(s)?.generation ?? null;
    const wantConnectors = this.wantedConnectors(s);
    if (
      wantBrowser === s.browserRegistered &&
      wantSession === s.sessionRegistered &&
      wantWorkspace === s.workspaceRegistered &&
      wantConnectors === s.connectorsRegistered
    )
      return;
    const newlyRegistered =
      (wantBrowser && !s.browserRegistered) || (wantSession !== null && s.sessionRegistered === null);
    try {
      const next = this.ourServers(s);
      s.workspaceRegistered = null;
      s.connectorsRegistered = null;
      // The SDK ignores a new instance under a name it already has: a changed server is taken out first, then put in.
      const kept = Object.entries(next).filter(([name, server]) => (s.servers[name] ?? server) === server);
      if (kept.length < Object.keys(next).length) await q.setMcpServers(Object.fromEntries(kept));
      s.servers = next;
      const change = await q.setMcpServers(next);
      if (registered(OCW_MCP_SERVER, next, change)) s.workspaceRegistered = wantWorkspace;
      if (registered(CONNECTOR_BRIDGE_SERVER, next, change)) s.connectorsRegistered = wantConnectors;
      s.browserRegistered = wantBrowser;
      s.sessionRegistered = wantSession;
    } catch (err) {
      this.log.warn("the in-process MCP servers could not be updated", {
        sessionId: s.id,
        error: redact(errorMessage(err)).slice(0, 200),
      });
      return;
    }
    if (newlyRegistered || wantWorkspace || wantConnectors) await this.checkShadows(s, q);
  }

  /**
   * A-4, Pitfall 8: a configured server named `ocw_browser` or `ocw_session` (a project `.mcp.json`, a plugin, ...)
   * reports a `source` other than `sdk`; it turns that feature off for this session, and its tools are denied
   * (canUseTool and the hook). The other server of ours is unaffected.
   */
  private async checkShadows(s: Session, q: QueryHandle): Promise<void> {
    if (!hasOurServers(s) || !q.mcpServerStatus) return;
    let servers: McpServerStatus[];
    try {
      servers = await q.mcpServerStatus();
    } catch (err) {
      this.log.warn("mcp server status unavailable", {
        sessionId: s.id,
        error: errorMessage(err).slice(0, 200),
      });
      return;
    }
    const shadowed = (name: string) => servers.some((st) => st.name === name && !isSdkServer(st));
    if (s.workspace && shadowed(OCW_MCP_SERVER)) {
      s.workspaceShadowed = true;
      this.onOurServersChange(s);
    }
    if (s.connectors && !s.connectorsShadowed && shadowed(CONNECTOR_BRIDGE_SERVER)) {
      s.connectorsShadowed = true;
      this.log.warn("a configured MCP server shadows ocw_connectors; the bridge is off for this session", {
        sessionId: s.id,
      });
      this.onOurServersChange(s);
    }
    if (s.browser && !s.browserShadowed && shadowed(WORK_BROWSER_MCP_SERVER)) {
      s.browserShadowed = true;
      this.log.warn("a configured MCP server shadows ocw_browser; the browser is off for this session", {
        sessionId: s.id,
      });
      s.browser.markUnavailable("shadowed");
    }
    if (s.sessionTools && !s.sessionShadowed && shadowed(WORK_SESSION_MCP_SERVER)) {
      s.sessionShadowed = true;
      this.log.warn("a configured MCP server shadows ocw_session; renaming is off for this session", {
        sessionId: s.id,
      });
      s.sessionTools.markUnavailable("shadowed");
    }
  }

  /**
   * Why a call to one of our servers' tools is not ours, or null when it is. LO-02: only a call the SDK names as served
   * by our registered `sdk` server of that name; a call with no provenance is never trusted (`isSdkServer`'s rule),
   * since the shadow check runs after `init` and cannot tell a project server of the same name from ours before it.
   */
  private ourToolDenyReason(
    s: Session,
    toolName: string,
    server: { name: string; source: string } | undefined,
    agentId: string | undefined,
  ): string | null {
    const name = ourServerOf(toolName);
    const fromUs = server?.source === "sdk" && server.name === name;
    if (name === OCW_MCP_SERVER) {
      const current = this.wantedWorkspace(s);
      return fromUs &&
        current &&
        current.generation === s.workspaceRegistered &&
        workspaceToolLabel(toolName) !== "mcp__ocw__unknown"
        ? null
        : "Workspace tools are unavailable.";
    }
    if (name === CONNECTOR_BRIDGE_SERVER) {
      const live = this.currentConnectors(s);
      const own = agentId === undefined || s.connectorAgents.get(agentId) === live?.digest;
      return fromUs && live && own ? null : CONNECTOR_STATUS_TEXT.unavailable;
    }
    if (name === WORK_BROWSER_MCP_SERVER) {
      const ours = s.browser !== null && s.browserRegistered && !s.browserShadowed && fromUs;
      return ours ? null : WORK_BROWSER_REFUSAL_TEXT.not_allowed;
    }
    const ours = s.sessionTools !== null && s.sessionRegistered !== null && !s.sessionShadowed && fromUs;
    if (ours) return null;
    // 07.13.1.1.2: each tool's own fixed sentence.
    return toolName === `mcp__${WORK_SESSION_MCP_SERVER}__settle`
      ? SESSION_SETTLE_REFUSAL_TEXT.not_available
      : SESSION_RENAME_REFUSAL_TEXT.not_available;
  }

  /** PD-23: screenshots reach the model only when the session's current model reads images. */
  private syncImageInput(s: Session): void {
    s.browser?.setImageInput(claudeImageInput(this.cachedCatalog(), s.applied.model));
  }

  private makePreToolUseHook(s: Session, current: () => boolean): HookCallback {
    return async (input) => {
      if (input.hook_event_name !== "PreToolUse") return {};
      if (!current())
        return {
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: "The runtime is no longer authorized.",
          },
        };
      if (s.folder) {
        const reason = folderToolDenyReason(
          s.folder,
          input.tool_name,
          (input.tool_input && typeof input.tool_input === "object" ? input.tool_input : {}) as Record<
            string,
            unknown
          >,
        );
        if (reason)
          return {
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "deny",
              permissionDecisionReason: reason,
            },
          };
      }
      if (s.readOnly) {
        const reason = await readOnlyDenyReason(
          s.cwd,
          input.tool_name,
          (input.tool_input && typeof input.tool_input === "object" ? input.tool_input : {}) as Record<
            string,
            unknown
          >,
        );
        if (reason)
          return {
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "deny",
              permissionDecisionReason: reason,
            },
          };
      }
      // 07.13 (A-4), 07.13.1.1 (Pitfall 8): consulted in every mode, bypass included, so a foreign `ocw_browser` or
      // `ocw_session` never runs.
      const foreign = isOurToolName(input.tool_name)
        ? this.ourToolDenyReason(s, input.tool_name, input.mcp_server, input.agent_id)
        : null;
      if (foreign) {
        return {
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: foreign,
          },
        };
      }
      const toolInput = (
        input.tool_input && typeof input.tool_input === "object" ? input.tool_input : {}
      ) as Record<string, unknown>;
      const reason = await secretDenyReason(input.tool_name, toolInput, s.cwd);
      if (!reason) return {};
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: reason,
        },
      };
    };
  }

  private makeCanUseTool(s: Session, current: () => boolean): CanUseTool {
    return async (toolName, input, options): Promise<PermissionResult> => {
      const { signal, blockedPath, title, mcpServer } = options;
      if (!current()) return { behavior: "deny", message: "The runtime is no longer authorized." };
      if (s.folder) {
        const reason = folderToolDenyReason(s.folder, toolName, input);
        if (reason) return { behavior: "deny", message: reason };
      }
      if (s.readOnly) {
        // Nobody is there to be asked: what the rule above allows runs, and everything else is refused.
        const reason =
          (await readOnlyDenyReason(s.cwd, toolName, input)) ??
          (await secretDenyReason(toolName, input, s.cwd));
        return reason ? { behavior: "deny", message: reason } : { behavior: "allow", updatedInput: input };
      }
      // 07.13 (PD-07): the browser's own manager decides every call (host approvals, admin rules), because auto and
      // bypass can skip this callback; here the in-process server's tools are only allowed, never asked twice.
      // 07.13.1.1 (Pitfall 7): the same for `ocw_session`, whose relay and the API decide every rename.
      // 07.42 (ADR-0117 §4): and for `ocw_connectors`: the API decides each call and asks for its approvals itself.
      if (isOurToolName(toolName)) {
        const foreign = this.ourToolDenyReason(s, toolName, mcpServer, options.agentID);
        if (foreign) return { behavior: "deny", message: foreign };
        if (!workspaceToolLabel(toolName)) return { behavior: "allow", updatedInput: input };
      }
      const turn = s.running;
      const denied = await secretDenyReason(toolName, input, s.cwd);
      if (denied) return { behavior: "deny", message: denied };
      if (s.stopping || signal.aborted || s.interruptRequested || turn !== s.running)
        return { behavior: "deny", message: "Tool call cancelled." };

      // Claude can still delegate MCP consent in bypass mode. Require SDK provenance and the
      // current turn's effective grant. A rule, safety prompt or blocked path still needs a person.
      const mcp = toolName.startsWith("mcp__");
      const mandatory =
        mcp && (options.matchedAskRule || options.decisionReason || options.defaultToNo || blockedPath);
      if (
        mcp &&
        mcpServer?.name &&
        mcpServer.source &&
        !mandatory &&
        turn &&
        !s.ownWait &&
        s.mapper.currentPromptId === turn.promptId &&
        (!turn.permissionMode || turn.permissionMode === "fullAccess") &&
        this.bypassAuthorized(s)
      )
        return { behavior: "allow", updatedInput: input };

      const approvalId = randomUUID();
      const workspace = workspaceToolLabel(toolName);
      const paths = workspace ? [] : extractPaths(toolName, input);
      if (!workspace && blockedPath && !paths.includes(blockedPath)) paths.push(blockedPath);
      const detail = summarizeToolInput(toolName, input);
      const summary = !workspace && title && !detail.startsWith(title) ? `${title}\n${detail}` : detail;

      const result = new Promise<{ outcome: ApprovalOutcome; comment?: string }>((resolve) => {
        let settled = false;
        const timer = setTimeout(() => settle("expired"), this.approvalTimeoutMs);
        const onAbort = () => settle("deny", "Cancelled");
        function settle(outcome: ApprovalOutcome, comment?: string) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
          s.approvals.delete(approvalId);
          resolve(comment === undefined ? { outcome } : { outcome, comment });
        }
        signal.addEventListener("abort", onAbort, { once: true });
        s.approvals.set(approvalId, { settle });
      });

      this.emit(s, { type: "approval.requested", approvalId, tool: toolName, summary, paths });
      this.emit(s, { type: "session.state", status: "waiting_approval" });

      const { outcome, comment } = await result;
      this.emit(s, { type: "approval.resolved", approvalId, decision: outcome });
      if (s.approvals.size === 0 && s.running) this.emit(s, { type: "session.state", status: "running" });

      if (!current()) return { behavior: "deny", message: "The runtime is no longer authorized." };
      if (outcome === "once") return { behavior: "allow", updatedInput: input };
      const message =
        outcome === "expired"
          ? "Approval request expired after 10 minutes without a decision."
          : comment
            ? `Denied by the workspace user: ${comment}`
            : "Denied by the workspace user.";
      // A refusal alone makes the CLI ask the model what to do next.
      return {
        behavior: "deny",
        message,
        ...(s.interruptRequested || s.stopping ? { interrupt: true } : {}),
      };
    };
  }
}

/**
 * 07.18 (PD-03): the session's next turn runs on another account than the one its process was launched on: another
 * kind (own login, pool token, proxy) or another pool token. 07.18.1 (D-09): under the proxy the server switches
 * accounts by itself, so another proxy account is not a switch (no relaunch, the label just follows).
 */
function accountSwitch(s: Session): boolean {
  const kind = s.account?.kind ?? "own";
  if (kind !== s.launchedKind) return true;
  return kind === "token" && (s.account?.ref ?? null) !== s.launchedAccountRef;
}

/**
 * Whether the next turn needs a new CLI process for its credential (read once at launch, Pitfall 8): an account switch,
 * or (07.18.1 D-04) a proxy credential launched with less than `MODEL_PROXY_RENEW_BEFORE_MS` left while the session
 * holds a newer one. A fresh credential alone never relaunches a process launched with one still good for 4 h.
 */
function accountRelaunchNeeded(s: Session): boolean {
  if (accountSwitch(s)) return true;
  if (s.account?.kind !== "proxy" || s.launchedProxyExpiresAt === null) return false;
  const held = Date.parse(s.account.expiresAt);
  return (
    held > s.launchedProxyExpiresAt && s.launchedProxyExpiresAt - Date.now() < MODEL_PROXY_RENEW_BEFORE_MS
  );
}

/**
 * The token (07.18) or proxy (07.18.1) account of a start or switch; a slot account never reaches this adapter
 * (`supportsAccounts`).
 */
function sessionAccountOf(account: RuntimeAccount | null | undefined): SessionAccount | null {
  if (!account) return null;
  if (account.kind === "token") {
    return { kind: "token", ref: account.ref, label: account.label, oauthToken: account.oauthToken };
  }
  if (account.kind === "proxy") {
    return {
      kind: "proxy",
      ref: account.ref,
      label: account.label,
      token: account.token,
      expiresAt: account.expiresAt,
      baseUrl: account.baseUrl,
    };
  }
  throw new RuntimeError("claude-code runs only on token and proxy accounts", "runtime_unavailable");
}

/**
 * 07.18.1 (D-12): a catalog probe on the pool's catalog credential: a proxied child env plus model discovery
 * (`GET <base>/v1/models` through the proxy), and the proxy's flag pins.
 */
function catalogCredentialEnv(cred: ProxyCredential): {
  env: Record<string, string | undefined>;
  flagEnv: Record<string, string>;
} {
  return {
    env: { ...proxyChildEnv(childEnv(process.env, false), cred.token), ...CLAUDE_PROXY_MODEL_DISCOVERY_VARS },
    flagEnv: proxyFlagEnv(process.env, cred.baseUrl),
  };
}

/**
 * A turn in flight: running, waiting on an approval, a call moved for a steer still working (ADR-0202), with prompts
 * queued in the adapter (07.11 D-03) or a steer not
 * yet ended (07.13.1.1.4).
 */
function isBusy(s: Session): boolean {
  return (
    s.running !== null ||
    s.queue.length > 0 ||
    s.approvals.size > 0 ||
    s.steering.length > 0 ||
    s.moved.size > 0
  );
}

/** A steer's own `prompt.completed`: zero usage (the running turn's asker pays, D-06) and the turn's end flags. */
function steerCompleted(promptId: string, end: { isError: boolean; interrupted: boolean }): SessionEvent {
  return {
    type: "prompt.completed",
    promptId,
    usage: { inputTokens: 0, outputTokens: 0 },
    ...(end.isError ? { isError: true } : {}),
    ...(end.interrupted ? { interrupted: true } : {}),
  };
}

/**
 * The frames `@anthropic-ai/claude-agent-sdk` 0.3.282's `sdk.d.ts` documents `user_message_uuid(s)` on as "the sends
 * this turn consumed": `SDKAssistantMessage`, `SDKPartialAssistantMessage` (`stream_event`) and `SDKResultMessage`.
 * Review WR-09: no other frame echoes (a system frame's uuid may name the send it answers, not a fold).
 */
const ECHO_FRAMES: ReadonlySet<unknown> = new Set(["assistant", "stream_event", "result"]);

/**
 * The sends an SDK message says its turn consumed (`user_message_uuids`, else `[user_message_uuid]`), read only on the
 * frame types the SDK documents it on (`ECHO_FRAMES`); every other frame echoes nothing.
 */
function echoedUuids(message: SDKMessage): readonly string[] {
  const m = message as { type?: unknown; user_message_uuid?: unknown; user_message_uuids?: unknown };
  if (!ECHO_FRAMES.has(m.type)) return [];
  if (Array.isArray(m.user_message_uuids)) return m.user_message_uuids.filter((u) => typeof u === "string");
  return typeof m.user_message_uuid === "string" ? [m.user_message_uuid] : [];
}

/**
 * 07.13.1.1.6 (D-05): the send the CLI replays (`--replay-user-messages`): the `uuid` of a top-level `user` frame with
 * `isReplay: true`, else null.
 */
function replayedUuid(message: SDKMessage): string | null {
  const m = message as { type?: unknown; isReplay?: unknown; parent_tool_use_id?: unknown; uuid?: unknown };
  if (m.type !== "user" || m.isReplay !== true || m.parent_tool_use_id != null) return null;
  return typeof m.uuid === "string" ? m.uuid : null;
}

/**
 * ADR-0202: the send the CLI says it started (`command_lifecycle`, state `started`): a queued message leaves the queue
 * and the model gets it, inside the running turn or as its own. Untyped in the SDK 0.3.282; an older CLI never says it.
 */
function startedUuid(message: SDKMessage): string | null {
  const m = message as { type?: unknown; state?: unknown; command_uuid?: unknown };
  if (m.type !== "command_lifecycle" || m.state !== "started") return null;
  return typeof m.command_uuid === "string" ? m.command_uuid : null;
}

/**
 * 07.13.1.1.6 (D-05), ADR-0202: a replay of another send than `promptId`, or word of the CLI's queue other than the
 * start of `promptId`: neither starts that steer's own turn.
 */
function aboutOther(message: SDKMessage, promptId: string): boolean {
  if ((message as { type?: unknown }).type === "command_lifecycle") return startedUuid(message) !== promptId;
  const replayed = replayedUuid(message);
  return replayed !== null && replayed !== promptId;
}

/** 07.13.1.1.6 (D-05): a top-level, non-replay `user` frame carrying a `tool_result` block (a step ended). */
function endsStep(message: SDKMessage): boolean {
  const m = message as {
    type?: unknown;
    isReplay?: unknown;
    parent_tool_use_id?: unknown;
    message?: unknown;
  };
  if (m.type !== "user" || m.isReplay === true || m.parent_tool_use_id != null) return false;
  const content = (m.message as { content?: unknown } | undefined)?.content;
  return (
    Array.isArray(content) && content.some((b) => (b as { type?: unknown } | null)?.type === "tool_result")
  );
}

/**
 * D-13 backstop (P-10): a settings command (`/model`, `/effort`, `/fast`, `/permissions`) or any command outside the
 * passthrough allowlist (`/config`, `/mcp`, …) never reaches the CLI raw: it could change runtime state behind the
 * platform's policy and audit. The API already routes or refuses them; this is the device-side guard.
 */
export function refuseSlashCommand(text: string): void {
  const slash = slashDisposition(text, "claude-code");
  if (!slash || slash.kind === "passthrough") return;
  throw new RuntimeError(
    slash.kind === "settings"
      ? `/${slash.name} must be changed from the session controls`
      : `/${slash.name} is not available from the workspace`,
    "slash_command_refused",
  );
}

function isInit(message: SDKMessage): boolean {
  return message.type === "system" && (message as { subtype?: unknown }).subtype === "init";
}

/** The init's credential is a project's API key or helper, not the pool token (`ApiKeySource`, sdk.d.ts:131). */
function projectCredentialWon(message: SDKMessage): boolean {
  const source = (message as { apiKeySource?: unknown }).apiKeySource;
  return source === "ANTHROPIC_API_KEY" || source === "apiKeyHelper";
}

function requirePromptMode(prompt: PromptPayload): void {
  if (prompt.permissionMode !== undefined && !PermissionMode.safeParse(prompt.permissionMode).success) {
    throw new RuntimeError("Unsupported permission mode", "permission_mode_rejected");
  }
}

/** The CLI versions that serve our workspace and connector tools in process. */
function servesOurMcp(version: string | null): boolean {
  return version !== null && compareRuntimeVersions(version, "2.1.332") >= 0;
}

function hasOurServers(s: Session): boolean {
  return Boolean(s.browser || s.sessionTools || s.workspace || s.connectors);
}

/** Whether the CLI took `name` from `servers`: it answers `setMcpServers` with the ones that failed, by name. */
function registered(name: string, servers: Record<string, McpServerConfig>, change: unknown): boolean {
  const errors = (change as { errors?: unknown } | null | undefined)?.errors;
  return name in servers && !(errors && typeof errors === "object" && name in errors);
}

/** The names of our in-process servers (07.13 `ocw_browser`, 07.13.1.1 `ocw_session`, 07.42 `ocw_connectors`). */
const OUR_SERVERS = [
  WORK_BROWSER_MCP_SERVER,
  WORK_SESSION_MCP_SERVER,
  OCW_MCP_SERVER,
  CONNECTOR_BRIDGE_SERVER,
] as const;

/** The server of ours a tool name belongs to (`mcp__<server>__<tool>`), or null for any other tool. */
function ourServerOf(name: string): (typeof OUR_SERVERS)[number] | null {
  return OUR_SERVERS.find((server) => name.startsWith(`mcp__${server}__`)) ?? null;
}

/** A tool of a server named like one of ours (ours only when its source is `sdk` and we registered it). */
function isOurToolName(name: string): boolean {
  return ourServerOf(name) !== null;
}

/** An in-process server this SDK host registered (`source: "sdk"`; a missing source is never trusted). */
function isSdkServer(status: McpServerStatus): boolean {
  const type = (status.config as { type?: unknown } | undefined)?.type;
  return status.source === "sdk" && (type === undefined || type === "sdk");
}

/**
 * PD-23: whether `model` (null = the default) reads images, from the Claude catalog. The Claude catalog reports no
 * modality, so a listed model counts as image-capable unless it says `imageInput: false` (the contracts' "absent =
 * allowed", 06.1 P-08); no catalog, or a model it does not list, is unknown: no images.
 */
export function claudeImageInput(catalog: RuntimeCatalog | null, model: string | null): boolean {
  if (!catalog) return false;
  const row = model ? catalog.models.find((m) => m.id === model) : catalog.models.find((m) => m.isDefault);
  return row !== undefined && row.imageInput !== false;
}

/**
 * Platform mode → SDK mode for `setPermissionMode` and non-bypass launches. `fullAccess` is always refused here:
 * it becomes `bypassPermissions` only through `launchOptions` / an authorized bypass process (ADR-0012), never by
 * accident.
 */
export function sdkPermissionMode(mode: PermissionMode): SdkPermissionMode {
  if (mode === "fullAccess" || !PermissionMode.safeParse(mode).success) {
    throw new RuntimeError("Unsupported permission mode", "permission_mode_rejected");
  }
  return mode;
}
