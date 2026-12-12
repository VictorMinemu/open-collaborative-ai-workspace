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
import { Id, IsoDateTime, RelativePath } from "./common";
import { DeviceHostKind, RuntimeInfo } from "./device";
import { ModelProxyCredential } from "./model-proxy";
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
import { PermissionMode, RuntimeId, SessionEvent } from "./session-events";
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
  CloneUrl,
  FolderSlug,
  RelativeFolder,
  WORK_PROJECT_LIMITS,
  WorkProjectCreationError,
} from "./work-projects";
import { WORK_PROMPT_MAX_ATTACHMENTS } from "./work-prompt-files";
import { BOT_FILE_LIMITS, WorkSessionFilePath } from "./work-session-files";
import {
  NamingRules,
  SessionRenameRefusal,
  SessionSettleRefusal,
  SessionToolsGrantField,
} from "./work-session-tools";
import { CloneHostEntry } from "./work-zone-policy";

/**
 * Device Link protocol: JSON frames on `GET /runtime/ws` (Authorization: Bearer <device token>).
 * The daemon connects outbound; the API never connects to devices and the daemon never listens on TCP.
 * Frames are discriminated by `type`.
 *
 * Delivery guarantees:
 * - server → device commands are persisted and redelivered (at-least-once) until acked; the daemon
 *   treats a repeated command id as done and acks it again.
 * - device → server events carry a per-session monotonic `localSeq`; the server ignores any event whose
 *   `localSeq` is not greater than the last one it stored for that session (offline-log replay dedupe).
 */

export const DEVICE_LINK_PROTOCOL_VERSION = 1;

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
]);
export type CommandKind = z.infer<typeof CommandKind>;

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

export const DiffFile = z.object({
  path: z.string().max(1024),
  status: DiffFileStatus,
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  /** Previous path of a rename. */
  oldPath: z.string().max(1024).optional(),
});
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
export const HelloFrame = z.object({
  type: z.literal("hello"),
  protocolVersion: z.number().int(),
  device: DeviceInfo,
  runtimes: z.array(RuntimeInfo),
  /** Work session ids currently alive on the device (lets the server re-attach after a daemon restart). */
  sessions: z.array(z.string().max(128)).max(1000).optional(),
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
  /**
   * 07.27 (D-23, D-58): `DEVICE_SKILLS_VERSION` (or a later version) when the daemon loads a session's skills bundle.
   * Optional so every older hello still parses (absent = the API never sends that device a `skills` field).
   */
  skills: z.number().int().min(1).optional(),
  /**
   * 07.18.1 (D-02, ADR-0057): `DEVICE_MODEL_PROXY_VERSION` when the daemon can run a session through the API's model
   * proxy. Optional so every 07.18 hello still parses (absent = the API never sends that device a `proxy` account or an
   * `account.sources` frame).
   */
  modelProxy: z.literal(DEVICE_MODEL_PROXY_VERSION).optional(),
});
export type HelloFrame = z.infer<typeof HelloFrame>;

/**
 * What each installed runtime offers on this device (P-05): sent after connect and whenever it changes.
 * Collecting it never sends a model turn. Sanitised on the device (no absolute paths, no account e-mail).
 */
export const CapabilitiesFrame = z.object({
  type: z.literal("capabilities"),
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
});
export type CapabilitiesFrame = z.infer<typeof CapabilitiesFrame>;

export const ProjectsSyncFrame = z.object({
  type: z.literal("projects.sync"),
  projects: z.array(DeviceProjectAnnouncement).max(500),
});
export const HeartbeatFrame = z.object({ type: z.literal("heartbeat") });
export const AckFrame = z.object({
  type: z.literal("ack"),
  commandId: z.string().max(128),
  /** Command outcome (absent = ok). */
  ok: z.boolean().optional(),
  error: z.string().max(4000).optional(),
});
export type AckFrame = z.infer<typeof AckFrame>;

export const EventFrame = z.object({
  type: z.literal("event"),
  sessionId: z.uuid(),
  event: SessionEvent,
  /** Per-session monotonic sequence assigned by the device, for de-duplication on replay. */
  localSeq: z.number().int().nonnegative().optional(),
});
export type EventFrame = z.infer<typeof EventFrame>;

export const DiffResultFrame = z.object({
  type: z.literal("diff.result"),
  /** The id of the `diff.request` command this answers. */
  requestId: z.string().max(128),
  sessionId: z.uuid().optional(),
  files: z.array(DiffFile).max(5000),
  patch: z.string().max(2_000_000),
  truncated: z.boolean().optional(),
  branch: z.string().max(255).nullable().optional(),
  headSha: z.string().max(64).nullable().optional(),
  /** False when the project has no git repository: no files, no patch, nothing to compare. Absent on older devices. */
  git: z.boolean().optional(),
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

export const DeviceToServerFrame = z.discriminatedUnion("type", [
  HelloFrame,
  ProjectsSyncFrame,
  HeartbeatFrame,
  AckFrame,
  EventFrame,
  DiffResultFrame,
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
  ProjectCreateResultFrame,
  SessionSkillsAppliedFrame,
]);
export type DeviceToServerFrame = z.infer<typeof DeviceToServerFrame>;

// ---- server → device ----
export const CommandFrame = z.object({
  type: z.literal("command"),
  id: z.string().max(128),
  kind: CommandKind,
  /** Platform work session id (always a uuid from the server; parsed leniently on the device). */
  sessionId: z.string().min(1).max(128),
  payload: z.unknown().optional(),
});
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

export const ServerToDeviceFrame = z.discriminatedUnion("type", [
  z.object({ type: z.literal("welcome"), deviceId: z.uuid(), organizationId: z.uuid() }),
  CommandFrame,
  z.object({
    type: z.literal("projects.ack"),
    projects: z.array(z.object({ localId: z.string(), projectId: z.uuid() })),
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
  /**
   * 07.27 (D-23, D-58): the skills the session starts with. Absent = none. Sent only to a device whose hello carried
   * `skills`; the device answers `session.skills.applied`.
   */
  skills: SessionSkillsField.optional(),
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

export const PromptPayload = z.object({
  promptId: z.string().min(1).max(128),
  text: z.string(),
  images: z.array(PromptImage).max(WORK_PROMPT_MAX_IMAGES).optional(),
  /**
   * ADR-0045: files copied into the working tree before the turn, in the author's order. Sent only to a device that
   * announced `hello.promptFiles`, and never with `delivery: "steer"` (a running turn owns the tree, principle 4).
   */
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
});
export type PromptPayload = z.infer<typeof PromptPayload>;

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
  ]),
  deadlineMs: z.number().int().min(PROJECT_CREATE_DEADLINE_MS.min).max(PROJECT_CREATE_DEADLINE_MS.max),
});
export type ProjectCreatePayload = z.infer<typeof ProjectCreatePayload>;
