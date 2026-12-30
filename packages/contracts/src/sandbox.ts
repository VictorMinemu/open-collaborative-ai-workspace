import { z } from "zod";
import { Id, IsoDateTime } from "./common";

/**
 * Bot sandboxes (Phase 07.8; SBX-01…05, D-01, D-02, D-11). Every bot works in its own isolated sandbox. The cell
 * reaches it only through the `ocw_sandbox_*` tools, which post to the Agent Channel API (`/agent-channel/v1/sandbox/*`).
 * The API decides and audits every call and then asks `sandboxd`, the only holder of the Docker API, through the
 * protocol in `sandboxd-protocol.ts`. Every request schema here is a strict object: a model-supplied `userId`,
 * `command` or any other unknown key is refused, never ignored.
 *
 * This file imports only `common.ts`, so the broker, the plugin and the fakes can share it without the rest of the
 * contracts' graph.
 */

// ---------------------------------------------------------------- limits

/** Every bound of the sandbox contracts (T-07.8-01-07). Bytes are UTF-8 bytes unless the name says otherwise. */
export const SANDBOX_LIMITS = {
  /** A command that runs longer yields a process id and keeps running (`ocw_sandbox_process` polls it). */
  execYieldMs: 25_000,
  execTimeoutMaxSeconds: 600,
  argvMax: 64,
  argMaxChars: 8192,
  /** stdout and stderr each keep their last bytes. */
  outputTailBytes: 16_384,
  /** The output tail a turn activity step may show (R2). */
  activityOutputBytes: 4096,
  pathMaxChars: 1024,
  readMaxBytes: 262_144,
  writeMaxBytes: 1_048_576,
  uploadMaxBytes: 52_428_800,
  listMaxEntries: 500,
  /** The head the people's preview reads to classify a file too large to show whole (text shows whole up to `writeMaxBytes`, 07.25-15). */
  previewTextMaxBytes: 262_144,
  previewImageMaxBytes: 5_242_880,
  /** Sandbox and browser calls per turn, separate from `MAX_TOOL_CALLS_PER_TURN` (D-11 F-7). */
  callsPerTurn: 40,
  idleStopMinutes: 15,
  allowHostsMax: 64,
  activityStepsMax: 50,
  packageTreeMaxEntries: 5000,
  packageLockfileMaxBytes: 2_097_152,
} as const;

/**
 * The time budgets of one bot sandbox call (`ocw_sandbox_*`), innermost first (CI p142/p164/p178). A bot's first call
 * starts its shell (`ensure`): the network and the proxy's attach take under a second, then a contended Docker daemon
 * held the shell's create and start for 15-42 s, while the cell gave the whole exec 35 s, so the model read "the
 * workspace could not be reached" and the command ran anyway. The API now runs every sandbox call under one deadline
 * (`apiCall`) below the cell's budget (`cellCall`), so the model always reads the API's own outcome. The start has its
 * own share of it (`ensure`); past it the call is `starting`, and the start keeps going in sandboxd, so the bot's next
 * call finds the shell running. A command's yield is what the deadline leaves after the start (never more than
 * `SANDBOX_LIMITS.execYieldMs`). Mirrored by the cell (`agent-channel-protocol.ts`), pinned by tests.
 */
export const SANDBOX_TIMEOUTS_MS = {
  /** API → sandboxd: one `ensure`, a cold start on a loaded daemon included (CI p178: 42 s). */
  ensure: 55_000,
  /** API → sandboxd: how much longer than a command's yield the API waits for an exec's (or a poll's) answer. */
  execAnswerMargin: 10_000,
  /** API: one sandbox call end to end (the start, then the call's own op); every sandboxd call runs under it. */
  apiCall: 75_000,
  /** Cell → API: one sandbox call. Below the 90 s an OpenClaw Codex-harness turn gives a plugin's dynamic tool. */
  cellCall: 85_000,
} as const;

const utf8Bytes = (s: string) => new TextEncoder().encode(s).length;

/** A string of at most `max` UTF-8 bytes. */
function boundedText(max: number, label: string) {
  return z.string().refine((s) => utf8Bytes(s) <= max, { message: `${label} over ${max} bytes` });
}

// ---------------------------------------------------------------- paths

/**
 * A path inside the bot's `/workspace`, relative and normalised: no leading `/`, no `.` or `..` segment, no empty
 * segment (`a//b`, a trailing `/`), no backslash and no NUL. `""` is the workspace root. sandboxd re-checks every path
 * against the real tree (04, 09); absolute host paths never cross the wire (principle 7).
 */
export const SandboxRelativePath = z
  .string()
  .max(SANDBOX_LIMITS.pathMaxChars)
  .refine(
    (p) => {
      if (p === "") return true;
      if (p.includes("\u0000") || p.includes("\\")) return false;
      return p.split("/").every((seg) => seg !== "" && seg !== "." && seg !== "..");
    },
    { message: "must be a normalised path inside the workspace" },
  );
export type SandboxRelativePath = z.infer<typeof SandboxRelativePath>;

/** A workspace path that names a file or folder, never the root. */
export const SandboxFilePath = SandboxRelativePath.refine((p) => p.length > 0, {
  message: "a path is required",
});
export type SandboxFilePath = z.infer<typeof SandboxFilePath>;

// ---------------------------------------------------------------- enums

