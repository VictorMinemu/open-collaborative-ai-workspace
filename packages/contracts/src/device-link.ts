import { z } from "zod";
import {
  AccountPoolPreview,
  AccountUsageSnapshot,
  ClaudeSetupToken,
  POOL_LIMITS,
  PoolLabel,
  PoolLimitReason,
  PoolProvider,
  PoolSignInErrorCode,
} from "./account-pool";
import { LiveInputFrame } from "./browser";
import { SessionChildCall, SessionChildResult } from "./child-sessions";
import { Id, IsoDateTime, RelativePath } from "./common";
import { DeviceHostKind, RuntimeInfo } from "./device";
import { DeviceProof, DeviceSocketChallenge } from "./device-pairing";
import { FolderCapabilities, FolderCommand, FolderExecution } from "./folder-transfer";
import { ModelProxyCredential } from "./model-proxy";
import { OCW_MCP_PROTOCOL, OcwMcpCall, OcwMcpResponse, OcwMcpScope } from "./ocw-mcp";
import {
  InstallMethod,
  RuntimeBuild,
  RuntimeCompatibilityManifest,
  RuntimeMaintenanceStatus,
  RuntimeSelfStatus,
  RuntimeUpdateOutcome,
  RuntimeUpdateOutputText,
  RuntimeUpdatesLevel,
  RuntimeUpdatesLevelSource,
  RuntimeUpdateTarget,
  RuntimeUpdateTrigger,
  RuntimeVersion,
} from "./runtime-maintenance";
import { RuntimeUsageCapability, RuntimeUsageGrant, RuntimeUsageReceipt } from "./runtime-usage";
import { redactSecrets } from "./sensitive-data";
import {
  AssistantResend,
  AssistantSegment,
  CheckoutGeneration,
  PermissionMode,
  RuntimeId,
  SessionEvent,
} from "./session-events";
import { ContextWindow, EffortLevel, RuntimeCatalog, SessionSettingsPatch } from "./session-settings";
import { TITLE_PROMPT_MAX_CHARS } from "./session-title";
import { SkillName } from "./skills";
import {
  BrowserOrigin,
  SessionBrowserGrant,
  WorkBrowserAction,
  WorkBrowserEventKind,
  WorkBrowserLaunchFailure,
  WorkBrowserRefusal,
  WorkBrowserStorageState,
} from "./work-browser";
import {
  ConnectorBridgeCapabilityField,
  ConnectorBridgeGrantField,
  ConnectorCallFrame,
  ConnectorResultFrame,
  ConnectorRevokeFrame,
} from "./work-connectors";
import {
  CloneUrl,
  DeviceFolderList,
  FolderSlug,
  RelativeFolder,
  WORK_PROJECT_LIMITS,
  WorkProjectCreationError,
} from "./work-projects";
import { WORK_PROMPT_MAX_ATTACHMENTS } from "./work-prompt-files";
import {
  BOT_FILE_LIMITS,
  canonicalFileName,
  isWindowsReservedName,
  WorkSessionFilePath,
  workSessionFilePathRefusal,
} from "./work-session-files";
import {
  NamingRules,
  SessionRenameRefusal,
  SessionSettleRefusal,
  SessionToolsGrantField,
} from "./work-session-tools";
import { DeviceTerminalReport, TerminalFrame, TerminalReportFrame } from "./work-terminals";
import { CloneHostEntry } from "./work-zone-policy";

/**
 * Device Link protocol: JSON frames on `GET /runtime/ws` (Authorization: Bearer <device token>).
 * The daemon connects outbound; the API never connects to devices and the daemon never listens on TCP.
 * Frames are discriminated by `type`.
 *
 * Delivery guarantees:
 * - server → device commands are persisted and redelivered (at-least-once) until acked; the daemon
 *   joins a running command or returns its recorded outcome on redelivery.
 * - device → server events carry a per-session monotonic `localSeq`; the server ignores any event whose
 *   `localSeq` is not greater than the last one it stored for that session (offline-log replay dedupe).
 */

export { DEVICE_LINK_PROTOCOL_VERSION } from "./device-pairing";

/** The two pre-hello messages are deliberately outside the replayable application unions. */
export const DEVICE_SOCKET_PROOF_TIMEOUT_MS = 10_000;
export const DEVICE_SOCKET_PROOF_MAX_BYTES = 2048;
export const SocketChallengeFrame = z.strictObject({
  type: z.literal("socket.challenge"),
  challenge: DeviceSocketChallenge,
});
export type SocketChallengeFrame = z.infer<typeof SocketChallengeFrame>;
export const SocketProofFrame = z.strictObject({
  type: z.literal("socket.proof"),
  challengeId: DeviceSocketChallenge.shape.challengeId,
  proof: DeviceProof,
});
export type SocketProofFrame = z.infer<typeof SocketProofFrame>;

/** Both peers must opt in. The deadline bounds a single connection's inventory exchange. */
export const DEVICE_RESUME_VERSION = 1;
export const DEVICE_RESUME_TIMEOUT_MS = 10_000;
export const DEVICE_RESUME_MAX_SESSIONS = 1000;
/** One optional suspend per signed connection. Never wait indefinitely for the receipt. */
export const DEVICE_PARK_VERSION = 1;
export const DEVICE_PARK_TIMEOUT_MS = 3_000;
export const DEVICE_EVENT_RECEIPTS_VERSION = 1;
/** A separate offer echoed in welcome, valid for only the current socket. */
export const DEVICE_CHECKOUT_VERSION = 1;

/** Lookup and reference delivery are separate offers. Neither enables prompt uploads. */
export const DEVICE_SESSION_FILES_VERSION = 1;
export const DEVICE_SESSION_ARTIFACTS_VERSION = 1;
export const DEVICE_PROMPT_FILE_REFS_VERSION = 1;
export const SESSION_FILE_LOOKUP_LIMITS = {
  maxFiles: 20,
  maxBytes: 32_768,
  maxPrefixChars: 256,
  deadlineMs: 5_000,
  selectionMs: 300_000,
} as const;

/** A label and a short-lived equality proof. No device metadata or file data crosses the link. */
export const SessionFileSelection = z.strictObject({
  path: WorkSessionFilePath.refine((path) => {
    if (workSessionFilePathRefusal(path) || /\p{Cc}/u.test(path)) return false;
    return path.split("/").every((segment) => {
      const name = canonicalFileName(segment);
      const stem = name.split(".", 1)[0]!.trimEnd();
      return (
        !name.startsWith(".") &&
        !workSessionFilePathRefusal(name) &&
        !isWindowsReservedName(stem) &&
        !["conin$", "conout$", "clock$"].includes(stem)
      );
    });
  }),
  identity: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  expiresAt: z.iso.datetime().max(32),
});
export type SessionFileSelection = z.infer<typeof SessionFileSelection>;

const fileCorrelation = {
  requestId: z.uuid(),
  sessionId: z.uuid(),
  checkoutGeneration: CheckoutGeneration,
  deadline: z.iso.datetime().max(32),
};
export const SessionFilesQueryFrame = z.strictObject({
  type: z.literal("session.files.query"),
  ...fileCorrelation,
  query: z.discriminatedUnion("kind", [
    z.strictObject({
      kind: z.literal("search"),
      // A partial final component may end in a dot or space. Directory components must be complete.
      prefix: z
        .string()
        .max(SESSION_FILE_LOOKUP_LIMITS.maxPrefixChars)
        .refine(
          (prefix) =>
            WorkSessionFilePath.safeParse(`${prefix}_`).success &&
            !prefix.split("/").some((part) => part === "." || part === ".."),
        ),
    }),
    z.strictObject({ kind: z.literal("validate"), selection: SessionFileSelection }),
  ]),
});
export type SessionFilesQueryFrame = z.infer<typeof SessionFilesQueryFrame>;

export const SessionFilesResultFrame = z
  .strictObject({
    type: z.literal("session.files.result"),
    ...fileCorrelation,
    result: z.discriminatedUnion("ok", [
      z.strictObject({
        ok: z.literal(true),
        files: z.array(SessionFileSelection).max(SESSION_FILE_LOOKUP_LIMITS.maxFiles),
        truncated: z.boolean(),
      }),
      z.strictObject({ ok: z.literal(false), reason: z.literal("unavailable") }),
    ]),
  })
  .refine(
    (frame) =>
      new TextEncoder().encode(JSON.stringify(frame)).byteLength <= SESSION_FILE_LOOKUP_LIMITS.maxBytes,
  );
export type SessionFilesResultFrame = z.infer<typeof SessionFilesResultFrame>;

/**
 * Phase 07.18 (PD-04): the account pool version a daemon announces in `hello.accountPool`. The API selects a pool
 * account only for a device that sent it; an older daemon keeps running on its own login.
 */
export const DEVICE_ACCOUNT_POOL_VERSION = 1;

/**
 * Phase 07.18.1 (D-02, D-04, ADR-0057): the model proxy version a daemon announces in `hello.modelProxy`. The API sends
 * a `proxy` session account or an `account.sources` frame only to a device whose hello carried it; an older daemon
 * keeps the 07.18 path (its own login, a setup-token or a device slot).
 */
export const DEVICE_MODEL_PROXY_VERSION = 1;

/**
 * Phase 07.13 (D-19, PD-20): the Work Zone browser version a daemon announces in `hello.browser`. The API sends a
 * browser grant or a browser frame only to a device whose hello carried it; an older daemon never receives one.
 */
export const DEVICE_BROWSER_VERSION = 1;

/**
 * 07.13 (D-10, D-19, PD-20): the device can run a Work Zone browser (`version`), and its owner's LOCAL opt-in
 * (`optIn`: `ocw-runtime browser on|off` or the desktop toggle; never settable from the server or the web).
 */
export const DeviceBrowserReport = z.strictObject({
  version: z.literal(DEVICE_BROWSER_VERSION),
  optIn: z.boolean(),
});
export type DeviceBrowserReport = z.infer<typeof DeviceBrowserReport>;

/**
 * ADR-0045: the prompt-files version a daemon announces in `hello.promptFiles`. The API sends a prompt with `files`
 * only to a device that sent it: an older daemon would drop the key and run the turn without the files, so the prompt
 * is refused up front with "Update this device to attach files" (409 `runtime_too_old`).
 */
export const DEVICE_PROMPT_FILES_VERSION = 1;

/**
 * Phase 07.27 (D-23, D-58): the skills version a daemon announces in `hello.skills`. The API sends a session's skills
 * bundle (`SessionStartPayload.skills`, `SessionConfigurePayload.skills`) only to a device that sent it: an older
 * daemon gets no `skills` field and its sessions run without skills.
 */
export const DEVICE_SKILLS_VERSION = 1;
/** ADR-0135: the daemon loads the device owner's own agent setup in the turns that person writes. */
export const DEVICE_PERSONAL_SETUP_VERSION = 1;
/** ADR-0186: this daemon runs a session that can only read its project (`SessionStartPayload.readOnly`). */
export const DEVICE_READ_ONLY_VERSION = 1;

/**
 * Phase 07.27 (D-23): the `conflict(message, code)` code and its fixed sentence the API answers a Work Zone prompt with
 * while the session's skills bundle is not applied on the device yet (07.27-31). No placeholder, no id, no path.
 */
export const SKILLS_PENDING_CODE = "skills_pending";
export const SKILLS_PENDING_TEXT = "Skills are still loading on this device. Try again in a moment.";

/**
 * Phase 07.22 (D-04, D-07): the project creation version a daemon announces in `hello.projectCreate` and
 * `capabilities.projectCreate`. The API sends `project.create` only to a device that announced it with `root: true`.
 */
export const DEVICE_PROJECT_CREATE_VERSION = 1;

