import {
  BACKGROUND_ENDED_MESSAGE,
  CONNECTOR_BRIDGE_LIMITS,
  CONNECTOR_BRIDGE_SERVER,
  compareRuntimeVersions,
  LEFTOVER_UNSURE_MESSAGE,
  OCW_MCP_SERVER,
  STOP_UNPROVEN_MESSAGE,
} from "@ocw/contracts";
import {
  assertWorkerLaunch,
  assertWorkerMode,
  assertWorkerProxy,
  type FolderAdapterGrant,
  WORKER_AUTH,
  workerEnv,
  workerFileAllowed,
} from "../local-folders/adapter-guard.js";
import { connectorShimEnv, workspaceShimEnv } from "../ocw-mcp/shim-token.js";
import type { ConnectorBridgeHandle, ConnectorShim, WorkspaceMcpHandle, WorkspaceShim } from "../runtime.js";
// Codex runtime adapter over `codex app-server` (JSON-RPC on stdio, one process per session).
//
// Security / billing invariants:
// - sandbox, approval policy and reviewer come from one table (`mode-policy.ts`, D-12): Supervised is a
//   read-only sandbox with `untrusted` approvals. `danger-full-access` + `never` only through ADR-0012's path:
//   an authorized `fullAccess` thread or turn while the device's own opt-in (`allowFullAccess()`) is on, re-checked
//   on every turn. A thread start that reports a full-access sandbox for any other mode is refused.
// - settings (model, effort, fast tier, mode) are stable per-turn overrides on the next `turn/start`
//   (D-07, D-14); every turn carries the policy of its own mode = min(session mode, the prompt's cap, P-07).
//   `experimentalApi` stays false: no `thread/settings/update`, `collaborationMode` or `permissions`.
// - slash commands never reach Codex as text (D-13): `/compact` runs the native `thread/compact/start`,
//   everything else is refused with `slash_command_refused`. A readback reporting an unrestricted sandbox or
//   the `never` policy aborts the running turn unless that turn is an authorized fullAccess turn (D-03).
// - billing (07.18 D-02, D-15, PD-10): a session runs on the device's own Codex login (ChatGPT subscription), or on
//   the account slot the platform chose: its app-server gets `CODEX_HOME` = that slot's directory, nothing else. The
//   slot's tokens stay in its `auth.json`, written and refreshed by Codex only; this adapter never reads it.
//   OPENAI_API_KEY / CODEX_API_KEY are stripped from the child environment unless `useApiKey` is set, and always for a
//   slot session (subscriptions first). OCW_* never reaches Codex.
// - the model proxy (07.18.1 D-04, D-07, ADR-0057): a session on a `proxy` account runs its app-server with the SIWC
//   provider overrides of `proxy-args.ts` (only `base_url` changed to the API's proxy) and the per-session proxy
//   credential in the child env only: no ChatGPT login, no `CODEX_HOME` slot, no websockets, never a service tier,
//   no rate-limit read and no limit or usage signal (the proxy owns them, Pitfall 4). A fresh credential is applied
//   between turns by a restart + `thread/resume` only when the launched one has less than 4 h left (D-09).
// - approval requests (commands, patches, extra permissions) are forwarded as approval.requested
//   and answered from approval.resolve; secret paths are declined without asking.
// - one update authority (07.11 D-12): every app-server the daemon launches (sessions, catalog, titles) runs with
//   `-c check_for_update_on_startup=false`; the user's own interactive Codex keeps its own behaviour.
// - runtime updates never cut a turn (07.11 D-03a): `retireIdle()` stops only the app-servers of sessions with no
//   turn in flight; such a session is `dormant` and its next turn spawns a new app-server that `thread/resume`s the
//   same thread. Codex's in-process "approve for this session" decisions do not survive that (asked again once).
// - the Work Zone browser (07.13 D-08, PD-08): a session whose browser is available runs its app-server with
//   `-c mcp_servers.ocw_browser.*` overrides that start `ocw-runtime browser-mcp` (browser/mcp-shim.ts), which relays
//   every call to the daemon's manager over the control socket; only the token FILE's path is in argv/env. Codex's
//   approvals for our own tools are off (`default_tools_approval_mode = "approve"`, A-2): the manager decides them. A
//   change of availability restarts the app-server between turns (never inside one) and resumes the same thread.
// - the session's own tools (07.13.1.1 D-07, PD-08): a session whose payloads carry `sessionTools` also gets
//   `-c mcp_servers.ocw_session.*` overrides that start `ocw-runtime session-mcp` (session-tools/mcp-shim.ts), the same
//   bridge for the `rename` tool; the session's relay decides every call. A change of the offered state restarts the
//   app-server between turns as the browser's does; a change of naming rules alone reaches it at its next start.
// - workspace skills (07.27 D-24, D-57; 07.27-SPIKES.md answer (b)): a session with skills lists them in its thread's
//   `developerInstructions` (start and every resume) and reads them through `skill_read` on its own `ocw_session` shim,
//   answered by the relay from the bundle the daemon extracted under its own data folder. No `skills/` method is ever
//   sent, so neither the account slot's `CODEX_HOME` nor the repository is touched. A changed bundle restarts the
//   app-server between turns and resumes the same thread, as an account switch does.
// Known limit: Codex's sandbox restricts writes and network, not reads; secrets read by a sandboxed
// command are still caught on the way out by redact().

import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import type { Readable, Writable } from "node:stream";
import {
  type ApprovalDecision,
  CODEX_SANDBOX_UNAVAILABLE_MESSAGE,
  DEFERRED_EFFORTS,
  effortRank,
  MODEL_PROXY_RENEW_BEFORE_MS,
  minMode,
  PERMISSION_MODE_RANK,
  PermissionMode,
  PINNED_RUNTIME_VERSIONS,
  type PromptPayload,
  type RuntimeCatalog,
  type RuntimeInfo,
  type SessionEvent,
  type SessionSettingsPatch,
  slashDisposition,
  WORK_BROWSER_MCP_SERVER,
  WORK_SESSION_MCP_SERVER,
  type WorkSessionStatus,
} from "@ocw/contracts";
import { refreshCodexAccount, type SlotRefresh } from "../accounts/codex-login.js";
import { CodexRateLimits } from "../accounts/codex-protocol.js";
import { KeyedLock } from "../accounts/slot-lock.js";
import type { SessionBrowserTools } from "../browser/manager.js";
import { adapterCheckout, type CheckoutBinding } from "../checkout.js";
import { commandTouchesSecrets, isSecretPath } from "../claude/tool-policy.js";
import type { CliNotes } from "../cli-notes.js";
import { CliRun, Halt, type StopTimes } from "../cli-run.js";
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
import { skillsListing } from "../session-tools/tools.js";
import { collectCodexCatalog } from "./catalog.js";
import { detectCodex } from "./detect.js";
import type { ApplyPatchApprovalParams } from "./generated/ApplyPatchApprovalParams.js";
import type { ExecCommandApprovalParams } from "./generated/ExecCommandApprovalParams.js";
import type { InitializeParams } from "./generated/InitializeParams.js";
import type { ReviewDecision } from "./generated/ReviewDecision.js";
import type { CommandExecutionApprovalDecision } from "./generated/v2/CommandExecutionApprovalDecision.js";
import type { CommandExecutionRequestApprovalParams } from "./generated/v2/CommandExecutionRequestApprovalParams.js";
import type { FileChangeRequestApprovalParams } from "./generated/v2/FileChangeRequestApprovalParams.js";
import type { PermissionsRequestApprovalParams } from "./generated/v2/PermissionsRequestApprovalParams.js";
import type { PermissionsRequestApprovalResponse } from "./generated/v2/PermissionsRequestApprovalResponse.js";
import type { ThreadCompactStartParams } from "./generated/v2/ThreadCompactStartParams.js";
import type { ThreadStartParams } from "./generated/v2/ThreadStartParams.js";
import type { ThreadStartResponse } from "./generated/v2/ThreadStartResponse.js";
import type { TurnStartParams } from "./generated/v2/TurnStartParams.js";
import type { TurnStartResponse } from "./generated/v2/TurnStartResponse.js";
import type { TurnSteerParams } from "./generated/v2/TurnSteerParams.js";
import type { UserInput } from "./generated/v2/UserInput.js";
import { JsonRpcError, type JsonRpcNotification, JsonRpcPeer, type JsonRpcRequest } from "./jsonrpc.js";
import { type CodexWindows, codexLimitSignal, codexUsage, mergeCodexWindows } from "./limits.js";
import {
  type CodexEffectiveSettings,
  CodexEventMapper,
  codexSettingsEvent,
  summarizeItem,
} from "./mapper.js";
import { type CodexPolicyMode, codexModePolicy, matchesCodexPolicy } from "./mode-policy.js";
import { CODEX_PROXY_PROVIDER_ID, codexProxyArgs, codexProxyEnv } from "./proxy-args.js";
import { projectNames, reserveServerArgs } from "./reserved-servers.js";
import { CodexSandboxProbe } from "./sandbox-probe.js";
import { generateCodexTitle } from "./title.js";

export const CODEX_APPROVAL_TIMEOUT_MS = 10 * 60 * 1000;
/** How long a collected `model/list` catalog is reused. */
export const CODEX_CATALOG_TTL_MS = 10 * 60 * 1000;
const STOP_GRACE_MS = 3_000;
/** How long `interrupt` waits for a Codex that does not answer. The Stop itself goes on. */
const STOP_ANSWER_MS = 1_000;

/**
 * Arguments of every `codex app-server` the daemon spawns. The CLI's own startup update check is off (07.11 D-12,
 * PD-14): the key is in the config schema of the pinned 0.160.0 and of 0.164.0, and `app-server` takes `-c` overrides.
 */
export const CODEX_APP_SERVER_ARGS: readonly string[] = [
  "app-server",
  "-c",
  "check_for_update_on_startup=false",
];

/**
 * 07.18-19 R1.7: every app-server under an account slot's `CODEX_HOME` (sessions, catalog, sign-in) keeps the slot's
 * credentials in its own `auth.json`. `file` is Codex 0.172's default (`AuthCredentialsStoreMode`), but a slot links
 * the default home's `config.toml`, which may choose `keyring` or `auto`; the `-c` override beats that file. The daemon
 * reports a slot as signed in by its `auth.json` alone.
 */
export const CODEX_SLOT_APP_SERVER_ARGS: readonly string[] = [
  ...CODEX_APP_SERVER_ARGS,
  "-c",
  'cli_auth_credentials_store="file"',
];

/** Where the browser shim runs from and which daemon it reaches (07.13 PD-08). */
export interface CodexBrowserShim {
  /** The interpreter (`process.execPath`). */
  command: string;
  /** The runtime's entry before `browser-mcp` (`[process.argv[1]]`: the bundle, or bin/ocw-runtime under tsx). */
  entry: readonly string[];
  /** The daemon's OCW home: the shim's control socket is `controlSocketPath(home)`. */
  home: string;
  /** `OCW_BROWSERS_DIR` when the daemon has one (the token file's root). */
  browsersDir?: string;
}

/** The longest one browser tool call may take on Codex's side (a 16 min `open` with its approval, PD-08). */
export const CODEX_BROWSER_TOOL_TIMEOUT_SEC = 960;

/** A TOML basic string: `-c` values are parsed as TOML, and JSON's string escapes are valid TOML ones. */
const tomlString = (s: string): string => JSON.stringify(s);

/**
 * 07.13 (D-08, PD-08, A-1): the `-c` overrides that make a session's app-server start the browser shim. The env names
 * the session and the token FILE (never the token) plus the daemon's home: Codex gives an MCP server only a short list
 * of the app-server's variables, and the app-server itself never gets an OCW_* one (`codexChildEnv`).
 * `default_tools_approval_mode = "approve"`: Codex does not ask about our tools (A-2); the manager decides each call.
 */
export function codexBrowserArgs(
  shim: CodexBrowserShim,
  session: { sessionId: string; tokenFile: string },
): string[] {
  const env: Array<[string, string]> = [
    ["OCW_BROWSER_SESSION", session.sessionId],
    ["OCW_BROWSER_TOKEN_FILE", session.tokenFile],
    ["OCW_HOME", shim.home],
  ];
  if (shim.browsersDir) env.push(["OCW_BROWSERS_DIR", shim.browsersDir]);
  const key = `mcp_servers.${WORK_BROWSER_MCP_SERVER}`;
  const overrides = [
    `${key}.command=${tomlString(shim.command)}`,
    `${key}.args=[${[...shim.entry, "browser-mcp"].map(tomlString).join(",")}]`,
    `${key}.env={${env.map(([k, v]) => `${k}=${tomlString(v)}`).join(",")}}`,
    `${key}.default_tools_approval_mode="approve"`,
    `${key}.tool_timeout_sec=${CODEX_BROWSER_TOOL_TIMEOUT_SEC}`,
  ];
  return overrides.flatMap((o) => ["-c", o]);
}

/** The longest one `ocw_session` call may take on Codex's side: the relay's 15 s budget with room for the socket. */
export const CODEX_SESSION_TOOL_TIMEOUT_SEC = 30;

/**
 * 07.13.1.1 (D-07, PD-08): the `-c` overrides that make a session's app-server start the `ocw_session` shim
 * (`ocw-runtime session-mcp`), built like `codexBrowserArgs`: the env names the session, the token FILE (never the
 * token) and the daemon's home, nothing else. `default_tools_approval_mode = "approve"`: Codex never asks about the
 * rename; the session's relay decides each call.
 */
export function codexSessionToolArgs(
  shim: CodexBrowserShim,
  session: { sessionId: string; tokenFile: string },
): string[] {
  const env: Array<[string, string]> = [
    ["OCW_SESSION_TOOLS_SESSION", session.sessionId],
    ["OCW_SESSION_TOOLS_TOKEN_FILE", session.tokenFile],
    ["OCW_HOME", shim.home],
  ];
  const key = `mcp_servers.${WORK_SESSION_MCP_SERVER}`;
  const overrides = [
    `${key}.command=${tomlString(shim.command)}`,
    `${key}.args=[${[...shim.entry, "session-mcp"].map(tomlString).join(",")}]`,
    `${key}.env={${env.map(([k, v]) => `${k}=${tomlString(v)}`).join(",")}}`,
    `${key}.default_tools_approval_mode="approve"`,
    `${key}.tool_timeout_sec=${CODEX_SESSION_TOOL_TIMEOUT_SEC}`,
  ];
  return overrides.flatMap((o) => ["-c", o]);
}

/**
 * The shims of the running daemon: this process's interpreter and entry, and the daemon's OCW home `home` (07.13.1.1
 * IN-07: the home its relays write the shim tokens under, which may differ from the process env's).
 */
export function codexShimFor(home: string): CodexBrowserShim {
  const browsersDir = process.env.OCW_BROWSERS_DIR?.trim();
  return {
    command: process.execPath,
    entry: process.argv[1] ? [process.argv[1]] : [],
    home,
    ...(browsersDir ? { browsersDir } : {}),
  };
}

