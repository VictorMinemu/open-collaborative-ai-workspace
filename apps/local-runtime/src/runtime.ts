// AgentRuntime: the only surface the daemon uses to drive a coding runtime (AGENTS.md principle 5).
// Nothing outside an adapter may depend on Codex / Claude Code / OpenCode internals.

import type {
  AccountUsageSnapshot,
  ApprovalDecision,
  BridgeTool,
  ConnectorCallResponse,
  OcwMcpResponse,
  OcwMcpScope,
  PermissionMode,
  PoolLimitReason,
  PoolProvider,
  PromptPayload,
  RuntimeCatalog,
  RuntimeId,
  RuntimeInfo,
  SessionEvent,
  SessionSettingsPatch,
  WorkSessionTool,
} from "@ocw/contracts";
import { RuntimeVersion } from "@ocw/contracts";
import {
  DEVICE_STEER_VERSION,
  RuntimeRawEvent,
  RuntimeCapabilities as WireRuntimeCapabilities,
} from "@ocw/protocol";
import type { SessionBrowserTools } from "./browser/manager.js";
import { sanitizeEvent } from "./sanitize.js";

/**
 * A one-shot title call (D-18, P-17): the session runtime's small model names the first prompt. Never the
 * session's own query or thread, no tools, nothing saved to the runtime's history.
 */
export interface TitleRequest {
  /** The start of the session's first prompt (at most `TITLE_PROMPT_MAX_CHARS`). */
  prompt: string;
  /** The small model to use (`TITLE_MODEL[runtime]`), already checked against this runtime's catalog. */
  model: string;
  /** Fired by the daemon's own timeout; the adapter stops the call and releases its process. */
  signal: AbortSignal;
  /**
   * 07.18-19 R1.8: the session the title is for. An adapter runs a pool session's title on that session's own account
   * (never the device owner's login); absent or unknown = the device's own login, as before.
   */
  sessionId?: string;
  /**
   * 07.13.1.1 (D-08, PD-06): the organization's then the project's naming rules for titles. Untrusted wording data
   * written by admins and project leads: the adapter puts them into the title call only through `titleInstructions`
   * (delimited, framed as data, limits restated) and never logs them. Absent = no rule.
   */
  namingRules?: string;
}

export interface WorkspaceMcpSnapshot {
  readonly generation: string;
  readonly scopes: readonly OcwMcpScope[];
  invoke(input: unknown, signal?: AbortSignal): Promise<OcwMcpResponse>;
}
export interface WorkspaceShim {
  session: string;
  project: string;
  generation: string;
  tokenFile: string;
  close(): Promise<void>;
}
export interface WorkspaceMcpHandle {
  shim?(): Promise<WorkspaceShim | null>;
  snapshot(): WorkspaceMcpSnapshot | null;
  onChange(listener: () => void): () => void;
}

/**
 * 07.42 (D-01, D-02): the connector tools of one prompt's author, as the API granted them. A snapshot stops working when
 * its grant ends; it never moves to the next author or turn. `digest` names the tool set, so an adapter registers again
 * only when the set changed.
 */
export interface ConnectorBridgeSnapshot {
  readonly generation: string;
  /** The prompt this grant belongs to. Null = the session's start: it shows the tools, it runs no call. */
  readonly promptId: string | null;
  readonly digest: string;
  readonly tools: readonly BridgeTool[];
  /** One call, decided by the API. Never throws. `unknown` = it may have run. */
  invoke(name: string, args: unknown, signal?: AbortSignal): Promise<ConnectorCallResponse>;
}
/**
 * 07.42-09: the capability of one Codex process for `ocw_connectors`. It names the author's tool set (`digest`) and not
 * one prompt, so it outlives a turn; each list and call still needs a live grant with that digest.
 */
export interface ConnectorShim {
  session: string;
  project: string;
  digest: string;
  tokenFile: string;
  /** False = its process can serve nothing any more: it was withdrawn, or it asked for its tools without a live grant. */
  usable(): boolean;
  close(): Promise<void>;
}
/** 07.42: what an adapter gets for one session's `ocw_connectors` server. A null snapshot = no tools now. */
export interface ConnectorBridgeHandle {
  snapshot(): ConnectorBridgeSnapshot | null;
  /**
   * How often the line of one author's prompts was broken: a prompt lost its grant before it ended (another author's
   * steer, a revoke, an interrupt, a lost link), or a prompt came without a grant. What runs since then may belong to
   * someone else, so nothing issued before the last cut works again.
   */
  cuts(): number;
  /** A capability for a separate process (Codex); absent for a runtime that calls in process. */
  shim?(): Promise<ConnectorShim | null>;
  onChange(listener: () => void): () => void;
}