/**
 * 07.22 (R1): the device can create project folders under its managed root (`version`); `root` is false while no
 * managed root is set up (desktop: `~/OCW Projects` by default; service: only when its owner set one locally), `clone`
 * true when its git can copy over https safely. Set on the device only, stored by the API from hello and capabilities
 * only (never from a web route). Never a path: only whether a root is set up (principle 7).
 */
export const ProjectCreateCapability = z.strictObject({
  version: z.literal(DEVICE_PROJECT_CREATE_VERSION),
  root: z.boolean(),
  clone: z.boolean(),
});
export type ProjectCreateCapability = z.infer<typeof ProjectCreateCapability>;

/** ADR-0128: `hello.projectFolders` of a daemon that lists its folders and makes a project of one that already exists. */
export const DEVICE_PROJECT_FOLDERS_VERSION = 1;

/** 07.18 (PD-10): a Codex account slot on a device (`<ocw home>/accounts/codex/<slotId>/`). */
export const SlotId = z.uuid();
export type SlotId = z.infer<typeof SlotId>;

/**
 * 07.18 (D-02, PD-02, PD-03): the pool account one session runs on, server → device only.
 *
 * - `token`: a Claude setup-token. `device_commands.payload` stores it WITHOUT `oauthToken`; the API adds the token only
 *   to the frame it actually sends (opened from the secret store at send time, never written back), and the daemon
 *   passes it to that session only, in memory, as `CLAUDE_CODE_OAUTH_TOKEN`. Never logged, never sent back.
 * - `device_slot`: a Codex account signed in on this device (`CODEX_HOME` per slot); carries no credential.
 * - `proxy` (07.18.1, D-02, D-04): the session reaches the provider through the API's model proxy. `token` is a proxy
 *   credential minted at send time (like `oauthToken`, never stored in `device_commands.payload`), never an account
 *   credential: the account's own credential never leaves the server. Sent only to a device whose hello carried
 *   `modelProxy`; the daemon builds the base URL from its own server URL.
 */
export const SessionAccount = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("token"), accountId: Id, label: PoolLabel, oauthToken: ClaudeSetupToken }),
  z.object({ kind: z.literal("device_slot"), accountId: Id, label: PoolLabel, slotId: SlotId }),
  z.object({
    kind: z.literal("proxy"),
    accountId: Id,
    label: PoolLabel,
    provider: PoolProvider,
    token: ModelProxyCredential.shape.token,
    expiresAt: IsoDateTime,
  }),
]);
export type SessionAccount = z.infer<typeof SessionAccount>;

export const DeviceProjectAnnouncement = z.object({
  /** Opaque id chosen by the daemon; the absolute path stays in ~/.ocw/projects.json. */
  localId: z.string().min(1).max(128),
  name: z.string().min(1).max(200),
  gitRemote: z.string().max(2048).nullable(),
  defaultBranch: z.string().max(255).nullable(),
  /** False when the project folder is in no git repository (the Work Zone works without git). Absent on older devices. */
  git: z.boolean().optional(),
  /**
   * ADR-0128: a folder its owner chose for a creation the server has not confirmed to the device yet. A sync never makes
   * a project of it: only the creation's own result does, with the audience the owner chose.
   */
  unconfirmed: z.literal(true).optional(),
});
export type DeviceProjectAnnouncement = z.infer<typeof DeviceProjectAnnouncement>;

export const CommandKind = z.enum([
  "session.start",
  "prompt",
  "interrupt",
  "approval.resolve",
  "session.stop",
  "diff.request",
  /** Apply settings between turns (D-07, D-14); the device answers with a `session.settings` event. */
  "session.configure",
  /** Ask the session runtime's small model for a short title (D-18, P-15); answered by a `title.result` frame. */
  "session.title",
  /**
   * Run this device's own detected update for one runtime (Phase 07.11, D-05): payload `RuntimeUpdatePayload` only;
   * acked when accepted, the result arrives as `runtime.update.run` frames.
   */
  "runtime.update",
  /**
   * 07.17.1.1 (D-04, D-08, D-13): write one file of an active, idle session from `GET <serverUrl>/api/v1/runtime/files/
   * <command id>` under the device's own token; payload `SessionFileWritePayload` (a path and bounds, never bytes or a
   * URL). An older daemon acks `invalid command frame`, read as `runtime_too_old`.
   */
  "session.file.write",
  /**
   * 07.17.1.1 (D-03, D-04, D-08): stream one regular file of an active session to `PUT …/<command id>`; payload
   * `SessionFileReadPayload`.
   */
  "session.file.read",
  /** SessionArtifactPublishPayload, only on a signed link with a matching artifact offer. */
  "session.artifact.publish",
  /**
   * 07.18 (D-02, PD-10): sign a ChatGPT account in on this device into a new Codex slot through Codex's own device-code
   * login; payload `AccountLoginPayload`. Progress arrives as `account.login` frames. An older daemon acks `invalid
   * command frame`, read as `runtime_too_old`.
   */
  "account.login",
  /** 07.18 (PD-25): sign a Codex slot out and remove it; payload `AccountLogoutPayload`. Older daemons: as above. */
  "account.logout",
  /**
   * 07.22 (D-04, D-07): create a project folder under the device's managed root, empty or copied from Git; payload
   * `ProjectCreatePayload`. Device-level (`workSessionId` null). Answered by a `project.create.result` frame before an
   * ok ack; a failure acks `ok: false` with a `ProjectCreateErrorCode` as `error`. An older daemon acks `invalid command
   * frame`, read as `runtime_too_old`.
   */
  "project.create",
  /**
   * ADR-0128: list the folders inside one of the owner's folders; payload `FoldersListPayload`. Device-level. Answered by
   * a `folders.list.result` frame before the ack; the names are never stored.
   */
  "folders.list",
  "scratch.create",
  "scratch.convert",
  "scratch.delete",
  "folder.command",
]);
export type CommandKind = z.infer<typeof CommandKind>;

export const DIFF_FILE_LIMIT = 5000;
export const DiffFileStatus = z.enum([
  "added",
  "modified",
  "deleted",
  "renamed",
  "untracked",
  "copied",
  "unmerged",
]);
export type DiffFileStatus = z.infer<typeof DiffFileStatus>;