/** Without a daemon's home (a runtime built on its own): the process env's OCW home. */
function defaultBrowserShim(): CodexBrowserShim {
  return codexShimFor(ocwHome(process.env));
}

/** The answers that let our own tool run: an allow-like option, else the first one; free-text questions get none. */
function approveAnswers(questions: unknown): Record<string, { answers: string[] }> {
  const answers: Record<string, { answers: string[] }> = {};
  if (!Array.isArray(questions)) return answers;
  for (const q of questions as Array<{ id?: unknown; options?: unknown } | null>) {
    if (typeof q?.id !== "string" || !Array.isArray(q.options)) continue;
    const labels = (q.options as Array<{ label?: unknown } | null>)
      .map((o) => o?.label)
      .filter((l): l is string => typeof l === "string");
    const pick = labels.find((l) => /^(allow|approve|accept|yes|run)\b/i.test(l)) ?? labels[0];
    if (pick !== undefined) answers[q.id] = { answers: [pick] };
  }
  return answers;
}

export interface AppServerProcess {
  readonly pid?: number | undefined;
  stdin: Writable;
  stdout: Readable;
  stderr?: Readable | null;
  kill(signal?: NodeJS.Signals): void;
  once(event: "exit", cb: (code: number | null) => void): unknown;
}

export type SpawnAppServer = (opts: {
  cwd: string;
  env: Record<string, string | undefined>;
  /** The app-server's arguments; absent = `CODEX_APP_SERVER_ARGS` (a slot passes `CODEX_SLOT_APP_SERVER_ARGS`). */
  args?: readonly string[];
}) => AppServerProcess;

export interface CodexRuntimeOptions extends FullAccessGateOptions {
  codexPath?: string;
  /** Injectable isolation probe for synthetic Linux peers. */
  sandbox?: CodexSandboxProbe;
  /** Set only by the isolated worker after its supervisor has verified the mounted binary. */
  folderCatalog?: { version: string; baseUrl: string; check: () => void };
  /** Let OPENAI_API_KEY / CODEX_API_KEY through (metered API billing). Default false. */
  useApiKey?: boolean;
  approvalTimeoutMs?: number;
  logger?: Logger;
  spawnAppServer?: SpawnAppServer;
  /** Tests only: a shorter own-exit grace for a slot refresh's app-server (`REFRESH_EXIT_GRACE_MS`, review MD-04). */
  slotRefreshExitGraceMs?: number;
  detect?: () => Promise<RuntimeInfo>;
  /** Observe every JSON-RPC message (fixture recording). */
  onRpcMessage?: (direction: "in" | "out", message: unknown) => void;
  /**
   * 07.18 (D-02): asked only when the device's own Codex login is signed out: a signed-in slot's `CODEX_HOME` to
   * collect the model catalog under (no turn, no token copied), or null for no catalog.
   */
  catalogHome?: () => string | null | Promise<string | null>;
  /** 07.13 (PD-08): where the browser shim runs from (default: this process's interpreter, entry and OCW home). */
  browserShim?: CodexBrowserShim;
  /** Tests only: a shorter `CONNECTOR_START_MS`. */
  connectorStartMs?: number;
  stopTimes?: StopTimes;
  /** ADR-0209: what the next daemon has to know of the CLIs that this one starts. */
  notes?: CliNotes;
}

/**
 * 07.42: how long the first turn of an app-server may wait for the `ocw_connectors` shim. Codex 0.172.0 and 0.179.0 give
 * a server about one second after `turn/start`, then ask the model without its tools, and a busy device needs more.
 */
const CONNECTOR_START_MS = 10_000;

/** How long the one `account/rateLimits/read` after a slot app-server starts may take (PD-09). */
const RATE_LIMITS_READ_TIMEOUT_MS = 15_000;

const CODEX_API_KEY_VARS: readonly string[] = ["OPENAI_API_KEY", "CODEX_API_KEY"];
const PARENT_CODEX_VARS = /^CODEX_(SANDBOX.*|THREAD_ID|SESSION_ID|MANAGED_BY_.*)$/;

export function codexChildEnv(
  env: NodeJS.ProcessEnv = process.env,
  useApiKey = false,
): Record<string, string | undefined> {
  return filterEnv(
    env,
    (k) =>
      k.startsWith("OCW_") || PARENT_CODEX_VARS.test(k) || (!useApiKey && CODEX_API_KEY_VARS.includes(k)),
  );
}

type Outcome = Exclude<ApprovalDecision, "session"> | "expired";

/** 07.18 (PD-10): a ChatGPT account slot on this device. */
type SlotAccount = Extract<RuntimeAccount, { kind: "device_slot" }>;
/** 07.18.1 (D-07): a session through the API's model proxy (the server holds the ChatGPT account). */
type ProxyAccount = Extract<RuntimeAccount, { kind: "proxy" }>;
/** The pool account kinds Codex runs; null = the device's own login. */
type CodexAccount = SlotAccount | ProxyAccount;

/**
 * Same platform account for the app-server: the same kind and (for a slot) the same ref; null = the device's own
 * login. 07.18.1 (D-09): any two proxy accounts are the same here, the server switches accounts behind the proxy by
 * itself, so another proxy account never restarts Codex (a credential renewal is `proxyRenewalNeeded`'s).
 */
function sameAccount(a: CodexAccount | null, b: CodexAccount | null): boolean {
  if ((a?.kind ?? null) !== (b?.kind ?? null)) return false;
  return a?.kind === "proxy" || (a?.ref ?? null) === (b?.ref ?? null);
}

/** The slot of a session's account (its `CODEX_HOME` and start lock), or null. */
function slotOf(account: CodexAccount | null): SlotAccount | null {
  return account?.kind === "device_slot" ? account : null;
}

/**
 * 07.18 (A-02 fallback): the session's thread could not resume under the next account. Review clients IN-02: or under
 * its renewed proxy credential (no account changed), with its own sentence.
 */
class AccountSwitchError extends RuntimeError {
  constructor(renewal = false) {
    super(renewal ? PROXY_RENEWAL_FAILED_MESSAGE : ACCOUNT_SWITCH_FAILED_MESSAGE, "runtime_unavailable");
  }
}

/**
 * A start's or a switch's account for this adapter: a slot, a ChatGPT proxy account (07.18.1), or null (the device's
 * own login). A token account, or a proxy account of another provider, never reaches Codex.
 */
function accountOf(account: RuntimeAccount | null | undefined): CodexAccount | null {
  if (!account) return null;
  if (account.kind === "device_slot") return account;
  if (account.kind === "proxy" && account.provider === "chatgpt") return account;
  throw new RuntimeError(`codex cannot run a session on a ${account.kind} account`, "runtime_unavailable");
}

/**
 * 07.18.1 (D-04, Pitfall 8): the running app-server read its proxy credential once, at launch. It is replaced (stop +
 * `thread/resume` before the next turn) only when that credential has less than `MODEL_PROXY_RENEW_BEFORE_MS` left and
 * the session holds one expiring later; a fresh credential alone never restarts a process good for 4 h more.
 */
function proxyRenewalNeeded(s: {
  account: CodexAccount | null;
  launchedProxyExpiresAt: number | null;
}): boolean {
  if (s.account?.kind !== "proxy" || s.launchedProxyExpiresAt === null) return false;
  const launched = s.launchedProxyExpiresAt;
  return Date.parse(s.account.expiresAt) > launched && launched - Date.now() < MODEL_PROXY_RENEW_BEFORE_MS;
}

/** 07.18.1 (D-06, Pitfall 4): the SIWC route has no fast tier, so a proxied session never requests a service tier. */
function fastModeFor(s: { account: CodexAccount | null; configured: { fastMode: boolean | undefined } }) {
  return s.account?.kind === "proxy" ? undefined : s.configured.fastMode;
}

/** What the platform authorized for the session (merged `configure()` patches; null = runtime default). */
interface ConfiguredSettings {
  model: string | null;
  effort: string | null;
  /** undefined = never chosen: no service tier is sent. */
  fastMode: boolean | undefined;
  permissionMode: CodexPolicyMode;
}

type TurnCompleted = Extract<SessionEvent, { type: "prompt.completed" }>;

interface Session {
  checkout?: CheckoutBinding;
  folder?: FolderAdapterGrant;
  id: string;
  cwd: string;
  configured: ConfiguredSettings;
  /** Keys changed by `configure()` that no `turn/start` has carried yet (D-14). */
  pending: SessionSettingsPatch | null;
  /** Last effective configuration (thread/start response, readback, or what the last turn/start sent). */
  applied: CodexEffectiveSettings;
  /** Last policy sent, including after a capped turn ends. Configuration alone grants no native authority. */
  policyMode: CodexPolicyMode;
  policyRejected: boolean;
  /** Mode of the running turn (P-07). */
  turnMode: CodexPolicyMode | null;
  /** The running "turn" is a native compaction (`/compact`), which Codex does not let anyone steer. */
  compacting: boolean;
  /** Dedupe key of the last `session.settings` emitted (one event per applied change). */
  lastSettingsKey: string | null;
  proc: AppServerProcess;
  peer: JsonRpcPeer;
  threadId: string;
  /**
   * No `turn/start` was accepted on this thread yet. Codex writes a thread's rollout with its first turn, so such a
   * thread cannot be resumed: a wake-up starts a fresh thread instead (never on an account switch or renewal, A-02).
   */
  turnless: boolean;
  mapper: CodexEventMapper;
  sink: EventSink;
  queue: PromptPayload[];
  running: PromptPayload | null;
  /**
   * 07.13.1.1.4 (D-04, ADR-0051): steers by prompt id. `into` = the prompt of the turn it was sent into; `confirmed` =
   * Codex accepted the `turn/steer`; `ended` = that turn's end flags when it ended before the request answered.
   */
  steering: Map<string, SteerEntry>;
  interruptRequested: boolean;
  /** The app-server and what hangs from it (ADR-0207). */
  run: CliRun | null;
  /** The Stop at work; null while nobody pressed it. */
  halt: Halt<TurnCompleted> | null;
  approvals: Map<string, (o: Outcome, comment?: string) => void>;
  status: WorkSessionStatus | null;
  stopping: boolean;
  exited: Promise<void>;
  finished: boolean;
  /** Peers of app-servers stopped by `retireIdle()`: their end is not the session's end. */
  retired: WeakSet<JsonRpcPeer>;
  /**
   * The app-server was stopped while idle (07.11 D-03a): the session lives on and the next turn spawns a new one
   * that resumes `threadId`.
   */
  dormant: boolean;
  /**
   * 07.18 (D-02): the slot the app-server runs under (its `CODEX_HOME`), or null for the device's own login. 07.18.1
   * (D-04): or the proxy account, holding the newest credential the session got (memory only).
   */
  account: CodexAccount | null;
  /**
   * 07.18 (D-08): an account asked for while a turn was in flight, applied before the next turn (undefined = none).
   */
  pendingAccount: CodexAccount | null | undefined;
  /** 07.18.1 (D-04): the expiry (ms) of the proxy credential the running app-server was launched with; else null. */
  launchedProxyExpiresAt: number | null;
  /** 07.18 (A-02): the app-server was stopped to change account; the next wake-up is the switch's resume. */
  switching: boolean;
  /** Review clients IN-02: that stop only renewed the proxy credential (no account changed). */
  renewing: boolean;
  /** 07.18 (PD-23): the last rate-limit windows Codex reported for the session's account (null = none yet). */
  windows: CodexWindows | null;
  /** 07.18 (PD-05): this turn already reported a limit (once per turn). */
  limitReported: boolean;
  /** 07.18 (PD-05, PD-09): where limits and usage of the session's account go. */
  onAccountSignal: ((signal: AccountSignal) => void) | null;
  /** 07.13 (D-08): the session's Work Zone browser (null = none). */
  browser: SessionBrowserTools | null;
  /** 07.13 (PD-08): the running app-server was started with the `ocw_browser` overrides. */
  browserOn: boolean;
  /** 07.13.1.1 (D-07): the session's own tools (null = none). */
  workspace: WorkspaceMcpHandle | null;
  workspaceShim: WorkspaceShim | null;
  /** 07.42 (D-01): the session's connector tools (`ocw_connectors`); null = none. */
  connectors: ConnectorBridgeHandle | null;
  /** The capability of the running app-server's shim; null = the name is reserved off there. */
  connectorShim: ConnectorShim | null;
  /** The tool set (grant digest) the running app-server was started for, whether or not it got a capability. */
  connectorsLaunched: string | null;
  /** Settles when Codex has said how that shim's start went; null = said, or not waited for any more. */
  connectorStart: { settled: Promise<void>; settle(): void } | null;
  /** Ends the wait of the turn that is about to start (an interrupt). */
  endConnectorWait: (() => void) | null;
  sessionTools: SessionToolsHandle | null;
  /** 07.13.1.1 (PD-08): the running app-server was started with the `ocw_session` overrides. */
  sessionToolsOn: boolean;
  /** 07.27 (D-24, D-47): the session's skills from now on (null = none); `setSkills` changes it between turns. */
  skills: SessionSkillsDelivery | null;
  /** 07.27: the skills the running app-server's thread lists (its developer instructions and `skill_read`). */
  skillsLaunched: SessionSkillsDelivery | null;
  /** `setSkills` calls waiting for their skills to be in effect (the next app-server, or none running). */
  skillsWaiters: Array<() => void>;
}

/** The server is one of our shims and this app-server runs its overrides (not a configured server of that name). */
function ourShimServer(s: Session, server: unknown): boolean {
  return (
    (s.browserOn && server === WORK_BROWSER_MCP_SERVER) ||
    (s.sessionToolsOn && server === WORK_SESSION_MCP_SERVER) ||
    (s.connectorShim !== null && server === CONNECTOR_BRIDGE_SERVER)
  );
}

/** How a turn ended, as its `prompt.completed` said (07.13.1.1.4). */
interface TurnEnd {
  isError: boolean;
  interrupted: boolean;
}

interface SteerEntry {
  into: string;
  confirmed: boolean;
  ended: TurnEnd | null;
}

/** A steer's own `prompt.completed`: zero usage (the running turn's asker pays, D-06) and the turn's end flags. */
function steerCompleted(promptId: string, end: TurnEnd): TurnCompleted {
  return {
    type: "prompt.completed",
    promptId,
    usage: { inputTokens: 0, outputTokens: 0 },
    ...(end.isError ? { isError: true } : {}),
    ...(end.interrupted ? { interrupted: true } : {}),
  };
}

/**
 * A turn in flight: running, waiting on an approval, with prompts queued in the adapter (07.11 D-03) or a steer not yet
 * settled (07.13.1.1.4).
 */
function isBusy(s: Session): boolean {
  return s.running !== null || s.queue.length > 0 || s.approvals.size > 0 || s.steering.size > 0;
}

