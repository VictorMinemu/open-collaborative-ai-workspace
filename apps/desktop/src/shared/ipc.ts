// IPC surface between the preloads and the main process. Every channel is listed here, every
// argument is validated with Zod in the main process, and nothing returned to web content
// contains an absolute host path (AGENTS principle 7) or a credential.

import {
  DeviceFingerprint,
  DeviceGrantStartRequest,
  DeviceGrantStartResponse,
  LocalEditorOperation,
  WorkSessionEditorRequest,
  WorkspaceHistory,
} from "@ocw/contracts";
import { z } from "zod";
import { redactRemote } from "./urls";

export {
  FolderComparisonProof as InterruptFolderArgs,
  FolderComparisonRequest as CompareFolderFileArgs,
  FolderComparisonTarget as CompareFolderResultArgs,
  FolderRecoveryQuery as ListRecoveryArgs,
  FolderRecoveryRequest as SaveRecoveryArgs,
  FolderSelection as ApplyFolderArgs,
} from "@ocw/contracts/folder-native";
export { Channels } from "./channels";

// ---- arguments ---------------------------------------------------------------------------------

/** `addProject()` takes no arguments or an optional display name. */
export const AddProjectArgs = z
  .object({ name: z.string().trim().min(1).max(80).optional() })
  .strict()
  .optional();

export const NoArgs = z.undefined();

/** ADR-0128: the computer the page wants a folder of; the picker opens only when it is this one. */
export const ChooseProjectFolderArgs = z.strictObject({ deviceId: z.uuid() });
/** ADR-0185: the language of the native question. The page never names the computer, a code or an address. */
export const PairComputerArgs = z.strictObject({ language: z.enum(["en", "es"]) });
export type PairComputerArgs = z.infer<typeof PairComputerArgs>;

/** Main generates a new operation ID and obtains the exact row privately.
 * Neither a path nor an API challenge is an argument to the primary bridge. */
export const WorkspaceEditorInput = LocalEditorOperation.pick({
  sessionId: true,
  checkoutGeneration: true,
  kind: true,
  editor: true,
}).extend({ handle: WorkSessionEditorRequest.options[0].shape.handle });
export type WorkspaceEditorInput = z.infer<typeof WorkspaceEditorInput>;

// The action ID correlates one visible button with an exact availability check.
// Only the isolated preload adds the current installed route and viewer.
export const SessionEditorInput = WorkspaceEditorInput.extend({ actionId: z.uuid() });
export type SessionEditorInput = z.infer<typeof SessionEditorInput>;
export const SessionEditorArgs = z.strictObject({
  input: SessionEditorInput,
  route: z.strictObject({
    viewer: WorkspaceHistory.shape.viewer.min(1),
    sessionId: WorkspaceEditorInput.shape.sessionId,
  }),
});

export const CheckServerArgs = z
  .object({
    webUrl: z.string().min(1).max(2048),
    apiUrl: z.string().max(2048).optional(),
  })
  .strict();

/** Only bundled onboarding can start a request. The main process selects the saved account and target. */
const PairIntent = z.enum(["new", "upgrade", "replace_lost_key"]);
const ActionIntent = z.enum([...PairIntent.options, "reconnect"]);
const MachineName = DeviceGrantStartRequest.options[0].shape.name;
export const EnrollArgs = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("start"), deviceName: MachineName, intent: ActionIntent }),
  z.strictObject({ action: z.literal("status") }),
  z.strictObject({ action: z.literal("cancel") }),
  /** Forget a pairing the workspace no longer accepts. Main asks for a native confirmation first. */
  z.strictObject({ action: z.literal("again") }),
]);
export type EnrollArgs = z.infer<typeof EnrollArgs>;

const PairFailure = z.enum(["denied", "expired", "cancelled", "refused", "locked", "restart"]);
export const EnrollResult = z
  .discriminatedUnion("state", [
    z.strictObject({
      state: z.literal("ready"),
      intent: ActionIntent,
      targetId: z.uuid().optional(),
      recovery: z.boolean(),
      failure: PairFailure.optional(),
    }),
    z.strictObject({
      state: z.literal("waiting"),
      intent: PairIntent,
      targetId: z.uuid().optional(),
      deviceName: MachineName,
      userCode: DeviceGrantStartResponse.shape.user_code,
      fingerprint: DeviceFingerprint,
      expiresAt: z.int().positive(),
    }),
    z.strictObject({ state: z.literal("working") }),
    z.strictObject({ state: z.literal("locked") }),
    /** The workspace no longer accepts this computer: only `again` moves on from here. */
    z.strictObject({ state: z.literal("removed") }),
    z.strictObject({ state: z.literal("complete") }),
  ])
  .refine((view) => !("intent" in view) || (view.intent === "new") === (view.targetId === undefined));