/** gVisor where the host has it; otherwise hardened runc, the weaker boundary stated in Settings (D-01, D-11). */
export const SandboxRuntime = z.enum(["gvisor", "hardened-runc"]);
export type SandboxRuntime = z.infer<typeof SandboxRuntime>;

/**
 * Chromium's own sandbox posture in `brw` (D-14, spike i): on gVisor with its sandbox on, on runc with its sandbox on,
 * or `container-only` (`--no-sandbox`, only on runc hosts that restrict unprivileged user namespaces; never silently
 * under gVisor). Shown in Settings and recorded in ADR-0029.
 */
export const BrowserSandboxMode = z.enum(["chromium+gvisor", "chromium", "container-only"]);
export type BrowserSandboxMode = z.infer<typeof BrowserSandboxMode>;

export const SandboxState = z.enum([
  "absent",
  "starting",
  "running",
  "stopping",
  "stopped",
  "disk_full",
  "killed",
  "unavailable",
]);
export type SandboxState = z.infer<typeof SandboxState>;

/** Why a sandbox stopped (status view and sandboxd state events). */
export const SandboxStopReason = z.enum(["kill_switch", "disk_full", "idle", "user", "service_down"]);
export type SandboxStopReason = z.infer<typeof SandboxStopReason>;

/** Outbound network of the shell or the browser (D-11): defaults `allowlist` for the shell, `public` for the browser. */
export const SandboxEgressMode = z.enum(["off", "allowlist", "public"]);
export type SandboxEgressMode = z.infer<typeof SandboxEgressMode>;

const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const HOST_RE = new RegExp(`^(\\*\\.)?(${LABEL}(?:\\.${LABEL})*)(?::(\\d{1,5}))?$`);

function hostOk(h: string, wildcard: boolean): boolean {
  if (h.length > 260) return false;
  const m = HOST_RE.exec(h);
  if (!m) return false;
  if (m[1] && (!wildcard || !m[2]?.includes("."))) return false;
  if (m[3] !== undefined) {
    const port = Number(m[3]);
    if (port < 1 || port > 65_535) return false;
  }
  return true;
}

/**
 * An allow-list entry of the egress policy: `host`, `host:port` or `*.example.com` (lower case, no scheme, no path,
 * no user info; a wildcard covers at least a registrable-looking `x.y`).
 */
export const AllowHost = z
  .string()
  .refine((h) => hostOk(h, true), { message: "a lower-case host, host:port or *.domain" });
export type AllowHost = z.infer<typeof AllowHost>;

/** An exact site host (lower case, `:port` when not default), e.g. the browser site lock (P-09, P-18). */
export const SiteHost = z
  .string()
  .refine((h) => hostOk(h, false), { message: "a lower-case host or host:port" });
export type SiteHost = z.infer<typeof SiteHost>;

// ---------------------------------------------------------------- refusals

/** Why a sandbox tool call or people's sandbox route was refused (the model reads the code; never the details). */
export const SandboxRefusal = z.enum([
  "no_trigger",
  "sandbox_off",
  "module_off",
  "bot_off",
  "not_allowed",
  "killed",
  "cap_reached",
  "cpu_budget",
  "disk_full",
  "budget_exhausted",
  "tainted",
  "member_data",
  "audience_narrower",
  "approval_required",
  "approval_pending",
  "approval_denied",
  "approval_used",
  "too_many_pending",
  "policy_changed",
  "service_unavailable",
  "timeout",
  "not_found",
  "too_large",
  "invalid_path",
  "busy",
  "starting",
  /** A person's write carried a version the file no longer has (07.25-04, D-27). */
  "version_conflict",
  /** A rename or move onto a name that is already there (07.25-04, D-38). */
  "target_exists",
  /** The bot's shell still runs the previous image; it is re-created from the new one shortly (ADR-0043). */
  "update_pending",
]);
export type SandboxRefusal = z.infer<typeof SandboxRefusal>;

/**
 * HTTP status per refusal: 403 for decisions (switches, modules, the resolver, taint, D-13 member data, budgets), 404
 * for no live turn and unknown objects, 409 for state and approvals, 413 too large, 422 invalid input, 503 when
 * sandboxd does not answer (`starting`: the bot's shell is still starting past the call's share for it;
 * `update_pending`: its image is being replaced).
 */
export const SANDBOX_REFUSAL_STATUS: Record<SandboxRefusal, 403 | 404 | 409 | 413 | 422 | 503> = {
  no_trigger: 403,
  sandbox_off: 403,
  module_off: 403,
  bot_off: 403,
  not_allowed: 403,
  killed: 403,
  cap_reached: 403,
  cpu_budget: 403,
  disk_full: 409,
  budget_exhausted: 403,
  tainted: 403,
  member_data: 403,
  audience_narrower: 403,
  approval_required: 409,
  approval_pending: 409,
  approval_denied: 409,
  approval_used: 409,
  too_many_pending: 409,
  policy_changed: 409,
  service_unavailable: 503,
  timeout: 503,
  not_found: 404,
  too_large: 413,
  invalid_path: 422,
  busy: 409,
  starting: 503,
  version_conflict: 409,
  target_exists: 409,
  update_pending: 503,
};

// ---------------------------------------------------------------- Agent Channel bodies (the ocw_sandbox_* tools)

/*
 * Bound to a delivered turn like 07.4's connector tools: the body names only the delivery (`eventId`) and the agent.
 * The human is always the stored turn's user, the conversation the turn's conversation. Refusals are HTTP errors with
 * a `SandboxRefusal` code and `SANDBOX_REFUSAL_STATUS`.
 */