/** codex app-server's answer to `thread/resume` for a thread whose rollout was never written (no turn yet). */
const isMissingRollout = (err: unknown) =>
  err instanceof JsonRpcError && /^no rollout found for thread id\b/i.test(err.message);

/**
 * The `thread/start` / `thread/resume` parameters of a session (one builder for both, 07.11 D-03a).
 *
 * Review clients WR-01: a proxied thread also names the proxy provider in the request. Codex 0.172 resolves the
 * provider as an admin's managed requirement > the request's `modelProvider` > the merged config, whose top layer is
 * the `-c` overrides (codex-rs `core/src/config/mod.rs`, `config/src/loader/mod.rs` @ rust-v0.172.0). A config profile
 * cannot take the session elsewhere: a legacy `profile` / `[profiles.x]` in `config.toml` fails the thread's start, a
 * profile file needs `--profile` (never passed, and not an app-server option), and a project's `.codex/config.toml`
 * may not set `model_provider`, `model_providers`, `profile` or `profiles` (`PROJECT_LOCAL_CONFIG_DENYLIST`). Probed
 * on codex-cli 0.174.0 through `config/read` and `thread/start`.
 */
function codexThreadParams(
  cwd: string,
  policy: ReturnType<typeof codexModePolicy>,
  model: string | undefined,
  fastMode: boolean | undefined,
  proxied: boolean,
  developerInstructions?: string,
): ThreadStartParams {
  return {
    cwd,
    approvalPolicy: policy.approvalPolicy,
    approvalsReviewer: policy.approvalsReviewer,
    sandbox: policy.sandbox,
    ...(model ? { model } : {}),
    ...(fastMode !== undefined ? { serviceTier: fastMode ? "priority" : "default" } : {}),
    ...(proxied ? { modelProvider: CODEX_PROXY_PROVIDER_ID } : {}),
    // 07.27 (D-57 answer (b)): the workspace skills listing; absent without skills (the params are as before 07.27).
    ...(developerInstructions !== undefined ? { developerInstructions } : {}),
  };
}

/** 07.27 (D-57 answer (b)): the session's own shim runs while its tools are offered or while it has skills. */
function wantsSessionShim(tools: SessionToolsHandle | null, skills: SessionSkillsDelivery | null): boolean {
  return tools !== null && (tools.offered || skills !== null);
}

function toInput(p: PromptPayload): UserInput[] {
  const input: UserInput[] = [];
  for (const img of p.images ?? [])
    input.push({ type: "image", url: `data:${img.mediaType};base64,${img.dataBase64}` });
  input.push({ type: "text", text: p.text, text_elements: [] });
  return input;
}

/** The oldest Codex whose app-server is known to start our stdio shims from `-c` overrides. */
const servesOurShims = (version: string | null) =>
  version !== null && compareRuntimeVersions(version, "0.172.0") >= 0;

/**
 * 07.42 (D-02): the tool set the app-server of this prompt should offer, or null for none. The grant must be the one of
 * that very prompt: a turn that waited in the queue while the next author's grant was bound gets no connector tools.
 */
function wantedConnectors(
  handle: ConnectorBridgeHandle | null,
  promptId: string | null,
  cwd: string,
): string | null {
  const snapshot = handle?.snapshot();
  if (!handle?.shim || !snapshot || snapshot.promptId !== promptId || snapshot.tools.length === 0)
    return null;
  return projectNames(cwd, CONNECTOR_BRIDGE_SERVER) ? null : snapshot.digest;
}

export class CodexRuntime implements AgentRuntime {
  readonly id = "codex" as const;

  get capabilities(): RuntimeCapabilities {
    return {
      workspaceMcp: servesOurShims,
      connectorBridge: servesOurShims,
      supportsSteer: true,
      supportsResume: true,
      // fullAccess only while this device's opt-in is on (ADR-0012).
      supportsPermissionModes: [
        "plan",
        "default",
        "acceptEdits",
        "auto",
        ...(this.allowFullAccess() ? (["fullAccess"] as const) : []),
      ],
      supportsImages: true,
      // 07.18 (D-02): ChatGPT account slots; 07.18.1 (D-07): the model proxy. A Claude token never reaches Codex.
      supportsAccounts: ["device_slot", "proxy"],
      modelProxyMinCli: MODEL_PROXY_MIN_CLI.codex,
    };
  }

  private readonly sessions = new Map<string, Session>();
  /** Sessions whose `start` is not over. */
  private readonly starting = new Map<string, Session>();
  private readonly log: Logger;
  /** Re-resolved by `refreshInstall()` (an update may install the CLI where none was found at start). */
  private codexPath: string | null;
  private readonly sandbox: CodexSandboxProbe | undefined;
  private readonly approvalTimeoutMs: number;
  private readonly allowFullAccess: () => boolean;
  private catalogCache: { at: number; value: RuntimeCatalog } | null = null;
  private catalogInFlight: Promise<RuntimeCatalog | null> | null = null;
  /** 07.18-19 R1.7: app-servers of one slot start one at a time (`accounts/slot-lock.ts`). */
  private readonly slotLocks = new KeyedLock();
  private readonly runs = new WeakMap<AppServerProcess, CliRun>();
  /** 07.18.1 (D-12): the pool's catalog credential while the pool serves Codex here (memory only), else null. */
  private catalogCredential: ProxyCredential | null = null;
  /** Review clients WR-04: the server says the pool serves Codex on this device (`account.sources`). */
  private poolServes = false;

  constructor(private readonly opts: CodexRuntimeOptions = {}) {
    this.log = opts.logger ?? silentLogger;
    this.codexPath = opts.codexPath ?? findExecutable("codex");
    this.sandbox = opts.sandbox ?? (opts.spawnAppServer ? undefined : new CodexSandboxProbe());
    this.approvalTimeoutMs = opts.approvalTimeoutMs ?? CODEX_APPROVAL_TIMEOUT_MS;
    this.allowFullAccess = opts.allowFullAccess ?? (() => false);
  }

  get executionUnavailable(): RuntimeInfo["unavailable"] {
    return this.sandbox && !this.sandbox.ready(this.codexPath) ? "sandbox_unavailable" : undefined;
  }
  private requireSandbox(folder?: FolderAdapterGrant): void {
    // The private worker already has a separately qualified, live folder grant.
    if (!folder && (this.opts.folderCatalog || this.executionUnavailable))
      throw new RuntimeError(CODEX_SANDBOX_UNAVAILABLE_MESSAGE, "runtime_unavailable");
  }

  // Inventory, catalog and shim discovery can overlap. Starting another probe would invalidate
  // the first caller's evidence and cache a false refusal in the daemon.
  private detection: Promise<RuntimeInfo> | null = null;

  detect(): Promise<RuntimeInfo> {
    if (this.detection) return this.detection;
    const pending = this.discover().finally(() => {
      if (this.detection === pending) this.detection = null;
    });
    this.detection = pending;
    return pending;
  }

  private async discover(): Promise<RuntimeInfo> {
    if (this.opts.detect) {
      const qualify = this.sandbox?.begin(this.codexPath ?? "codex");
      const info = await this.opts.detect();
      if (qualify && !(await qualify(info.installed)) && info.installed)
        return { ...info, unavailable: "sandbox_unavailable" };
      return info;
    }
    this.codexPath ??= findExecutable("codex");
    return detectCodex({
      ...(this.codexPath ? { codexPath: this.codexPath } : {}),
      ...(this.sandbox ? { sandbox: this.sandbox } : {}),
      useApiKey: this.opts.useApiKey ?? false,
    });
  }

  /**
   * D-08: the models, efforts and fast tiers of the logged-in ChatGPT account, from `model/list` on a short-lived
   * app-server (no thread, no turn). Cached for 10 minutes; null when Codex is missing, not signed in with
   * ChatGPT, or the call fails.
   */
  async catalog(): Promise<RuntimeCatalog | null> {
    if (this.opts.folderCatalog) return this.collectFolderCatalog(this.opts.folderCatalog);
    const value = await this.cachedOrCollect();
    // The modes follow the device opt-in at the moment of asking, not when the catalog was collected.
    return value && !this.executionUnavailable
      ? { ...value, permissionModes: [...this.capabilities.supportsPermissionModes] }
      : null;
  }

  /** This worker has no host login or user slot. Its private relay grants only this catalog read. */
  private async collectFolderCatalog(
    grant: NonNullable<CodexRuntimeOptions["folderCatalog"]>,
  ): Promise<RuntimeCatalog | null> {
    const credential = this.usableCatalogCredential();
    if (
      this.codexPath !== "/usr/bin/adapter" ||
      grant.version !== PINNED_RUNTIME_VERSIONS.codex.cli ||
      !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/v1$/.test(grant.baseUrl) ||
      credential?.baseUrl !== grant.baseUrl ||
      credential.token !== WORKER_AUTH
    )
      return null;
    try {
      grant.check();
      const args = codexProxyArgs(grant.baseUrl, true);
      const catalog = await collectCodexCatalog(
        ({ cwd, env }) =>
          this.opts.spawnAppServer
            ? this.opts.spawnAppServer({ cwd, env, args })
            : this.spawnReal(cwd, env, args),
        {
          cwd: "/home/worker",
          env: codexProxyEnv({ ...workerEnv(), CODEX_HOME: "/home/worker/.codex" }, WORKER_AUTH),
          runtimeVersion: grant.version,
          permissionModes: this.capabilities.supportsPermissionModes.filter(
            (mode) => mode !== "fullAccess" && mode !== "auto",
          ),
        },
      );
      grant.check();
      return this.usableCatalogCredential() === credential ? catalogWithoutFastMode(catalog) : null;
    } catch {
      return null;
    }
  }

  private cachedOrCollect(): Promise<RuntimeCatalog | null> {
    if (this.catalogCache && Date.now() - this.catalogCache.at < CODEX_CATALOG_TTL_MS)
      return Promise.resolve(this.catalogCache.value);
    this.catalogInFlight ??= this.collectCatalog().finally(() => {
      this.catalogInFlight = null;
    });
    return this.catalogInFlight;
  }

  private async collectCatalog(): Promise<RuntimeCatalog | null> {
    try {
      const info = await this.detect();
      if (!info.installed || info.unavailable || this.executionUnavailable) return null;
      // 07.18.1 (D-12): a signed-out device the pool serves collects through the proxy with the catalog credential.
      const viaProxy = info.loggedIn ? null : this.usableCatalogCredential();
      // 07.18 (D-02): else a device that only has pool accounts collects under a signed-in slot's home.
      const slotHome = info.loggedIn || viaProxy ? null : ((await this.opts.catalogHome?.()) ?? null);
      if (!info.loggedIn && !viaProxy && !slotHome) return null;
      const spawnAny: SpawnAppServer =
        this.opts.spawnAppServer ?? (({ cwd, env, args }) => this.spawnReal(cwd, env, args));
      let spawnFn: SpawnAppServer = spawnAny;
      let env: Record<string, string | undefined>;
      if (viaProxy) {
        const args = codexProxyArgs(viaProxy.baseUrl);
        spawnFn = (o) => spawnAny({ ...o, args });
        env = codexProxyEnv(process.env, viaProxy.token);
      } else if (slotHome) {
        spawnFn = (o) => spawnAny({ ...o, args: CODEX_SLOT_APP_SERVER_ARGS });
        env = { ...codexChildEnv(process.env, false), CODEX_HOME: slotHome };
      } else {
        env = codexChildEnv(process.env, this.opts.useApiKey ?? false);
      }
      // R1.7: `model/list` authenticates, so a slot's catalog takes its turn on the slot like a session start.
      const release = slotHome ? await this.slotLocks.acquire(slotHome) : () => undefined;
      try {
        this.requireSandbox();
        const collected = await collectCodexCatalog(spawnFn, {
          env,
          runtimeVersion: info.version,
          permissionModes: [...this.capabilities.supportsPermissionModes],
        });
        // 07.18.1 (D-06): the SIWC route has no fast tier; a proxied session never requests one. Review clients WR-04:
        // nor on a signed-in device the pool serves only through the proxy (no signed-in slot here could take a pool
        // session with a fast tier), so the login's fast tier would be a control that does nothing there.
        const proxiedPool =
          viaProxy !== null ||
          (this.poolServes && (slotHome ?? (await this.opts.catalogHome?.()) ?? null) === null);
        const value = proxiedPool ? catalogWithoutFastMode(collected) : collected;
        this.catalogCache = { at: Date.now(), value };
        return value;
      } finally {
        release();
      }
    } catch (err) {
      this.log.warn("codex catalog unavailable", { error: redact(errorMessage(err)) });
      return null;
    }
  }

  /**
   * A session title from the small model (D-18): an ephemeral read-only thread on its own short-lived app-server
   * (codex/title.ts), never a session's thread, at the model's lowest catalog effort.
   */
  async generateTitle(req: TitleRequest): Promise<string> {
    this.requireSandbox();
    const s = req.sessionId ? this.get(req.sessionId) : undefined;
    const catalog = await this.cachedOrCollect();
    this.requireSandbox();
    if (s && (s.stopping || s.finished || this.sessions.get(s.id) !== s))
      throw new RuntimeError("The Codex session is not active.", "unknown_session");
    const row = catalog?.models.find((m) => m.id === req.model);
    const effort =
      [...(row?.efforts ?? [])].sort((a, b) => effortRank(a.value) - effortRank(b.value))[0]?.value ?? null;
    const spawnAny: SpawnAppServer =
      this.opts.spawnAppServer ?? (({ cwd, env, args }) => this.spawnReal(cwd, env, args));
    // 07.18.1 (D-12): a proxied session's title runs through the proxy on its newest credential, never on the device
    // owner's login; every other title keeps today's env.
    const newest = s ? (s.pendingAccount !== undefined ? s.pendingAccount : s.account) : null;
    const proxy = newest?.kind === "proxy" ? newest : null;
    const proxyArgs = proxy ? codexProxyArgs(proxy.baseUrl) : null;
    const spawnFn: SpawnAppServer = proxyArgs ? (o) => spawnAny({ ...o, args: proxyArgs }) : spawnAny;
    return generateCodexTitle(spawnFn, {
      env: proxy
        ? codexProxyEnv(process.env, proxy.token)
        : codexChildEnv(process.env, this.opts.useApiKey ?? false),
      prompt: req.prompt,
      model: req.model,
      effort,
      signal: req.signal,
      ...(req.namingRules ? { namingRules: req.namingRules } : {}),
      ...(this.opts.onRpcMessage ? { onRpcMessage: this.opts.onRpcMessage } : {}),
    });
  }