export interface RuntimeCapabilities extends Omit<WireRuntimeCapabilities, "supportsPermissionModes"> {
  /** Explicit adapter support for the installed CLI revision. */
  workspaceMcp?: (version: string | null) => boolean;
  /** 07.42 (D-01): whether this adapter offers the connector bridge on that CLI version. Absent = never. */
  connectorBridge?: (version: string | null) => boolean;
  /** Evaluated on every report, including after an owner changes the full access gate. */
  supportsPermissionModes: Readonly<WireRuntimeCapabilities["supportsPermissionModes"]>;
  /**
   * 07.18 (PD-04): the pool account kinds this adapter can run a session on. Absent or empty = none: the daemon refuses
   * a start or prompt naming an account of another kind before the adapter sees it.
   */
  supportsAccounts?: readonly ("token" | "device_slot" | "proxy")[];
  /**
   * 07.18.1 review clients WR-06: the oldest CLI version a `proxy` account runs on (`MODEL_PROXY_MIN_CLI`). Absent = no
   * minimum (a runtime that drives no CLI, as the fake one). Below it the daemon does not announce `hello.modelProxy`
   * and refuses a proxy account.
   */
  modelProxyMinCli?: string;
}

/** Only fields a specific execution host can honor leave the device. Never spread adapter detection results. */
export function runtimeReport(
  runtime: AgentRuntime,
  info: RuntimeInfo | null,
  { fullAccessOptIn, folder = false }: { fullAccessOptIn: boolean; folder?: boolean },
): RuntimeInfo {
  if (!info?.installed || info.id !== runtime.id) {
    return { id: runtime.id, installed: false, version: null, loggedIn: false };
  }
  const version = RuntimeVersion.safeParse(info.version);
  const caps = runtime.capabilities;
  // A private folder executes in its independently qualified worker, never on this host.
  const blocked = !folder && runtime.id === "codex" && !!(info.unavailable || runtime.executionUnavailable);
  const supportsSteer = !blocked && caps.supportsSteer && typeof runtime.steer === "function";
  return {
    id: runtime.id,
    installed: true,
    version: info.version === "fake" ? "fake" : version.success ? version.data : null,
    loggedIn: !folder && info.loggedIn === true,
    ...(blocked ? { unavailable: "sandbox_unavailable" as const } : {}),
    ...(supportsSteer ? { steer: DEVICE_STEER_VERSION } : {}),
    capabilities: WireRuntimeCapabilities.parse({
      supportsSteer,
      // Keep a folder host in lockstep with the isolated FolderExecutor.
      supportsResume: !blocked && !folder && caps.supportsResume,
      supportsImages: !blocked && !folder && caps.supportsImages,
      supportsPermissionModes: blocked
        ? []
        : caps.supportsPermissionModes.filter((mode) =>
            mode === "fullAccess" ? fullAccessOptIn && !folder : mode !== "auto" || !folder,
          ),
    }),
  };
}

/** Unknown diagnostics need a complete, safe payload. Never transmit a mapper's partial native preview. */
export function sanitizeRuntimeEvent(event: SessionEvent, roots: readonly string[]): SessionEvent {
  const clean = sanitizeEvent(event, roots);
  if (clean.type !== "runtime.raw") return clean;
  const truncated =
    clean.data !== null &&
    typeof clean.data === "object" &&
    "truncated" in clean.data &&
    clean.data.truncated === true;
  if (!truncated && RuntimeRawEvent.safeParse(clean).success) return clean;
  const type = RuntimeRawEvent.shape.rawType.safeParse(clean.rawType);
  return { type: "runtime.raw", rawType: type.success ? type.data : "unknown", data: { redacted: true } };
}

/**
 * 07.18 (D-02, PD-03): the pool account a session runs on, as the daemon hands it to an adapter. `ref` is the
 * platform's account id (opaque here). A token lives only in the adapter's memory for that session: never logged,
 * never written to a file, never put in an event, an error or a frame.
 */
export type RuntimeAccount = { ref: string; label: string } & (
  | { kind: "token"; oauthToken: string }
  | { kind: "device_slot"; slotId: string; codexHome: string }
  | ({ kind: "proxy"; provider: PoolProvider } & ProxyCredential)
);

/**
 * 07.18.1 (D-04, ADR-0057): a model proxy credential as an adapter gets it: the credential the API minted for this
 * session (or, for `setCatalogCredential`, this device's catalog), never an account credential, and `baseUrl` =
 * `modelProxyBaseUrl(<the daemon's server URL>, <the runtime's provider>)`. Memory only: never logged, written to a
 * file, put in an event, an error, a frame, the flag settings or a process argument.
 */