const TurnRef = { eventId: Id, agentId: Id };

/** A sandboxd process handle (opaque, never a host pid). */
export const SandboxProcessId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, "a process id");
export type SandboxProcessId = z.infer<typeof SandboxProcessId>;

/** One argv item; the first is the program and is never empty. */
const ArgvItem = z.string().max(SANDBOX_LIMITS.argMaxChars);
export const SandboxArgv = z
  .array(ArgvItem)
  .min(1)
  .max(SANDBOX_LIMITS.argvMax)
  .refine((a) => (a[0] ?? "").length > 0, { message: "argv[0] names the program" });
export type SandboxArgv = z.infer<typeof SandboxArgv>;

/**
 * `POST /agent-channel/v1/sandbox/exec`: run an argv array in the bot's sandbox (never a shell string; `sh -c` is just
 * an argv). `background` returns at once with a process id; otherwise the call yields after 25 s with one.
 */
export const AgentChannelSandboxExec = z.strictObject({
  ...TurnRef,
  argv: SandboxArgv,
  cwd: SandboxRelativePath.optional(),
  timeoutSeconds: z.number().int().min(1).max(SANDBOX_LIMITS.execTimeoutMaxSeconds).optional(),
  background: z.boolean().optional(),
});
export type AgentChannelSandboxExec = z.infer<typeof AgentChannelSandboxExec>;

const OutputTail = boundedText(SANDBOX_LIMITS.outputTailBytes, "output");
const ExecCommon = {
  stdout: OutputTail,
  stderr: OutputTail,
  /** True when stdout or stderr kept only its tail. */
  truncated: z.boolean(),
  durationMs: z.number().int().nonnegative(),
};

/** The outcome of an exec or a process poll/kill: finished, or still running under a process id. */
export const AgentChannelSandboxExecResponse = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("exited"), exitCode: z.number().int(), ...ExecCommon }),
  z.strictObject({ status: z.literal("running"), processId: SandboxProcessId, ...ExecCommon }),
]);
export type AgentChannelSandboxExecResponse = z.infer<typeof AgentChannelSandboxExecResponse>;

/** `POST /agent-channel/v1/sandbox/process`: poll or kill a process an exec yielded. */
export const AgentChannelSandboxProcess = z.strictObject({
  ...TurnRef,
  processId: SandboxProcessId,
  action: z.enum(["poll", "kill"]),
});
export type AgentChannelSandboxProcess = z.infer<typeof AgentChannelSandboxProcess>;

export const SandboxFileEncoding = z.enum(["utf8", "base64"]);
export type SandboxFileEncoding = z.infer<typeof SandboxFileEncoding>;

/** `POST /agent-channel/v1/sandbox/read`: a byte range of one file (text as utf8, anything else as base64). */
export const AgentChannelSandboxRead = z.strictObject({
  ...TurnRef,
  path: SandboxFilePath,
  offset: z.number().int().nonnegative().optional(),
  limit: z.number().int().min(1).max(SANDBOX_LIMITS.readMaxBytes).optional(),
});
export type AgentChannelSandboxRead = z.infer<typeof AgentChannelSandboxRead>;

export const AgentChannelSandboxReadResponse = z.object({
  path: SandboxFilePath,
  content: z.string().max(Math.ceil(SANDBOX_LIMITS.readMaxBytes / 3) * 4),
  encoding: SandboxFileEncoding,
  /** The whole file's size. */
  size: z.number().int().nonnegative(),
  truncated: z.boolean(),
});
export type AgentChannelSandboxReadResponse = z.infer<typeof AgentChannelSandboxReadResponse>;

export const SandboxWriteMode = z.enum(["create", "overwrite", "append"]);
export type SandboxWriteMode = z.infer<typeof SandboxWriteMode>;

/** `POST /agent-channel/v1/sandbox/write`: text into one file; `create` refuses an existing file. */
export const AgentChannelSandboxWrite = z.strictObject({
  ...TurnRef,
  path: SandboxFilePath,
  content: boundedText(SANDBOX_LIMITS.writeMaxBytes, "content"),
  mode: SandboxWriteMode,
});
export type AgentChannelSandboxWrite = z.infer<typeof AgentChannelSandboxWrite>;

export const AgentChannelSandboxWriteResponse = z.object({
  path: SandboxFilePath,
  size: z.number().int().nonnegative(),
});
export type AgentChannelSandboxWriteResponse = z.infer<typeof AgentChannelSandboxWriteResponse>;

/** One entry of a folder listing. `size` is null for folders. */
export const SandboxFileEntry = z.object({
  path: SandboxFilePath,
  name: z.string().min(1).max(255),
  kind: z.enum(["file", "dir"]),
  size: z.number().int().nonnegative().nullable(),
  modifiedAt: IsoDateTime,
  /** Dot files and folders (shown collapsed by the UI). */
  hidden: z.boolean(),
});
export type SandboxFileEntry = z.infer<typeof SandboxFileEntry>;

/** A folder listing: at most 500 entries, `more` counts the rest. */
export const SandboxFileList = z.object({
  path: SandboxRelativePath,
  entries: z.array(SandboxFileEntry).max(SANDBOX_LIMITS.listMaxEntries),
  more: z.number().int().nonnegative(),
});
export type SandboxFileList = z.infer<typeof SandboxFileList>;