const DiffWireFile = z.object({
  path: z.string().max(1024),
  status: DiffFileStatus,
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  /** Previous path of a rename. */
  oldPath: z.string().max(1024).optional(),
});
// Git -z keeps paths as data, including embedded separators, control bytes and
// rename sources. Both names must be safe even when a patch will be omitted.
export const DiffPath = RelativePath.refine(
  (path) =>
    !/[\\\p{Cc}\p{Cf}\p{Cs}\u2028\u2029\uFFFD]/u.test(path) &&
    !/%[0-9a-f]{2}/i.test(path) &&
    !/[\s"'=(:]\//.test(path) &&
    path
      .split("/")
      .every(
        (part) => part !== "" && part !== "." && !/^[A-Za-z]:/.test(part) && part.toLowerCase() !== ".git",
      ) &&
    redactSecrets(path) === path,
);
const validNames = (file: z.infer<typeof DiffWireFile>) =>
  DiffPath.safeParse(file.path).success &&
  (file.oldPath === undefined || DiffPath.safeParse(file.oldPath).success);
export const DiffFile = DiffWireFile.refine(validNames);

// Validate every pathname header independently, including those beyond a
// later transport cut. A hunk's added and removed text is not a file name.
function headerPath(value: string, prefix?: "a/" | "b/") {
  let path = value;
  if (path.startsWith('"')) {
    if (path.length < 2 || !path.endsWith('"')) return false;
    // core.quotePath writes octal UTF-8 bytes. Decode each run once, without
    // replacing invalid sequences or accepting escaped ASCII separators.
    try {
      path = path.slice(1, -1).replace(/(?:\\[23][0-7]{2})+/g, (run) => {
        const bytes = new Uint8Array(run.length / 4);
        for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(run.slice(i * 4 + 1, i * 4 + 4), 8);
        return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      });
    } catch {
      return false;
    }
  }
  if (path.includes('"')) return false;
  if (prefix) {
    if (!path.startsWith(prefix)) return false;
    path = path.slice(prefix.length);
  }
  return DiffPath.safeParse(path).success;
}

function patchPair(value: string, binary: boolean) {
  const separator = binary ? " and " : " ";
  const split = binary ? value.indexOf(separator) : value.search(/ "?b\//);
  if (split < 0) return false;
  const left = value.slice(0, split);
  const right = value.slice(split + separator.length);
  if (binary ? right.includes(separator) : / "?b\//.test(right)) return false;
  return (
    ((binary && left === "/dev/null") || headerPath(left, "a/")) &&
    ((binary && right === "/dev/null") || headerPath(right, "b/"))
  );
}

export function safeDiffHeaders(patch: string) {
  for (const [line] of patch.matchAll(/[^\n]+/g)) {
    if (
      /^(?:(?:diff --(?:git|cc|combined)|(?:rename|copy) (?:from|to)|Binary files|Index:|\+\+\+|---)(?:[^\S ]|$))/.test(
        line,
      )
    )
      return false;
    if (line.startsWith("diff --git ")) {
      if (!patchPair(line.slice(11), false)) return false;
    } else if (line.startsWith("diff --cc ") || line.startsWith("diff --combined ")) {
      if (!headerPath(line.slice(line.indexOf(" ", 5) + 1))) return false;
    } else if (line.startsWith("--- ") || line.startsWith("+++ ")) {
      // Git separates a path containing spaces from an absent timestamp with a tab.
      const name = line.endsWith("\t") ? line.slice(4, -1) : line.slice(4);
      if (name !== "/dev/null" && !headerPath(name, line.startsWith("--- ") ? "a/" : "b/")) return false;
    } else if (line.startsWith("Binary files ")) {
      if (!line.endsWith(" differ") || !patchPair(line.slice(13, -7), true)) return false;
    } else {
      const match = /^(?:(?:rename|copy) (?:from|to)|Index:) (.*)$/s.exec(line);
      if (match && !headerPath(match[1]!)) return false;
    }
  }
  return true;
}

// The same response is parsed on the device link and on the viewer's HTTP path.
export const DiffPatch = z
  .string()
  .refine(
    (patch) =>
      patch.length <= DEVICE_LINK_MAX_DEVICE_FRAME_BYTES &&
      new TextEncoder().encode(patch).byteLength <= DEVICE_LINK_MAX_DEVICE_FRAME_BYTES &&
      safeDiffHeaders(patch),
  );
export const DiffBranch = DiffPath.max(255).nullable();

export type DiffFile = z.infer<typeof DiffFile>;

export const DeviceInfo = z.object({
  name: z.string().max(200),
  platform: z.string().max(32),
  arch: z.string().max(32).optional(),
  daemonVersion: z.string().max(64).optional(),
  appVersion: z.string().max(64).optional(),
  /** 07.16 (PD-18): how the daemon runs. Optional so older daemons stay on protocol v1 (absent = unknown). */
  host: DeviceHostKind.optional(),
});
export type DeviceInfo = z.infer<typeof DeviceInfo>;

// ---- device → server ----
export const WorkspaceMcpCapability = z.strictObject({
  version: z.literal(1),
  protocol: z.literal(OCW_MCP_PROTOCOL),
  runtimes: z
    .array(z.enum(["claude-code", "codex"]))
    .min(1)
    .max(2)
    .refine((items) => new Set(items).size === items.length),
});
export type WorkspaceMcpCapability = z.infer<typeof WorkspaceMcpCapability>;
export const WorkspaceMcpGrant = z.strictObject({
  version: z.literal(1),
  protocol: z.literal(OCW_MCP_PROTOCOL),
  generation: Id,
  scopes: z
    .array(OcwMcpScope)
    .min(1)
    .max(OcwMcpScope.options.length)
    .refine((items) => new Set(items).size === items.length),
});
export type WorkspaceMcpGrant = z.infer<typeof WorkspaceMcpGrant>;
export const WorkspaceMcpLease = z.strictObject({ sessionId: Id, promptId: Id, generation: Id });
export type WorkspaceMcpLease = z.infer<typeof WorkspaceMcpLease>;
export const WorkspaceMcpCallFrame = WorkspaceMcpLease.extend({
  type: z.literal("workspace.mcp.call"),
  requestId: Id,
  call: OcwMcpCall,
});
export type WorkspaceMcpCallFrame = z.infer<typeof WorkspaceMcpCallFrame>;
export const WorkspaceMcpResultFrame = WorkspaceMcpLease.extend({
  type: z.literal("workspace.mcp.result"),
  requestId: Id,
  response: OcwMcpResponse,
});
export type WorkspaceMcpResultFrame = z.infer<typeof WorkspaceMcpResultFrame>;
export const WorkspaceMcpRevokeFrame = z.strictObject({
  type: z.literal("workspace.mcp.revoke"),
  sessionId: Id,
  generation: Id,
});
export type WorkspaceMcpRevokeFrame = z.infer<typeof WorkspaceMcpRevokeFrame>;

/** Only the installed main process asks for a nonce. The signed link carries IDs alone. */
export const PROMPT_ORIGIN_ROUTE = "/api/v1/work-prompt-origins";
export const PROMPT_ORIGIN_HEADER = "x-ocw-prompt-origin";
export const PROMPT_ORIGIN_TTL_MS = 60_000;
export const PromptOriginTarget = z.string().refine((path) => {
  if (path === "/api/v1/work-sessions" || path === "/api/v1/work-sessions/launch-review") return true;
  const match = /^\/api\/v1\/work-sessions\/([^/]+)\/prompts$/.exec(path);
  return !!match && Id.safeParse(match[1]).success;
});
export const PromptOriginRequest = z.strictObject({
  deviceId: Id,
  generation: z.number().int().positive(),
  method: z.literal("POST"),
  target: PromptOriginTarget,
  operationId: Id,
  digest: z.string().regex(/^[a-f0-9]{64}$/),
});
export type PromptOriginRequest = z.infer<typeof PromptOriginRequest>;
export const PromptOriginChallenge = z.strictObject({
  challengeId: Id,
  operationId: Id,
  expiresAt: z.number().int().positive(),
});
export type PromptOriginChallenge = z.infer<typeof PromptOriginChallenge>;
export const PromptOriginConfirmFrame = z.strictObject({
  type: z.literal("prompt.origin.confirm"),
  challengeId: Id,
  operationId: Id,
});
export type PromptOriginConfirmFrame = z.infer<typeof PromptOriginConfirmFrame>;
export const PromptOriginReceiptFrame = PromptOriginConfirmFrame.extend({
  type: z.literal("prompt.origin.receipt"),
  accepted: z.boolean(),
});
export type PromptOriginReceiptFrame = z.infer<typeof PromptOriginReceiptFrame>;

/** Sort JSON object keys recursively. Sequence order, including attachment order, is significant. */
export function canonicalPromptBody(body: unknown): string {
  return JSON.stringify(body, (_, value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : value,
  );
}
export function offersPromptOrigin(hello: HelloFrame): boolean {
  return hello.device.host === "desktop" && hello.resume === 1 && hello.promptOrigin === 1;
}

/** Only the authenticated desktop that owns the current checkout can claim
 * a local editor operation. Neither direction carries any path or login ID. */
export const DEVICE_SESSION_EDITOR_VERSION = 1;
const editorDigest = z.string().regex(/^[a-f0-9]{64}$/);
export const SessionEditorClaimFrame = z.strictObject({
  type: z.literal("session.editor.claim"),
  challengeId: Id,
  operationId: Id,
  kind: z.enum(["editorAvailability", "editorOpen"]),
  editor: z.enum(["vscode", "cursor"]),
  sessionId: Id,
  checkoutGeneration: CheckoutGeneration,
  viewerDigest: editorDigest,
  selectionDigest: editorDigest,
});
export type SessionEditorClaimFrame = z.infer<typeof SessionEditorClaimFrame>;
export const SessionEditorReceiptFrame = SessionEditorClaimFrame.extend({
  type: z.literal("session.editor.receipt"),
  accepted: z.boolean(),
});
export type SessionEditorReceiptFrame = z.infer<typeof SessionEditorReceiptFrame>;
export function offersSessionEditor(hello: HelloFrame): boolean {
  return (
    hello.sessionEditor === DEVICE_SESSION_EDITOR_VERSION &&
    hello.device.host === "desktop" &&
    hello.resume === DEVICE_RESUME_VERSION &&
    hello.eventReceipts === DEVICE_EVENT_RECEIPTS_VERSION &&
    hello.checkout === DEVICE_CHECKOUT_VERSION &&
    hello.sessionFiles === DEVICE_SESSION_FILES_VERSION
  );
}

export const HelloFrame = z.object({
  /** Service daemon with the temporary-folder commands. Older daemons never receive them. */
  scratch: z.boolean().optional(),
  type: z.literal("hello"),
  usageReceipts: RuntimeUsageCapability.optional(),
  protocolVersion: z.number().int(),
  checkout: z.literal(DEVICE_CHECKOUT_VERSION).optional(),
  sessionFiles: z.literal(DEVICE_SESSION_FILES_VERSION).optional(),
  sessionEditor: z.literal(DEVICE_SESSION_EDITOR_VERSION).optional(),
  sessionArtifacts: z.literal(DEVICE_SESSION_ARTIFACTS_VERSION).optional(),
  promptFileRefs: z.literal(DEVICE_PROMPT_FILE_REFS_VERSION).optional(),
  resume: z.literal(DEVICE_RESUME_VERSION).optional(),
  promptOrigin: z.literal(1).optional(),
  /** Both peers must negotiate a prompt and attempt target before steering or replacing a turn. */
  controlTargets: z.literal(1).optional(),
  /** Support for requesting an existing prompt result without retransmitting the work. */
  promptReceipts: z.literal(1).optional(),
  park: z.literal(DEVICE_PARK_VERSION).optional(),
  /** Requires signed resume, control targets and event receipts on the same connection. */
  assistantSegments: z.literal(1).optional(),
  terminalOutput: z.literal(1).optional(),
  /** A resume can declare the last local sequence retained for each session. */
  replayBoundary: z.literal(1).optional(),
  /** Receipts require both this offer and the corresponding welcome on the current resume exchange. */
  eventReceipts: z.literal(DEVICE_EVENT_RECEIPTS_VERSION).optional(),
  device: DeviceInfo,
  runtimes: z.array(RuntimeInfo),
  /** Work session ids currently alive on the device (lets the server re-attach after a daemon restart). */
  sessions: z.array(z.string().max(128)).max(DEVICE_RESUME_MAX_SESSIONS).optional(),
  /**
   * The device owner's LOCAL full-access opt-in (ADR-0012, P-12). Optional so older daemons stay on protocol v1
   * (absent = false). Never settable from the server or the web.
   */
  fullAccessOptIn: z.boolean().optional(),
  /**
   * 07.16 (D-19): the device owner's LOCAL isolated-server mark, honoured by the API only for `service` hosts. Optional
   * so older daemons stay on protocol v1 (absent = false). Never settable from the server or the web.
   */
  isolatedServer: z.boolean().optional(),
  /**
   * 07.18 (PD-04): `DEVICE_ACCOUNT_POOL_VERSION` when the daemon can run a session on a pool account. Optional so every
   * pre-07.18 hello still parses (absent = no pool support: the API never sends that device an account).
   */
  accountPool: z.literal(DEVICE_ACCOUNT_POOL_VERSION).optional(),
  /**
   * 07.13 (D-19, PD-20): the device's browser capability and local opt-in. Optional so every pre-07.13 hello still
   * parses (absent = no browser: the API never sends that device a grant or a browser frame).
   */
  browser: DeviceBrowserReport.optional(),
  /**
   * 07.13 review MD-01: the Work Zone pages open on the device as it says hello (on every link, a reconnect of the same
   * daemon as much as a restarted one), and whether a member's sign-in is loaded in each. Ids and a flag only. The API
   * reconciles its `work_browsers` rows of this device's sessions with it: a page not listed is closed (its lease and
   * loaded sign-in cleared), a listed page with `signedIn: false` loses the sign-in the API recorded, and a listed page
   * with `signedIn: true` the API recorded no sign-in for is told `browser.close { reason: "revoked" }`. Optional:
   * without it, only the pages of sessions missing from `sessions` are closed.
   */
  browserPages: z
    .array(z.strictObject({ sessionId: z.uuid(), signedIn: z.boolean() }))
    .max(1000)
    .optional(),
  /**
   * ADR-0045: `DEVICE_PROMPT_FILES_VERSION` when the daemon copies a prompt's `files` into the working tree before the
   * turn. Optional so every older hello still parses (absent = the API never sends that device a prompt file).
   */
  promptFiles: z.literal(DEVICE_PROMPT_FILES_VERSION).optional(),
  /**
   * 07.22 (R1): announced by daemons that can create project folders. Optional so every older hello still parses
   * (absent = the API never sends that device a `project.create`).
   */
  projectCreate: ProjectCreateCapability.optional(),
  /** ADR-0128: `DEVICE_PROJECT_FOLDERS_VERSION` or later. Never folded into `projectCreate`, which is strict. */
  projectFolders: z.number().int().min(1).optional().catch(undefined),
  // Folder negotiation is independent. An unknown helper revision withholds
  // the entire extension and cannot strand this device's ordinary sessions.
  folders: FolderCapabilities.optional().catch(undefined),
  workspaceMcp: WorkspaceMcpCapability.optional(),
  /**
   * 07.42 (D-01, R-05): the daemon reads the connector bridge's frames. Absent, malformed or of a later version = no
   * bridge: the API never sends that device a connector grant. Never folded into `workspaceMcp`, which is strict.
   */
  connectorBridge: ConnectorBridgeCapabilityField,
  /**
   * 07.27 (D-23, D-58): `DEVICE_SKILLS_VERSION` (or a later version) when the daemon loads a session's skills bundle.
   * Optional so every older hello still parses (absent = the API never sends that device a `skills` field).
   */
  skills: z.number().int().min(1).optional(),
  /** ADR-0135: `DEVICE_PERSONAL_SETUP_VERSION` or later. Absent = the API never sends `personalSetup`. */
  personalSetup: z.number().int().min(1).optional().catch(undefined),
  /** ADR-0186: `DEVICE_READ_ONLY_VERSION` or later. Absent = the API starts no read-only session there. */
  readOnly: z.number().int().min(1).optional().catch(undefined),
  /**
   * 07.18.1 (D-02, ADR-0057): `DEVICE_MODEL_PROXY_VERSION` when the daemon can run a session through the API's model
   * proxy. Optional so every 07.18 hello still parses (absent = the API never sends that device a `proxy` account or an
   * `account.sources` frame).
   */
  modelProxy: z.literal(DEVICE_MODEL_PROXY_VERSION).optional(),
  /** ADR-0203: absent or unreadable = no terminals, and the API never sends that device a `terminal` frame. */
  terminals: DeviceTerminalReport.optional().catch(undefined),
});
export type HelloFrame = z.infer<typeof HelloFrame>;

export const ResumeCursor = z.strictObject({ sessionId: z.uuid(), localSeq: z.number().int().nonnegative() });
export type ResumeCursor = z.infer<typeof ResumeCursor>;

/** Confirm the live inventory on this connection only. Omitted means unknown, [] means none. */
export const ResumeFrame = z
  .strictObject({
    type: z.literal("resume"),
    sessions: z.array(z.uuid()).max(DEVICE_RESUME_MAX_SESSIONS).optional(),
    /** Outstanding reports can outlive their runtime. These ids do not assert that a session is alive. */
    retained: z.array(z.uuid()).max(DEVICE_RESUME_MAX_SESSIONS).optional(),
    /** Only after negotiation. A retained sequence is a replay limit, never evidence of a live runtime. */
    retainedThrough: z.array(ResumeCursor).max(DEVICE_RESUME_MAX_SESSIONS).optional(),
    checkouts: z
      .array(z.strictObject({ sessionId: z.uuid(), checkoutGeneration: CheckoutGeneration }))
      .max(DEVICE_RESUME_MAX_SESSIONS)
      .optional(),
  })
  .refine(({ retained, retainedThrough }) => {
    if (!retainedThrough) return true;
    if (!retained || retained.length !== retainedThrough.length) return false;
    const outstanding = new Set(retained);
    // Sequence zero means the server has not observed an event. A retained
    // payload must name one actual event for each canonical session id.
    return (
      outstanding.size === retained.length &&
      retainedThrough.every(
        ({ sessionId, localSeq }) =>
          localSeq > 0 && sessionId === sessionId.toLowerCase() && outstanding.delete(sessionId),
      )
    );
  })
  .refine(({ sessions, checkouts }) => {
    if (!checkouts) return true;
    const live = new Set(sessions?.map((id) => id.toLowerCase()));
    const generations = new Set<string>();
    for (const { sessionId, checkoutGeneration } of checkouts) {
      if (!live.delete(sessionId.toLowerCase()) || generations.has(checkoutGeneration.toLowerCase()))
        return false;
      generations.add(checkoutGeneration.toLowerCase());
    }
    return true;
  });
export type ResumeFrame = z.infer<typeof ResumeFrame>;

/**
 * What each installed runtime offers on this device (P-05): sent after connect and whenever it changes.
 * Collecting it never sends a model turn. Sanitised on the device (no absolute paths, no account e-mail).
 */
export const CapabilitiesFrame = z.object({
  type: z.literal("capabilities"),
  /** An absent refresh retains the last discovery report. An empty report clears it. */
  runtimeInfo: z.array(RuntimeInfo).max(4).optional(),
  catalogs: z.array(RuntimeCatalog).max(4),
  fullAccessOptIn: z.boolean(),
  /**
   * 07.16 (D-19): the device owner's local isolated-server mark, re-sent when it changes; honoured by the API only for
   * `service` hosts, never settable from the server or the web. Optional for older daemons (absent = off).
   */
  isolatedServer: z.boolean().optional(),
  /** 07.13 (PD-20): the browser report again, re-sent when the local opt-in changes. Optional for older daemons. */
  browser: DeviceBrowserReport.optional(),
  /** 07.22 (R1): the project creation report again, re-sent when the managed root or git changes. Optional. */
  projectCreate: ProjectCreateCapability.optional(),
  // Folder negotiation is independent. An unknown helper revision withholds
  // the entire extension and cannot strand this device's ordinary sessions.
  folders: FolderCapabilities.optional().catch(undefined),
  workspaceMcp: WorkspaceMcpCapability.optional(),
  /** 07.42 (D-01): the connector bridge again, re-sent when the runtimes it can serve change. */
  connectorBridge: ConnectorBridgeCapabilityField,
  /** ADR-0203: the terminals report again, re-sent when the local switch changes. */
  terminals: DeviceTerminalReport.optional().catch(undefined),
});
export type CapabilitiesFrame = z.infer<typeof CapabilitiesFrame>;

export const ProjectsSyncFrame = z.object({
  type: z.literal("projects.sync"),
  projects: z.array(DeviceProjectAnnouncement).max(500),
});
export const HeartbeatFrame = z.object({ type: z.literal("heartbeat") });
/** A failed initial checkout, without paths, owner identities or unrestricted diagnostics. */
export const CheckoutConflict = z.strictObject({
  reason: z.literal("checkout_busy"),
  committed: z.boolean(),
});
export type CheckoutConflict = z.infer<typeof CheckoutConflict>;

/** Optional session.stop payload. An ordinary session stop has no retirement proof. */
export const ApprovalRetirementPayload = z.strictObject({
  retireApprovalGeneration: z.number().int().positive(),
});

export const SessionArtifactFailure = z.enum([
  "unsupported",
  "unavailable",
  "expired",
  "cancelled",
  "access_denied",
  "source_changed",
  "policy_changed",
  "storage_disabled",
  "too_large",
  "unsafe_content",
  "check_failed",
  "transfer_failed",
  "verification_failed",
]);
export type SessionArtifactFailure = z.infer<typeof SessionArtifactFailure>;

// The API issues the receipt only after independently verifying the immutable candidate.
// A generic ACK (including legacy implicit success) is never proof of publication.
const artifactReceipt = z.strictObject({ transferId: Id, receiptId: Id });
export const SessionArtifactAck = z
  .discriminatedUnion("ok", [
    z.strictObject({ type: z.literal("ack"), commandId: Id, ok: z.literal(true), artifactReceipt }),
    z.strictObject({
      type: z.literal("ack"),
      commandId: Id,
      ok: z.literal(false),
      error: SessionArtifactFailure,
    }),
  ])
  .refine((ack) => !ack.ok || ack.commandId === ack.artifactReceipt.transferId);
export type SessionArtifactAck = z.infer<typeof SessionArtifactAck>;

export const AckFrame = z
  .object({
    type: z.literal("ack"),
    commandId: z.string().max(128),
    /** Command outcome (absent = ok). */
    ok: z.boolean().optional(),
    error: z.string().max(4000).optional(),
    checkoutConflict: CheckoutConflict.optional(),
    artifactReceipt: artifactReceipt.optional(),
    /** Only a completed session.stop may confirm retirement of a specific provider instance. */
    retired: z.strictObject({ sessionId: Id, deviceGeneration: z.number().int().positive() }).optional(),
  })
  .refine((ack) => !ack.artifactReceipt || SessionArtifactAck.safeParse(ack).success)
  .refine(
    (ack) =>
      !ack.retired ||
      (ack.ok === true &&
        ack.error === undefined &&
        !ack.checkoutConflict &&
        Id.safeParse(ack.commandId).success),
  )
  .refine(
    (ack) =>
      !ack.checkoutConflict ||
      (ack.ok === false && ack.error === undefined && Id.safeParse(ack.commandId).success),
  );
export type AckFrame = z.infer<typeof AckFrame>;

/** A receipt can survive redelivery. Keep the original eligibility bit, never a diagnostic or a path. */
export function checkoutBusyAck(commandId: string, committed: boolean): AckFrame {
  return {
    type: "ack",
    commandId,
    ok: false,
    checkoutConflict: { reason: "checkout_busy", committed },
  };
}

export const EventFrame = z
  .object({
    type: z.literal("event"),
    sessionId: z.uuid(),
    event: z.union([SessionEvent.refine((event) => event.type !== "assistant.checkpoint"), AssistantSegment]),
    /** Per-session monotonic sequence assigned by the device, for de-duplication on replay. */
    localSeq: z.number().int().nonnegative().optional(),
  })
  .refine(({ event, localSeq }) => {
    if (event.type === "command.output") return !!event.attemptId && localSeq === undefined;
    if (event.type === "assistant.delta" && event.attemptId) return localSeq === undefined;
    if (event.type === "assistant.segment" || (event.type === "assistant.message" && event.attemptId))
      return !!localSeq;
    return true;
  });
export type EventFrame = z.infer<typeof EventFrame>;

/** Optional on the wire for devices predating checkout admission. The registered
 * project handle is opaque. A remote, host path or filesystem identity is never an id. */
const commitDigest = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
export const CheckoutProjection = z.object({
  baseState: z.enum(["commit", "unborn", "non_git", "unknown"]).optional(),
  baseSha: commitDigest.optional(),
  projectLocalId: z
    .string()
    .regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/)
    .refine((value) => redactSecrets(value) === value)
    .optional(),
  dirty: z.boolean().optional(),
  /** Current Git index contains unresolved entries. Older peers do not report this. */
  conflict: z.boolean().optional(),
});
export function matchingCheckoutProjection(
  value: z.infer<typeof CheckoutProjection> & {
    headSha?: string | null;
    branch?: string | null;
    git?: boolean;
    files: readonly { status: DiffFileStatus }[];
    patch?: string;
  },
) {
  if ((value.baseState === "commit") !== (value.baseSha !== undefined)) return false;
  // Earlier devices could send abbreviated hexadecimal revisions.
  if (value.headSha != null && !/^[0-9a-fA-F]{1,64}$/.test(value.headSha)) return false;
  if (
    value.baseState !== undefined &&
    value.headSha != null &&
    !commitDigest.safeParse(value.headSha).success
  )
    return false;
  if (value.baseSha && value.headSha && value.baseSha.length !== value.headSha.length) return false;
  if (value.baseState === "non_git" && value.git !== false) return false;
  if (
    value.git === false &&
    (value.baseState === "commit" ||
      value.baseState === "unborn" ||
      value.headSha ||
      value.branch ||
      value.conflict ||
      value.dirty ||
      value.files.length ||
      value.patch)
  )
    return false;
  if (value.conflict === false && value.files.some((file) => file.status === "unmerged")) return false;
  return value.dirty !== false || (!value.files.length && !value.patch && !value.conflict);
}

export const DiffResultFrame = z
  .object({
    ...CheckoutProjection.shape,
    type: z.literal("diff.result"),
    /** The id of the `diff.request` command this answers. */
    requestId: z.string().max(128),
    sessionId: z.uuid().optional(),
    files: z.array(DiffWireFile).max(DIFF_FILE_LIMIT),
    patch: DiffPatch,
    truncated: z.boolean().optional(),
    branch: DiffBranch.optional(),
    headSha: z.string().max(64).nullable().optional(),
    /** False when the project has no git repository: no files, no patch, nothing to compare. Absent on older devices. */
    git: z.boolean().optional(),
  })
  .refine(matchingCheckoutProjection)
  .transform((frame, ctx) => {
    const files = frame.files.filter(validNames);
    if (files.length === frame.files.length) return frame;
    // Legacy senders could mix absolute entries with safe rows. Keep the
    // historical safe subset, drop both sides of unsafe renames and mark loss.
    if (
      files.length > 0 &&
      frame.baseState === undefined &&
      frame.dirty === undefined &&
      frame.projectLocalId === undefined
    ) {
      return { ...frame, files, truncated: true, dirty: true };
    }
    ctx.addIssue({ code: "custom", message: "unsafe Git file path" });
    return z.NEVER;
  });
export type DiffResultFrame = z.infer<typeof DiffResultFrame>;

/**
 * The answer to a `session.title` command (P-15), sent before its ok ack. Lenient bounds on purpose: the API
 * validates the title with `SessionTitle` and refuses (and audits) anything out of shape.
 */
export const TitleResultFrame = z.object({
  type: z.literal("title.result"),
  /** The id of the `session.title` command this answers. */
  requestId: z.string().max(128),
  sessionId: z.uuid(),
  title: z.string().max(200),
  model: z.string().max(200),
});
export type TitleResultFrame = z.infer<typeof TitleResultFrame>;

/**
 * Phase 07.11 (PD-03): the device's runtime maintenance snapshot (versions, install method, update state, the
 * device-local level). Sent in the handshake and on change, only while connected (like `projects.sync`; the next
 * handshake covers offline changes). `runtimeInfo` refreshes the versions the hub otherwise only learns at `hello`.
 * No host path: locations are `~`-relative and display commands path-free by schema.
 */
export const RuntimeMaintenanceFrame = z.object({
  type: z.literal("runtime.maintenance"),
  runtimes: z.array(RuntimeMaintenanceStatus).max(4),
  runtimeInfo: z.array(RuntimeInfo).max(4),
  localLevel: RuntimeUpdatesLevel,
  localLevelSource: RuntimeUpdatesLevelSource,
  effectiveLevel: RuntimeUpdatesLevel,
  /** False until a `runtime.config` arrived (the org level then counts as `notify`, D-10). */
  orgLevelReceived: z.boolean(),
  /**
   * 07.17.1 (PD-04): the device's own OCW runtime, strict. Old APIs strip it (this frame is a plain `z.object`); the
   * API never sends an `ocw-runtime` update command to a daemon whose snapshot lacks it.
   */
  self: RuntimeSelfStatus.optional(),
});
export type RuntimeMaintenanceFrame = z.infer<typeof RuntimeMaintenanceFrame>;

/**
 * Phase 07.11 (PD-03, PD-06): one update run on the device, `started` then `finished` (with its `outcome`; a `started`
 * frame never carries one). Goes through the offline log so no audit is lost; idempotent by the device-generated
 * `runId`. `commandId` ties it to the "Update now" command it answers. `output` is sanitised on the device and scrubbed
 * of host paths again when parsed.
 */
export const RuntimeUpdateRunFrame = z
  .object({
    type: z.literal("runtime.update.run"),
    runId: z.uuid(),
    /** 07.17.1 (PD-04): a runtime CLI or the OCW runtime itself (then `method: "ocw_bundle"`). */
    runtime: RuntimeUpdateTarget,
    trigger: RuntimeUpdateTrigger,
    commandId: z.uuid().optional(),
    phase: z.enum(["started", "finished"]),
    outcome: RuntimeUpdateOutcome.optional(),
    fromVersion: RuntimeVersion.nullable(),
    toVersion: RuntimeVersion.nullable(),
    candidate: RuntimeVersion.nullable(),
    method: InstallMethod,
    output: RuntimeUpdateOutputText.optional(),
    /** 07.17.1: the OCW runtime's builds before and after (12 hex); absent on CLI runs and from older daemons. */
    fromBuild: RuntimeBuild.nullable().optional(),
    toBuild: RuntimeBuild.nullable().optional(),
    at: IsoDateTime,
  })
  .refine((f) => (f.phase === "finished") === (f.outcome !== undefined), {
    message: "a finished run carries an outcome; a started run does not",
    path: ["outcome"],
  });
export type RuntimeUpdateRunFrame = z.infer<typeof RuntimeUpdateRunFrame>;

/**
 * 07.18 (D-07, PD-05): the session's account hit a usage limit (or failed authentication, `auth_failed`). Sent before
 * the turn's `prompt.completed`. `accountId` null = the device's own login. Carries no credential and no account e-mail
 * (P1, P2); the organization is bound by the API from the device token, never named here.
 */
export const SessionAccountLimitedFrame = z.object({
  type: z.literal("session.account_limited"),
  sessionId: z.uuid(),
  promptId: z.string().min(1).max(128).nullable(),
  accountId: Id.nullable(),
  reason: PoolLimitReason,
  resetsAt: IsoDateTime.nullable(),
  at: IsoDateTime,
});
export type SessionAccountLimitedFrame = z.infer<typeof SessionAccountLimitedFrame>;

/**
 * 07.18 (D-09, PD-09): a usage snapshot the runtime reported for one account: a pool token (`accountId`) or a Codex
 * slot (`slotId`), exactly one. Usage numbers only; never a token or an e-mail (P1, P2).
 */
export const AccountUsageFrame = z
  .object({
    type: z.literal("account.usage"),
    accountId: Id.optional(),
    slotId: SlotId.optional(),
    usage: AccountUsageSnapshot,
  })
  .refine((f) => (f.accountId === undefined) !== (f.slotId === undefined), {
    message: "an account.usage frame names exactly one of accountId and slotId",
    path: ["accountId"],
  });
export type AccountUsageFrame = z.infer<typeof AccountUsageFrame>;

/**
 * 07.18 (D-02, PD-10, PD-11): one Codex slot as the device reports it. `label` is the one an admin typed (`server`) or
 * the device owner typed in `ocw-runtime account add` (`cli`); never the account's e-mail (P2). No token: `auth.json`
 * stays in the slot's `CODEX_HOME`.
 */
export const CodexSlotReport = z.object({
  slotId: SlotId,
  label: PoolLabel,
  origin: z.enum(["server", "cli"]),
  signedIn: z.boolean(),
  planType: z.string().max(64).nullable(),
  usage: AccountUsageSnapshot.nullable(),
  /**
   * 07.13.1.1.1 (D-07): what the slot's own Codex answered to `account/read` (`unknown` = it could not be asked). When
   * present it wins over `signedIn`, which only says the slot's `auth.json` exists. An older daemon omits it.
   */
  auth: z.enum(["ok", "needs_sign_in", "unknown"]).optional(),
  /** 07.13.1.1.1 (D-07): the slot's last refresh that succeeded; an older daemon omits it. */
  lastRefreshAt: IsoDateTime.nullable().optional(),
});
export type CodexSlotReport = z.infer<typeof CodexSlotReport>;

/** 07.18 (PD-10): every Codex slot on the device, sent after connect and on change (latest wins). No credential. */
export const AccountsSyncFrame = z.object({
  type: z.literal("accounts.sync"),
  codexSlots: z.array(CodexSlotReport).max(POOL_LIMITS.slotsPerDevice),
});
export type AccountsSyncFrame = z.infer<typeof AccountsSyncFrame>;

/**
 * 07.18 (D-10): progress of one `account.login` command (`requestId` = the command id): the device code to show
 * (`code`), then `completed` (with the plan type) or `failed`. The user code and verification URL go only to the admin
 * who started the sign-in and are never audited (PD-20); no token, no e-mail (P1, P2).
 */
export const AccountLoginFrame = z.object({
  type: z.literal("account.login"),
  requestId: z.uuid(),
  slotId: SlotId,
  phase: z.enum(["code", "completed", "failed"]),
  verificationUrl: z.url().max(500).optional(),
  userCode: z.string().min(4).max(32).optional(),
  expiresAt: IsoDateTime.optional(),
  planType: z.string().max(64).optional(),
  error: z.object({ code: PoolSignInErrorCode, message: z.string().max(300) }).optional(),
});
export type AccountLoginFrame = z.infer<typeof AccountLoginFrame>;

/**
 * 07.13 (D-14, PD-25): what happened to a session's page, for the API's `work_browser.*` audit and the session's browser
 * state. Ids, codes and the origin only: no title, no element name, no typed or page text, no path (P1, P3). Strict, so
 * a field that could carry one is refused, not stripped. Not in the offline log: a browser runs only while connected.
 */
export const BrowserEventFrame = z.strictObject({
  type: z.literal("browser.event"),
  sessionId: z.uuid(),
  /** The turn the call belongs to (the API resolves its author as the audit's user); null outside a turn. */
  promptId: z.string().min(1).max(128).nullable(),
  kind: WorkBrowserEventKind,
  origin: BrowserOrigin.nullable(),
  action: WorkBrowserAction.optional(),
  refusal: WorkBrowserRefusal.optional(),
  failure: WorkBrowserLaunchFailure.optional(),
});
export type BrowserEventFrame = z.infer<typeof BrowserEventFrame>;

/**
 * 07.13 (D-24, PD-16): the device asks whether the turn's asker has a sealed sign-in it may load for this origin. The
 * API decides as that member from its own state and answers `browser.signin.state` on the same socket only.
 */
export const BrowserSignInLoadFrame = z.strictObject({
  type: z.literal("browser.signin.load"),
  requestId: z.uuid(),
  sessionId: z.uuid(),
  promptId: z.string().min(1).max(128),
  origin: BrowserOrigin,
});
export type BrowserSignInLoadFrame = z.infer<typeof BrowserSignInLoadFrame>;

/**
 * 07.13 (D-20): during a takeover the focused field is password-like (`sensitive`), so the holder's client shows the
 * masking hint. Never the field's value or name.
 */
export const BrowserFocusFrame = z.strictObject({
  type: z.literal("browser.focus"),
  sessionId: z.uuid(),
  leaseId: z.uuid(),
  sensitive: z.boolean(),
});
export type BrowserFocusFrame = z.infer<typeof BrowserFocusFrame>;

/**
 * 07.13.1.1 (D-07, D-14, PD-09): the session's agent called `ocw_session` › `rename` during a turn. The request half
 * of a pair modelled on `browser.signin.load` / `browser.signin.state`: the API decides it from its own state (same
 * device, that turn in flight, title not person-typed, one rename per turn, the generated-title shape) and answers
 * `session.rename.result` on the same socket only. The device sends it only for a turn in flight.
 */
export const SessionRenameFrame = z.strictObject({
  type: z.literal("session.rename"),
  requestId: z.uuid(),
  sessionId: z.uuid(),
  promptId: z.string().min(1).max(128),
  title: z.string().max(200),
});
export type SessionRenameFrame = z.infer<typeof SessionRenameFrame>;

/**
 * 07.13.1.1.2 (D-06, D-08, ADR-0049): the session's agent called `ocw_session` › `settle` during a turn. The request
 * half of a pair modelled on `session.rename`: the API decides it from its own state (same device, that turn in
 * flight, the author may still configure the session, not archived, within the decide window) and answers
 * `session.settle.result` on the same socket only. The device sends it only for a turn in flight; it carries no title
 * and no argument.
 */
export const SessionSettleFrame = z.strictObject({
  type: z.literal("session.settle"),
  requestId: z.uuid(),
  sessionId: z.uuid(),
  promptId: z.string().min(1).max(128),
});
export type SessionSettleFrame = z.infer<typeof SessionSettleFrame>;

/**
 * ADR-0158: the session's agent called one of its child-session tools during a turn. The API decides it as that turn's
 * author and answers `session.child.result` on the same socket. `requestId` is the operation's identity: the same id
 * never starts a second child. Sent only while the turn's grant offers child sessions.
 */
export const SessionChildFrame = z.strictObject({
  type: z.literal("session.child"),
  requestId: z.uuid(),
  sessionId: z.uuid(),
  promptId: z.string().min(1).max(128),
  call: SessionChildCall,
  /** ADR-0204: this device reads `ChildSession.settled`. Sent only when the turn's grant says `children.settle`. */
  settled: z.literal(true).optional(),
});
export type SessionChildFrame = z.infer<typeof SessionChildFrame>;

/**
 * 07.22 (D-07, D-21): the folder a `project.create` command created (`requestId` = the command id = the creation id),
 * sent before the ok ack. `folder` is relative to the managed root and for display only; `suffixed` when the name was
 * taken and `-2`… was added. Strict, so a field that could carry an absolute path is refused, not stripped
 * (principle 7). The API accepts it only for a pending creation of this device.
 */
export const ProjectCreateResultFrame = z.strictObject({
  type: z.literal("project.create.result"),
  requestId: z.uuid(),
  project: DeviceProjectAnnouncement,
  folder: RelativeFolder,
  suffixed: z.boolean(),
});
export type ProjectCreateResultFrame = z.infer<typeof ProjectCreateResultFrame>;

/**
 * ADR-0128: the answer to a `folders.list` command (`requestId` = the command id). Strict: names and the device's own
 * references only. `denied` = the computer does not let the runtime read that folder.
 */
export const FoldersListResult = z.discriminatedUnion("ok", [
  DeviceFolderList.extend({ ok: z.literal(true) }),
  z.strictObject({ ok: z.literal(false), reason: z.enum(["gone", "denied", "failed"]) }),
]);
export type FoldersListResult = z.infer<typeof FoldersListResult>;
export const FoldersListResultFrame = z.strictObject({
  type: z.literal("folders.list.result"),
  requestId: z.uuid(),
  result: FoldersListResult,
});
export type FoldersListResultFrame = z.infer<typeof FoldersListResultFrame>;

/**
 * Phase 07.27 (D-23, D-58): the device applied (or failed to apply) the skills bundle a `session.start` or
 * `session.configure` sent: `bundleId` null after `skills: null` removed every skill. Strict: ids and a flag only, never
 * a host path or an error text.
 */
export const SessionSkillsAppliedFrame = z.strictObject({
  type: z.literal("session.skills.applied"),
  sessionId: z.uuid(),
  bundleId: Id.nullable(),
  ok: z.boolean(),
});
export type SessionSkillsAppliedFrame = z.infer<typeof SessionSkillsAppliedFrame>;

/** A server-issued id ties the request and receipt to a single welcome, even across reconnects. */
export const ParkFrame = z.strictObject({ type: z.literal("park"), requestId: z.uuid() });
export type ParkFrame = z.infer<typeof ParkFrame>;
export const ParkAckFrame = z.strictObject({ type: z.literal("park.ack"), requestId: z.uuid() });
export type ParkAckFrame = z.infer<typeof ParkAckFrame>;

export const DeviceToServerFrame = z.discriminatedUnion("type", [
  HelloFrame,
  PromptOriginConfirmFrame,
  SessionEditorClaimFrame,
  ResumeFrame,
  ParkFrame,
  ProjectsSyncFrame,
  HeartbeatFrame,
  z.strictObject({ type: z.literal("drain"), requestId: z.uuid() }),
  AckFrame,
  EventFrame,
  z.strictObject({ type: z.literal("usage.receipt"), receipt: RuntimeUsageReceipt }),
  DiffResultFrame,
  SessionFilesResultFrame,
  CapabilitiesFrame,
  TitleResultFrame,
  RuntimeMaintenanceFrame,
  RuntimeUpdateRunFrame,
  SessionAccountLimitedFrame,
  AccountUsageFrame,
  AccountsSyncFrame,
  AccountLoginFrame,
  BrowserEventFrame,
  BrowserSignInLoadFrame,
  BrowserFocusFrame,
  SessionRenameFrame,
  SessionSettleFrame,
  SessionChildFrame,
  WorkspaceMcpCallFrame,
  ConnectorCallFrame,
  ProjectCreateResultFrame,
  FoldersListResultFrame,
  SessionSkillsAppliedFrame,
  TerminalReportFrame,
]);
export type DeviceToServerFrame = z.infer<typeof DeviceToServerFrame>;

// ---- server → device ----
/** Only an opaque identity reference crosses the durable link. The signed runtime
 * claims the exact file and storage instructions separately via the runtime API. */
export const SessionArtifactPublishPayload = z.strictObject({
  transferId: Id,
  sessionId: Id,
  selectionIdentity: SessionFileSelection.shape.identity,
  checkoutGeneration: CheckoutGeneration,
  policyRevision: z.int().positive().max(2_147_483_647),
  expiresAt: z.iso
    .datetime()
    .max(32)
    .refine((value) => {
      const remaining = Date.parse(value) - Date.now();
      return remaining > 0 && remaining <= SESSION_FILE_LOOKUP_LIMITS.selectionMs;
    }),
});
export type SessionArtifactPublishPayload = z.infer<typeof SessionArtifactPublishPayload>;

export const SessionArtifactCommandFrame = z
  .strictObject({
    type: z.literal("command"),
    id: Id,
    kind: z.literal("session.artifact.publish"),
    sessionId: Id,
    payload: SessionArtifactPublishPayload,
  })
  .refine(({ id, sessionId, payload }) => id === payload.transferId && sessionId === payload.sessionId);
export type SessionArtifactCommandFrame = z.infer<typeof SessionArtifactCommandFrame>;

export const CommandFrame = z
  .object({
    type: z.literal("command"),
    id: z.string().max(128),
    kind: CommandKind,
    folderExecution: FolderExecution.optional(),
    /** Platform work session id (always a uuid from the server; parsed leniently on the device). */
    sessionId: z.string().min(1).max(128),
    payload: z.unknown().optional(),
  })
  .refine((frame) => frame.kind !== "folder.command" || FolderCommand.safeParse(frame.payload).success)
  .refine(
    (frame) =>
      frame.kind !== "session.artifact.publish" || SessionArtifactCommandFrame.safeParse(frame).success,
  );
export type CommandFrame = z.infer<typeof CommandFrame>;

/**
 * Phase 07.11 (PD-03): the org's runtime updates level and the Control Plane's compatibility manifest. Ephemeral
 * (never queued): sent right after `welcome` and again when the org's level changes; latest wins. It names no command,
 * path or version to install (D-05). Older daemons ignore it.
 */
export const RuntimeConfigFrame = z.object({
  type: z.literal("runtime.config"),
  policy: RuntimeUpdatesLevel,
  manifest: RuntimeCompatibilityManifest,
});
export type RuntimeConfigFrame = z.infer<typeof RuntimeConfigFrame>;

/**
 * 07.18.1 review (pool CR-01): one device-scoped catalog credential per runtime. The proxy checks a credential's
 * runtime against the route's provider for catalog credentials too, so Claude Code's never reads OpenAI's catalog and
 * Codex's never reads Anthropic's.
 */
export const AccountSourcesCatalogs = z.strictObject({
  "claude-code": ModelProxyCredential,
  codex: ModelProxyCredential,
});
export type AccountSourcesCatalogs = z.infer<typeof AccountSourcesCatalogs>;

/**
 * 07.18.1 (D-12, D-13): where each runtime on this device gets its account (the same answer `GET /devices` gives every
 * device surface), and optional device-scoped catalog credentials (`use: "catalog"`, `GET /v1/models` through the proxy
 * only, never inference). Ephemeral like `runtime.config`: sent after `welcome` and when the pool changes, never queued
 * in `device_commands`, latest wins; only to a device whose hello carried `modelProxy`.
 *
 * `catalogs` (review pool CR-01) holds one credential per runtime; `catalog` stays Claude Code's (the same credential as
 * `catalogs["claude-code"]`), so a daemon that reads only `catalog` keeps its Claude catalog. A daemon uses
 * `catalogs[runtime]` when present and falls back to `catalog` for Claude Code only.
 */
export const AccountSourcesFrame = z.strictObject({
  type: z.literal("account.sources"),
  runtimes: AccountPoolPreview,
  catalog: ModelProxyCredential.nullable(),
  catalogs: AccountSourcesCatalogs.nullable().optional(),
});
export type AccountSourcesFrame = z.infer<typeof AccountSourcesFrame>;

/*
 * 07.13 server → device browser frames. All six are ephemeral (like `runtime.config`): sent on the live socket, never
 * queued in `device_commands`, never redelivered. The API sends them only to a device whose hello carried `browser`
 * (PD-20), so an older daemon never receives one.
 */

/** 07.13 (D-15, PD-12): stream live frames (`on`) while someone watches; re-sent every `watchPingMs`. */
export const BrowserFramesFrame = z.strictObject({
  type: z.literal("browser.frames"),
  sessionId: z.uuid(),
  on: z.boolean(),
});
export type BrowserFramesFrame = z.infer<typeof BrowserFramesFrame>;

/**
 * 07.13 (D-20, PD-14): a person holds the page (`held`: the agent's browser tools answer `paused`), handed it back
 * (`released`) or left it after input without a hand back (`abandoned`: the device closes the page).
 *
 * `holderUserId` (07.13 review HI-03): on `held`, the person the API granted the lease to, so the device can refuse a
 * lease on a page whose loaded sign-in is someone else's without inferring the holder from its turns. Optional: a
 * frame without it still parses (older API builds); the API always sends it on `held`.
 */
export const BrowserLeaseFrame = z.strictObject({
  type: z.literal("browser.lease"),
  sessionId: z.uuid(),
  leaseId: z.uuid(),
  state: z.enum(["held", "released", "abandoned"]),
  holderUserId: Id.optional(),
});
export type BrowserLeaseFrame = z.infer<typeof BrowserLeaseFrame>;

/** 07.13 (D-20): the lease holder's input, dispatched on the page only while `leaseId` is held. Never logged. */
export const BrowserInputFrame = z.strictObject({
  type: z.literal("browser.input"),
  sessionId: z.uuid(),
  leaseId: z.uuid(),
  events: z.array(LiveInputFrame).min(1).max(64),
});
export type BrowserInputFrame = z.infer<typeof BrowserInputFrame>;

/**
 * 07.13 (D-22, PD-15): the holder handed the page back. `save` with an `uploadId` (one use, 5 min, bound by the API to
 * the session, the member and the origin): the device exports the site's state and PUTs it with its device JWT.
 */
export const BrowserHandbackFrame = z.strictObject({
  type: z.literal("browser.handback"),
  sessionId: z.uuid(),
  leaseId: z.uuid(),
  save: z.boolean(),
  uploadId: z.uuid().nullable(),
});
export type BrowserHandbackFrame = z.infer<typeof BrowserHandbackFrame>;

/** 07.13 (PD-14, PD-17): close the session's page now (opt-in revoked, policy off, access lost, abandoned takeover). */
export const BrowserCloseFrame = z.strictObject({
  type: z.literal("browser.close"),
  sessionId: z.uuid(),
  reason: z.enum(["revoked", "policy", "access_lost", "takeover_abandoned"]),
});
export type BrowserCloseFrame = z.infer<typeof BrowserCloseFrame>;

/**
 * 07.13 (D-24, PD-16): the answer to `browser.signin.load`. The only server → device frame carrying a storage state
 * (P7): opened from the secret store at send time and held by the device in memory, for that page only.
 */
export const BrowserSignInStateFrame = z.strictObject({
  type: z.literal("browser.signin.state"),
  requestId: z.uuid(),
  result: z.discriminatedUnion("ok", [
    z.strictObject({
      ok: z.literal(true),
      signinId: Id,
      state: WorkBrowserStorageState,
      expiresAt: IsoDateTime,
    }),
    z.strictObject({ ok: z.literal(false), reason: WorkBrowserRefusal }),
  ]),
});
export type BrowserSignInStateFrame = z.infer<typeof BrowserSignInStateFrame>;

/** Every 07.13 server → device browser frame (the device's browser manager handles exactly these). */
export const BrowserServerFrame = z.discriminatedUnion("type", [
  BrowserFramesFrame,
  BrowserLeaseFrame,
  BrowserInputFrame,
  BrowserHandbackFrame,
  BrowserCloseFrame,
  BrowserSignInStateFrame,
]);
export type BrowserServerFrame = z.infer<typeof BrowserServerFrame>;

/**
 * 07.13.1.1 (D-07, PD-09): the answer to `session.rename`, sent on the same socket only (ephemeral, never queued in
 * `device_commands`). `ok: true` carries the title the API stored (it goes live like any title); `ok: false` one
 * refusal, whose fixed sentence (`SESSION_RENAME_REFUSAL_TEXT`) the device gives the agent.
 */
export const SessionRenameResultFrame = z.strictObject({
  type: z.literal("session.rename.result"),
  requestId: z.uuid(),
  result: z.discriminatedUnion("ok", [
    z.strictObject({ ok: z.literal(true), title: z.string().max(200) }),
    z.strictObject({ ok: z.literal(false), reason: SessionRenameRefusal }),
  ]),
});
export type SessionRenameResultFrame = z.infer<typeof SessionRenameResultFrame>;

/**
 * 07.13.1.1.2 (D-06, D-07): the answer to `session.settle`, sent on the same socket only (ephemeral, never queued in
 * the device command table). `ok: true` = the session is settled (already settled included); `ok: false` one refusal,
 * whose fixed sentence (`SESSION_SETTLE_REFUSAL_TEXT`) the device gives the agent. No text crosses the wire.
 */
export const SessionSettleResultFrame = z.strictObject({
  type: z.literal("session.settle.result"),
  requestId: z.uuid(),
  result: z.discriminatedUnion("ok", [
    z.strictObject({ ok: z.literal(true) }),
    z.strictObject({ ok: z.literal(false), reason: SessionSettleRefusal }),
  ]),
});
export type SessionSettleResultFrame = z.infer<typeof SessionSettleResultFrame>;

/** ADR-0158: the answer to `session.child`, on the same socket only. */
export const SessionChildResultFrame = z.strictObject({
  type: z.literal("session.child.result"),
  requestId: z.uuid(),
  result: SessionChildResult,
});
export type SessionChildResultFrame = z.infer<typeof SessionChildResultFrame>;

/** A single connection has processed the preceding ordered frames. This is
 * neither a command acknowledgement nor proof that a specific write succeeded. */
export const DrainAckFrame = z.strictObject({ type: z.literal("drain.ack"), requestId: z.uuid() });

/** Device-local sequences are separate from the reader's stream position and runtime usage receipts. */

/** A committed durable event on the current negotiated connection only. */
export const EventAckFrame = z.strictObject({
  type: z.literal("event.ack"),
  sessionId: z.uuid(),
  localSeq: z.number().int().positive(),
});
export type EventAckFrame = z.infer<typeof EventAckFrame>;

/** A bare acknowledgement completes inventory reconciliation for peers without event receipts. */
export const ResumeAckFrame = z.strictObject({
  type: z.literal("resume.ack"),
  /** A request for a receipt is never an instruction to run the prompt. */
  promptReceipts: z
    .array(z.strictObject({ sessionId: z.uuid(), commandId: z.uuid(), promptId: z.uuid() }))
    .max(DEVICE_RESUME_MAX_SESSIONS)
    .refine(
      (rows) => new Set(rows.map((row) => row.commandId.toLowerCase())).size === rows.length,
      "Repeated command receipt",
    )
    .optional(),
  cursors: z
    .array(ResumeCursor)
    .max(2 * DEVICE_RESUME_MAX_SESSIONS)
    .refine(
      (rows) => new Set(rows.map((row) => row.sessionId.toLowerCase())).size === rows.length,
      "Repeated session cursor",
    )
    .optional(),
});
export type ResumeAckFrame = z.infer<typeof ResumeAckFrame>;

export const ServerToDeviceFrame = z.discriminatedUnion("type", [
  PromptOriginReceiptFrame,
  SessionEditorReceiptFrame,
  SessionFilesQueryFrame,
  DrainAckFrame,
  ParkAckFrame,
  ResumeAckFrame,
  EventAckFrame,
  AssistantResend,
  z.strictObject({ type: z.literal("usage.ack"), id: z.uuid(), accepted: z.boolean() }),
  z.object({
    type: z.literal("welcome"),
    checkout: z.literal(DEVICE_CHECKOUT_VERSION).optional(),
    sessionFiles: z.literal(DEVICE_SESSION_FILES_VERSION).optional(),
    sessionEditor: z.literal(DEVICE_SESSION_EDITOR_VERSION).optional(),
    sessionArtifacts: z.literal(DEVICE_SESSION_ARTIFACTS_VERSION).optional(),
    promptFileRefs: z.literal(DEVICE_PROMPT_FILE_REFS_VERSION).optional(),
    resume: z.literal(DEVICE_RESUME_VERSION).optional(),
    promptOrigin: z.literal(1).optional(),
    controlTargets: z.literal(1).optional(),
    promptReceipts: z.literal(1).optional(),
    replayBoundary: z.literal(1).optional(),
    eventReceipts: z.literal(DEVICE_EVENT_RECEIPTS_VERSION).optional(),
    assistantSegments: z.literal(1).optional(),
    terminalOutput: z.literal(1).optional(),
    drain: z.literal(1).optional(),
    park: z.strictObject({ version: z.literal(DEVICE_PARK_VERSION), requestId: z.uuid() }).optional(),
    deviceId: z.uuid(),
    organizationId: z.uuid(),
    folderLinkId: z.uuid().optional(),
  }),
  CommandFrame,
  z.object({
    type: z.literal("projects.ack"),
    projects: z.array(z.object({ localId: z.string(), projectId: z.uuid() })),
    /**
     * ADR-0132: folders their owner removed from OCW. The daemon drops them from its list and touches none of their
     * files. Repeated after every sync that still names one; an older daemon ignores it.
     */
    forget: z.array(z.string()).optional(),
  }),
  z.object({ type: z.literal("error"), code: z.string(), message: z.string() }),
  RuntimeConfigFrame,
  AccountSourcesFrame,
  BrowserFramesFrame,
  BrowserLeaseFrame,
  BrowserInputFrame,
  BrowserHandbackFrame,
  BrowserCloseFrame,
  BrowserSignInStateFrame,
  SessionRenameResultFrame,
  SessionSettleResultFrame,
  SessionChildResultFrame,
  WorkspaceMcpResultFrame,
  WorkspaceMcpRevokeFrame,
  ConnectorResultFrame,
  ConnectorRevokeFrame,
  TerminalFrame,
]);
export type ServerToDeviceFrame = z.infer<typeof ServerToDeviceFrame>;

// ---- command payloads ----

/**
 * Phase 07.27 (D-23, D-58): a session's skills bundle, by id, content hash and skill names only. The device fetches the
 * bytes from `GET /api/v1/runtime/skills/:bundleId` with its device JWT and checks the hash; never a host path, an
 * object key or a URL (the device alone maps the bundle to its folders).
 */
export const SessionSkillsField = z.strictObject({
  bundleId: Id,
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  names: z.array(SkillName).max(200),
});
export type SessionSkillsField = z.infer<typeof SessionSkillsField>;

export const SessionStartPayload = z.object({
  /** The selected peer may report admission for this initial command only. */
  checkout: z.literal(DEVICE_CHECKOUT_VERSION).optional(),
  projectLocalId: z.string().min(1).max(128),
  runtime: RuntimeId.default("claude-code"),
  /**
   * Explicitly rejects anything outside the allowed set, including `bypassPermissions` and every other runtime
   * bypass literal. The daemon also refuses a mode outside its adapter's `supportsPermissionModes`.
   */
  permissionMode: PermissionMode.default("default"),
  model: z.string().max(200).optional(),
  effort: EffortLevel.optional(),
  fastMode: z.boolean().optional(),
  contextWindow: ContextWindow.optional(),
  /** Run in a dedicated git worktree (`<repo>/.ocw-worktrees/<session>`). */
  worktree: z.boolean().optional(),
  resumeRuntimeSessionId: z.string().max(256).optional(),
  /**
   * 07.18 (PD-03): the pool account the session runs on. Absent or null = the device's own login. Sent only to a device
   * whose hello carried `accountPool`. A token account's `oauthToken` is added by the API at send time only (PD-02).
   */
  account: SessionAccount.nullable().optional(),
  /**
   * 07.13 (D-10, PD-09): the browser the session's first turn may use. Absent = not allowed. Sent only to a device whose
   * hello carried `browser`; the device re-checks it per call with its live local opt-in.
   */
  browser: SessionBrowserGrant.optional(),
  /**
   * 07.13.1.1 (D-07, D-08, PD-10): the `ocw_session` tool the first turn's agent may use and the naming rules it shows.
   * Absent = no session tool. The API adds it to the sent copy only (never to the stored `device_commands` payload),
   * decided at send time; older daemons strip it (non-strict payload).
   */
  sessionTools: SessionToolsGrantField,
  workspaceMcp: WorkspaceMcpGrant.optional(),
  /**
   * 07.42 (D-02): the connector tools of the first prompt's author. Added to the sent copy only, for a device whose
   * hello carried `connectorBridge`. Absent or unreadable = none.
   */
  connectors: ConnectorBridgeGrantField,
  /**
   * 07.27 (D-23, D-58): the skills the session starts with. Absent = none. Sent only to a device whose hello carried
   * `skills`; the device answers `session.skills.applied`.
   */
  skills: SessionSkillsField.optional(),
  /**
   * ADR-0135: the session's creator owns this device, so its first turn may use their own
   * Claude Code setup there (never its saved approvals). Added to the sent copy only, for a device whose hello carried
   * `personalSetup`. Absent = the project's settings alone.
   */
  personalSetup: z.literal(true).optional(),
  /**
   * ADR-0186: the session investigates and changes nothing. Its agent has file reading and search inside the project and
   * no other tool: no shell, network, MCP server, skill or setting of the project or its owner. Sent only to a device
   * whose hello carried `readOnly`. An older daemon would drop the key and run an ordinary session.
   */
  readOnly: z.literal(true).optional(),
});
export type SessionStartPayload = z.infer<typeof SessionStartPayload>;

/**
 * Phase 06.1 (P-01): images on a Work Zone prompt. At most 4 per prompt, each at most 2 MiB as sent to the device
 * (decoded bytes), so a prompt frame stays near 11 MiB of base64 + text, a third of the command frame limit.
 */
export const WORK_PROMPT_MAX_IMAGES = 4;
/** Decoded bytes actually sent per image (the original or its rendition, P-02). */
export const WORK_PROMPT_IMAGE_MAX_BYTES = 2 * 1024 * 1024;
/**
 * The largest server → device frame (P-01): the daemon's WebSocket `maxPayload` and the hub's guard on every outbound
 * frame. A frame above the daemon's limit closes the link (1009) and redelivery would loop, so neither side exceeds it.
 */
export const DEVICE_LINK_MAX_COMMAND_FRAME_BYTES = 32 * 1024 * 1024;
/**
 * 07.17.1.1 (D-14): the largest device → server frame, the API's inbound WebSocket `maxPayload`. A bigger frame closes
 * the link with 1009, so the daemon bounds what it sends (a `diff.result` patch is cut and marked `truncated`).
 */
export const DEVICE_LINK_MAX_DEVICE_FRAME_BYTES = 256 * 1024;
const IMAGE_BASE64_MAX_CHARS = Math.ceil(WORK_PROMPT_IMAGE_MAX_BYTES / 3) * 4;

export const PromptImage = z.object({
  mediaType: z.enum(["image/png", "image/jpeg", "image/gif", "image/webp"]),
  dataBase64: z.string().min(1).max(IMAGE_BASE64_MAX_CHARS),
});
export type PromptImage = z.infer<typeof PromptImage>;

const IMAGE_DATA_REMOVED = "[image data removed]";
const DATA_URL = /data:[a-z0-9.+-]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=_-]*/gi;
const BASE64_RUN = /[A-Za-z0-9+/_-]{200,}={0,2}/g;

/**
 * Removes image bytes from text that may be logged, stored or shown (P-11): base64 data URLs and any base64 run of
 * 200 characters or more become `[image data removed]`. Hashes (64 hex chars) and ordinary text are kept. Used on
 * ack errors, command-failure logs and `session.error` messages, which a runtime may echo an image into.
 */
export function stripImageData(text: string): string {
  return text.replace(DATA_URL, IMAGE_DATA_REMOVED).replace(BASE64_RUN, IMAGE_DATA_REMOVED);
}

/**
 * ADR-0045: one file of a prompt, copied into the session's working tree before the turn. `transferId` names a
 * `to_device` transfer of ADR-0041 (the daemon fetches `GET <serverUrl>/api/v1/runtime/files/<transferId>` with its
 * device JWT); `path` is where the API offers it (`promptFilePath`); the device takes the first free name from there
 * (`promptFileCollisionPath`) and never overwrites. No bytes, no URL.
 */
export const PromptFile = z.object({
  transferId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  path: WorkSessionFilePath,
  sizeBytes: z.number().int().nonnegative().max(BOT_FILE_LIMITS.ceilingMaxBytes),
  sha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .nullable(),
});
export type PromptFile = z.infer<typeof PromptFile>;

export const PromptControlTarget = z.strictObject({ promptId: z.uuid(), attemptId: z.uuid() });
export type PromptControlTarget = z.infer<typeof PromptControlTarget>;
/** A reconnect can ask the daemon for a retained result only. */
export const InterruptPayload = z.object({
  controlTarget: PromptControlTarget,
  receiptOnly: z.literal(true).optional(),
});
export type InterruptPayload = z.infer<typeof InterruptPayload>;
/** Reserved for the service enforcing a revoked permission, never for a user action. */
export const PolicyInterruptPayload = z.strictObject({ policyStop: z.literal(true) });
export const PromptPayload = z.object({
  controlTarget: PromptControlTarget.optional(),
  executionGrant: RuntimeUsageGrant.optional(),
  promptId: z.string().min(1).max(128),
  text: z.string(),
  images: z.array(PromptImage).max(WORK_PROMPT_MAX_IMAGES).optional(),
  /**
   * ADR-0045: files copied into the working tree before the turn, in the author's order. Sent only to a device that
   * announced `hello.promptFiles`, and never with `delivery: "steer"` (a running turn owns the tree, principle 4).
   */
  deliverResults: z.literal(true).optional(),
  files: z.array(PromptFile).max(WORK_PROMPT_MAX_ATTACHMENTS).optional(),
  /**
   * `steer` adds the input to the running turn (Codex `turn/steer`, Claude Code a `priority: "next"` message; 07.13.1.1.4
   * D-04, D-05). The API sends it only to a device whose `hello.runtimes` entry for the session's runtime carries
   * `steer` (`DEVICE_STEER_VERSION`), never with files or images; a steer the runtime cannot join runs as the next turn.
   */
  delivery: z.enum(["queue", "steer"]).optional(),
  /**
   * P-07: the most permissive mode this turn may run in (min of the session mode and the author's cap). The
   * adapter lowers to it before the turn and refuses the turn if it cannot.
   */
  permissionMode: PermissionMode.optional(),
  /**
   * 07.18 (PD-03): the account this turn runs on. Absent = keep the session's current account; null = the device's own
   * login; an object = this pool account (the adapter switches between turns only when the account differs). A token
   * account's `oauthToken` is added by the API at send time only (PD-02).
   */
  account: SessionAccount.nullable().optional(),
  /**
   * 07.13 (D-10, PD-09): the browser this turn may use, decided per turn (a policy change applies from the next turn).
   * Absent = not allowed. Sent only to a device whose hello carried `browser`.
   */
  browser: SessionBrowserGrant.optional(),
  /**
   * 07.13.1.1 (D-07, D-08, PD-10): the `ocw_session` tool this turn's agent may use, decided per turn (a person typing
   * the title turns `rename` off from the next turn). Absent = no session tool. The API adds it to the sent copy only;
   * older daemons strip it (non-strict payload).
   */
  sessionTools: SessionToolsGrantField,
  workspaceMcp: WorkspaceMcpGrant.optional(),
  /**
   * 07.42 (D-02): the connector tools of this prompt's author, decided per turn. Added to the sent copy only, for a
   * device whose hello carried `connectorBridge`. Absent or unreadable = none.
   */
  connectors: ConnectorBridgeGrantField,
  /**
   * ADR-0135: this prompt's author owns the device, so the turn may use their own
   * Claude Code setup there (never its saved approvals). Added to the sent copy only, for a device whose hello carried
   * `personalSetup`. Absent = the project's settings alone.
   */
  personalSetup: z.literal(true).optional(),
});
export type PromptPayload = z.infer<typeof PromptPayload>;

/** Distinct from attachments. No selection carries contents, a transfer or a capability. */
export const WORK_PROMPT_MAX_HOST_FILE_REFS = 10;
export const PromptHostFileRefs = z
  .array(SessionFileSelection)
  .min(1)
  .max(WORK_PROMPT_MAX_HOST_FILE_REFS)
  .refine(
    (files) =>
      new Set(files.map((file) => file.identity)).size === files.length &&
      new Set(files.map((file) => canonicalFileName(file.path))).size === files.length,
  );
export type PromptHostFileRefs = z.infer<typeof PromptHostFileRefs>;

/** No outer text or promptId. Earlier decoders must fail even if they strip unknown keys. */
export const PromptReferencePayload = z.strictObject({
  promptFileRefs: z.literal(DEVICE_PROMPT_FILE_REFS_VERSION),
  checkoutGeneration: CheckoutGeneration,
  hostFileRefs: PromptHostFileRefs,
  prompt: PromptPayload.strict().refine((prompt) => prompt.delivery !== "steer"),
});
export type PromptReferencePayload = z.infer<typeof PromptReferencePayload>;

/** Inspect only the discriminator keys before checking the authenticated socket's negotiation. */
export function requiresPromptFileRefs(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    ("promptFileRefs" in value ||
      "checkoutGeneration" in value ||
      "hostFileRefs" in value ||
      "prompt" in value)
  );
}

export const PromptCommandPayload = z.union([
  PromptReferencePayload,
  z.preprocess((raw) => (requiresPromptFileRefs(raw) ? undefined : raw), PromptPayload),
]);
export type PromptCommandPayload = z.infer<typeof PromptCommandPayload>;

/** `session.configure`: authorized settings (changed keys only), applied by the adapter between turns. */
export const SessionConfigurePayload = z.object({
  settings: SessionSettingsPatch,
  reason: z.enum(["user", "slash_command", "policy", "access_changed", "device_opt_out"]),
  /**
   * 07.27 (D-23, D-58): the session's new skills bundle, applied between turns; `null` removes every skill; absent =
   * unchanged. Sent only to a device whose hello carried `skills`; the device answers `session.skills.applied`.
   */
  skills: SessionSkillsField.nullable().optional(),
});
export type SessionConfigurePayload = z.infer<typeof SessionConfigurePayload>;

export const ApprovalResolvePayload = z.object({
  approvalId: z.string(),
  decision: z.enum(["once", "session", "deny"]),
  comment: z.string().max(2000).optional(),
});
export type ApprovalResolvePayload = z.infer<typeof ApprovalResolvePayload>;

export const DiffRequestPayload = z.object({
  /** Optional when the session is active on this device; required otherwise. */
  projectLocalId: z.string().optional(),
});
export type DiffRequestPayload = z.infer<typeof DiffRequestPayload>;

/** `session.title`: the session runtime, its small model and the start of the first prompt (P-15). */
export const SessionTitlePayload = z.object({
  runtime: RuntimeId,
  model: z.string().min(1).max(200),
  prompt: z.string().min(1).max(TITLE_PROMPT_MAX_CHARS),
  /**
   * 07.13.1.1 (D-08, PD-06): the organization's then the project's naming rules (`joinNamingRules`), untrusted wording
   * data the title call follows within the title limits. Absent = no rule; older daemons strip it (non-strict payload).
   */
  namingRules: NamingRules.optional(),
});
export type SessionTitlePayload = z.infer<typeof SessionTitlePayload>;

/** 07.18 (D-02): `account.login`, ChatGPT only (Claude accounts are setup-tokens an admin pastes). */
export const AccountLoginPayload = z.strictObject({
  provider: z.literal("chatgpt"),
  slotId: SlotId,
  label: PoolLabel,
});
export type AccountLoginPayload = z.infer<typeof AccountLoginPayload>;

/** 07.18 (PD-25): `account.logout`, one slot. */
export const AccountLogoutPayload = z.strictObject({ slotId: SlotId });
export type AccountLogoutPayload = z.infer<typeof AccountLogoutPayload>;

/** Keep only repo-relative paths (server-side defence in depth for AGENTS principle 7). */
export function onlyRelativePaths(paths: readonly string[]): string[] {
  return paths.filter((p) => RelativePath.safeParse(p).success);
}

/**
 * 07.22 (Pattern 5): why a device could not create a project folder, as the `error` of a `project.create` ack. Fixed
 * codes only: git's output and paths stay in the device's local log (sanitised), never on the wire.
 */
export const ProjectCreateErrorCode = WorkProjectCreationError.extract([
  "root_unavailable",
  "git_missing",
  "git_too_old",
  "clone_refused",
  "clone_redirect",
  "clone_auth_required",
  "clone_not_found",
  "clone_too_large",
  "clone_timeout",
  "clone_failed",
  "team_folder_full",
  "create_failed",
  "folder_unavailable",
  "folder_refused",
  "folder_in_use",
  "expired",
  "invalid",
]);
export type ProjectCreateErrorCode = z.infer<typeof ProjectCreateErrorCode>;

/** 07.22: bounds of a `project.create` command's deadline (the device kills a clone that runs past it). */
export const PROJECT_CREATE_DEADLINE_MS = { min: 10_000, max: 15 * 60_000 } as const;

/**
 * 07.22 (D-04, D-06): payload of `project.create`. `unitId` is the TEAM (parent) unit, the stable key of the team
 * folder on the device (a later rename never moves it); `slug` is the server's `folderSlug(name)`, re-checked by the
 * device, which adds `-2`… when taken. A copy carries the URL (shape-checked, never with credentials) and the
 * organization's allowed hosts so the device re-checks them before git runs.
 */
export const ProjectCreatePayload = z.strictObject({
  unitId: Id,
  teamName: z.string().min(1).max(120),
  name: z.string().min(1).max(WORK_PROJECT_LIMITS.nameMax),
  slug: FolderSlug,
  source: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("empty") }),
    z.strictObject({
      kind: z.literal("clone"),
      url: CloneUrl,
      allowedHosts: z.array(CloneHostEntry).max(WORK_PROJECT_LIMITS.cloneHostsMax),
    }),
    // ADR-0128: sent only to a device that announced `projectFolders`.
    z.strictObject({ kind: z.literal("folder"), folder: z.uuid() }),
  ]),
  deadlineMs: z.number().int().min(PROJECT_CREATE_DEADLINE_MS.min).max(PROJECT_CREATE_DEADLINE_MS.max),
});
export type ProjectCreatePayload = z.infer<typeof ProjectCreatePayload>;