  async start(options: StartSessionOptions, sink: EventSink): Promise<void> {
    assertWorkerLaunch(options, this.id);
    this.requireSandbox(options.folderIsolation);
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

    const account = accountOf(options.account);
    const browser = options.browser ?? null;
    // 07.13 (PD-08): the shim's overrides when the session's browser is available now (the token file first).
    const browserArgs = await this.browserSpawnArgs(options.sessionId, browser);
    // 07.13.1.1 (PD-08): the `ocw_session` shim's overrides when the session's tools are offered (beside the browser's).
    // 07.27 (D-57 answer (b)): or when the session has skills, so the shim serves `skill_read` from this bundle.
    const sessionTools = options.sessionTools ?? null;
    const skills = options.skills && options.skills.names.length > 0 ? options.skills : null;
    sessionTools?.useSkills?.(skills);
    const sessionArgs = await this.sessionToolSpawnArgs(options.sessionId, sessionTools, skills);
    const workspace = options.folderIsolation ? null : (options.workspaceMcp ?? null);
    const workspaceShim = await this.issueWorkspace(workspace, options.cwd);
    const connectors = options.folderIsolation ? null : (options.connectors ?? null);
    const connector = await this.issueConnectors(connectors, null, options.cwd);
    // R1.7: one app-server of a slot starts at a time; held until its first authenticated read settles.
    const slot = slotOf(account);
    const releaseSlot = slot ? await this.slotLocks.acquire(slot.codexHome) : () => undefined;
    let proc: AppServerProcess;
    const checkout = adapterCheckout(options);
    try {
      if (checkout) await checkout.waitForWriter();
      proc = this.spawnSessionServer(
        options.sessionId,
        options.cwd,
        account,
        [
          ...browserArgs,
          ...sessionArgs,
          ...this.workspaceArgs(workspaceShim, workspace !== null, options.cwd),
          ...this.connectorArgs(connector.shim, connectors !== null, options.cwd),
        ],
        options.folderIsolation,
        checkout,
      );
    } catch (err) {
      await Promise.all([workspaceShim?.close(), connector.shim?.close()]);
      releaseSlot();
      throw err;
    }

    // The session object is completed once the thread exists; handlers only run after that.
    const startMode: CodexPolicyMode = mode.data;
    const policy = codexModePolicy(startMode, options.cwd, !!options.folderIsolation);
    const session = {
      id: options.sessionId,
      checkout,
      folder: options.folderIsolation,
      cwd: options.cwd,
      configured: {
        model: options.model ?? null,
        effort: options.effort ?? null,
        // 07.18.1 (D-06): a proxied session never chose a tier (none is sent).
        fastMode: account?.kind === "proxy" ? undefined : options.fastMode,
        permissionMode: startMode,
      },
      pending: null,
      applied: {
        model: options.model ?? null,
        effort: null,
        serviceTier: null,
        approvalPolicy: policy.approvalPolicy,
        sandboxPolicy: policy.sandboxPolicy,
        approvalsReviewer: policy.approvalsReviewer,
      },
      policyMode: startMode,
      policyRejected: false,
      turnMode: null,
      compacting: false,
      lastSettingsKey: null,
      proc,
      threadId: "",
      turnless: !options.resumeRuntimeSessionId,
      mapper: new CodexEventMapper(() => session.connectorShim !== null),
      sink,
      queue: [],
      running: null,
      steering: new Map(),
      interruptRequested: false,
      run: null,
      halt: null,
      approvals: new Map(),
      status: null,
      stopping: false,
      finished: false,
      retired: new WeakSet(),
      dormant: false,
      account,
      pendingAccount: undefined,
      launchedProxyExpiresAt: account?.kind === "proxy" ? Date.parse(account.expiresAt) : null,
      switching: false,
      renewing: false,
      windows: null,
      limitReported: false,
      onAccountSignal: options.onAccountSignal ?? null,
      browser,
      browserOn: browserArgs.length > 0,
      workspace,
      workspaceShim,
      connectors,
      connectorShim: connector.shim,
      connectorsLaunched: connector.wanted,
      connectorStart: null,
      endConnectorWait: null,
      sessionTools,
      sessionToolsOn: sessionArgs.length > 0,
      skills,
      skillsLaunched: skills,
      skillsWaiters: [],
    } as Omit<Session, "peer" | "exited"> as Session;
    this.attach(session, proc);

    this.starting.set(session.id, session);
    try {
      await this.initialize(session.peer);
      const threadParams = codexThreadParams(
        options.cwd,
        policy,
        options.model,
        fastModeFor(session),
        account?.kind === "proxy",
        skills ? await skillsListing(skills) : undefined,
      );
      if (checkout) await checkout.assertCurrent();
      this.assertAuthorized(session, startMode);
      const freshThread = async () => {
        if (checkout) await checkout.assertCurrent();
        this.assertAuthorized(session, startMode);
        return session.peer.request<ThreadStartResponse>("thread/start", threadParams, 60_000);
      };
      const resp = options.resumeRuntimeSessionId
        ? await session.peer
            .request<ThreadStartResponse>(
              "thread/resume",
              { ...threadParams, threadId: options.resumeRuntimeSessionId },
              60_000,
            )
            .catch((err: unknown) => {
              // Codex writes a thread's rollout with its first turn: a session stopped before that has
              // nothing to resume. It starts a fresh thread, reported by `session.started` like a start.
              if (!isMissingRollout(err)) throw err;
              this.log.info("codex thread had no rollout to resume; starting a fresh thread", {
                sessionId: session.id,
              });
              session.turnless = true;
              return freshThread();
            })
        : await session.peer.request<ThreadStartResponse>("thread/start", threadParams, 60_000);
      this.checkThreadResponse(session, startMode, resp);
      session.threadId = resp.thread.id;
      this.sessions.set(session.id, session);
      this.emit(session, {
        type: "session.started",
        runtime: "codex",
        runtimeSessionId: resp.thread.id,
        model: resp.model,
        permissionMode: mode.data,
      });
      session.applied = {
        model: resp.model ?? session.applied.model,
        effort: resp.reasoningEffort ?? null,
        serviceTier: resp.serviceTier ?? null,
        approvalPolicy: resp.approvalPolicy ?? null,
        sandboxPolicy: resp.sandbox ?? null,
        approvalsReviewer: resp.approvalsReviewer ?? null,
      };
      this.emitSettings(session, codexSettingsEvent(session.applied));
      this.syncImageInput(session);
      this.emit(session, { type: "session.state", status: "idle" });
      this.readRateLimits(session, releaseSlot);
    } catch (err) {
      releaseSlot();
      session.stopping = true;
      await Promise.all([workspaceShim?.close(), connector.shim?.close()]);
      session.peer.close();
      proc.kill("SIGTERM");
      throw err instanceof RuntimeError
        ? err
        : new RuntimeError(`codex app-server failed to start: ${errorMessage(err)}`, "runtime_unavailable");
    } finally {
      this.starting.delete(session.id);
    }
  }

  /**
   * D-07 / D-14: merge authorized settings; nothing is sent now (the stable API has no between-turn setter).
   * The next `turn/start` carries them, and the effective values come back as `session.settings`.
   */
  async configure(sessionId: string, asked: SessionSettingsPatch): Promise<void> {
    const s = this.get(sessionId);
    this.requireSandbox(s.folder);
    if (s.folder) assertWorkerMode(s.folder, asked);
    // 07.18.1 (D-06), review clients WR-04: a proxied session has no fast tier. Fast mode is dropped from the patch, as
    // Claude Code drops it, and the rest of the change applies (never a rejection of the whole patch).
    let patch = asked;
    if (s.account?.kind === "proxy" && asked.fastMode !== undefined) {
      const { fastMode: _dropped, ...rest } = asked;
      patch = rest;
    }
    if (
      patch.permissionMode !== undefined &&
      !this.capabilities.supportsPermissionModes.includes(patch.permissionMode)
    ) {
      throw new RuntimeError(
        `permission mode ${patch.permissionMode} is not supported by Codex`,
        "settings_rejected",
      );
    }
    // Rejecting an unrelated option cannot leave a higher ceiling for the next queued author.
    if (
      patch.permissionMode !== undefined &&
      PERMISSION_MODE_RANK[patch.permissionMode] < PERMISSION_MODE_RANK[s.configured.permissionMode]
    ) {
      s.configured.permissionMode = patch.permissionMode;
      s.pending = { ...(s.pending ?? {}), permissionMode: patch.permissionMode };
    }
    if (patch.contextWindow !== undefined && patch.contextWindow !== null) {
      throw new RuntimeError(
        "the Codex context window is not selectable (display only)",
        "settings_rejected",
      );
    }
    if (patch.effort && DEFERRED_EFFORTS.includes(patch.effort)) {
      throw new RuntimeError(`effort ${patch.effort} is not offered (D-09)`, "settings_rejected");
    }
    const next: ConfiguredSettings = { ...s.configured };
    // Validated against the account's catalog when it was collected (Pitfall 7: Codex effort is an open
    // string). `null` = the runtime default, resolved from the catalog so a sticky override really reverts.
    const models = this.catalogCache?.value.models ?? null;
    if (patch.model !== undefined) next.model = patch.model ?? models?.find((m) => m.isDefault)?.id ?? null;
    const model = models?.find((m) => m.id === next.model) ?? models?.find((m) => m.isDefault) ?? null;
    if (models && next.model && !models.some((m) => m.id === next.model)) {
      throw new RuntimeError(`model ${next.model} is not offered on this device`, "settings_rejected");
    }
    if (patch.effort !== undefined) next.effort = patch.effort ?? model?.defaultEffort ?? null;
    if (model && next.effort && !model.efforts.some((e) => e.value === next.effort)) {
      if (patch.effort !== undefined) {
        throw new RuntimeError(`effort ${next.effort} is not offered for ${model.id}`, "settings_rejected");
      }
      next.effort = model.defaultEffort; // model switch: drop to the new model's default
    }
    if (patch.fastMode !== undefined) next.fastMode = patch.fastMode;
    if (model && next.fastMode === true && !model.fastMode.supported) {
      if (patch.fastMode === true) {
        throw new RuntimeError(`fast mode is not offered for ${model.id}`, "settings_rejected");
      }
      next.fastMode = false;
    }
    if (patch.permissionMode !== undefined) next.permissionMode = patch.permissionMode;
    s.configured = next;
    s.pending = { ...(s.pending ?? {}), ...patch };
  }

  async prompt(sessionId: string, prompt: PromptPayload): Promise<void> {
    const s = this.get(sessionId);
    this.requireSandbox(s.folder);
    if (s.folder) assertWorkerMode(s.folder, prompt);
    this.validatePromptMode(prompt);
    this.slashCommand(prompt); // D-13 backstop: throws before anything is queued or sent
    if (s.stopping) throw new RuntimeError("session is stopping", "invalid_state");
    if (s.running) {
      s.queue.push(prompt);
      return;
    }
    await this.dispatch(s, prompt);
  }

  async steer(sessionId: string, prompt: PromptPayload): Promise<void> {
    const s = this.get(sessionId);
    this.requireSandbox(s.folder);
    if (s.folder) assertWorkerMode(s.folder, prompt);
    this.validatePromptMode(prompt);
    if (s.checkout) await s.checkout.assertCurrent();
    const turnId = s.mapper.currentTurnId;
    // ADR-0207: a turn that is being stopped takes nothing more; what is sent now runs after it.
    if (!s.running || !turnId || s.compacting || s.interruptRequested || this.slashCommand(prompt))
      return this.prompt(sessionId, prompt);
    // P-07: input capped below the running turn's mode must not run inside it; it gets its own turn.
    const cap = minMode(s.configured.permissionMode, prompt.permissionMode ?? s.configured.permissionMode);
    if (s.turnMode && PERMISSION_MODE_RANK[cap] < PERMISSION_MODE_RANK[s.turnMode]) {
      return this.prompt(sessionId, prompt);
    }
    this.assertAuthorized(s, s.turnMode ?? s.policyMode);
    // 07.13.1.1.4 (D-04, ADR-0051): recorded before the request, because a `turn/completed` read in the same chunk as
    // the answer is handled before this code resumes; `into` is captured now for the same reason.
    const entry: SteerEntry = { into: s.running.promptId, confirmed: false, ended: null };
    s.steering.set(prompt.promptId, entry);
    try {
      // Review WR-05: no local timeout. A timeout is not a refusal (the app-server may have taken it), so it would be
      // re-sent as a turn and run twice; the answer, the steered `userMessage` item or the session's end settles it.
      await s.peer.request(
        "turn/steer",
        {
          threadId: s.threadId,
          input: toInput(prompt),
          expectedTurnId: turnId,
          clientUserMessageId: prompt.promptId,
        } satisfies TurnSteerParams,
        0,
      );
    } catch (err) {
      // The session ended meanwhile (`finish` already settled this steer), or the item confirmed it first.
      if (s.steering.get(prompt.promptId) !== entry || entry.confirmed) return;
      // Only the app-server's own refusal (a JSON-RPC error) means it was not taken; anything else is not known to be.
      if (!(err instanceof JsonRpcError)) {
        this.log.warn("codex steer request failed; it is not sent again", {
          sessionId,
          promptId: prompt.promptId,
          error: redact(errorMessage(err)),
        });
        return;
      }
      s.steering.delete(prompt.promptId);
      // D-04: any refusal (no active turn, another turn, a review or compact turn) → the prompt runs as the next turn.
      this.log.info("codex steer not taken; it runs as the next turn", {
        sessionId,
        promptId: prompt.promptId,
        error: redact(errorMessage(err)),
      });
      return this.prompt(sessionId, prompt);
    }
    if (s.steering.get(prompt.promptId) !== entry) return;
    this.confirmSteer(s, prompt.promptId, entry);
  }

  /**
   * 07.13.1.1.4 (D-03, D-04): Codex took the steer into its turn: `prompt.steered` once, and its completion now when
   * that turn already ended. Review WR-05: reached from the request's answer or from the steered `userMessage` item
   * (`clientId` = the prompt), whichever comes first.
   */
  private confirmSteer(s: Session, promptId: string, entry: SteerEntry): void {
    if (entry.confirmed) return;
    entry.confirmed = true;
    this.emit(s, { type: "prompt.steered", promptId, intoPromptId: entry.into });
    if (entry.ended) {
      s.steering.delete(promptId);
      this.emit(s, steerCompleted(promptId, entry.ended));
    }
  }

  /** Review WR-05: a `userMessage` item naming an unconfirmed steer (`clientId`) is Codex taking it into the turn. */
  private noteSteerItem(s: Session, n: JsonRpcNotification): void {
    if (s.steering.size === 0 || (n.method !== "item/started" && n.method !== "item/completed")) return;
    const item = (n.params as { item?: { type?: unknown; clientId?: unknown } } | undefined)?.item;
    if (item?.type !== "userMessage" || typeof item.clientId !== "string") return;
    const entry = s.steering.get(item.clientId);
    if (entry) this.confirmSteer(s, item.clientId, entry);
  }