/** `POST /agent-channel/v1/sandbox/list`: one folder (`""` = the workspace root). */
export const AgentChannelSandboxList = z.strictObject({ ...TurnRef, path: SandboxRelativePath });
export type AgentChannelSandboxList = z.infer<typeof AgentChannelSandboxList>;

/** `POST /agent-channel/v1/sandbox/delete`: a file, or a folder with `recursive`. Never the root. */
export const AgentChannelSandboxDelete = z.strictObject({
  ...TurnRef,
  path: SandboxFilePath,
  recursive: z.boolean().optional(),
});
export type AgentChannelSandboxDelete = z.infer<typeof AgentChannelSandboxDelete>;

export const AgentChannelSandboxDeleteResponse = z.object({
  path: SandboxFilePath,
  /** Files and folders removed. */
  deleted: z.number().int().nonnegative(),
});
export type AgentChannelSandboxDeleteResponse = z.infer<typeof AgentChannelSandboxDeleteResponse>;

/** `POST /agent-channel/v1/sandbox/share`: a workspace file becomes an attachment of the turn's conversation. */
export const AgentChannelSandboxShare = z.strictObject({ ...TurnRef, path: SandboxFilePath });
export type AgentChannelSandboxShare = z.infer<typeof AgentChannelSandboxShare>;

export const AgentChannelSandboxShareResponse = z.object({
  attachmentId: Id,
  name: z.string().min(1).max(255),
  size: z.number().int().nonnegative(),
});
export type AgentChannelSandboxShareResponse = z.infer<typeof AgentChannelSandboxShareResponse>;

/**
 * `POST /agent-channel/v1/sandbox/import`: a conversation attachment copied into the workspace, only when the
 * conversation's audience already covers the workspace's (F-8, `audience_narrower` otherwise). No path = `downloads/`.
 */
export const AgentChannelSandboxImport = z.strictObject({
  ...TurnRef,
  attachmentId: Id,
  path: SandboxFilePath.optional(),
});
export type AgentChannelSandboxImport = z.infer<typeof AgentChannelSandboxImport>;

export const AgentChannelSandboxImportResponse = z.object({
  path: SandboxFilePath,
  size: z.number().int().nonnegative(),
});
export type AgentChannelSandboxImportResponse = z.infer<typeof AgentChannelSandboxImportResponse>;

/** What a person sees when opening a file on the bot page (D-04). Images are fetched through the API, never inline. */
export const SandboxPreviewImageType = z.enum(["image/png", "image/jpeg", "image/gif", "image/webp"]);
export type SandboxPreviewImageType = z.infer<typeof SandboxPreviewImageType>;

/**
 * A sandbox file's version (07.25-15, D-09, D-27): the lower-case sha256 hex of its bytes, the value sandboxd's
 * `filesSha` reports and a conditional write compares. (The same shape as `Sha256Hex` below, which is declared later.)
 */
const SandboxFileVersion = z.string().regex(/^[0-9a-f]{64}$/, "a lower-case sha256");

export const SandboxFilePreview = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("text"),
    /** The whole file, up to the people's edit limit (07.25-15: text is editable where it lives, D-09). */
    text: boundedText(SANDBOX_LIMITS.writeMaxBytes, "preview"),
    size: z.number().int().nonnegative(),
    modifiedAt: IsoDateTime,
    /** The sha256 of exactly these bytes: what a write sends back as `expectedVersion`. */
    version: SandboxFileVersion,
  }),
  z.object({
    kind: z.literal("image"),
    mimeType: SandboxPreviewImageType,
    size: z.number().int().nonnegative().max(SANDBOX_LIMITS.previewImageMaxBytes),
    modifiedAt: IsoDateTime,
  }),
  z.object({ kind: z.literal("too_large"), size: z.number().int().nonnegative(), modifiedAt: IsoDateTime }),
  z.object({ kind: z.literal("binary"), size: z.number().int().nonnegative(), modifiedAt: IsoDateTime }),
]);
export type SandboxFilePreview = z.infer<typeof SandboxFilePreview>;

/**
 * `PUT /agents/:id/sandbox/files/content`: a person replaces a text file of the bot's sandbox (07.25-15). 07.25 D-09,
 * D-27: a write lands only on the version the person read (`expectedVersion`, compared inside sandboxd's files helper),
 * else 409 `sandbox_version_conflict { currentVersion }` and nothing is written. D-26: text that looks like it holds a
 * secret is refused with 422 `secret_detected` until it is re-sent with `acknowledgeSecrets: true`. D-38: a path is
 * workspace-relative, never a host path. `content` is capped in UTF-16 units here; the route re-checks UTF-8 bytes
 * against `SANDBOX_LIMITS.writeMaxBytes` (413 `text_too_large`).
 */
export const SandboxTextWrite = z.strictObject({
  path: SandboxFilePath,
  content: z.string().max(SANDBOX_LIMITS.writeMaxBytes),
  expectedVersion: SandboxFileVersion,
  acknowledgeSecrets: z.boolean().optional(),
});
export type SandboxTextWrite = z.infer<typeof SandboxTextWrite>;

/** The file's new version (the sha256 of the bytes written) and its size in bytes. */
export const SandboxTextWriteResponse = z.object({
  version: SandboxFileVersion,
  size: z.number().int().nonnegative(),
});
export type SandboxTextWriteResponse = z.infer<typeof SandboxTextWriteResponse>;