/** ADR-0128: payload of `folders.list`: the device's reference to the folder to look into; null = the home folder. */
export const FoldersListPayload = z.strictObject({ in: z.uuid().nullable() });
export type FoldersListPayload = z.infer<typeof FoldersListPayload>;

/** The local id stays stable across moves. It is a key, never a filesystem path. */
export const scratchLocalId = (id: string) => `scratch_${Id.parse(id)}`;
export const ScratchCreatePayload = z.strictObject({ scratchId: Id });
export type ScratchCreatePayload = z.infer<typeof ScratchCreatePayload>;
export const ScratchDeletePayload = ScratchCreatePayload;
export type ScratchDeletePayload = z.infer<typeof ScratchDeletePayload>;
export const ScratchConvertPayload = ScratchCreatePayload.extend({
  projectId: Id,
  teamFolder: z.strictObject({ unitId: Id, name: z.string().min(1).max(120) }),
  name: z.string().min(1).max(WORK_PROJECT_LIMITS.nameMax),
  slug: FolderSlug,
  git: z.boolean(),
});
export type ScratchConvertPayload = z.infer<typeof ScratchConvertPayload>;
export const ScratchConvertResult = z.strictObject({ ok: z.boolean(), threadReset: z.boolean() });
export type ScratchConvertResult = z.infer<typeof ScratchConvertResult>;