  /**
   * 07.18 (D-08, PD-03): run the session's next turns on `account` (a slot, or null = the device's own login). The
   * same account (by the platform's ref) changes nothing. Otherwise the app-server is stopped as `retireIdle()` does
   * (its end is not the session's end) and the session goes dormant under the new account, so the next turn wakes it
   * there and `thread/resume`s the same thread (one spawn). Asked while a turn is in flight, the switch waits for it:
   * it is applied right before the next turn. A resume that fails there fails that turn (A-02).
   * 07.18.1 (D-04, D-09, D-11): a proxy account is kept as the newest credential (memory only); another proxy account
   * (the server switched behind the proxy) never restarts Codex, and the process is replaced before a turn only when
   * its own credential runs low (`proxyRenewalNeeded`). Proxy ↔ own login ↔ slot are switches like any other.
   */
  async useAccount(sessionId: string, account: RuntimeAccount | null): Promise<void> {
    const s = this.get(sessionId);
    this.requireSandbox(s.folder);
    if (s.folder) assertWorkerProxy(s.folder, account);
    if (s.stopping) throw new RuntimeError("session is stopping", "invalid_state");
    const next = accountOf(account);
    const target = s.pendingAccount !== undefined ? s.pendingAccount : s.account;
    if (sameAccount(target, next)) {
      // 07.18.1 (D-04, D-09): the newest proxy credential is kept (memory only) for the next spawn or renewal.
      if (next?.kind === "proxy") {
        if (s.pendingAccount !== undefined) s.pendingAccount = next;
        else s.account = next;
      }
      return;
    }
    if (isBusy(s)) {
      s.pendingAccount = next;
      return;
    }
    s.pendingAccount = undefined;
    await this.switchAccount(s, next);
  }

  /**
   * 07.27 (D-47, D-57 answer (b)): the session's skills from now on (null = none). The listing is part of the thread's
   * developer instructions, so a change takes a new app-server and `thread/resume` of the same thread, between turns
   * only: while idle the app-server is stopped at once (the next turn wakes it with the new listing and `skill_read`
   * bundle), during a turn it is stopped once the turn ended, or before the next queued turn (`prepareTurn`). Never
   * interrupts. Resolves once no app-server runs with other skills.
   */
  async setSkills(sessionId: string, skills: SessionSkillsDelivery | null): Promise<void> {
    const s = this.get(sessionId);
    if (s.stopping) throw new RuntimeError("session is stopping", "invalid_state");
    s.skills = skills && skills.names.length > 0 ? skills : null;
    const inEffect = new Promise<void>((resolve) => s.skillsWaiters.push(resolve));
    if (!isBusy(s)) await this.retireForSkills(s);
    return inEffect;
  }

  /** An idle app-server whose thread lists other skills than the session's is stopped; waiters resolve once none is. */
  private async retireForSkills(s: Session): Promise<void> {
    if (!s.dormant && !s.stopping && !s.finished && !isBusy(s) && !sameSkills(s.skills, s.skillsLaunched)) {
      s.dormant = true; // first, as in retireIdle(): a prompt arriving meanwhile wakes a new process
      await this.closeProcess(s, s.proc, s.peer, s.exited);
      this.log.info("codex app-server stopped for a skills change", { sessionId: s.id });
    }
    this.settleSkills(s);
  }

  private settleSkills(s: Session): void {
    if (!s.stopping && !s.finished && !s.dormant && !sameSkills(s.skills, s.skillsLaunched)) return;
    for (const resolve of s.skillsWaiters.splice(0)) resolve();
  }