/**
 * `POST /agents/:id/sandbox/files/move`: a person renames or moves one file or folder inside the bot's workspace
 * (07.25-15, D-22, D-38). Never over an existing entry (409 `sandbox_target_exists`), never out of the workspace.
 */
export const SandboxMove = z.strictObject({ from: SandboxFilePath, to: SandboxFilePath });
export type SandboxMove = z.infer<typeof SandboxMove>;

/** The moved entry's new workspace-relative path. */
export const SandboxMoveResponse = z.object({ path: SandboxFilePath });
export type SandboxMoveResponse = z.infer<typeof SandboxMoveResponse>;

// ---------------------------------------------------------------- organization settings (D-09, D-12)

/** The most sandboxes, and the most browsers, an organization may run at once (ADR-0136). The server's memory is the real limit. */
export const SANDBOX_CONTAINERS_MAX = 1_000;

export const SandboxLimitsSettings = z.object({
  maxSandboxes: z.number().int().min(0).max(SANDBOX_CONTAINERS_MAX),
  maxBrowsers: z.number().int().min(0).max(SANDBOX_CONTAINERS_MAX),
  cpuMinutesPerDay: z.number().int().min(1).max(100_000),
  diskPerBotMb: z.number().int().min(64).max(102_400),
  diskTotalMb: z.number().int().min(64).max(1_048_576),
});
export type SandboxLimitsSettings = z.infer<typeof SandboxLimitsSettings>;

const PersonRef = z.object({ id: Id, displayName: z.string() });

/**
 * Settings › Sandbox & Browser. `enabled` is the organization switch (D-12, off by default: nothing runs anywhere while
 * it is off); `killed` is the admins' kill switch, set by `POST /sandbox/kill` and cleared by `POST /sandbox/resume`.
 */
export const SandboxSettings = z.object({
  enabled: z.boolean(),
  sandboxEgress: SandboxEgressMode,
  browserEgress: SandboxEgressMode,
  allowHosts: z.array(AllowHost).max(SANDBOX_LIMITS.allowHostsMax),
  limits: SandboxLimitsSettings,
  browserSessionMaxDays: z.number().int().min(1).max(90),
  killed: z.object({ at: IsoDateTime, by: PersonRef.nullable() }).nullable(),
  version: z.number().int().nonnegative(),
  /** null = no row saved yet (the defaults apply). */
  updatedAt: IsoDateTime.nullable(),
});
export type SandboxSettings = z.infer<typeof SandboxSettings>;

/** Defaults when an organization has no `sandbox_policies` row (mirrors plan 02's column defaults). */
export const DEFAULT_SANDBOX_SETTINGS: Omit<SandboxSettings, "version" | "updatedAt"> = {
  enabled: false,
  sandboxEgress: "allowlist",
  browserEgress: "public",
  allowHosts: [],
  limits: {
    maxSandboxes: 40,
    maxBrowsers: 20,
    cpuMinutesPerDay: 600,
    diskPerBotMb: 2048,
    diskTotalMb: 51_200,
  },
  browserSessionMaxDays: 30,
  killed: null,
};

/** `PUT /api/v1/sandbox/settings`: the version read (409 `settings_version_conflict` otherwise) and ≥ 1 change. */
export const UpdateSandboxSettingsRequest = z
  .strictObject({
    expectedVersion: z.number().int().nonnegative(),
    enabled: z.boolean().optional(),
    sandboxEgress: SandboxEgressMode.optional(),
    browserEgress: SandboxEgressMode.optional(),
    allowHosts: z.array(AllowHost).max(SANDBOX_LIMITS.allowHostsMax).optional(),
    limits: SandboxLimitsSettings.optional(),
    browserSessionMaxDays: z.number().int().min(1).max(90).optional(),
  })
  .refine(
    (v) => Object.keys(v).some((k) => k !== "expectedVersion" && v[k as keyof typeof v] !== undefined),
    {
      message: "Change at least one setting",
    },
  );
export type UpdateSandboxSettingsRequest = z.infer<typeof UpdateSandboxSettingsRequest>;

/** The isolation level in use, shown in Settings (D-01, D-11, D-14). */
export const SandboxIsolationInfo = z.object({
  status: z.enum(["ok", "service_down", "docker_too_old"]),
  runtime: SandboxRuntime.nullable(),
  dockerVersion: z.string().max(64).nullable(),
  running: z.object({ sandboxes: z.number().int().nonnegative(), browsers: z.number().int().nonnegative() }),
  /** D-14: Chromium's sandbox posture; null while no browser has started or sandboxd is down. */
  browserSandbox: BrowserSandboxMode.nullable().default(null),
});
export type SandboxIsolationInfo = z.infer<typeof SandboxIsolationInfo>;

/** `GET /api/v1/sandbox/settings`. */
export const SandboxSettingsView = z.object({
  settings: SandboxSettings,
  isolation: SandboxIsolationInfo,
  usage: z.object({
    cpuMinutesToday: z.number().nonnegative(),
    diskBytesTotal: z.number().int().nonnegative(),
  }),
});
export type SandboxSettingsView = z.infer<typeof SandboxSettingsView>;

/** Which switch keeps a bot's sandbox from starting: the organization's, its kill switch, or the bot's own. */
export const SandboxBlocked = z.enum(["org_off", "killed", "bot_off"]);
export type SandboxBlocked = z.infer<typeof SandboxBlocked>;