export type EnrollResult = z.infer<typeof EnrollResult>;

/** What the page may ask of the code on screen. Main takes the code and the address from its own request. */
export const PairingCodeArgs = z.enum(["copy", "open"]);
export type PairingCodeArgs = z.infer<typeof PairingCodeArgs>;

export const FinishArgs = z.object({ skipPairing: z.boolean() }).strict();

/** `setBadgeCount(n)`: the unread mention count for the dock/taskbar badge, a whole number 0–9999 (0 clears). */
export const SetBadgeCountArgs = z.number().int().min(0).max(9999);

/** `showAppMenu({ x, y })`: where, in the window's CSS pixels, the title bar's menu opens (Windows and Linux). */
export const ShowAppMenuArgs = z.strictObject({
  x: z.number().int().min(0).max(16384),
  y: z.number().int().min(0).max(16384),
});

/** `setTitleBarTheme(theme)`: recolours the native window buttons to the page's resolved theme. */
export const TitleBarThemeArgs = z.enum(["light", "dark"]);

/** ADR-0162: what the title bar may ask of the app update. Main also checks that its current view offers it. */
export const TitleBarUpdateActionArgs = z.enum([
  "check",
  "restart",
  "cancelWait",
  "postpone",
  "openRelease",
  "moveToApplications",
]);
export type TitleBarUpdateAction = z.infer<typeof TitleBarUpdateActionArgs>;

const TitleBarUpdateButton = z.strictObject({
  action: TitleBarUpdateActionArgs,
  label: z.string().min(1).max(64),
});

/**
 * ADR-0162: the app update as the title bar shows it, or null while there is nothing to do. Every word is chosen by the
 * main process (title-bar-update.ts); never an address, a path or an updater's own error.
 */
export const TitleBarUpdate = z.strictObject({
  tone: z.enum(["info", "progress", "attention", "problem"]),
  label: z.string().min(1).max(64),
  detail: z.string().min(1).max(256),
  percent: z.number().int().min(0).max(100).optional(),
  /** Epoch milliseconds: when a required update restarts the app, if nothing is running. */
  restartAt: z.number().int().positive().optional(),
  /** Two real alternatives: the click opens them instead of running the first one. */
  choose: z.literal(true).optional(),
  primary: TitleBarUpdateButton.optional(),
  secondary: TitleBarUpdateButton.optional(),
});
export type TitleBarUpdate = z.infer<typeof TitleBarUpdate>;

/** A ChatGPT loopback flow token: 32 random bytes, base64url (43 characters). */
export const ChatgptFlowToken = z.string().regex(/^[A-Za-z0-9_-]{43}$/u);

/** `chatgptLoopbackAwait(flowToken, authorizeUrl)`; the main process also requires https (or loopback in dev). */
export const ChatgptLoopbackAwaitArgs = z
  .object({ flowToken: ChatgptFlowToken, authorizeUrl: z.string().min(1).max(2048) })
  .strict();

export const ChatgptLoopbackCancelArgs = z.object({ flowToken: ChatgptFlowToken }).strict();

/**
 * 07.23 (D-18): `openChatWindow(conversationId)`: a conversation id (a UUID, either letter case) and nothing else. The
 * main process builds the window's URL from the configured web origin; no path, URL or query crosses this call.
 */
export const OpenChatWindowArgs = z.uuid();
export const QuickChatOpenInAppArgs = z.uuid();
export const QuickChatSizeArgs = z.enum(["compact", "expanded"]);
export type QuickChatSize = z.infer<typeof QuickChatSizeArgs>;

/** C0 controls and DEL: never in a file ref. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: the point is to refuse control characters.
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/u;

/**
 * A root-relative file ref (07.25, UI-SPEC § Routes): 1-1024 characters of non-empty `/`-separated segments, none `.`
 * or `..`, no leading `/` (an empty first segment), no backslash, `?`, `#` or control character. Each segment becomes one
 * encoded path segment in main, so the ref can never leave the agent's files route or add a query.
 */