export interface ProxyCredential {
  token: string;
  expiresAt: string;
  baseUrl: string;
}

/** 07.18.1 (D-06): why a catalog collected through the model proxy offers no fast mode (it would spend usage credits). */
export const PROXY_FAST_MODE_REASON = "Off on the org account pool";

/**
 * 07.18.1 (D-06): a catalog collected through the model proxy: no model offers fast mode (Claude's subscription fast
 * mode spends usage credits; the SIWC route Codex uses has no fast tier) and nothing is said about its cost.
 */
export function catalogWithoutFastMode(catalog: RuntimeCatalog): RuntimeCatalog {
  return {
    ...catalog,
    models: catalog.models.map((m) => ({
      ...m,
      fastMode: { supported: false, reason: PROXY_FAST_MODE_REASON },
    })),
    fastModeCost: null,
  };
}

/**
 * 07.18 (A-01, A-02 fallback): the session could not resume its conversation under the next account. The turn fails
 * with this message; an adapter never starts a fresh conversation silently instead.
 */
export const ACCOUNT_SWITCH_FAILED_MESSAGE =
  "This conversation could not continue on the next account. Start a new session.";

/**
 * 07.18.1 review clients IN-02: the same failure when the process was relaunched only to renew its proxy credential
 * (no account changed).
 */
export const PROXY_RENEWAL_FAILED_MESSAGE =
  "This conversation could not continue after its pool access was renewed. Start a new session.";

/**
 * 07.18 (D-07, D-09, PD-05, PD-09): what an adapter reports about the account of a session. `limited` is sent before
 * the turn's `prompt.completed`, at most once per turn; `usage` whenever the runtime reports usage. Signals carry no
 * credential and no account e-mail; the daemon adds the account ref it stored.
 */
export type AccountSignal =
  | { kind: "limited"; promptId: string | null; reason: PoolLimitReason; resetsAt: string | null }
  | { kind: "usage"; usage: AccountUsageSnapshot };

export interface StartSessionOptions {
  /** A device-local admitted binding. Never decoded from a wire option. */
  folderIsolation?: import("./local-folders/adapter-guard.js").FolderAdapterGrant;
  /** Platform work session id (opaque, from the Control Plane). */
  sessionId: string;
  /** Absolute working directory. Stays on the device; never put it in an event. */
  cwd: string;
  permissionMode: PermissionMode;
  model?: string;
  effort?: string;
  fastMode?: boolean;
  contextWindow?: number;
  /** Runtime-native session id from a previous `session.started` event. */
  resumeRuntimeSessionId?: string;
  /** 07.18 (PD-03): the pool account to run on. Absent or null = the device's own login (as before 07.18). */
  account?: RuntimeAccount | null;
  /** 07.18 (PD-05): where the adapter reports limits and usage of the session's account. */
  onAccountSignal?: (signal: AccountSignal) => void;
  /**
   * 07.13 (D-07, D-08, PD-07, PD-08): the session's Work Zone browser. The adapter only exposes it (Claude: the
   * in-process `ocw_browser` MCP server; Codex: the stdio shim), and offers the tools only while `available`; every
   * rule (opt-in, turn grant, lease, approvals, admin rules) is the manager's, decided per call. Absent = no browser.
   */
  browser?: SessionBrowserTools;
  /**
   * 07.13.1.1 (D-07, D-08, PD-08, PD-10): the session's `ocw_session` tools (rename; 07.13.1.1.2 D-06: settle). The
   * adapter only exposes them (Claude: the in-process `ocw_session` MCP server; Codex: the stdio shim), and offers
   * exactly `tools()` while `offered`; every rule (a turn in flight, the turn's grant, once per turn, the title's shape,
   * no path or secret) is the relay's or the API's, decided per call. Absent = no session tools.
   */
  sessionTools?: SessionToolsHandle;
  workspaceMcp?: WorkspaceMcpHandle;
  /** 07.42 (D-01): the session's connector tools. The adapter changes the list only between turns. Absent = none. */
  connectors?: ConnectorBridgeHandle;
  /**
   * 07.27 (D-23, D-24, D-34): the session's skills, as the daemon extracted them (`skills/bundle-cache.ts`). Claude Code
   * loads the folder as a local plugin; Codex lists the skills in its developer instructions and reads them through
   * `skill_read` (07.27-SPIKES.md, answer (b)). Absent = no skills: the launch is exactly as before 07.27.
   */
  skills?: SessionSkillsDelivery;
  /**
   * ADR-0135: the device's owner writes the first turn, so it may use their own agent setup on this computer. Each
   * prompt says it again. Claude Code only: Codex always reads its own home.
   */
  personalSetup?: boolean;
  /** ADR-0186: the session only reads its project. The adapter offers file reading and search, and refuses the rest. */
  readOnly?: boolean;
}