/**
 * `GET /api/v1/agents/:id/sandbox`: the bot page's Sandbox tab header (R4). `blocked` and `viewerCan.settings`
 * (ADR-0155) are optional so an installed desktop still reads an older server: without them the page explains nothing
 * and offers nothing. A blocked sandbox keeps its files, which still list.
 */
export const SandboxStatusView = z.object({
  agentId: Id,
  state: SandboxState,
  runtime: SandboxRuntime.nullable(),
  lastActiveAt: IsoDateTime.nullable(),
  diskBytes: z.number().int().nonnegative(),
  diskQuotaBytes: z.number().int().nonnegative(),
  cpuMsToday: z.number().int().nonnegative(),
  org: z.object({ cpuMinutesToday: z.number().nonnegative(), cpuMinutesPerDay: z.number().int().positive() }),
  limits: z.object({
    cpus: z.number().positive(),
    memoryBytes: z.number().int().positive(),
    pids: z.number().int().positive(),
    idleStopMinutes: z.number().int().positive(),
  }),
  /** Approved sandbox packages installed in this bot's sandbox. */
  packages: z.number().int().nonnegative(),
  teamBot: z.boolean(),
  stopReason: SandboxStopReason.nullable(),
  blocked: SandboxBlocked.nullable().optional(),
  viewerCan: z.object({
    files: z.boolean(),
    control: z.boolean(),
    /** Whether the viewer may open the organization's Sandbox & Browser settings. */
    settings: z.boolean().optional(),
  }),
});
export type SandboxStatusView = z.infer<typeof SandboxStatusView>;

// ---------------------------------------------------------------- turn activity (R2, UI-SPEC Surface 5)

/** What a step did, as the chat shows it ("Ran …", "Opened …", "Blocked …"). */
export const ActivityVerb = z.enum([
  "searched",
  "fetched",
  "read_memory",
  "wrote_memory",
  "called",
  "posted_card",
  "asked",
  "scheduled",
  "started_session",
  "consulted",
  "sent_file",
  "used_tool",
  "thought",
  "ran",
  "checked_process",
  "stopped_process",
  "read",
  "listed",
  "wrote",
  "deleted",
  "shared",
  "imported",
  "opened",
  "read_page",
  "screenshot",
  "clicked",
  "typed",
  "chose",
  "pressed",
  "scrolled",
  /** ADR-0167: the publication was approved and its files wait next to the page. Nothing is posted yet. */
  "prepared_post",
  "attached",
  "waited",
  "asked_signin",
  "closed",
  "blocked_egress",
  "blocked",
  "paused",
]);
export type ActivityVerb = z.infer<typeof ActivityVerb>;

/**
 * One confined call of a turn, composed by the API from the call it decided. Every string is masked server-side
 * (07.5 `maskForDisplay`), paths are relative to `/workspace`, sites are hosts only; typed text is never shown.
 */
export const ActivityStep = z.object({
  id: z.string().min(1).max(64),
  tool: z.string().min(1).max(64),
  verb: ActivityVerb,
  /** Masked: a relative path, a host, a short command or an element name. */
  target: z.string().max(200),
  outcome: z.object({
    kind: z.enum(["ok", "error", "running", "approval", "blocked", "waiting_approval", "failed", "refused"]),
    approvalId: Id.optional(),
    /** A `SandboxRefusal` / `BrowserRefusal` or approval code, when there is one. */
    code: z.string().max(64).nullable(),
    exitCode: z.number().int().nullable(),
    durationMs: z.number().int().nonnegative().nullable(),
  }),
  /** The step ran with a member's sealed browser session loaded. */
  signedIn: z.boolean(),
  contextId: Id.nullable(),
  /**
   * 07.8-22 (additive): whether the step's page is still open, computed when the reply is served (never stored), so a
   * reader sees `Watch` only while there is something to watch. Absent on steps without a page.
   */
  contextOpen: z.boolean().optional(),
  /** The approval card's message route while the step waits for one. */
  approvalMessageRoute: z.string().max(500).nullable(),
  /** Exec only: the masked command, its folder, exit code and the last lines of output (≤ 4 KB). */
  details: z
    .object({
      command: z.string().max(2000).optional(),
      cwd: z.string().max(SANDBOX_LIMITS.pathMaxChars).optional(),
      exitCode: z.number().int().optional(),
      outputTail: boundedText(SANDBOX_LIMITS.activityOutputBytes, "output tail").optional(),
    })
    .nullable(),
});
export type ActivityStep = z.infer<typeof ActivityStep>;

/** A turn's activity: at most 50 steps (`more` counts the rest), whether it still runs and what it does now. */
export const BotTurnActivity = z.object({
  startedAt: IsoDateTime.optional(),
  durationMs: z.int().nonnegative().optional(),
  reasoning: z.strictObject({ text: z.string().max(2000), seconds: z.int().nonnegative() }).optional(),
  filesChanged: z.int().nonnegative().nullable().optional(),
  eventId: Id,
  steps: z.array(ActivityStep).max(SANDBOX_LIMITS.activityStepsMax),
  more: z.number().int().nonnegative(),
  running: z.boolean(),
  current: z.string().max(80).nullable(),
  /**
   * 07.8-21 (WINDOWS #265): the person the bot acted for in this turn (the asker), so sign-in and paused rows say
   * "Asked you" / "Asked Sam". Every reader of the reply already sees who asked. Optional: older snapshots have none.
   */
  requester: z
    .object({ id: Id, displayName: z.string().max(200) })
    .nullable()
    .optional(),
});
export type BotTurnActivity = z.infer<typeof BotTurnActivity>;