const FileRef = z
  .string()
  .min(1)
  .max(1024)
  .refine(
    (ref) =>
      !/[\\?#]/u.test(ref) &&
      !CONTROL_CHARS.test(ref) &&
      ref.split("/").every((segment) => segment !== "" && segment !== "." && segment !== ".."),
  );

/**
 * 07.25 (D-24, D-48): `openFileWindow({ agentId, root, ref })`: an agent id, a files root and a root-relative ref, and
 * nothing else. `attachment` is the dock's name for the uploads root, accepted so the web can pass either. No URL, path
 * or query crosses this call: the main process builds the window's URL from the configured web origin.
 */
export const OpenFileWindowArgs = z.union([
  z.strictObject({
    agentId: z.uuid(),
    root: z.enum(["memory", "sandbox", "uploads", "saved", "attachment"]),
    ref: FileRef,
  }),
  // Same checked projection as SharedFileRef. There is no owner, path or authority in this locator.
  z.strictObject({
    root: z.literal("shared"),
    itemId: z.uuid(),
    generation: z.int().positive().max(2147483647),
    version: z.int().positive().max(2147483647),
  }),
]);
export type OpenFileWindowArgs = z.infer<typeof OpenFileWindowArgs>;

/**
 * 07.13.1 (D-09): what the onboarding window may ask of the app update. The release link stays an `<a>` the
 * window-open guard checks, so it is not an action.
 */
export const UpdateActionArgs = z.enum(["check", "restart", "cancelWait", "moveToApplications"]);
export type UpdateActionArgs = z.infer<typeof UpdateActionArgs>;

/** Parse IPC args, turning Zod errors into a short message (never echo the payload back). */
export function parseArgs<T>(schema: z.ZodType<T>, value: unknown): T {
  const res = schema.safeParse(value);
  if (!res.success) {
    const first = res.error.issues[0];
    throw new Error(first?.message && first.code === "invalid_format" ? first.message : "invalid arguments");
  }
  return res.data;
}

// ---- results -----------------------------------------------------------------------------------

export const RuntimeInfo = z.object({
  id: z.string(),
  installed: z.boolean(),
  version: z.string().nullable(),
  loggedIn: z.boolean(),
  unavailable: z.literal("sandbox_unavailable").optional(),
});
export type RuntimeInfo = z.infer<typeof RuntimeInfo>;

/**
 * 07.11 (D-02): the device's runtime updates level. A local copy of the contracts enum: the desktop package does not
 * depend on `@ocw/contracts`.
 */
export const DesktopRuntimeUpdatesLevel = z.enum(["automatic", "notify", "off"]);
export type DesktopRuntimeUpdatesLevel = z.infer<typeof DesktopRuntimeUpdatesLevel>;

/**
 * 07.18.1 (D-12): where a runtime on this device gets its account, as the server told the daemon (`account.sources`).
 * A local copy of the contracts `AccountSourcePreview` discriminant: the desktop package does not depend on
 * `@ocw/contracts`. Only `source` is kept (the strategy and counts are not shown here and never reach web content).
 */
export const DesktopAccountSource = z.object({
  source: z.enum(["pool", "device_login", "none", "update_needed"]),
});
export type DesktopAccountSource = z.infer<typeof DesktopAccountSource>;

/** Per runtime id. */
export const DesktopAccountSources = z.record(z.string(), DesktopAccountSource);
export type DesktopAccountSources = z.infer<typeof DesktopAccountSources>;

/**
 * 07.11 (D-09): the subset of the daemon's `status().runtimeUpdates` the menu shows (the daemon sends every status
 * field; unknown keys are dropped). Every field is optional and the free-text ones are plain strings, so a newer daemon
 * that adds a state or a reason never breaks the parse.
 */
export const DaemonRuntimeUpdates = z.object({
  localLevel: DesktopRuntimeUpdatesLevel.optional(),
  /** `env` (OCW_RUNTIME_UPDATES, not switchable from the menu) or `config` (runtime.json). */
  localLevelSource: z.enum(["env", "config"]).optional(),
  effectiveLevel: DesktopRuntimeUpdatesLevel.optional(),
  orgLevelReceived: z.boolean().optional(),
  runtimes: z
    .array(
      z.object({
        runtime: z.string(),
        installedVersion: z.string().nullable().optional(),
        latestVersion: z.string().nullable().optional(),
        advisory: z.string().optional(),
        state: z.string().optional(),
        lastRun: z.object({ outcome: z.string().optional() }).nullable().optional(),
        reason: z.string().nullable().optional(),
      }),
    )
    .optional(),
});
export type DaemonRuntimeUpdates = z.infer<typeof DaemonRuntimeUpdates>;

/**
 * 07.13.1 (D-07): the daemon's restart hold for the app update, `status().appUpdate`. A local copy of the daemon's
 * shape (the desktop does not depend on `@ocw/contracts`): states and counts only. A newer end reason is dropped on
 * its own, so the state still reads.
 */
/** Review CR-01: the id the daemon gives a hold (a UUID); an unreadable one is dropped, never trusted. */
const HoldId = z.string().min(1).max(64).optional().catch(undefined);

export const DaemonAppUpdate = z.object({
  state: z.enum(["idle", "draining", "held"]),
  running: z.number().int().min(0),
  /** The hold that is on (review CR-01): the app quits only on `held` for its own hold's id. */
  holdId: HoldId,
  lastEnd: z.enum(["released", "timed_out", "auto_released"]).optional().catch(undefined),
});
export type DaemonAppUpdate = z.infer<typeof DaemonAppUpdate>;

/**
 * 07.13.1 (D-07): the answer to `appUpdateHold { drain }`. The app quits for an update only on `held: true`;
 * `blocked: "runtime_update"` (a 07.11 CLI job or the runtime self-update holds) means wait and ask again. Review
 * CR-01: `holdId` only when this request started the hold; a `held` without it is somebody else's hold.
 */
export const AppUpdateHoldAnswer = z.object({
  held: z.boolean(),
  state: z.enum(["idle", "draining", "held"]),
  running: z.number().int().min(0),
  blocked: z.literal("runtime_update").optional(),
  holdId: HoldId,
});
export type AppUpdateHoldAnswer = z.infer<typeof AppUpdateHoldAnswer>;

/** What the daemon returns over the control socket for `status` (subset we rely on). */
export const DaemonStatusPayload = z.object({
  paired: z.boolean(),
  connected: z.boolean(),
  /** The workspace keeps refusing this device's proof (absent on older daemons). A hint, never proof. */
  refused: z.boolean().optional().catch(undefined),
  deviceName: z.string().optional(),
  projects: z.number().optional(),
  runtimes: z.array(RuntimeInfo).optional(),
  sessions: z.array(z.unknown()).optional(),
  /** ADR-0012: the device's own Full access opt-in, as the daemon enforces it (absent on older daemons). */
  fullAccessOptIn: z.boolean().optional(),
  /** Where it comes from: `env` (OCW_ALLOW_FULL_ACCESS, not switchable from the menu) or `config` (runtime.json). */
  fullAccessSource: z.enum(["env", "config"]).optional(),
  /**
   * 07.11: the runtime CLIs' update status and the device's level (absent on older daemons and where maintenance does
   * not run). Main process only: never part of `DesktopStatus`. A block this app cannot read is dropped, never fatal.
   */
  runtimeUpdates: DaemonRuntimeUpdates.optional().catch(undefined),
  /** 07.13.1: the app update's restart hold (absent on older daemons; an unreadable block is dropped). */
  appUpdate: DaemonAppUpdate.optional().catch(undefined),
  /**
   * 07.18.1 (D-12): the server's answer for each runtime on this device (absent on older daemons and before the server
   * sent one; an unreadable block is dropped, never fatal).
   */
  accountSources: DesktopAccountSources.optional().catch(undefined),
});
export type DaemonStatusPayload = z.infer<typeof DaemonStatusPayload>;

/** Daemon `listProjects` entries (contain the absolute path; main process only). */
export const LocalProject = z.object({
  localId: z.string(),
  path: z.string(),
  name: z.string(),
  gitRemote: z.string().nullable(),
  defaultBranch: z.string().nullable(),
  addedAt: z.string(),
});
export type LocalProject = z.infer<typeof LocalProject>;

/** Daemon `offerFolder` (ADR-0128): its reference to the picked folder, or a fixed reason. Strict: never a path. */
export const OfferedFolder = z.discriminatedUnion("ok", [
  z.strictObject({
    ok: z.literal(true),
    folder: z.uuid(),
    name: z.string().min(1).max(255),
    project: z.boolean(),
  }),
  z.strictObject({ ok: z.literal(false), reason: z.enum(["off", "folder_unavailable", "folder_refused"]) }),
]);

/** `other_device`: the computer asked for is not this one, so nothing opened. */
export type ChooseProjectFolderResult =
  | { ok: true; folder: string; name: string }
  | { ok: false; reason: "other_device" | "canceled" | "refused" | "in_use" | "failed" };

/**
 * ADR-0185: `connecting`: linked, its runtime is reaching the workspace. `window`: something only the native window can
 * settle, now open. `stopped`: the person stopped the runtime on this computer. Never a pairing code.
 */
export type PairComputerResult = { state: "connecting" | "canceled" | "window" | "stopped" | "failed" };

/** What web content may see about a project: no path, no credentials. */
export interface PublicProject {
  localId: string;
  name: string;
  gitRemote: string | null;
  defaultBranch: string | null;
  addedAt: string;
}

export function toPublicProject(p: LocalProject): PublicProject {
  return {
    localId: p.localId,
    name: p.name,
    gitRemote: redactRemote(p.gitRemote),
    defaultBranch: p.defaultBranch,
    addedAt: p.addedAt,
  };
}

export type RuntimeState = "online" | "connecting" | "offline" | "needs_pairing" | "paused";

export interface DesktopStatus {
  state: RuntimeState;
  /** Human label for tray and UI ("Runtime online", "Needs pairing"…). */
  label: string;
  paired: boolean;
  daemon: "running" | "starting" | "stopped" | "restarting" | "external" | "locked" | "unavailable";
  deviceName: string | null;
  /** This installation's paired device. An id only. */
  deviceId?: string;
  /** The workspace no longer accepts this computer; the person can pair it again. */
  pairAgain?: true;
  projects: number;
  activeSessions: number;
  runtimes: RuntimeInfo[];
  /** Read-only for web content: Full access is switched only from the desktop Runtime menu or the CLI. */
  fullAccessOptIn: boolean;
  /** 07.18.1 (D-12): where each runtime gets its account, from the daemon (source only); absent = not known. */
  accountSources?: DesktopAccountSources;
  /** ADR-0134: per runtime id that is not installed, "Installing…" or "Install failed"; absent = nothing to say. */
  missingRuntimes?: Record<string, string>;
}

/**
 * What the bundled onboarding page receives: the status plus the app update's line (07.13.1, D-09), the same state the
 * tray shows. The 07.13 "Update available" link (D-18) arrives here as `appUpdate` of kind `link`. The web app gets
 * `DesktopStatus` only.
 */
export type OnboardingStatus = DesktopStatus & {
  /** Fixed sentences, versions, percentages, counts and the checked release URL only; never a path. */
  appUpdate?: OnboardingUpdate;
  /** Why the runtime is not ready (`runtimeProblem`); the window offers Retry with it. */
  runtimeProblem?: string;
};

/**
 * 07.13.1 (D-09): what the onboarding window shows about the app update. `link` is the release page (already checked
 * against the repository's releases); `move` offers "Move OCW to Applications", with the release link when an update
 * is known.
 */
export type OnboardingUpdate =
  | { kind: "link"; label: string; url: string }
  | { kind: "progress"; label: string }
  | { kind: "ready"; label: string }
  | { kind: "waiting"; label: string }
  | { kind: "move"; label: string; link?: { label: string; url: string } }
  | { kind: "error"; label: string };

export interface ChatgptLoopbackPrepared {
  flowToken: string;
  port: number;
}

export type ChatgptLoopbackResult =
  | { ok: true; redirectUrl: string }
  | { ok: false; reason: "timeout" | "cancelled" | "invalid_url" };

/** 07.23 (D-18): `focused` = that chat's window was already open; `no_server` = no web origin yet, nothing opened. */
export type OpenChatWindowResult = { ok: true; focused: boolean } | { ok: false; reason: "no_server" };

/** 07.25 (D-24): `focused` = that file's window was already open; `no_server` = no web origin yet, nothing opened. */
export type OpenFileWindowResult = OpenChatWindowResult;

export type AddProjectResult =
  /** `notice`: a short note for the user (e.g. the folder has no git repository); folder names only, never a path. */
  | { ok: true; project: PublicProject; notice?: string }
  | { ok: false; canceled: true }
  | { ok: false; canceled: false; error: string };