/**
 * 07.27 (D-23, D-34): a session's skills on this device: the extracted bundle folder `<OCW home>/skills/<sha12>/`
 * (`.claude-plugin/plugin.json` + `skills/<name>/…`; device-local, never sent or logged) and the skill names the API
 * listed for it.
 */
export interface SessionSkillsDelivery {
  dir: string;
  names: readonly string[];
}

/** 07.27 (D-47): the same skills (folder and names, in order); null = none. */
export function sameSkills(a: SessionSkillsDelivery | null, b: SessionSkillsDelivery | null): boolean {
  if (a === null || b === null) return a === b;
  return a.dir === b.dir && a.names.length === b.names.length && a.names.every((n, i) => n === b.names[i]);
}

/** 07.13.1.1: one `ocw_session` tool answer, MCP-shaped: a fixed sentence (with the stored title at most). */
export interface SessionToolResult {
  content: Array<{ type: "text"; text: string }>;
  isError: boolean;
}

/** 07.13.1.1 (D-07, PD-08): what an adapter gets for one session's `ocw_session` tools. */
export interface SessionToolsHandle {
  /** The session's latest grant carried `sessionTools` and the adapter did not mark the tools off. */
  readonly offered: boolean;
  /**
   * 07.13.1.1.2 (D-06): the tools offered now, in table order: none while not `offered`, else `rename`, plus `settle`
   * while the latest grant says `settle: true`.
   */
  tools(): readonly WorkSessionTool[];
  /**
   * Each tool's own description for the model: `rename` carries the organization's and project's naming rules as
   * delimited data; `settle` is fixed (07.13.1.1.2 D-07).
   */
  description(tool: WorkSessionTool): string;
  /** One tool call. Never throws: a refusal, a bad body or no answer from the API is an `isError` result. */
  call(tool: WorkSessionTool, args: unknown, signal?: AbortSignal): Promise<SessionToolResult>;
  /** The adapter cannot offer the tools (a project MCP server shadows `ocw_session`, or the runtime refused them). */
  markUnavailable(reason: "shadowed" | "runtime"): void;
  /** Called whenever `offered`, `tools()` or a description changes; returns the unsubscribe. */
  onChange(cb: () => void): () => void;
  /** The session's 0600 shim token file (created once), for the Codex shim's env (PD-08). */
  shimTokenFile(): Promise<string>;
  /**
   * 07.27 (D-24, D-57 answer (b)): the skills the session's runtime lists now (Codex, set before each app-server spawn,
   * so the shim's list and `skill_read` follow the bundle that app-server's developer instructions name); null = none.
   * Absent = the relay offers no `skill_read`.
   */
  useSkills?(skills: SessionSkillsDelivery | null): void;
}

/**
 * Options every adapter constructor accepts besides its own. `allowFullAccess` is the daemon's device-local opt-in
 * (ADR-0012, P-12), re-read on every call: false (the default) = the adapter never offers, starts, configures or runs
 * `fullAccess`, whatever the server asks. The daemon checks it too, before any adapter call (defence in depth).
 */
export interface FullAccessGateOptions {
  allowFullAccess?: () => boolean;
}

/** Receives normalised, NOT yet sanitised events; the daemon sanitises before they leave the device. */
export type EventSink = (event: SessionEvent) => void;