/** Streamed to the conversation's readers while the turn runs; the reply message then carries `activity`. */
export const TurnActivityEvent = z.object({
  type: z.literal("turn.activity"),
  conversationId: Id,
  threadRootMessageId: Id.nullable(),
  agentId: Id,
  activity: BotTurnActivity,
});
export type TurnActivityEvent = z.infer<typeof TurnActivityEvent>;

// ---------------------------------------------------------------- sandbox packages (P-12; ADR-0011's model)

export const SandboxPackageSource = z.enum(["npm", "pypi", "debian", "clawhub"]);
export type SandboxPackageSource = z.infer<typeof SandboxPackageSource>;

/** Lower-case hex sha256. */
export const Sha256Hex = z.string().regex(/^[0-9a-f]{64}$/, "a lower-case sha256");
export type Sha256Hex = z.infer<typeof Sha256Hex>;

/**
 * An exact package name of any source: an optional npm scope, then letters, digits and `._+-`, starting with a letter or
 * digit (no spaces, paths, flags or shell syntax).
 */
export const SandboxPackageName = z
  .string()
  .min(1)
  .max(214)
  .regex(/^(@[a-z0-9][a-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._+-]*$/, "a package name");
export type SandboxPackageName = z.infer<typeof SandboxPackageName>;

/** An exact version (npm, PEP 440 and Debian shapes), never a range or a wildcard. */
export const SandboxPackageVersion = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9.+:~_-]*$/, "an exact version");
export type SandboxPackageVersion = z.infer<typeof SandboxPackageVersion>;

/** One resolved dependency with its integrity: npm `sha512-<base64>` or `sha256:<hex>` (PyPI, Debian, ClawHub). */
export const PackageTreeEntry = z.object({
  name: SandboxPackageName,
  version: SandboxPackageVersion,
  integrity: z
    .string()
    .regex(/^(sha512-[A-Za-z0-9+/]{86}==|sha256:[0-9a-f]{64})$/, "sha512 or sha256 integrity"),
});
export type PackageTreeEntry = z.infer<typeof PackageTreeEntry>;

/**
 * One entry of a tree as sandboxd resolved it (07.8-18, WINDOWS #233): like `PackageTreeEntry`, but a well-formed npm
 * `sha1-<base64>` integrity is also carried, so an old lockfile whose dependencies have only sha1 reaches the API, which
 * scores the package `refuse` with a reason (sha1 cannot pin it) instead of failing the parse. Nothing with sha1 is
 * ever approved or installed.
 */
export const ReviewedTreeEntry = z.object({
  name: SandboxPackageName,
  version: SandboxPackageVersion,
  integrity: z
    .string()
    .regex(
      /^(sha512-[A-Za-z0-9+/]{86}==|sha256:[0-9a-f]{64}|sha1-[A-Za-z0-9+/]{27}=)$/,
      "sha512, sha256 or sha1 integrity",
    ),
});
export type ReviewedTreeEntry = z.infer<typeof ReviewedTreeEntry>;

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The canonical text of a dependency tree: entries sorted by (name, version, integrity) by code unit, serialised as
 * `[{name, version, integrity}, …]`. The API and sandboxd hash it with `node:crypto` sha256 into `treeSha256`;
 * contracts take no crypto dependency.
 */
export function packageTreeCanonical(entries: readonly (PackageTreeEntry | ReviewedTreeEntry)[]): string {
  const sorted = [...entries].sort(
    (x, y) => cmp(x.name, y.name) || cmp(x.version, y.version) || cmp(x.integrity, y.integrity),
  );
  return JSON.stringify(sorted.map((e) => ({ name: e.name, version: e.version, integrity: e.integrity })));
}

export const SandboxPackageRisk = z.enum(["low", "medium", "high", "refuse"]);
export type SandboxPackageRisk = z.infer<typeof SandboxPackageRisk>;

/** `POST /api/v1/sandbox/packages/review`. */
export const ReviewSandboxPackageRequest = z.strictObject({
  source: SandboxPackageSource,
  name: SandboxPackageName,
  version: SandboxPackageVersion,
});
export type ReviewSandboxPackageRequest = z.infer<typeof ReviewSandboxPackageRequest>;

/** The review sheet; `reviewToken` binds (source, name, version, sha256, treeSha256). */
export const SandboxPackageReview = z.object({
  source: SandboxPackageSource,
  name: SandboxPackageName,
  version: SandboxPackageVersion,
  sha256: Sha256Hex,
  sizeBytes: z.number().int().nonnegative(),
  license: z.string().max(100).nullable(),
  publisher: z.string().max(200).nullable(),
  hasInstallScript: z.boolean(),
  dependencyCount: z.number().int().min(0).max(SANDBOX_LIMITS.packageTreeMaxEntries),
  treeSha256: Sha256Hex,
  risk: SandboxPackageRisk,
  riskReasons: z.array(z.string().max(200)).max(10),
  reviewToken: z.string().min(1).max(2048),
});
export type SandboxPackageReview = z.infer<typeof SandboxPackageReview>;

/** `POST /api/v1/sandbox/packages`: approve a review; a high risk needs the typed acknowledgement. */
export const ApproveSandboxPackageRequest = z.strictObject({
  reviewToken: z.string().min(1).max(2048),
  acknowledge: z.literal("install anyway").optional(),
});
export type ApproveSandboxPackageRequest = z.infer<typeof ApproveSandboxPackageRequest>;