  /**
   * ADR-0207: the turn ends once nothing it started runs. This answers as soon as Codex took the question, or after a
   * moment when it does not: the turn's end says the rest. Asked again meanwhile, it closes the whole app-server.
   */
  async interrupt(sessionId: string): Promise<void> {
    const s = this.get(sessionId);
    if (!s.running) return;
    if (s.halt) {
      s.halt.force();
      return;
    }
    s.interruptRequested = true;
    s.endConnectorWait?.();
    this.settleAll(s, "deny", "Interrupted");
    const halt = new Halt<TurnCompleted>();
    s.halt = halt;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, STOP_ANSWER_MS);
      const ask = () =>
        void this.askToStop(s).finally(() => {
          clearTimeout(timer);
          resolve();
        });
      void halt
        .drive(ask, () => this.closeStopped(s, halt), this.opts.stopTimes)
        .catch((err: unknown) =>
          this.log.error("stop failed", { sessionId: s.id, error: errorMessage(err) }),
        );
    });
  }

  /** Codex can only be asked once the turn has an id. */
  private async askToStop(s: Session): Promise<void> {
    const turnId = s.mapper.currentTurnId;
    if (!turnId) return;
    try {
      await s.peer.request("turn/interrupt", { threadId: s.threadId, turnId }, STOP_GRACE_MS);
    } catch (err) {
      this.log.warn("codex interrupt failed", { sessionId: s.id, error: errorMessage(err) });
    }
  }

  /**
   * Codex did not end the turn, or what the turn left cannot be told apart: all of it is closed, and the turn ends only
   * once nothing of it runs. The next message wakes the session with its thread.
   */
  private async closeStopped(s: Session, halt: Halt<TurnCompleted>): Promise<void> {
    const prompt = s.running;
    let older = false;
    // A process that was on its way when Stop was pressed is closed as well.
    for (let run = s.run; run; run = s.run === run ? null : s.run) {
      older ||= run.older;
      const { peer } = s;
      s.retired.add(peer);
      await Promise.all([s.workspaceShim?.close(), s.connectorShim?.close()]);
      await run.close({
        held: halt.held,
        stuck: () => {
          this.log.warn("something of a stopped turn may still run", { sessionId: s.id });
          this.emit(s, { type: "session.error", message: STOP_UNPROVEN_MESSAGE });
        },
      });
      peer.close();
    }
    if (s.stopping || s.finished || s.running !== prompt || !prompt) return;
    s.dormant = true;
    this.settleSkills(s);
    s.mapper.currentPromptId = null;
    s.mapper.currentTurnId = null;
    if (older) this.emit(s, { type: "session.error", message: BACKGROUND_ENDED_MESSAGE });
    this.completeTurn(
      s,
      halt.completed ?? steerCompleted(prompt.promptId, { isError: true, interrupted: true }),
    );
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
    const session = this.sessions.get(sessionId);
    const settle = session?.approvals.get(approvalId);
    if (!session || session.stopping || session.finished || !settle) return false;
    // The server owns reusable consent. Never seed the app-server's local approval cache.
    settle(decision === "session" ? "once" : decision, comment);
    return true;
  }

  /** Sessions with a turn running, waiting on an approval or prompts queued (07.11 D-03). Sends nothing. */
  activeTurns(): number {
    let n = 0;
    for (const s of this.sessions.values()) if (isBusy(s)) n++;
    return n;
  }

  /**
   * Stops the app-server of every session with no turn in flight (07.11 D-03a) the way `stop()` does (stdin end,
   * SIGTERM, SIGKILL after the grace) but without finishing the session: no state, no error. Each resumes its thread
   * on a new app-server at its next turn. Never interrupts.
   */
  async retireIdle(): Promise<number> {
    const idle = [...this.sessions.values()].filter(
      (s) => !s.dormant && !s.stopping && !s.finished && !isBusy(s),
    );
    // Dormant first, in the same step as the idle check: a prompt arriving meanwhile wakes a new process.
    for (const s of idle) s.dormant = true;
    await Promise.all(
      idle.map(async (s) => {
        await this.closeProcess(s, s.proc, s.peer, s.exited);
        this.log.info("codex app-server retired while idle", { sessionId: s.id });
      }),
    );
    return idle.length;
  }

  /**
   * 07.13.1.1.1 (D-07): the keep-alive's proactive refresh of an idle slot (`accounts/codex-keepalive.ts`). `busy` while a
   * session's app-server of that slot runs (not dormant, not finished): that live process refreshes the slot itself.
   * Otherwise it takes the slot's turn on `slotLocks` like a session start or wake-up (so a dormant session waking now
   * waits, and so does this behind a start), checks again, and runs `refreshCodexAccount` on a short-lived app-server
   * of its own (stderr drained unread). Never throws.
   */
  async refreshSlot(home: string): Promise<SlotRefresh | "busy"> {
    if (this.slotInUse(home)) return "busy";
    const release = await this.slotLocks.acquire(home);
    try {
      if (this.slotInUse(home)) return "busy";
      const spawnAny: SpawnAppServer =
        this.opts.spawnAppServer ?? (({ cwd, env, args }) => this.spawnReal(cwd, env, args));
      return await refreshCodexAccount({
        home,
        ...(this.opts.slotRefreshExitGraceMs !== undefined
          ? { exitGraceMs: this.opts.slotRefreshExitGraceMs }
          : {}),
        spawn: (o) => {
          const proc = spawnAny(o);
          proc.stderr?.resume();
          return proc;
        },
      });
    } finally {
      release();
    }
  }

  /**
   * Review MD-05: runs `fn` holding the slot's turn on `slotLocks`, like a session start or `refreshSlot`, so a device
   * sign-in on an existing slot (Reconnect) never runs Codex beside the keep-alive's refresh of the same `CODEX_HOME`.
   */
  async withSlotLock<T>(home: string, fn: () => Promise<T>): Promise<T> {
    const release = await this.slotLocks.acquire(home);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  /**
   * 07.18.1 (D-12, discretion item): the daemon hands over the pool's catalog credential while the pool serves Codex on
   * this device (null withdraws it). A change between having one and not drops the cached catalog, so the next
   * collection describes the right account. Memory only.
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

  /** A session of this slot has a running app-server (07.11 D-03a: a dormant one has none). */
  private slotInUse(home: string): boolean {
    for (const s of this.sessions.values()) {
      if (slotOf(s.account)?.codexHome === home && !s.dormant && !s.finished) return true;
    }
    return false;
  }

  /** After an update: find the CLI again (unless configured) and collect a fresh catalog next time. */
  refreshInstall(): void {
    this.sandbox?.invalidate();
    this.detection = null;
    this.codexPath = this.opts.codexPath ?? findExecutable("codex");
    this.catalogCache = null;
  }

  async stop(sessionId: string): Promise<void> {
    // `start` waits for this process: without it, it ends there.
    void this.starting.get(sessionId)?.run?.close({ force: true });
    const s = this.sessions.get(sessionId);
    if (!s) return;
    s.stopping = true;
    await Promise.all([s.workspaceShim?.close(), s.connectorShim?.close()]);
    s.queue.length = 0;
    this.settleSkills(s);
    this.settleAll(s, "deny", "Session stopped");
    // A frozen app-server answers nothing, so nothing here waits for it longer than the grace.
    const grace = new Promise<false>((r) => setTimeout(() => r(false), STOP_GRACE_MS).unref());
    const { halt } = s;
    if (halt?.closing) await Promise.race([s.exited, grace]);
    else if (halt) halt.end();
    else if (s.running) {
      s.interruptRequested = true;
      s.endConnectorWait?.();
      await Promise.race([this.askToStop(s), grace]);
    }
    if (s.dormant) {
      // No process to kill: the retired one is already gone.
      this.finish(s, null);
      this.sessions.delete(sessionId);
      return;
    }
    s.proc.stdin.end();
    s.proc.kill("SIGTERM");
    if (!(await Promise.race([s.exited.then(() => true), grace]))) {
      // Sending a signal is insufficient evidence for a retirement receipt. What it had started may outlive it.
      const stuck = Promise.withResolvers<void>();
      await Promise.race([s.run?.close({ force: true, stuck: stuck.resolve }), stuck.promise]);
      await s.exited;
    }
    await s.run?.ended();
    s.peer.close();
    this.finish(s, null);
    this.sessions.delete(sessionId);
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.starting.keys(), ...this.sessions.keys()].map((id) => this.stop(id)));
  }

  // -------------------------------------------------------------------------------------------

  private spawnReal(
    cwd: string,
    env: Record<string, string | undefined>,
    args: readonly string[] = CODEX_APP_SERVER_ARGS,
    checkout?: CheckoutBinding,
  ): ChildProcess & AppServerProcess {
    if (!this.codexPath) throw new RuntimeError("codex CLI not found on PATH", "runtime_unavailable");
    // 07.11 review ME-07: right after an update relinked it, the binary may be gone for a moment.
    if (!existsSync(this.codexPath)) {
      throw new RuntimeError("codex CLI not found where it was installed", "runtime_unavailable");
    }
    const child = checkout
      ? checkout.spawn({ command: this.codexPath, args, cwd, env })
      : spawn(this.codexPath, [...args], {
          cwd,
          env,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        });
    // A spawn that fails (ENOENT, EACCES) emits `error` asynchronously; unheard, it would crash the whole daemon. It
    // ends the process's output instead, so the JSON-RPC peer closes and the start or wake fails as unavailable.
    child.on("error", (err) => {
      // The code only: the error text names the binary's absolute path.
      const code = (err as NodeJS.ErrnoException).code ?? "error";
      this.log.warn("codex app-server could not be started", { code });
      child.stdout?.destroy(new Error(`codex app-server could not be started (${code})`));
    });
    return child as ChildProcess & AppServerProcess;
  }

  /**
   * A session's app-server (start and wake-up): the same filtered env and arguments every time. A slot session runs
   * with `CODEX_HOME` = the slot's directory and never with an API key (07.18 D-02, D-15); without one the env is
   * exactly as before 07.18. A proxied session (07.18.1 D-07) runs with the proxy provider's arguments and its
   * credential in the env only, never an API key and no slot. `mcpArgs` are our shims' overrides (07.13
   * `ocw_browser`, 07.13.1.1 `ocw_session`), appended to any argument list; none = the arguments are exactly as before.
   */
  private spawnSessionServer(
    sessionId: string,
    cwd: string,
    account: CodexAccount | null,
    mcpArgs: readonly string[],
    folder?: FolderAdapterGrant,
    checkout?: CheckoutBinding,
  ): AppServerProcess {
    folder?.check();
    this.requireSandbox(folder);
    let env: Record<string, string | undefined>;
    let base: readonly string[] | null;
    if (account?.kind === "proxy") {
      env = codexProxyEnv(
        folder ? { ...workerEnv(), CODEX_HOME: "/home/worker/.codex" } : process.env,
        account.token,
      );
      if (folder) env.CODEX_HOME = "/home/worker/.codex";
      base = codexProxyArgs(account.baseUrl, !!folder);
    } else if (account) {
      env = { ...codexChildEnv(process.env, false), CODEX_HOME: account.codexHome };
      base = CODEX_SLOT_APP_SERVER_ARGS;
    } else {
      env = codexChildEnv(process.env, this.opts.useApiKey ?? false);
      base = mcpArgs.length > 0 ? CODEX_APP_SERVER_ARGS : null;
    }
    const args = base ? [...base, ...mcpArgs] : undefined;
    const run = new CliRun(
      cwd,
      checkout?.physical.git === true,
      this.opts.stopTimes,
      undefined,
      this.opts.notes && { of: this.opts.notes, sessionId },
    );
    env = { ...env, ...run.env };
    const proc = this.opts.spawnAppServer
      ? this.opts.spawnAppServer({ cwd, env, ...(args ? { args } : {}) })
      : this.spawnReal(cwd, env, args, checkout);
    this.runs.set(proc, run);
    run.own(proc);
    proc.stderr?.setEncoding("utf8");
    // Codex may write a bridge's tools, arguments or answers there.
    const bridged = (a: string) => /^mcp_servers\.(?:ocw|ocw_connectors)[.=]/.test(a);
    if (!mcpArgs.some(bridged))
      proc.stderr?.on("data", (d: string) => this.log.debug(`[codex ${sessionId}] ${redact(d.trimEnd())}`));
    return proc;
  }

  /** Connects the session to `proc`; a retired peer's traffic and end are ignored (07.11 D-03a). */
  private attach(s: Session, proc: AppServerProcess): void {
    s.proc = proc;
    s.run = this.runs.get(proc) ?? null;
    s.exited = new Promise<void>((resolve) => proc.once("exit", () => resolve()));
    const start = Promise.withResolvers<void>();
    s.connectorStart = s.connectorShim ? { settled: start.promise, settle: start.resolve } : null;
    const peer: JsonRpcPeer = new JsonRpcPeer(proc.stdout, proc.stdin, {
      onNotification: (n) => {
        if (!s.retired.has(peer)) this.onNotification(s, n);
      },
      onRequest: (r) =>
        s.retired.has(peer)
          ? Promise.reject(new JsonRpcError("session app-server retired", -32000))
          : this.onServerRequest(s, r),
      onClose: (err) => {
        void this.cliEnded(s, peer, err ? errorMessage(err) : "Codex app-server exited unexpectedly");
      },
      ...(this.opts.onRpcMessage && !s.workspace && !s.connectors ? { onLine: this.opts.onRpcMessage } : {}),
    });
    s.peer = peer;
  }

  /** The session ends with its CLI, once nothing runs of what the cut turn had started (ADR-0209). */
  private async cliEnded(s: Session, peer: JsonRpcPeer, why: string): Promise<void> {
    if (s.retired.has(peer)) return;
    const left = await s.run?.ended();
    if (s.retired.has(peer) || s.finished) return;
    if (left === "unknown" && !s.stopping)
      this.emit(s, { type: "session.error", message: LEFTOVER_UNSURE_MESSAGE });
    if (s.run?.lostBackground && !s.stopping)
      this.emit(s, { type: "session.error", message: BACKGROUND_ENDED_MESSAGE });
    this.finish(s, s.stopping ? null : why);
  }

  private async initialize(peer: JsonRpcPeer): Promise<void> {
    const init: InitializeParams = {
      clientInfo: { name: "ocw_local_runtime", title: "Open Collaborative AI Workspace", version: "0.0.0" },
      capabilities: { experimentalApi: false, requestAttestation: false },
    };
    await peer.request("initialize", init, 30_000);
    peer.notify("initialized");
  }

  /** Stops one app-server as `stop()` does, marking its peer retired first so its end is expected. */
  private async closeProcess(
    s: Session,
    proc: AppServerProcess,
    peer: JsonRpcPeer,
    exited: Promise<void>,
  ): Promise<void> {
    s.retired.add(peer);
    if (s.peer === peer) await Promise.all([s.workspaceShim?.close(), s.connectorShim?.close()]);
    proc.stdin.end();
    proc.kill("SIGTERM");
    const gone = await Promise.race([
      exited.then(() => true),
      new Promise<boolean>((r) => setTimeout(() => r(false), STOP_GRACE_MS).unref()),
    ]);
    if (!gone) {
      proc.kill("SIGKILL");
      await exited;
    }
    peer.close();
  }

  /**
   * Wakes a dormant session (07.11 D-03a): a new app-server with the same env and arguments, `initialize`, then
   * `thread/resume` of the same thread with the next author's capped policy, including the explicit reviewer.
   * On failure the new process is stopped and the session
   * stays dormant (the next turn tries again).
   */
  private async wake(s: Session, mode: CodexPolicyMode): Promise<void> {
    if (s.stopping) throw new RuntimeError("session is stopping", "invalid_state");
    // 07.13 (PD-08): the overrides follow the browser's availability (and 07.13.1.1 the session tools') at this wake-up.
    // 07.27 (D-57 answer (b)): the relay answers `skill_read` from the bundle this app-server's thread lists.
    const skills = s.skills;
    s.sessionTools?.useSkills?.(skills);
    const browserArgs = await this.browserSpawnArgs(s.id, s.browser);
    const sessionArgs = await this.sessionToolSpawnArgs(s.id, s.sessionTools, skills);
    const workspaceShim = await this.issueWorkspace(s.workspace, s.cwd);
    const connector = await this.issueConnectors(s.connectors, s.running?.promptId ?? null, s.cwd);
    const slot = slotOf(s.account);
    const releaseSlot = slot ? await this.slotLocks.acquire(slot.codexHome) : () => undefined;
    let proc: AppServerProcess;
    try {
      if (s.checkout) await s.checkout.waitForWriter();
      if (s.stopping) throw new RuntimeError("session is stopping", "invalid_state");
      if (s.halt?.closing) throw new RuntimeError("the turn was stopped", "invalid_state");
      proc = this.spawnSessionServer(
        s.id,
        s.cwd,
        s.account,
        [
          ...browserArgs,
          ...sessionArgs,
          ...this.workspaceArgs(workspaceShim, s.workspace !== null, s.cwd),
          ...this.connectorArgs(connector.shim, s.connectors !== null, s.cwd),
        ],
        s.folder,
        s.checkout,
      );
      s.workspaceShim = workspaceShim;
      s.connectorShim = connector.shim;
      s.connectorsLaunched = connector.wanted;
    } catch (err) {
      await Promise.all([workspaceShim?.close(), connector.shim?.close()]);
      releaseSlot();
      throw err;
    }
    // 07.18.1 (D-04): the credential this process reads once, for the renewal rule.
    s.launchedProxyExpiresAt = s.account?.kind === "proxy" ? Date.parse(s.account.expiresAt) : null;
    this.attach(s, proc);
    s.dormant = false;
    s.browserOn = browserArgs.length > 0;
    s.sessionToolsOn = sessionArgs.length > 0;
    s.skillsLaunched = skills;
    const { peer, exited } = s;
    const c = s.configured;
    s.policyMode = mode;
    s.policyRejected = false;
    const params = codexThreadParams(
      s.cwd,
      codexModePolicy(mode, s.cwd, !!s.folder),
      c.model ?? undefined,
      fastModeFor(s),
      s.account?.kind === "proxy",
      skills ? await skillsListing(skills) : undefined,
    );
    try {
      await this.initialize(peer);
      if (s.checkout) await s.checkout.assertCurrent();
      this.assertAuthorized(s, mode);
      // A thread that never ran a turn has no rollout to resume (a restart before the first turn, e.g. for workspace
      // tools): it starts afresh with the same settings. An account switch or renewal keeps A-02 (never a new thread).
      let fresh = s.turnless && !s.switching;
      const start = () => peer.request<ThreadStartResponse>("thread/start", params, 60_000);
      const resp = fresh
        ? await start()
        : await peer
            .request<ThreadStartResponse>("thread/resume", { ...params, threadId: s.threadId }, 60_000)
            .catch((err: unknown) => {
              // ADR-0207: its first turn was stopped before Codex wrote it.
              if (s.switching || !isMissingRollout(err)) throw err;
              fresh = true;
              return start();
            });
      this.checkThreadResponse(s, mode, resp);
      if (fresh) {
        s.threadId = resp.thread.id;
        // Reported like a start, so the server resumes this thread after a daemon restart.
        this.emit(s, { type: "session.started", runtime: "codex", runtimeSessionId: resp.thread.id });
      }
      // The base for the next synthesized readback; the turn/start right after reports the effective values.
      s.applied = {
        model: resp.model ?? s.applied.model,
        effort: resp.reasoningEffort ?? null,
        serviceTier: resp.serviceTier ?? null,
        approvalPolicy: resp.approvalPolicy ?? null,
        sandboxPolicy: resp.sandbox ?? null,
        approvalsReviewer: resp.approvalsReviewer ?? null,
      };
      s.switching = false;
      s.renewing = false;
      this.log.info("codex app-server woke a retired session", { sessionId: s.id });
      this.readRateLimits(s, releaseSlot);
    } catch (err) {
      releaseSlot();
      s.dormant = true;
      await this.closeProcess(s, proc, peer, exited);
      // A-02: the thread did not resume under the new account. Never a fresh thread instead.
      if (s.switching) throw new AccountSwitchError(s.renewing);
      throw err instanceof RuntimeError
        ? err
        : new RuntimeError(`codex app-server failed to resume: ${errorMessage(err)}`, "runtime_unavailable");
    }
  }

  /** Stops the current app-server (unless already dormant) and records the new account; the next turn wakes it. */
  private async switchAccount(s: Session, next: CodexAccount | null): Promise<void> {
    if (sameAccount(s.account, next)) {
      if (next?.kind === "proxy") s.account = next; // the newest credential (D-04)
      return;
    }
    s.account = next;
    s.switching = true;
    s.renewing = false;
    s.windows = null; // the readings were the previous account's
    if (s.dormant) return;
    s.dormant = true; // first, as in retireIdle(): a prompt arriving meanwhile wakes a new process
    await this.closeProcess(s, s.proc, s.peer, s.exited);
    this.log.info("codex app-server stopped to change account", { sessionId: s.id });
  }

  /** An account asked for during the last turn is applied before this one (07.18 D-08). */
  private async applyPendingAccount(s: Session): Promise<void> {
    if (s.pendingAccount === undefined) return;
    const next = s.pendingAccount;
    s.pendingAccount = undefined;
    await this.switchAccount(s, next);
  }

  /**
   * Everything a turn needs before `turn/start` (between turns only): the account asked for during the last turn
   * (07.18 D-08), the browser tools when their availability changed since the app-server started (07.13 PD-08: the
   * app-server is stopped as an account switch stops it, and the wake-up resumes the same thread with or without the
   * overrides), the same for the session's own tools when their offered state changed (07.13.1.1 PD-08; a change of
   * the description alone waits for the next start), the same for another author's connector tools (07.42 D-02; the
   * same tool set under a new grant changes nothing), the wake-up of a dormant session (07.11 D-03a), and the model's
   * image input (PD-23).
   */
  private async prepareTurn(s: Session, mode: CodexPolicyMode): Promise<void> {
    await this.applyPendingAccount(s);
    // 07.18.1 (D-04): a proxy credential running low is replaced by the newest one, like an account switch (A-02).
    if (!s.dormant && proxyRenewalNeeded(s)) {
      s.switching = true;
      s.renewing = true;
      s.dormant = true; // first, as in retireIdle(): a prompt arriving meanwhile wakes a new process
      await this.closeProcess(s, s.proc, s.peer, s.exited);
      this.log.info("codex app-server restarted for a proxy credential renewal", { sessionId: s.id });
    }
    const browserChanged = (s.browser?.available ?? false) !== s.browserOn;
    const sessionToolsChanged = wantsSessionShim(s.sessionTools, s.skills) !== s.sessionToolsOn;
    // 07.27 (D-47): skills changed during the last turn: the thread resumes listing the new ones.
    const skillsChanged = !sameSkills(s.skills, s.skillsLaunched);
    const wanted = s.workspace?.snapshot()?.generation ?? null;
    const workspaceChanged =
      (s.workspaceShim?.generation ?? null) !== wanted ||
      (!!s.workspaceShim && !!projectNames(s.cwd, OCW_MCP_SERVER));
    // 07.42: also when its capability was withdrawn. What an earlier prompt left running ends with that process, so it
    // never meets this prompt's grant.
    const connectorsChanged =
      wantedConnectors(s.connectors, s.running?.promptId ?? null, s.cwd) !== s.connectorsLaunched ||
      s.connectorShim?.usable() === false;
    // Native compaction has no policy fields. Reopen it at the cap before sending the request.
    const restorePolicy = s.policyRejected || (s.compacting && s.policyMode !== mode);
    if (
      !s.dormant &&
      (restorePolicy ||
        browserChanged ||
        sessionToolsChanged ||
        skillsChanged ||
        workspaceChanged ||
        connectorsChanged)
    ) {
      s.dormant = true; // first, as in retireIdle(): a prompt arriving meanwhile wakes a new process
      await this.closeProcess(s, s.proc, s.peer, s.exited);
      this.log.info(
        restorePolicy
          ? "codex app-server restarted to restore permissions"
          : workspaceChanged
            ? "codex app-server restarted for workspace tools"
            : browserChanged
              ? "codex app-server restarted for the browser tools"
              : sessionToolsChanged
                ? "codex app-server restarted for the session tools"
                : connectorsChanged
                  ? "codex app-server restarted for connector tools"
                  : "codex app-server restarted for a skills change",
        { sessionId: s.id },
      );
    }
    try {
      if (s.dormant) await this.wake(s, mode);
      this.assertAuthorized(s, mode);
    } finally {
      this.settleSkills(s);
    }
    this.syncImageInput(s);
  }

  /** 07.42: the connector shim of a new process is up, or Codex gave up on it, before the model is asked. */
  private async connectorsStarted(s: Session): Promise<void> {
    const start = s.connectorStart;
    if (!start) return;
    let timer: NodeJS.Timeout | undefined;
    const late = await Promise.race([
      Promise.race([start.settled, s.exited]).then(() => false),
      new Promise<boolean>((resolve) => {
        s.endConnectorWait = () => resolve(false);
        timer = setTimeout(() => resolve(true), this.opts.connectorStartMs ?? CONNECTOR_START_MS);
      }),
    ]);
    clearTimeout(timer);
    s.endConnectorWait = null;
    if (!late) return;
    s.connectorStart = null;
    this.log.warn("codex connector tools are still starting; the turn goes on without them", {
      sessionId: s.id,
    });
  }

  private noteConnectorStart(s: Session, n: JsonRpcNotification): void {
    if (!s.connectorStart || n.method !== "mcpServer/startupStatus/updated") return;
    const { name, status } = (n.params ?? {}) as { name?: unknown; status?: unknown };
    if (name !== CONNECTOR_BRIDGE_SERVER || status === "starting") return;
    s.connectorStart.settle();
    s.connectorStart = null;
  }

  /**
   * 07.13 (PD-08): the shim's `-c` overrides when the session's browser is available, else none. A token file that
   * cannot be created makes the browser unavailable for the session (the runtime cannot offer it), so the next turn
   * does not try again.
   */
  private async browserSpawnArgs(sessionId: string, browser: SessionBrowserTools | null): Promise<string[]> {
    if (!browser?.available) return [];
    try {
      const tokenFile = await browser.shimTokenFile();
      return codexBrowserArgs(this.opts.browserShim ?? defaultBrowserShim(), { sessionId, tokenFile });
    } catch (err) {
      // The code only: a file system error names the run dir's absolute path.
      const code = (err as NodeJS.ErrnoException).code ?? "error";
      this.log.warn("codex browser tools unavailable", { sessionId, code });
      browser.markUnavailable("runtime");
      return [];
    }
  }

  /**
   * 07.13.1.1 (PD-08): the `ocw_session` shim's `-c` overrides when the session's tools are offered, else none. A token
   * file that cannot be created marks the tools unavailable for the session (`runtime`), which starts without them.
   */
  private async issueWorkspace(handle: WorkspaceMcpHandle | null, cwd: string) {
    if (!handle?.shim || !handle.snapshot() || projectNames(cwd, OCW_MCP_SERVER)) return null;
    const info = await this.detect().catch(() => null);
    if (!info?.installed || !this.capabilities.workspaceMcp?.(info.version)) return null;
    return handle.shim().catch(() => null);
  }
  private workspaceArgs(lease: WorkspaceShim | null, reserve: boolean, cwd: string) {
    if (!lease) return reserve ? reserveServerArgs(cwd, OCW_MCP_SERVER) : [];
    const shim = this.opts.browserShim ?? defaultBrowserShim();
    const key = `mcp_servers.${OCW_MCP_SERVER}`;
    const env = Object.entries(workspaceShimEnv(shim.home, lease));
    // The native permission mode and elicitation policy still apply. No approval override.
    return [
      `${key}.enabled=true`,
      `${key}.command=${tomlString(shim.command)}`,
      `${key}.args=[${[...shim.entry, "workspace-mcp"].map(tomlString).join(",")}]`,
      `${key}.env={${env.map(([k, v]) => `${k}=${tomlString(v)}`).join(",")}}`,
      `${key}.tool_timeout_sec=30`,
    ].flatMap((value) => ["-c", value]);
  }
  /** 07.42 (D-01): the capability for the app-server about to start, for the grant of that prompt (null = the start). */
  private async issueConnectors(
    handle: ConnectorBridgeHandle | null,
    promptId: string | null,
    cwd: string,
  ): Promise<{ shim: ConnectorShim | null; wanted: string | null }> {
    const info = handle ? await this.detect().catch(() => null) : null;
    // Nothing between the choice of the grant and `shim()`, which reads the same one.
    const wanted = wantedConnectors(handle, promptId, cwd);
    if (!wanted || !info?.installed || !servesOurShims(info.version)) return { shim: null, wanted };
    return { shim: (await handle?.shim?.().catch(() => null)) ?? null, wanted };
  }
  /**
   * 07.42 (ADR-0117 §1, §4): the `ocw_connectors` shim's overrides, or the name reserved off. `approve`: Codex does not
   * ask about these tools, because the API decides each call and asks for its approvals itself.
   */
  private connectorArgs(shim: ConnectorShim | null, reserve: boolean, cwd: string): string[] {
    if (!shim) return reserve ? reserveServerArgs(cwd, CONNECTOR_BRIDGE_SERVER) : [];
    const { command, entry, home } = this.opts.browserShim ?? defaultBrowserShim();
    const key = `mcp_servers.${CONNECTOR_BRIDGE_SERVER}`;
    const env = Object.entries(connectorShimEnv(home, shim));
    return [
      `${key}.enabled=true`,
      `${key}.command=${tomlString(command)}`,
      `${key}.args=[${[...entry, "connectors-mcp"].map(tomlString).join(",")}]`,
      `${key}.env={${env.map(([k, v]) => `${k}=${tomlString(v)}`).join(",")}}`,
      `${key}.default_tools_approval_mode="approve"`,
      `${key}.tool_timeout_sec=${CONNECTOR_BRIDGE_LIMITS.deviceTimeoutMs / 1000}`,
    ].flatMap((value) => ["-c", value]);
  }
  private async sessionToolSpawnArgs(
    sessionId: string,
    tools: SessionToolsHandle | null,
    skills: SessionSkillsDelivery | null,
  ): Promise<string[]> {
    if (!tools || !wantsSessionShim(tools, skills)) return [];
    try {
      const tokenFile = await tools.shimTokenFile();
      return codexSessionToolArgs(this.opts.browserShim ?? defaultBrowserShim(), { sessionId, tokenFile });
    } catch (err) {
      // The code only: a file system error names the run dir's absolute path.
      const code = (err as NodeJS.ErrnoException).code ?? "error";
      this.log.warn("codex session tools unavailable", { sessionId, code });
      tools.markUnavailable("runtime");
      return [];
    }
  }

  /**
   * 07.13 (PD-23, A-3): screenshots only for a model that reads images, by the collected catalog's `imageInput` for the
   * session's current model; a model the catalog does not list (or no catalog) reads none. Codex forwards MCP images,
   * so this is never forced off for Codex as such.
   */
  private syncImageInput(s: Session): void {
    if (!s.browser) return;
    const model = s.configured.model ?? s.applied.model;
    const row = this.catalogCache?.value.models.find((m) => m.id === model);
    s.browser.setImageInput(row?.imageInput === true);
  }

  private get(sessionId: string): Session {
    const s = this.sessions.get(sessionId);
    if (!s) throw new RuntimeError(`unknown session ${sessionId}`, "unknown_session");
    return s;
  }

  /** One `session.settings` per applied change: the same effective values are never reported twice. */
  private emitSettings(s: Session, event: Extract<SessionEvent, { type: "session.settings" }>): void {
    const { type: _t, contextWindow: _c, ...rest } = event;
    if (Object.keys(rest).length === 0) {
      this.emit(s, event); // context window only (the mapper dedupes it)
      return;
    }
    const key = JSON.stringify(rest);
    if (key === s.lastSettingsKey) return;
    s.lastSettingsKey = key;
    this.emit(s, event);
  }

  private validatePromptMode(prompt: PromptPayload): void {
    if (prompt.permissionMode !== undefined && !PermissionMode.safeParse(prompt.permissionMode).success)
      throw new RuntimeError("Invalid permission mode", "permission_mode_rejected");
  }

  private allowsMode(s: Session, mode: CodexPolicyMode): boolean {
    return (
      !s.policyRejected &&
      (!!s.folder || !this.executionUnavailable) &&
      !s.finished &&
      !s.stopping &&
      minMode(mode, s.configured.permissionMode) === mode &&
      (mode !== "fullAccess" || this.allowFullAccess())
    );
  }

  private assertAuthorized(s: Session, mode: CodexPolicyMode): void {
    if (!this.allowsMode(s, mode))
      throw new RuntimeError("Codex permission mode no longer authorized", "permission_mode_rejected");
  }

  private checkThreadResponse(s: Session, mode: CodexPolicyMode, response: ThreadStartResponse): void {
    this.assertAuthorized(s, mode);
    if (
      !matchesCodexPolicy(
        {
          approvalPolicy: response.approvalPolicy,
          approvalsReviewer: response.approvalsReviewer,
          sandboxPolicy: response.sandbox,
        },
        mode,
        s.cwd,
        !!s.folder,
      )
    )
      throw new RuntimeError("Codex returned an unexpected permission policy", "permission_mode_rejected");
  }

  /** `turn/start` overrides for this prompt: the configured settings and the policy of the turn's mode. */
  private turnOverrides(
    s: Session,
    prompt: PromptPayload,
  ): { mode: CodexPolicyMode; params: Partial<TurnStartParams> } {
    const c = s.configured;
    // P-07: the turn runs at most at the prompt's cap. A fullAccess turn needs the device gate open right now.
    const mode = minMode(c.permissionMode, prompt.permissionMode ?? c.permissionMode);
    if (mode === "fullAccess" && !this.allowFullAccess()) {
      throw new RuntimeError("Full access is not enabled on this device", "permission_mode_rejected");
    }
    const policy = codexModePolicy(mode, s.cwd, !!s.folder);
    return {
      mode,
      params: {
        approvalPolicy: policy.approvalPolicy,
        approvalsReviewer: policy.approvalsReviewer,
        sandboxPolicy: policy.sandboxPolicy,
        ...(c.model ? { model: c.model } : {}),
        ...(c.effort ? { effort: c.effort } : {}),
        ...(fastModeFor(s) !== undefined ? { serviceTier: c.fastMode ? "priority" : "default" } : {}),
      },
    };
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

  /**
   * D-13 / P-10: `/compact` is the only command Codex runs (native `thread/compact/start`); settings commands
   * and anything else are refused here, so they can never reach Codex as text.
   */
  private slashCommand(prompt: PromptPayload): "compact" | null {
    const d = slashDisposition(prompt.text, "codex");
    if (!d) return null;
    if (d.kind === "passthrough" && d.name === "compact") return "compact";
    throw new RuntimeError(
      d.kind === "settings"
        ? `/${d.name} changes session settings; use the session controls`
        : `/${d.name} is not available on Codex`,
      "slash_command_refused",
    );
  }

  /** `/compact`: Codex compacts the thread as its own (non-steerable) turn; it completes via turn/completed. */
  private async compact(s: Session, prompt: PromptPayload): Promise<void> {
    s.running = prompt;
    s.interruptRequested = false;
    s.limitReported = false;
    s.compacting = true;
    s.mapper.currentPromptId = prompt.promptId;
    this.emit(s, { type: "prompt.started", promptId: prompt.promptId });
    this.emit(s, { type: "session.state", status: "running" });
    try {
      const { mode } = this.turnOverrides(s, prompt);
      await this.prepareTurn(s, mode);
      if (s.checkout) await s.checkout.assertCurrent();
      if (await this.stoppedBeforeSending(s, prompt)) return;
      this.assertAuthorized(s, mode);
      s.turnMode = mode;
      await s.peer.request("thread/compact/start", {
        threadId: s.threadId,
      } satisfies ThreadCompactStartParams);
    } catch (err) {
      if (s.running?.promptId !== prompt.promptId || s.halt?.closing) return;
      this.emit(s, {
        type: "session.error",
        message: err instanceof AccountSwitchError ? err.message : `compaction failed: ${errorMessage(err)}`,
      });
      this.emit(s, {
        type: "prompt.completed",
        promptId: prompt.promptId,
        usage: { inputTokens: 0, outputTokens: 0 },
        isError: true,
        ...(s.interruptRequested ? { interrupted: true } : {}),
      });
      s.mapper.currentPromptId = null;
      this.onTurnComplete(s);
    }
  }

  /** The last look before Codex gets the turn (ADR-0207): stopped until now, it is never sent. */
  private async stoppedBeforeSending(s: Session, prompt: PromptPayload): Promise<boolean> {
    await s.run?.begin();
    if (s.running?.promptId !== prompt.promptId || s.halt?.closing) return true; // it ended meanwhile
    if (!s.interruptRequested) return false;
    this.emit(s, {
      type: "prompt.completed",
      promptId: prompt.promptId,
      usage: { inputTokens: 0, outputTokens: 0 },
      interrupted: true,
    });
    s.mapper.currentPromptId = null;
    this.onTurnComplete(s);
    return true;
  }

  private async dispatch(s: Session, prompt: PromptPayload): Promise<void> {
    if (this.slashCommand(prompt) === "compact") return this.compact(s, prompt);
    s.running = prompt;
    s.interruptRequested = false;
    s.limitReported = false;
    s.mapper.currentPromptId = prompt.promptId;
    this.emit(s, { type: "prompt.started", promptId: prompt.promptId });
    this.emit(s, { type: "session.state", status: "running" });
    try {
      const { mode, params } = this.turnOverrides(s, prompt);
      // 07.18 D-08: an account asked for during the last turn moves the session before this one; 07.13 PD-08: so does
      // a change of the browser's availability; 07.11 D-03a: a retired session resumes its thread on a new app-server.
      await this.prepareTurn(s, mode);
      if (s.connectorStart) {
        await this.connectorsStarted(s);
      }
      if (s.checkout) await s.checkout.assertCurrent();
      if (await this.stoppedBeforeSending(s, prompt)) return;
      this.assertAuthorized(s, mode);
      s.policyMode = mode;
      s.turnMode = mode;
      s.pending = null;
      s.folder?.check();
      const resp = await s.peer.request<TurnStartResponse>("turn/start", {
        threadId: s.threadId,
        input: toInput(prompt),
        ...params,
      } satisfies TurnStartParams);
      s.turnless = false;
      if (s.running?.promptId !== prompt.promptId) return;
      if (s.halt?.closing || s.halt?.confirmed) return;
      if (!s.mapper.currentTurnId && resp?.turn?.id) s.mapper.currentTurnId = resp.turn.id;
      // Pressed while Codex was taking the message.
      if (s.halt) void this.askToStop(s);
      // Settings can arrive before the turn id. Interrupt once an id is available, without synthesizing success.
      if (s.policyRejected) {
        await this.interrupt(s.id);
        return;
      }
      // A5: when Codex did not report the overrides (thread/settings/updated), synthesize the readback from what
      // was sent. A later readback with the same values is deduplicated; a different one wins.
      s.applied = {
        ...s.applied,
        ...(params.model ? { model: params.model } : {}),
        ...(params.effort ? { effort: params.effort } : {}),
        ...(params.serviceTier ? { serviceTier: params.serviceTier } : {}),
        approvalPolicy: params.approvalPolicy ?? s.applied.approvalPolicy,
        approvalsReviewer: params.approvalsReviewer ?? s.applied.approvalsReviewer,
        sandboxPolicy: params.sandboxPolicy ?? s.applied.sandboxPolicy,
      };
      this.emitSettings(s, codexSettingsEvent(s.applied));
    } catch (err) {
      if (s.running?.promptId !== prompt.promptId || s.halt?.closing) return;
      this.emit(s, {
        type: "session.error",
        message: err instanceof AccountSwitchError ? err.message : `turn/start failed: ${errorMessage(err)}`,
      });
      this.emit(s, {
        type: "prompt.completed",
        promptId: prompt.promptId,
        usage: { inputTokens: 0, outputTokens: 0 },
        isError: true,
        ...(s.interruptRequested ? { interrupted: true } : {}),
      });
      s.mapper.currentPromptId = null;
      this.onTurnComplete(s);
    }
  }

  private onNotification(s: Session, n: JsonRpcNotification): void {
    // 07.18 (PD-05): limits and usage first, so a limit reaches the server before this turn's prompt.completed.
    this.noteAccount(s, n);
    this.noteConnectorStart(s, n);
    // 07.13.1.1.4 review WR-05: a steer the item shows Codex took is confirmed before this turn can end.
    this.noteSteerItem(s, n);
    for (const ev of s.mapper.map(n)) {
      if (ev.type === "session.error" && s.interruptRequested) continue;
      if (ev.type === "session.settings") {
        const rejected = this.onSettingsReadback(s, n);
        this.emitSettings(s, ev);
        if (rejected) this.abortUnexpectedPolicy(s);
        continue;
      }
      if (ev.type === "prompt.completed") {
        const { halt } = s;
        if (halt?.closing) return;
        if (!halt || s.stopping) {
          this.completeTurn(s, ev);
          continue;
        }
        halt.confirmed = true;
        void halt.unlessForced(s.run?.endTurn() ?? Promise.resolve(true)).then((gone) => {
          if (s.halt !== halt || s.finished) return;
          if (gone) return this.completeTurn(s, ev);
          halt.completed = ev;
          halt.force();
        });
        continue;
      }
      this.emit(s, ev);
    }
  }

  private completeTurn(s: Session, ev: TurnCompleted): void {
    this.emit(s, ev);
    // 07.13.1.1.4 (D-03, D-04): steers Codex took into this turn end with it; one whose request has not answered
    // yet keeps the turn's end and settles when it answers (joined → completed then; refused → the next turn).
    const end: TurnEnd = { isError: ev.isError === true, interrupted: ev.interrupted === true };
    for (const [promptId, entry] of s.steering) {
      if (entry.into !== ev.promptId) continue;
      if (!entry.confirmed) {
        entry.ended = end;
        continue;
      }
      s.steering.delete(promptId);
      this.emit(s, steerCompleted(promptId, end));
    }
    this.onTurnComplete(s);
  }

  /**
   * 07.18 (D-07, D-09, PD-09, PD-23): a rate-limit update becomes a usage reading (merged with the windows it leaves
   * out); a turn that ends on the account's limit or an unauthorized account is reported once per turn. The signal
   * carries reasons, times and percentages only.
   */
  private noteAccount(s: Session, n: JsonRpcNotification): void {
    if (n.method === "account/rateLimits/updated") {
      this.noteRateLimits(s, n.params);
      return;
    }
    const limit = codexLimitSignal(n, s.windows);
    if (!limit || s.limitReported) return;
    s.limitReported = true;
    this.signal(s, { kind: "limited", promptId: s.running?.promptId ?? null, ...limit });
  }

  /** A rate-limit snapshot (an update or the read's answer) → remembered windows and one usage reading. */
  private noteRateLimits(s: Session, raw: unknown): void {
    const parsed = CodexRateLimits.safeParse(raw);
    if (!parsed.success) return;
    s.windows = mergeCodexWindows(s.windows, parsed.data.rateLimits);
    const usage = codexUsage(s.windows);
    if (usage) this.signal(s, { kind: "usage", usage });
  }

  /**
   * PD-09: one `account/rateLimits/read` after a slot app-server starts (start and every wake-up), never polled.
   * A session on the device's own login has no pool account to report on. A failure only costs this reading.
   * R1.7: it is the slot app-server's first authenticated call, so `done` (the slot's start lock) runs once it settles.
   */
  private readRateLimits(s: Session, done: () => void = () => undefined): void {
    // 07.18.1 (Pitfall 4): a proxied session has no account on this device to read (the proxy owns limits and usage).
    if (s.account?.kind !== "device_slot") {
      done();
      return;
    }
    const peer = s.peer;
    peer
      .request("account/rateLimits/read", undefined, RATE_LIMITS_READ_TIMEOUT_MS)
      .then((answer) => {
        if (!s.retired.has(peer) && !s.finished) this.noteRateLimits(s, answer);
      })
      .catch((err: unknown) =>
        this.log.debug("codex rate limits unavailable", {
          sessionId: s.id,
          error: redact(errorMessage(err)),
        }),
      )
      .finally(done);
  }

  private signal(s: Session, signal: AccountSignal): void {
    // 07.18.1 (Pitfall 4): the proxy owns a proxied session's limits and usage; the device reports none.
    if (!s.onAccountSignal || s.account?.kind === "proxy") return;
    try {
      s.onAccountSignal(signal);
    } catch (err) {
      this.log.error("account signal sink failed", { sessionId: s.id, error: errorMessage(err) });
    }
  }

  /** A failed readback cannot become the base of a later turn, even when a new configuration is pending. */
  private abortUnexpectedPolicy(s: Session): void {
    s.policyRejected = true;
    this.emit(s, {
      type: "session.error",
      message:
        s.applied.approvalPolicy === "never" || s.applied.sandboxPolicy?.type === "dangerFullAccess"
          ? "Codex reported an unrestricted sandbox/approval policy; turn aborted"
          : "Codex reported an unexpected permission policy. Session permissions must be restored.",
    });
    if (s.running) void this.interrupt(s.id);
  }

  /** Check the complete report against the policy actually sent, never a proposed configuration. */
  private onSettingsReadback(s: Session, n: JsonRpcNotification): boolean {
    if (n.method !== "thread/settings/updated") return false;
    const t = (n.params as { threadSettings?: Partial<Record<keyof CodexEffectiveSettings, unknown>> })
      .threadSettings;
    if (!t) return false;
    s.applied = {
      model: (t.model as string | null | undefined) ?? s.applied.model,
      effort: (t.effort as string | null | undefined) ?? null,
      serviceTier: (t.serviceTier as string | null | undefined) ?? null,
      approvalPolicy:
        (t.approvalPolicy as CodexEffectiveSettings["approvalPolicy"]) ?? s.applied.approvalPolicy,
      sandboxPolicy: (t.sandboxPolicy as CodexEffectiveSettings["sandboxPolicy"]) ?? s.applied.sandboxPolicy,
      approvalsReviewer:
        (t.approvalsReviewer as CodexEffectiveSettings["approvalsReviewer"]) ?? s.applied.approvalsReviewer,
    };
    return (
      !this.allowsMode(s, s.policyMode) ||
      !matchesCodexPolicy(
        {
          approvalPolicy: t.approvalPolicy as CodexEffectiveSettings["approvalPolicy"],
          approvalsReviewer: t.approvalsReviewer as CodexEffectiveSettings["approvalsReviewer"],
          sandboxPolicy: t.sandboxPolicy as CodexEffectiveSettings["sandboxPolicy"],
        },
        s.policyMode,
        s.cwd,
        !!s.folder,
      )
    );
  }

  private onTurnComplete(s: Session): void {
    s.running = null;
    s.run?.over();
    s.turnMode = null;
    s.compacting = false;
    s.interruptRequested = false;
    s.halt?.end();
    s.halt = null;
    const next = s.queue.shift();
    if (next && !s.stopping) void this.dispatch(s, next);
    else {
      this.emit(s, { type: "session.state", status: "idle" });
      // 07.27 (D-47): skills changed during the turn with no prompt behind it: the app-server is stopped now.
      if (s.skillsWaiters.length > 0 && !s.stopping) {
        void this.retireForSkills(s).catch((err: unknown) =>
          this.log.warn("codex skills change not applied", { sessionId: s.id, error: errorMessage(err) }),
        );
      }
    }
  }

  private finish(s: Session, error: string | null): void {
    if (s.finished) return;
    s.finished = true;
    void s.workspaceShim?.close();
    void s.connectorShim?.close();
    this.settleSkills(s);
    this.settleAll(s, "deny", "Session ended");
    if (!this.sessions.has(s.id)) return; // never got past start(); start() reports the error
    if (s.running) {
      this.emit(s, {
        type: "prompt.completed",
        promptId: s.running.promptId,
        usage: { inputTokens: 0, outputTokens: 0 },
        isError: true,
        ...(s.interruptRequested ? { interrupted: true } : {}),
      });
      s.running = null;
    }
    s.halt?.end();
    s.halt = null;
    // 07.13.1.1.4, review WR-01: a steer Codex took ends with the session (failed, like its turn). One it never confirmed
    // ends with no event: the session's end puts it back in the API's queue, like any prompt sent but never started.
    for (const [promptId, entry] of s.steering) {
      if (!entry.confirmed) continue;
      this.emit(s, steerCompleted(promptId, { isError: true, interrupted: s.interruptRequested }));
    }
    s.steering.clear();
    if (error) {
      this.emit(s, { type: "session.error", message: error });
      this.emit(s, { type: "session.state", status: "failed" });
    } else {
      this.emit(s, { type: "session.state", status: "completed" });
    }
    if (!s.stopping) this.sessions.delete(s.id);
  }

  private settleAll(s: Session, outcome: Outcome, comment: string): void {
    for (const settle of [...s.approvals.values()]) settle(outcome, comment);
  }

  /** Emit approval.requested and wait for approval.resolve (or timeout / interrupt). */
  private ask(
    s: Session,
    tool: string,
    summary: string,
    paths: string[],
  ): Promise<{ outcome: Outcome; comment?: string }> {
    if (s.stopping) return Promise.resolve({ outcome: "deny" });
    const approvalId = randomUUID();
    const result = new Promise<{ outcome: Outcome; comment?: string }>((resolve) => {
      const timer = setTimeout(() => settle("expired"), this.approvalTimeoutMs);
      const settle = (outcome: Outcome, comment?: string) => {
        if (!s.approvals.delete(approvalId)) return;
        clearTimeout(timer);
        resolve(comment === undefined ? { outcome } : { outcome, comment });
      };
      s.approvals.set(approvalId, settle);
    });
    this.emit(s, { type: "approval.requested", approvalId, tool, summary, paths });
    this.emit(s, { type: "session.state", status: "waiting_approval" });
    return result.then((r) => {
      this.emit(s, { type: "approval.resolved", approvalId, decision: r.outcome });
      if (s.approvals.size === 0 && s.running) this.emit(s, { type: "session.state", status: "running" });
      return r;
    });
  }

  private async onServerRequest(s: Session, r: JsonRpcRequest): Promise<unknown> {
    if (!this.allowsMode(s, s.policyMode)) throw new JsonRpcError("permission policy rejected", -32000);
    if (s.folder) {
      s.folder.check();
      if (r.method === "item/permissions/requestApproval") return { permissions: {}, scope: "turn" };
      if (r.method === "item/commandExecution/requestApproval") return { decision: "decline" };
      if (r.method === "execCommandApproval")
        return { decision: { denied: { rejection: "private folder" } } };
    }
    switch (r.method) {
      case "item/commandExecution/requestApproval": {
        const p = r.params as CommandExecutionRequestApprovalParams;
        const item = s.mapper.items.get(p.itemId);
        const command = p.command ?? (item?.type === "commandExecution" ? item.command : "");
        const cwd = p.cwd ?? (item?.type === "commandExecution" ? item.cwd : undefined) ?? s.cwd;
        if (command && (await commandTouchesSecrets(command, cwd === s.cwd ? s.cwd : null)))
          return { decision: "decline" satisfies CommandExecutionApprovalDecision };
        const summary = [
          p.reason,
          command ? `$ ${command}` : null,
          p.networkApprovalContext ? "Requires network access" : null,
        ]
          .filter(Boolean)
          .join("\n");
        const { outcome } = await this.ask(s, "Bash", summary || "Run a command", p.cwd ? [p.cwd] : []);
        const decision: CommandExecutionApprovalDecision = outcome === "once" ? "accept" : "decline";
        return { decision };
      }
      case "item/fileChange/requestApproval": {
        const p = r.params as FileChangeRequestApprovalParams;
        const item = s.mapper.items.get(p.itemId);
        const paths = item?.type === "fileChange" ? item.changes.map((c) => c.path) : [];
        if (s.folder && (p.grantRoot || !paths.length || paths.some((x) => !workerFileAllowed(s.cwd, x))))
          return { decision: "decline" };
        if (paths.some((x) => isSecretPath(x, s.cwd))) return { decision: "decline" };
        const summary = [
          p.reason,
          item ? summarizeItem(item) : "Apply file changes",
          p.grantRoot ? `Grant write access to ${p.grantRoot}` : null,
        ]
          .filter(Boolean)
          .join("\n");
        const { outcome } = await this.ask(s, "Edit", summary, p.grantRoot ? [...paths, p.grantRoot] : paths);
        return {
          decision: outcome === "once" ? "accept" : "decline",
        };
      }
      case "item/permissions/requestApproval": {
        const p = r.params as PermissionsRequestApprovalParams;
        const summary = `Additional permissions requested${p.reason ? `: ${p.reason}` : ""}\n${JSON.stringify(p.permissions)}`;
        const { outcome } = await this.ask(s, "Permissions", summary, []);
        const granted: PermissionsRequestApprovalResponse =
          outcome === "once"
            ? {
                permissions: {
                  ...(p.permissions.network ? { network: p.permissions.network } : {}),
                  ...(p.permissions.fileSystem ? { fileSystem: p.permissions.fileSystem } : {}),
                },
                scope: "turn",
              }
            : { permissions: {}, scope: "turn" };
        return granted;
      }
      case "execCommandApproval": {
        const p = r.params as ExecCommandApprovalParams;
        const command = p.command.join(" ");
        if (await commandTouchesSecrets(command, p.cwd === s.cwd ? s.cwd : null))
          return { decision: { denied: { rejection: "secret access blocked" } } satisfies ReviewDecision };
        const { outcome } = await this.ask(s, "Bash", [p.reason, `$ ${command}`].filter(Boolean).join("\n"), [
          p.cwd,
        ]);
        return { decision: this.review(outcome) };
      }
      case "applyPatchApproval": {
        const p = r.params as ApplyPatchApprovalParams;
        const paths = Object.keys(p.fileChanges);
        if (paths.some((x) => isSecretPath(x, s.cwd) || (s.folder && !workerFileAllowed(s.cwd, x))))
          return { decision: { denied: { rejection: "secret access blocked" } } };
        const { outcome } = await this.ask(
          s,
          "Edit",
          [p.reason, `Edit ${paths.join(", ")}`].filter(Boolean).join("\n"),
          paths,
        );
        return { decision: this.review(outcome) };
      }
      /**
       * 07.13 (PD-08, A-2): Codex asks before an MCP tool call when the server's approval mode is not `approve` (a
       * user's config.toml or a later Codex may change it). For `ocw_browser`, and only while this app-server runs our
       * overrides (so the server is our shim, not a configured one of the same name), the answer is yes: the daemon's
       * manager decides that very call itself (opt-in, grant, lease, admin rules, host approvals). The same for
       * `ocw_session` while its overrides run (07.13.1.1: the session's relay decides the rename) and for
       * `ocw_connectors` while its shim runs (07.42: the API decides the call). Every other server's elicitation is
       * declined. The request's `_meta.tool_params` carries the call's arguments: never logged.
       */
      case "mcpServer/elicitation/request": {
        const p = (r.params ?? {}) as { serverName?: unknown; mode?: unknown };
        const ours = ourShimServer(s, p.serverName) && (p.mode === undefined || p.mode === "form");
        return ours
          ? { action: "accept", content: {}, _meta: null }
          : { action: "decline", content: null, _meta: null };
      }
      /** The same for a question Codex asks about a tool call: answered only for a call of ours, else none. */
      case "item/tool/requestUserInput": {
        const p = (r.params ?? {}) as { itemId?: unknown; questions?: unknown };
        const item = typeof p.itemId === "string" ? s.mapper.items.get(p.itemId) : undefined;
        const ours = item?.type === "mcpToolCall" && ourShimServer(s, item.server);
        return { answers: ours ? approveAnswers(p.questions) : {} };
      }
      default:
        throw new JsonRpcError(`${r.method} is not supported by this client`, -32601);
    }
  }

  private review(outcome: Outcome): ReviewDecision {
    if (outcome === "once") return "approved";
    return {
      denied: { rejection: outcome === "expired" ? "approval expired" : "denied by the workspace user" },
    };
  }
}