export interface AgentRuntime {
  readonly id: RuntimeId;
  readonly capabilities: RuntimeCapabilities;
  /** A live local refusal also invalidates cached discovery after an executable change. */
  readonly executionUnavailable?: RuntimeInfo["unavailable"];
  /** Detect whether this runtime is installed and authenticated on this machine. */
  detect(): Promise<RuntimeInfo>;
  /** Start (or resume) a long-lived session that accepts many prompts. */
  start(options: StartSessionOptions, sink: EventSink): Promise<void>;
  /** Queue a prompt. Prompts run one at a time, in order. */
  prompt(sessionId: string, prompt: PromptPayload): Promise<void>;
  /**
   * Add input to the running turn (07.13.1.1.4 D-03, ADR-0051). Only when `capabilities.supportsSteer`. A steer the
   * runtime joins into the running turn emits `prompt.steered { promptId, intoPromptId }` (never `prompt.started`) and
   * ends with that turn: a `prompt.completed` with zero usage and the turn's `isError` / `interrupted`. One that cannot
   * join (no turn running, the turn ended first, the runtime refused it, the author's cap is below the turn's mode, a
   * slash command or images where the runtime cannot take them) runs as the next turn like `prompt()`: never lost, never
   * an error. Steering never resolves or declines a pending approval (D-07).
   */
  steer?(sessionId: string, prompt: PromptPayload): Promise<void>;
  /** Interrupt the running turn (if any). The session stays alive. */
  interrupt(sessionId: string): Promise<void>;
  /** Resolve a pending `approval.requested`. Returns false if the approval is unknown or already resolved. */
  resolveApproval(
    sessionId: string,
    approvalId: string,
    decision: ApprovalDecision,
    comment?: string,
  ): boolean;
  /**
   * Apply settings between turns (D-07, D-14): while a turn runs they are held and applied before the next one;
   * the adapter then reports the effective values as `session.settings`. Throws `settings_rejected` for a value
   * it cannot apply. Absent = the adapter cannot change settings in a live session.
   */
  configure?(sessionId: string, patch: SessionSettingsPatch): Promise<void>;
  /**
   * What this runtime offers on this device (models, efforts, modes). Never sends a model turn. Absent or null =
   * no catalog (the web then shows no model choices, D-08).
   */
  catalog?(): Promise<RuntimeCatalog | null>;
  /**
   * 07.18-19 R1.8: whether `catalog()` can answer although the device's own login is signed out (a pool account is in
   * the adapter's memory). Absent = only with the device's own login.
   */
  catalogReadyWithoutLogin?(): boolean;
  /**
   * 07.18.1 (D-12, discretion item): the device-scoped catalog credential of the model proxy (`use: "catalog"`, model
   * list only), handed over while the pool serves this runtime on this device; null withdraws it. A signed-out runtime
   * then describes what the pool offers without a first session. Absent = the adapter cannot use one.
   * Review clients WR-04: `poolServes` = the server says the pool serves this runtime here (`account.sources`), so the
   * adapter's catalog reports no fast mode wherever it was collected when the pool's sessions here run through the proxy.
   */
  setCatalogCredential?(cred: ProxyCredential | null, poolServes?: boolean): void;
  /**
   * Generate a short session title with a small model, isolated from every session (D-18). Returns the model's raw
   * text; the daemon normalizes, sanitizes and validates it (`runTitle`). Absent = no automatic titles.
   */
  generateTitle?(req: TitleRequest): Promise<string>;
  /**
   * Sessions of this runtime with a turn running, waiting on an approval or prompts queued in the adapter; never
   * sends anything (07.11 D-03). The update gate updates runtime R only while this is 0 for R.
   */
  activeTurns(): number;
  /**
   * Closes the CLI process of every session with no turn in flight; each resumes lazily on its next prompt or
   * settings change (so it runs on the binary installed by then). Never interrupts, never ends a session; returns how
   * many it retired (07.11 D-03a).
   */
  retireIdle(): Promise<number>;
  /**
   * 07.18 (D-08, PD-03): run the session's next turns on `account` (null = the device's own login). The same account
   * ref changes nothing; otherwise the adapter switches between turns (never inside one), resuming the same runtime
   * session. Absent = the adapter cannot change accounts in a live session.
   */
  useAccount?(sessionId: string, account: RuntimeAccount | null): Promise<void>;
  /**
   * 07.27 (D-23, D-47): the session's next turns use `skills` (null = none). Applied between turns through the
   * adapter's existing new-process path, never inside a running turn; the promise resolves once the change is in effect
   * (at once while idle, else when the running turn ended). Absent = the adapter cannot change skills in a live session.
   */
  setSkills?(sessionId: string, skills: SessionSkillsDelivery | null): Promise<void>;
  /** Re-resolve the CLI path and drop cached catalogs after an update (07.11). Absent = nothing cached. */
  refreshInstall?(): void;
  /** Stop the session and release the runtime process. */
  stop(sessionId: string): Promise<void>;
  /** Stop every session (daemon shutdown). */
  stopAll(): Promise<void>;
}

export class RuntimeError extends Error {
  constructor(
    message: string,
    readonly code:
      | "unknown_session"
      | "session_exists"
      | "permission_mode_rejected"
      | "runtime_unavailable"
      | "invalid_state"
      | "settings_rejected"
      | "slash_command_refused",
  ) {
    super(message);
    this.name = "RuntimeError";
  }
}