/** `PATCH /api/v1/sandbox/packages/:id`: at least one change. */
export const UpdateSandboxPackageRequest = z
  .strictObject({ enabled: z.boolean().optional(), personalAllowed: z.boolean().optional() })
  .refine((v) => v.enabled !== undefined || v.personalAllowed !== undefined, {
    message: "Change at least one setting",
  });
export type UpdateSandboxPackageRequest = z.infer<typeof UpdateSandboxPackageRequest>;

/** One approved package. `changedUpstream`: a re-resolution or an install found a different tree (refused). */
export const SandboxPackage = z.object({
  id: Id,
  source: SandboxPackageSource,
  name: SandboxPackageName,
  version: SandboxPackageVersion,
  sha256: Sha256Hex,
  dependencyCount: z.number().int().min(0).max(SANDBOX_LIMITS.packageTreeMaxEntries),
  treeSha256: Sha256Hex,
  risk: SandboxPackageRisk,
  enabled: z.boolean(),
  personalAllowed: z.boolean(),
  installedIn: z.number().int().nonnegative(),
  installing: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  changedUpstream: z.boolean(),
  newerVersion: z.string().max(128).nullable(),
  approvedBy: PersonRef.nullable(),
  approvedAt: IsoDateTime,
});
export type SandboxPackage = z.infer<typeof SandboxPackage>;

export const SandboxPackageList = z.object({
  items: z.array(SandboxPackage).max(200),
  viewerCan: z.object({ manage: z.boolean() }),
});
export type SandboxPackageList = z.infer<typeof SandboxPackageList>;

/** Activity is an API vocabulary. A tool name, plugin metadata or call argument is never display copy. */
export const TOOL_ACTIVITY: Readonly<Record<string, readonly [ActivityVerb, string]>> = {
  web_search: ["searched", "the web"],
  web_fetch: ["fetched", "a web page"],
  ocw_web_search: ["searched", "the web"],
  ocw_web_read: ["fetched", "a web page"],
  ocw_search: ["searched", "the workspace"],
  ocw_recall: ["searched", "past conversations"],
  ocw_memory_search: ["searched", "memory"],
  ocw_research_start: ["posted_card", "a research task"],
  ocw_research_plan: ["used_tool", "the research plan"],
  ocw_research_note: ["used_tool", "research notes"],
  ocw_research_finish: ["used_tool", "the research report"],
  ocw_memory_read: ["read_memory", "a memory file"],
  ocw_memory_list: ["read_memory", "memory"],
  ocw_memory_save: ["wrote_memory", "a note"],
  ocw_memory_write: ["wrote_memory", "a memory file"],
  ocw_memory_propose: ["posted_card", "a memory change"],
  ocw_ask: ["asked", "a question"],
  ocw_agent_card: ["posted_card", "a card"],
  ocw_board_card: ["posted_card", "a board card"],
  ocw_notice: ["used_tool", "notifications"],
  ocw_watch_report: ["used_tool", "what it found"],
  ocw_pulse_report: ["used_tool", "what matters now"],
  ocw_pulse: ["used_tool", "Pulse"],
  ocw_reminder_create: ["scheduled", "a reminder"],
  ocw_reminder_list: ["used_tool", "reminders"],
  ocw_reminder_cancel: ["used_tool", "reminders"],
  ocw_automation_manage: ["used_tool", "scheduled work"],
  ocw_teammate: ["used_tool", "messages with colleagues"],
  ocw_computer: ["posted_card", "your computer"],
  ocw_work_status: ["used_tool", "work status"],
  ocw_work_zone_read: ["used_tool", "Work Zone sessions"],
  ocw_work_zone_control: ["used_tool", "a Work Zone session"],
  ocw_approval_answer: ["used_tool", "a waiting approval"],
  ocw_settings: ["used_tool", "settings"],
  ocw_apps: ["used_tool", "a mini app"],
  ocw_app_data: ["used_tool", "a mini app's data"],
  ocw_work_session_start: ["started_session", "a Work Zone session"],
  ocw_start_work_zone: ["posted_card", "a session proposal"],
  ocw_work_project_targets: ["used_tool", "project locations"],
  ocw_work_project_create: ["posted_card", "a new project"],
  ocw_work_project_update: ["posted_card", "a project update"],
  ocw_consult_agent: ["consulted", "another agent"],
  ocw_file_send: ["sent_file", "a file"],
  ocw_attachment_read: ["read", "an attachment"],
  ocw_connector_call: ["called", "a connector"],
  ocw_connector_list: ["used_tool", "the connector list"],
  ocw_http_request: ["called", "a service"],
  ocw_connector_find: ["searched", "available connectors"],
  ocw_skill_find: ["searched", "the Tandem skill catalog"],
  ocw_skill_read: ["read", "a skill"],
  ocw_skill_draft: ["posted_card", "a skill draft"],
  ocw_api_draft: ["posted_card", "a connection draft"],
  ocw_chat_open: ["opened", "a chat"],
  ocw_automation_propose: ["posted_card", "a schedule"],
};
export function activityForTool(tool: string): { verb: ActivityVerb; target: string } {
  const item = Object.hasOwn(TOOL_ACTIVITY, tool) ? TOOL_ACTIVITY[tool] : undefined;
  return item ? { verb: item[0], target: item[1] } : { verb: "used_tool", target: "a tool" };
}
