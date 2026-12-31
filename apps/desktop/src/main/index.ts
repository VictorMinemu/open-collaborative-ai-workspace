// OCW desktop shell (Electron main process).
//
// - Single instance; dock + menu-bar (tray) app.
// - Bundled onboarding starts a signed device request. A trusted owner approves it in Settings.
// - Main holds protected enrollment records and passes identity only to the supervised daemon.
// - Supervises apps/local-runtime (ADR-0005) and uses the control socket plus an inherited folder consent pipe.
// - Every workspace window loads the installed renderer; `window.ocwDesktop` is a narrow, validated bridge.
// - Full access opt-in (ADR-0012): switched ONLY from the Runtime menu / tray here, after a native confirmation;
//   written to the daemon's runtime.json and applied with `reloadConfig`. Web content can only read it.
// - Runtime CLI updates (07.11, D-02, D-09): the Runtime menu / tray shows each runtime's update status from the
//   daemon and switches the device's own level (Automatic / Notify only / Off) the same way as Full access, without a
//   confirmation. Web content never sees or sets it.
// - Browser opt-in (07.13, D-10, PD-27): "Allow the browser on this computer" in the Runtime menu / tray, after a
//   native confirmation, written to runtime.json like Full access. Web content never sees or sets it.
// - Projects folder (07.22, D-04): "Projects folder…" in the Runtime menu / tray opens a native folder chooser; the
//   main process checks the folder, writes `projects.root` to runtime.json and asks the daemon to `reloadConfig`. No
//   IPC channel, preload API or web route can set it, and its path never leaves this computer.
// - The app's own update (07.13.1, ADR-0046): the platform's one updater (NSIS, AppImage or the ad-hoc macOS updater,
//   platform-updater.ts; release builds only) is driven by one AppUpdateController at the org ∩ device 07.11 level.
//   "Check for updates…", progress, "Restart to update" and the wait for running sessions live in the tray and the
//   Runtime menu (and the onboarding window), and in the main window's title bar when there is something to do
//   (ADR-0162: the page gets a finished view and sends one action of a closed list; never in a browser). The install starts only from Electron's `quit`
//   event, after `before-quit` stopped the daemon. Where the app cannot update itself (.deb, a Mac from the disk image
//   or an unwritable folder, other builds) the daily 07.13 GitHub notice links the release page instead.
//   ADR-0109: "Update channel" (Stable / Staging) in the tray and the Runtime menu, where the updater can follow
//   Staging; the choice is this installation's own (config.json), never set by the renderer or a workspace.
// - Agent chat windows (07.23, D-06, D-18): the main window asks `openChatWindow(conversationId)`; this process checks
//   the id, builds the same-origin `/agent/c/<id>?window=1` URL itself and opens (or focuses) one window per chat. The
//   global `window.open` deny stays as it is.

import { type ChildProcess, spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, statSync, truncateSync, writeSync } from "node:fs";
import { hostname, uptime } from "node:os";
import { basename, join } from "node:path";
import { Duplex } from "node:stream";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { COMPUTER_COPY, LOCAL_CONTROL_PROOF_MS, PRODUCT_NAME, type WorkspaceViewer } from "@ocw/contracts";
import {
  FolderChoose,
  type FolderDesktopIdentity,
  FolderExportProof,
  FolderExportSelection,
  FolderManage,
} from "@ocw/contracts/folder-native";
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  globalShortcut,
  type IpcMainInvokeEvent,
  ipcMain,
  Menu,
  type MenuItemConstructorOptions,
  Notification,
  nativeImage,
  nativeTheme,
  powerMonitor,
  safeStorage,
  screen,
  shell,
  Tray,
} from "electron";
import { DESKTOP_REVOKED_EXIT } from "../../../local-runtime/src/desktop-identity.js";
import { Channels } from "../shared/channels";
import {
  AddProjectArgs,
  type AddProjectResult,
  ApplyFolderArgs,
  AppUpdateHoldAnswer,
  ChatgptLoopbackAwaitArgs,
  ChatgptLoopbackCancelArgs,
  CheckServerArgs,
  ChooseProjectFolderArgs,
  CompareFolderFileArgs,
  CompareFolderResultArgs,
  DaemonStatusPayload,
  DesktopRuntimeUpdatesLevel,
  type DesktopStatus,
  EnrollArgs,
  EnrollResult,
  FinishArgs,
  InterruptFolderArgs,
  ListRecoveryArgs,
  LocalProject,
  NoArgs,
  type OnboardingStatus,
  OpenChatWindowArgs,
  OpenFileWindowArgs,
  PairComputerArgs,
  type PairComputerResult,
  PairingCodeArgs,
  type PublicProject,
  parseArgs,
  QuickChatOpenInAppArgs,
  QuickChatSizeArgs,
  SaveRecoveryArgs,
  SetBadgeCountArgs,
  ShowAppMenuArgs,
  TitleBarThemeArgs,
  type TitleBarUpdate,
  type TitleBarUpdateAction,
  TitleBarUpdateActionArgs,
  toPublicProject,
  UpdateActionArgs,
} from "../shared/ipc";
import { ProjectPathError, validateProjectDir } from "../shared/project-path";
import { runtimeProblem } from "../shared/runtime-problem";
import { pairingMenuItems, protectedRuntimeState } from "../shared/runtime-state";
import { runtimeUpdateLines, runtimeUpdatesMenuModel } from "../shared/runtime-updates";
import { type DaemonProcessState, deriveStatus, sameStatus } from "../shared/status";
import { deriveApiUrl, isSafeExternalUrl, normalizeServerUrl, UrlError } from "../shared/urls";
import {
  AppUpdateController,
  type AppUpdateMenuAction,
  type AppUpdateView,
  appImageUpdateNotice,
  appUpdateMenuModel,
  type DaemonKind,
  installFailureNotice,
  offeredAction,
  onboardingUpdateView,
  updateChannelMenu,
} from "./app-update";
import { RELEASE_BUILD, UNSIGNED_RELEASE_BUILD } from "./build-flags";
import { CHAT_WINDOW_OPTIONS, createChatWindows } from "./chat-window";
import {
  awaitChatgptCallback,
  cancelAllChatgptLoopbacks,
  cancelChatgptLoopback,
  prepareChatgptLoopback,
} from "./chatgpt-loopback";
import { chooseProjectFolder } from "./choose-project-folder";
import { ConfigStore, type TokenCipher } from "./config-store";
import { cancelAllConnectorLoopbacks } from "./connector-loopback";
import {
  authenticatedControlRequest,
  ControlError,
  confirmDesktopPrompt,
  controlSocketPath,
  releaseIdleHold,
  requestIdleHold,
} from "./control-client";
import {
  buildDaemonEnv,
  daemonStdio,
  folderRestoreState,
  ocwHomeDir,
  prepareDesktopLaunch,
  resolveDaemonCommand,
  restoreLocalFolders,
} from "./daemon-launch";
import { checkServer, DesktopEnrollment } from "./enroll";
import { createFileWindows, FILE_WINDOW_OPTIONS } from "./file-window";
import {
  applyFolderSelection,
  compareFolderFile,
  compareFolderResult,
  confirmFolderConsent,
  confirmFolderExport,
  DesktopFolderPipe,
  listFolderRecovery,
  previewFolderExport,
  saveFolderRecovery,
  stopFolderSelection,
} from "./local-folders";
import {
  AT_LOGIN_ARG,
  createLoginItem,
  LOGIN_ITEM_CHECK_MS,
  type LoginItemSystem,
  loginItemPlace,
  loginItemQuestion,
  openedAtLogin,
} from "./login-item";
import {
  createAdhocMacUpdater,
  macInstallTarget,
  readSwapResult,
  recordInstallFailure,
  sweepLeftovers,
} from "./mac-update";
import { pairComputer } from "./pair-computer";
import { DesktopOwnership, type DesktopScope, hasLaunchReceipt, type StartRefusal } from "./pidfile";
import { channelSwitch, createPlatformUpdater, type UpdaterMode, updaterMode } from "./platform-updater";
import { bindPower, PowerStatus } from "./power";
import {
  createQuickChatWindow,
  isQuickSender,
  mainChatUrl,
  QUICK_CHAT_WINDOW_OPTIONS,
} from "./quick-chat-window";
import { createQuickShortcut, quickShortcutMenu } from "./quick-shortcut";
import {
  checkProjectsFolder,
  readDaemonBrowser,
  readDaemonFullAccess,
  readDaemonProjectsRoot,
  readDaemonRuntimeUpdates,
  readDaemonTerminal,
  writeDaemonBrowser,
  writeDaemonFullAccess,
  writeDaemonProjectsRoot,
  writeDaemonRuntimeUpdates,
  writeDaemonTerminal,
} from "./runtime-config";
import { LocalRuntimeUnavailable } from "./runtime-unavailable";
import { hardenedPreferences, installGlobalGuards, isTrustedSender, restrictNavigation } from "./security";
import { createSessionEditor } from "./session-editor";
import { acquireSingleInstanceLock } from "./single-instance";
import { DaemonSupervisor } from "./supervisor";
import { offeredTitleBarAction, releasePage, titleBarUpdate } from "./title-bar-update";
import { hasUnsentWork } from "./unsent-work";
import { readUpdateAttempt, recordUpdateAttempt } from "./update-attempt";
import { initialUpdateChannel, type UpdateChannel } from "./update-channel";
import {
  checkForUpdate,
  fileUpdateStore,
  isReleasePageUrl,
  UPDATE_CHECK_INTERVAL_MS,
  type UpdateCheckResult,
} from "./update-check";
import { updateDaemonKind } from "./update-daemon-kind";
import {
  drawsTitleBar,
  drawsWindowButtons,
  isMainChromeFrame,
  isMainChromeSender,
  mainWindowChrome,
  titleBarOverlay,
} from "./window-chrome";
import { createInstalledWindow, LOGIN, registerWorkspaceScheme } from "./workspace-origin";
import { createWorkspaceSessionStore, type WorkspaceSessionPersistence } from "./workspace-session-store";
import type { WorkspacePromptSource } from "./workspace-transport";

// Only the private installed partitions handle this scheme.
registerWorkspaceScheme();

const DEFAULT_WEB_URL = "http://localhost:3000";
const STATUS_POLL_MS = 2500;
/** After Electron's mover said it moved the app, the process should exit at once; still running after this, it did not. */
const MOVE_EXIT_BOUND_MS = 15_000;
/** What a window shows until its page paints: the app's own background, light or dark as the computer is now. */
const background = () => (nativeTheme.shouldUseDarkColors ? "#0c0c0e" : "#ffffff");

// Test/dev isolation: a separate profile directory (must be set before `ready`).
if (process.env.OCW_DESKTOP_USER_DATA) app.setPath("userData", process.env.OCW_DESKTOP_USER_DATA);

// ---------------------------------------------------------------------------------------------

const DIST = join(__dirname, "..");
const asset = (...p: string[]) => join(DIST, "assets", ...p);
const ocwHome = ocwHomeDir();
const socketPath = controlSocketPath(ocwHome);

let store: ConfigStore;
/** ADR-0138: the main workspace window's sealed sign-in, beside (never inside) the device config. */
let workspaceSessions: WorkspaceSessionPersistence | undefined;
const control = () => store.currentControlAuthority();
async function controlRequest(...args: Parameters<ReturnType<typeof authenticatedControlRequest>>) {
  const instanceId = supervisor.instanceId;
  if (!instanceId || !storageGate().start) throw new ControlError("runtime control unavailable");
  return authenticatedControlRequest({ control, instanceId })(...args);
}
let supervisor: DaemonSupervisor;
let starting: Promise<void> | undefined;
let resetting = false;
let mainWindow: BrowserWindow | null = null;
let onboardingWindow: BrowserWindow | null = null;
let onboardingNavigation = 0;
let enrollment: DesktopEnrollment | undefined;
let tray: Tray | null = null;
let paused = false;
let stoppedByUser = false;
let lifecycleAction: Promise<void> | undefined;
type UpdateOwner = { instanceId: string; scope: DesktopScope };
let updateHold: (UpdateOwner & { holdId: string }) | null = null;
let holdOwner: UpdateOwner | undefined;
let externalDaemon = false;
let updateRequested = false;
/** No window was open when the update asked for its restart. */
let restartsWithoutWindow = false;
let installReady = false;
let lastReport: DaemonStatusPayload | null = null;
const powerStatus = new PowerStatus();
/** runtime.json's Full access opt-in as last read here (shown while the daemon is unreachable). */
let localFullAccess = false;
/** runtime.json's browser opt-in as last read here (07.13, D-10); the menu shows it, web content never sees it. */
let localBrowser = false;
let localTerminal = false;
/** runtime.json's runtime updates level as last read here (shown while the daemon is unreachable). */
let localUpdatesLevel: DesktopRuntimeUpdatesLevel = "automatic";
/** What the menu last showed about runtime updates: they are not part of DesktopStatus (web content never sees them). */
let updatesChromeKey = "";
let status: DesktopStatus | null = null;
/**
 * The last "Update available" answer (07.13, D-18), kept only where the app has no updater of its own (07.13.1, D-05,
 * D-06); it feeds the controller's fallback link. Tray, Runtime menu and onboarding window only, never the web app.
 */
let updateNotice: UpdateCheckResult = { available: false };
/** The app's own update (07.13.1): one controller, created in main() once the supervisor exists. */
let appUpdate: AppUpdateController | null = null;
/** Whether this install has a platform updater; without one, "Check for updates…" forces the GitHub notice. */
let hasPlatformUpdater = false;
/** What the update lines last showed, so a download's progress events rebuild the menus only when a line changes. */
let appUpdateChromeKey = "";
/** What the main window's title bar was last told about the app update (ADR-0162). */
let titleBarShown: TitleBarUpdate | null = null;
/**
 * The pid of the app's own daemon, captured before the daemon is stopped: when the restart hold is asked and again in
 * `before-quit` right before `shutdown()`, because `shutdown()` clears the supervisor's child and reading
 * `supervisor.pid` at install time (the `quit` event) would always give 0. The macOS swap helper waits for this pid to
 * exit before it swaps the bundle; `0` means none of the app's own was running (paused, external or already stopped),
 * and the helper then skips the daemon wait.
 */
let recordedDaemonPid = 0;
let polling = false;
/** For the onboarding window's reason and Retry (`runtimeProblem`): since when the runtime is in its state, and how the
 * last start ended. */
let runtimeSince = Date.now();
let runtimeExit: number | "blocked" | null = null;
let runtimeProblemShown: string | null = null;
let quitting = false;
let cleanedUp = false;

function log(msg: string): void {
  if (!app.isPackaged) process.stdout.write(`[ocw-desktop] ${msg}\n`);
}

function webOrigin(): string | null {
  return store?.config.webUrl ?? null;
}

function retireChangedServer(webUrl: string, apiUrl: string): void {
  if (webUrl === webOrigin() && apiUrl === store?.config.apiUrl) return;
  void workspaceSessions?.clear();
  quickChat.close();
  chatWindows.closeAll();
  fileWindows.closeAll();
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.destroy();
}

// ---- daemon ---------------------------------------------------------------------------------

function openDaemonLog(): number | "ignore" {
  try {
    const dir = join(app.getPath("userData"), "logs");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, "daemon.log");
    try {
      if (statSync(file).size > 5 * 1024 * 1024) truncateSync(file, 0);
    } catch {
      // first run
    }
    return openSync(file, "a", 0o600);
  } catch {
    return "ignore";
  }
}

/** ADR-0199: a start refused before any process exists writes nothing itself. One line per reason, a fixed code only. */
function logRefusedStart(code: StartRefusal): void {
  const out = openDaemonLog();
  if (out === "ignore") return;
  try {
    writeSync(out, `${new Date().toISOString()} WARN runtime not started (${code}); trying again\n`);
  } catch {
    // The menu still says it.
  } finally {
    closeSync(out);
  }
}

let folderPipe: DesktopFolderPipe | null = null;
let releaseLaunch: (() => void) | undefined;
let folderNavigation = 0;
let folderIdentity: {
  subject: FolderDesktopIdentity;
  at: number;
  navigation: number;
  pipe: DesktopFolderPipe;
} | null = null;
function invalidateFolderContext() {
  folderPipe?.invalidate();
  folderNavigation++;
  folderIdentity = null;
}
function runtimeStorageState() {
  const state = store.storageState();
  return store.config.version === 1 && protectedRuntimeState(state).start ? "locked" : state;
}
function storageGate() {
  return protectedRuntimeState(runtimeStorageState());
}

/** Re-read the installation and pairing on every admission and proof. No
 * decrypted credential is retained in the owner record or the supervisor. */
function desktopScope(): DesktopScope | null {
  const authority = store.currentControlAuthority();
  const gate = storageGate();
  if (!authority || !gate.start) return null;
  const identity = store.launchIdentity();
  if (!identity && !gate.pair) return null;
  return {
    installationId: authority.installationId,
    generation: authority.generation,
    appVersion: app.getVersion(),
    deviceId: identity?.kind === "signed" ? identity.recovery.deviceId : (identity?.deviceId ?? null),
    deviceGeneration: identity?.kind === "signed" ? identity.recovery.generation : null,
  };
}

/** Select the device from the protected installation, independently of the execution host.
 * Retain only this public projection while awaiting the API and the supervised daemon. */
function supervisedOwner(api: string, viewer: WorkspaceViewer) {
  if (!store.currentInstallation()) throw new ControlError("Prompt origin unavailable");
  if (store.storageState() === "unpaired") return null;
  const instanceId = supervisor.instanceId;
  const authority = store.currentControlAuthority();
  const identity = store.launchIdentity();
  // The supervised runtime is not running: say why in a fixed sentence (the identity checks below stay a plain refusal).
  if (paused || stoppedByUser) throw new LocalRuntimeUnavailable("stopped");
  if (lifecycleAction || quitting || supervisor.state === "starting" || supervisor.state === "restarting")
    throw new LocalRuntimeUnavailable("restarting");
  if (resetting || externalDaemon || !storageGate().start || !instanceId || supervisor.state !== "running")
    throw new LocalRuntimeUnavailable("unavailable");
  if (
    quitting ||
    paused ||
    stoppedByUser ||
    resetting ||
    externalDaemon ||
    lifecycleAction ||
    !storageGate().start ||
    !instanceId ||
    supervisor.state !== "running" ||
    authority?.kind !== "desktop-control-v1" ||
    identity?.kind !== "signed" ||
    identity.apiUrl !== api ||
    identity.webUrl !== webOrigin() ||
    identity.recovery.organizationId !== viewer.organizationId ||
    identity.recovery.ownerUserId !== viewer.userId
  )
    throw new ControlError("Prompt origin unavailable");
  const { organizationId, ownerUserId, deviceId, generation } = identity.recovery;
  return {
    instanceId,
    installationId: authority.installationId,
    installationGeneration: authority.generation,
    pairingId: identity.pairingId,
    owner: { organizationId, ownerUserId, deviceId, generation },
  };
}

const promptOrigin: WorkspacePromptSource = (api, viewer) => {
  const selected = supervisedOwner(api, viewer);
  if (!selected) return null;
  const current = () => isDeepStrictEqual(selected, supervisedOwner(api, viewer));
  return {
    deviceId: selected.owner.deviceId,
    generation: selected.owner.generation,
    current,
    confirm: (challenge, signal) =>
      confirmDesktopPrompt(
        { control: () => (current() ? control() : null), instanceId: selected.instanceId },
        socketPath,
        api,
        selected.owner,
        challenge,
        signal,
      ),
  };
};

function spawnDaemon(instanceId: string): ChildProcess {
  const identity = store.launchIdentity();
  const control = store.currentControlAuthority();
  const gate = storageGate();
  if (
    quitting ||
    paused ||
    stoppedByUser ||
    resetting ||
    !control ||
    !gate.start ||
    (!gate.pair && !identity)
  ) {
    throw new Error("Protected runtime is unavailable");
  }
  // The unpaired daemon receives only the tagged management section.
  const reject = identity ? store.rejectionHandler() : null;
  const launch = prepareDesktopLaunch(identity, control);
  const cmd = resolveDaemonCommand({
    protectedLaunch: true,
    isPackaged: app.isPackaged,
    appPath: app.getAppPath(),
    resourcesPath: process.resourcesPath,
    execPath: process.execPath,
    env: process.env,
  });
  const env = buildDaemonEnv(process.env, {
    apiUrl: store.config.apiUrl,
    electronAsNode: cmd.electronAsNode,
    appVersion: app.getVersion(),
  });
  const out = openDaemonLog();
  try {
    // A detached process keeps serving its current turn across shell exits.
    env.OCW_DESKTOP_INSTANCE = instanceId;
    // windowsHide: no console window for the daemon on Windows.
    const child = spawn(cmd.command, cmd.args, {
      cwd: cmd.cwd,
      env,
      detached: true,
      windowsHide: true,
      stdio: daemonStdio(out, identity !== null),
    });
    folderPipe?.close();
    invalidateFolderContext();
    const pipe = child.stdio[3];
    const handoff = child.stdio[4];
    const channel: DesktopFolderPipe | null =
      launch.folderSecret && pipe instanceof Duplex
        ? new DesktopFolderPipe(instanceId, pipe, launch.folderSecret, () => {
            if (folderPipe !== channel) return;
            folderPipe = null;
            invalidateFolderContext();
            if (!quitting) publishStatus();
          })
        : null;
    folderPipe = channel;
    const failed = () => {
      channel?.close();
      handoff?.destroy();
      // An incomplete descriptor is rejected by the daemon before startup.
    };
    // Wait for the synchronous receipt commit before transferring the private
    // launch section. A cancelled launch can only close its own descriptors.
    queueMicrotask(() => {
      if (
        !(handoff instanceof Duplex) ||
        !child.pid ||
        (identity && !channel) ||
        quitting ||
        !hasLaunchReceipt(ocwHome, instanceId, child.pid)
      )
        return failed();
      void launch.transfer(handoff, child.pid).catch(failed);
    });
    const onExit = (code: number | null) => {
      if (code === DESKTOP_REVOKED_EXIT && reject) {
        lastReport = null;
        // Fence a timer restart immediately, before the serialized durable write.
        void reject()
          .catch(() => log("Could not save device rejection"))
          .finally(publishStatus);
      }
      release();
    };
    const release = () => {
      child.off("exit", onExit);
      if (releaseLaunch === release) releaseLaunch = undefined;
      handoff?.destroy();
      channel?.close();
    };
    releaseLaunch = release;
    child.once("exit", onExit);
    return child;
  } finally {
    if (typeof out === "number") closeSync(out);
  }
}

function daemonState(): DaemonProcessState {
  if (externalDaemon) return "external";
  return supervisor.state;
}

function startDaemon(): Promise<void> {
  starting ??= checkedStart().finally(() => {
    starting = undefined;
    publishStatus();
  });
  return starting;
}

async function checkedStart(): Promise<void> {
  try {
    await store.migrate();
  } catch {
    lastReport = null;
    return;
  }
  if (quitting || resetting || paused || stoppedByUser || !storageGate().start) return;
  await supervisor.start();
  lastReport = supervisor.report;
}

// ---- status ---------------------------------------------------------------------------------

function computeStatus(): DesktopStatus {
  const gate = storageGate();
  const current = deriveStatus({
    paused,
    paired: store.paired,
    daemon: gate.start ? daemonState() : store.storageState() === "locked" ? "locked" : "unavailable",
    report: gate.start ? lastReport : null,
    localFullAccess,
    deviceId: store.config.deviceId,
  });
  if (gate.label)
    return {
      ...current,
      state: "offline",
      label: gate.label,
      ...(runtimeStorageState() === "revoked" ? { pairAgain: true as const } : {}),
    };
  if (powerStatus.parkedOwner && supervisor.instanceId === powerStatus.parkedOwner && gate.start && !paused)
    return { ...current, state: "offline", label: "Runtime offline" };
  return current;
}

function publishStatus(): void {
  // A fresh management proof may restore monitoring, never this launch's
  // private channel. Status loss retires it even when the child is alive.
  if (
    folderPipe &&
    ((supervisor.state !== "starting" && !folderPipe.matches(supervisor.instanceId)) || !storageGate().start)
  )
    folderPipe.close();
  const problem = currentRuntimeProblem();
  if (problem !== runtimeProblemShown) {
    runtimeProblemShown = problem;
    sendOnboardingStatus();
  }
  const next = computeStatus();
  const updatesKey = JSON.stringify([
    folderMenuState(),
    runtimeUpdateLines(lastReport),
    runtimeUpdatesMenuModel(lastReport, localUpdatesLevel),
    problem,
  ]);
  const statusChanged = !sameStatus(status, next);
  if (!statusChanged && updatesKey === updatesChromeKey) return;
  if (next.pairAgain && !status?.pairAgain && !resetting)
    notify(
      "This computer needs pairing again",
      "Your workspace no longer recognizes it. Open the Tandem menu and choose “Pair this computer again…”.",
    );
  status = next;
  updatesChromeKey = updatesKey;
  if (statusChanged) {
    if (mainWindow && primary?.attach()) mainWindow.webContents.send(Channels.statusChanged, next);
    sendOnboardingStatus();
  }
  refreshChrome();
}

/**
 * What the onboarding window shows: the status plus the app update's line (07.13.1, D-09). The web app never gets it.
 */
function onboardingStatus(): OnboardingStatus {
  const s = status ?? computeStatus();
  const line = appUpdate ? onboardingUpdateView(appUpdate.view()) : undefined;
  const problem = currentRuntimeProblem();
  return { ...s, ...(line ? { appUpdate: line } : {}), ...(problem ? { runtimeProblem: problem } : {}) };
}

function currentRuntimeProblem(): string | null {
  if (paused || stoppedByUser || resetting || quitting || !storageGate().start) return null;
  return runtimeProblem({
    daemon: daemonState(),
    failures: supervisor.failures,
    lastExit: runtimeExit,
    refusal: supervisor.refusal,
    refusedMs: supervisor.refusedMs,
    waitedMs: Date.now() - runtimeSince,
    toolsKnown: !!lastReport?.runtimes,
  });
}

/** "Retry" in the onboarding window: only a new start or a new question, never a stop. */
async function retryRuntime(): Promise<void> {
  if (lifecycleAction || quitting || resetting || paused || stoppedByUser || !storageGate().start) return;
  runtimeSince = Date.now();
  runtimeExit = null;
  await starting;
  await supervisor.retry();
  await pollStatus();
}

/** The one pairing of this app, whether its window or the agent's card (ADR-0185) started it. */
function desktopEnrollment(): DesktopEnrollment {
  enrollment ??= new DesktopEnrollment(store, async () => {
    if (!paused && !stoppedByUser && !quitting) {
      await starting;
      if (externalDaemon || !(await supervisor.reconnect()))
        throw new ControlError("runtime control unavailable");
    }
    publishStatus();
  });
  return enrollment;
}

/** ADR-0185: the native question before this computer is linked from the agent's card. */
async function confirmPairing(language: "en" | "es", device: string): Promise<boolean> {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  const copy = COMPUTER_COPY[language];
  const fill = (text: string) => text.replace("{product}", PRODUCT_NAME).replace("{device}", () => device);
  const { response } = await dialog.showMessageBox(mainWindow, {
    type: "question",
    title: PRODUCT_NAME,
    message: fill(copy["confirm.message"]),
    detail: fill(copy["confirm.detail"]),
    buttons: [copy["confirm.no"], copy["confirm.yes"]],
    defaultId: 1,
    cancelId: 0,
    noLink: true,
  });
  return response === 1;
}

let pairing: Promise<PairComputerResult> | null = null;
function pairThisComputer(event: IpcMainInvokeEvent, language: "en" | "es", active: () => boolean) {
  const window = primary;
  if (!window) return Promise.resolve<PairComputerResult>({ state: "failed" });
  const device = store.config.deviceName ?? hostname().replace(/\.local$/, "");
  // A second press joins the first one: one question, one request.
  pairing ??= (async () => {
    if (store.config.version === 1) await store.migrate();
    return pairComputer({
      active,
      running: () => !paused && !stoppedByUser && !quitting && !resetting,
      // A runtime this app does not supervise is linked by its own command: the window says so.
      removed: () => removedFromWorkspace() || externalDaemon,
      enrollment: desktopEnrollment,
      deviceName: device,
      confirm: () => confirmPairing(language, device),
      approve: (request) => window.approveOwnPairing(event, request, new AbortController().signal),
      openWindow: openOnboarding,
    });
  })()
    .catch((): PairComputerResult => ({ state: "failed" }))
    .finally(() => {
      pairing = null;
    });
  return pairing;
}

/** The workspace no longer accepts this computer: refused now, or a removal already on record. */
function removedFromWorkspace(): boolean {
  return store.storageState() === "revoked" || computeStatus().pairAgain === true;
}

function sendOnboardingStatus(): void {
  if (onboardingWindow && !onboardingWindow.isDestroyed()) {
    onboardingWindow.webContents.send(Channels.statusChanged, onboardingStatus());
  }
}

// ---- app update (07.13.1, ADR-0046) and the fallback notice (07.13, D-18, PD-21) ------------

/** Opens a release page in the default browser, only after both URL checks (T-07.13-11-01). */
function openReleasePage(url: string): void {
  if (isSafeExternalUrl(url) && isReleasePageUrl(url)) void shell.openExternal(url);
}

/**
 * The fallback notice, only where the app has no updater of its own (`.deb`, a Mac from the disk image, translocated
 * or unwritable, an unsupported platform, a packaged non-release build): asks GitHub's public releases/latest at most
 * once a day (the stored answer covers restarts; `force`, a click on "Check for updates…", asks again) and hands the
 * answer to the controller's fallback link. Packaged builds only (a dev build's 0.1.0 is not a release);
 * `OCW_DESKTOP_UPDATE_CHECK=1` turns it on in dev. Never throws, never downloads.
 */
async function runUpdateCheck(opts: { force?: boolean } = {}): Promise<void> {
  if (hasPlatformUpdater) return;
  if (!app.isPackaged && process.env.OCW_DESKTOP_UPDATE_CHECK !== "1") return;
  const next = await checkForUpdate({
    current: app.getVersion(),
    fetchImpl: fetch,
    now: Date.now,
    store: fileUpdateStore(app.getPath("userData")),
    force: opts.force === true,
  }).catch((): UpdateCheckResult => updateNotice);
  appUpdate?.setFallbackNotice(next.available ? { version: next.version, url: next.url } : null);
  if (JSON.stringify(next) === JSON.stringify(updateNotice)) return;
  updateNotice = next;
  if (next.available) log(`update available: v${next.version}`);
  refreshChrome();
  sendOnboardingStatus();
}

/**
 * "Move OCW to Applications to get automatic updates" (D-05): held like a restart. Electron's mover terminates and
 * relaunches the app by itself, so the daemon is stopped here first instead of relying on `before-quit` (with
 * `cleanedUp` already true, a `before-quit` the mover may still emit passes straight through). A cancelled move starts
 * the daemon again and releases the hold.
 */
async function moveToApplications(): Promise<void> {
  const controller = appUpdate;
  if (!controller || process.platform !== "darwin") return;
  // Review IN-01: Electron answers true without moving or exiting for an app already in an Applications folder.
  if (app.isInApplicationsFolder()) return;
  await controller.holdThen(async () => {
    quitting = true;
    recordedDaemonPid = externalDaemon ? 0 : (supervisor.pid ?? 0);
    if (!(await shutdown())) {
      quitting = false;
      throw new Error("Runtime did not stop");
    }
    cleanedUp = true;
    let moved = false;
    let failed = false;
    try {
      moved = app.moveToApplicationsFolder();
    } catch {
      failed = true; // anything but the person's own cancel; the error text may carry a path, so it is not shown
    }
    let restored = false;
    const restore = async (notMoved: boolean) => {
      if (restored) return;
      restored = true;
      quitting = false;
      cleanedUp = false;
      if (!paused) await startDaemon();
      controller.cancelWait();
      if (notMoved)
        notify(
          "Tandem was not moved",
          "Move Tandem to the Applications folder in the Finder, then open it from there.",
        );
      void pollStatus();
    };
    if (moved) {
      // A real move quits and relaunches this process at once; still running after the bound, nothing moved (IN-01).
      setTimeout(() => void restore(true), MOVE_EXIT_BOUND_MS);
      return;
    }
    await restore(failed);
  });
}

/** The update lines' actions (tray, Runtime menu and the onboarding window's update panel). */
function runUpdateAction(action: AppUpdateMenuAction, url?: string): void {
  const controller = appUpdate;
  if (!controller) return;
  // Review IN-01: only an action the current view offers (the onboarding page's IPC included).
  if (!offeredAction(controller.view(), action, url)) return;
  switch (action) {
    case "check":
      if (hasPlatformUpdater) void controller.check("click");
      else void runUpdateCheck({ force: true });
      return;
    case "restart":
      void controller.restart();
      return;
    case "cancelWait":
      controller.cancelWait();
      return;
    case "postpone":
      controller.postpone();
      return;
    case "openRelease":
      if (url) openReleasePage(url);
      return;
    case "moveToApplications":
      void moveToApplications();
      return;
  }
}

/**
 * ADR-0109: the "Update channel" radio items. The controller refuses a switch it does not offer; only a switch it made
 * is stored, in this installation's own settings.
 */
function chooseUpdateChannel(next: UpdateChannel): void {
  if (!appUpdate?.setChannel(next)) {
    refreshChrome(); // put the radio check back on the current channel
    return;
  }
  log(`app updates: ${next} channel`);
  void store.update({ updateChannel: next }).catch(() => log("Could not save the update channel"));
}

/** The hour as the system writes it: the app's own language may write another one. */
const menuClock = (at: number) =>
  new Intl.DateTimeFormat(app.getSystemLocale() || undefined, { timeStyle: "short" }).format(at);

/** The controller's lines followed by a separator, at the top of the tray and the Runtime menu (D-09). */
function appUpdateItems(): MenuItemConstructorOptions[] {
  if (!appUpdate) return [];
  const view = appUpdate.view();
  const items = appUpdateMenuModel(view, menuClock);
  const channels = updateChannelMenu(view);
  if (items.length === 0 && !channels) return [];
  return [
    ...items.map((item): MenuItemConstructorOptions => {
      const { action, url } = item;
      return {
        label: item.label,
        enabled: item.enabled,
        ...(action ? { click: () => runUpdateAction(action, url) } : {}),
      };
    }),
    ...(channels
      ? [
          {
            label: channels.label,
            submenu: channels.items.map(
              (item): MenuItemConstructorOptions => ({
                label: item.label,
                type: "radio",
                checked: item.checked,
                enabled: item.enabled,
                click: () => chooseUpdateChannel(item.channel),
              }),
            ),
          },
        ]
      : []),
    { type: "separator" },
  ];
}

/** ADR-0162: one action from the title bar, only while it offers it. Every address is chosen here. */
function runTitleBarAction(action: TitleBarUpdateAction): void {
  const controller = appUpdate;
  if (!controller) return;
  const view = controller.view();
  if (!offeredTitleBarAction(view, action)) return;
  switch (action) {
    case "check":
      if (hasPlatformUpdater) void controller.check("click");
      else void runUpdateCheck({ force: true });
      return;
    case "restart":
      void controller.restart();
      return;
    case "cancelWait":
      controller.cancelWait();
      return;
    case "postpone":
      controller.postpone();
      return;
    case "openRelease":
      openReleasePage(releasePage(view));
      return;
    case "moveToApplications":
      void moveToApplications();
      return;
  }
}

/** Tells the installed page in the main window what its title bar shows, only when that changed. */
function sendTitleBarUpdate(view: AppUpdateView | undefined): void {
  const next = view ? titleBarUpdate(view) : null;
  if (isDeepStrictEqual(next, titleBarShown)) return;
  titleBarShown = next;
  const contents = mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : null;
  if (contents && isMainChromeFrame(contents.mainFrame)) contents.send(Channels.appUpdateChanged, next);
}

/** The controller changed: rebuild the menus (only when a line changed), the title bar and the onboarding window. */
function onAppUpdateChange(): void {
  const view = appUpdate?.view();
  const key = view ? JSON.stringify([appUpdateMenuModel(view, menuClock), updateChannelMenu(view)]) : "";
  if (key !== appUpdateChromeKey) {
    appUpdateChromeKey = key;
    refreshChrome();
  }
  sendTitleBarUpdate(view);
  sendOnboardingStatus();
}

function appDaemonKind(): DaemonKind {
  return updateDaemonKind({
    state: supervisor.state,
    external: externalDaemon,
    changing: !!lifecycleAction || resetting || !!enrollment?.busy,
    paused,
    storageReady: storageGate().start,
    waitingToRestart: supervisor.waitingToRestart,
    waitedMs: Date.now() - runtimeSince,
  });
}

/**
 * The platform updater (release builds; a loopback test feed when unpackaged) and the one controller that drives it
 * (D-01, D-02, D-08). On macOS the ad-hoc updater swaps the bundle at `app.getPath("exe")`; the test mode's dummy app
 * replaces it only unpackaged. The test mode never installs.
 */
function setUpAppUpdate(mode: UpdaterMode): void {
  const channel = initialUpdateChannel(store.config.updateChannel, app.getVersion());
  const platform = createPlatformUpdater({
    platform: process.platform,
    env: process.env,
    mode,
    channel,
    createMac: () =>
      createAdhocMacUpdater({
        exePath: app.getPath("exe"),
        userData: app.getPath("userData"),
        helperSource: join(__dirname, "mac-swap-helper.cjs"),
        daemonPid: () => recordedDaemonPid,
        ...(mode.kind === "test" && mode.macTestApp ? { installedAppOverride: mode.macTestApp } : {}),
      }),
  });
  hasPlatformUpdater = platform.updater !== null;
  // ADR-0109: only an updater that can follow Staging offers the choice; any other stays on Stable.
  const switchChannel = channelSwitch(platform.updater);
  appUpdate = new AppUpdateController({
    updater: platform.updater,
    fallback: platform.fallback,
    channel: switchChannel ? channel : "stable",
    switchChannel,
    installAllowed: mode.kind !== "test",
    currentVersion: app.getVersion(),
    owner: () => {
      const scope = desktopScope();
      return scope ? JSON.stringify([scope, supervisor.instanceId]) : null;
    },
    hold: async (drain) => {
      const scope = desktopScope();
      const instanceId = supervisor.instanceId;
      if (!scope || !instanceId || appDaemonKind() !== "ours" || (drain && quitting))
        throw new ControlError("runtime control unavailable");
      const owner = { scope, instanceId };
      const request = authenticatedControlRequest({ control, instanceId });
      // Only reconcile a lost response after proving there was no pre-existing
      // hold. The folder restore command cannot run during this exchange.
      holdOwner = owner;
      let sent = false;
      try {
        const prior = DaemonStatusPayload.parse(await request(socketPath, { cmd: "status" })).appUpdate;
        if (!prior || !matchesUpdateOwner(owner) || appDaemonKind() !== "ours" || (drain && quitting))
          throw new ControlError("runtime control unavailable");
        if (prior.state !== "idle") return { held: false, state: prior.state, running: prior.running };
        sent = true;
        const result = AppUpdateHoldAnswer.parse(
          await request(socketPath, { cmd: "appUpdateHold", drain }, 15_000),
        );
        sent = false;
        if (result.holdId) updateHold = { ...owner, holdId: result.holdId };
        return result;
      } finally {
        if (!sent) holdOwner = undefined;
      }
    },
    release: async (holdId) => {
      const hold = updateHold;
      if (!hold || hold.holdId !== holdId) return;
      try {
        if (!isDeepStrictEqual(hold.scope, desktopScope())) return;
        return await authenticatedControlRequest({ control, instanceId: hold.instanceId })(socketPath, {
          cmd: "appUpdateRelease",
          holdId,
        });
      } finally {
        if (updateHold === hold) updateHold = null;
      }
    },
    holdState: async () => {
      const owner = holdOwner;
      try {
        if (!owner || !matchesUpdateOwner(owner)) return;
        const state = DaemonStatusPayload.parse(
          await authenticatedControlRequest({ control, instanceId: owner.instanceId })(socketPath, {
            cmd: "status",
          }),
        ).appUpdate;
        if (!matchesUpdateOwner(owner) || !state?.holdId || state.state === "idle") return;
        updateHold = { ...owner, holdId: state.holdId };
        return state;
      } finally {
        holdOwner = undefined;
      }
    },
    daemon: appDaemonKind,
    shutdown,
    quit: () => {
      // Asked before the quit closes them. Every other window goes with the main one.
      restartsWithoutWindow = !mainWindow && !onboardingWindow;
      updateRequested = true;
      try {
        app.quit();
      } catch (error) {
        updateRequested = false;
        throw error;
      }
    },
    // Review WR-01: an install that did not start relaunches this version and is reported once at the next start.
    relaunch: () => app.relaunch(),
    recordFailure: (version) => recordInstallFailure(app.getPath("userData"), version),
    recordAttempt: (version) => recordUpdateAttempt(app.getPath("userData"), version, restartsWithoutWindow),
    unsentWork: () =>
      hasUnsentWork(
        BrowserWindow.getAllWindows()
          .filter((win) => win !== onboardingWindow && !win.isDestroyed())
          .map((win) => win.webContents),
      ),
    idleSeconds: () => powerMonitor.getSystemIdleTime(),
    notify,
    onChange: onAppUpdateChange,
  });
  appUpdate.start();
  log(hasPlatformUpdater ? "app updates: on" : `app updates: release page only (${platform.fallback})`);
}

/**
 * What the person learns once after an update (D-05, Pitfall 6), versions and file names only, never a folder:
 * - macOS (packaged, or the test mode's dummy app): a failed swap (the helper's `update-result.json`, deleted once
 *   read) and the removal of leftover staging folders or old bundles beside the app when that folder is writable.
 * - Linux AppImage: the file now has a new versioned name, so shortcuts to the old one break; the new name is stored.
 */
async function afterUpdateNotices(mode: UpdaterMode, failed: string | null): Promise<void> {
  try {
    const testApp = process.platform === "darwin" && mode.kind === "test" ? mode.macTestApp : null;
    // The macOS swap's result, or an install that did not start on any platform (review WR-01), read once.
    if (app.isPackaged || testApp) {
      const userData = app.getPath("userData");
      const result = await readSwapResult(userData);
      const notice = installFailureNotice(result, app.getVersion());
      if (notice) notify(notice.title, notice.body);
      // ADR-0162: an installer that did not finish leaves no result. The title bar says it and offers to try again.
      const version = result?.outcome === "failed" ? result.version : failed;
      if (version) appUpdate?.installFailed(version);
    }
    if (process.platform === "darwin") {
      if (!app.isPackaged && !testApp) return;
      const exe = testApp ? join(testApp, "Contents", "MacOS", "OCW") : app.getPath("exe");
      const target = macInstallTarget(exe);
      if (target.ok) await sweepLeftovers(target.parent);
      return;
    }
    const appImage = process.platform === "linux" ? process.env.APPIMAGE : undefined;
    if (!appImage) return;
    const name = basename(appImage);
    const previous = store.config.lastAppImageName ?? null;
    const version = app.getVersion();
    // Review IN-07: only after a real update (the version changed too), never for a file the person renamed.
    const notice = appImageUpdateNotice({
      previousName: previous,
      name,
      previousVersion: store.config.lastAppVersion ?? null,
      version,
    });
    if (notice) notify("Tandem was updated", notice);
    if (name !== previous || version !== store.config.lastAppVersion)
      await store.update({ lastAppImageName: name, lastAppVersion: version });
  } catch {
    // Best effort: nothing here may keep the app from starting.
  }
}

async function pollStatus(): Promise<void> {
  if (polling) return;
  polling = true;
  const accept = powerStatus.beginPoll();
  try {
    if (!quitting && !paused && !resetting && !stoppedByUser) await supervisor.poll();
    const report = !quitting && !paused && !stoppedByUser && storageGate().start ? supervisor.report : null;
    if (quitting || !accept(report?.connected)) return;
    lastReport = report;
    // The org ∩ device level and the restart hold (07.13.1, D-07, D-08); no answer keeps the last known level.
    appUpdate?.onDaemonStatus({
      reported: lastReport !== null,
      level: lastReport?.runtimeUpdates?.effectiveLevel ?? null,
      ownerLevel: unpairedLevel(),
      appUpdate: lastReport?.appUpdate ?? null,
    });
  } finally {
    polling = false;
    publishStatus();
  }
}

// ---- projects -------------------------------------------------------------------------------

function notify(title: string, body: string): void {
  if (Notification.isSupported()) new Notification({ title, body, silent: true }).show();
}

async function addProjectFlow(name?: string, active?: () => boolean): Promise<AddProjectResult> {
  const parent = active ? mainWindow : (BrowserWindow.getFocusedWindow() ?? mainWindow ?? undefined);
  const options: Electron.OpenDialogOptions = {
    title: "Add project",
    buttonLabel: "Add project",
    message:
      "Choose a project folder (a git repository or any folder). It stays on this computer; the server sees its name, never its path.",
    properties: ["openDirectory"],
  };
  const picked = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options);
  const chosen = picked.filePaths[0];
  if (picked.canceled || !chosen || (active && !active())) return { ok: false, canceled: true };
  try {
    const { root, git } = await validateProjectDir(chosen, { forbidden: [ocwHome, app.getPath("userData")] });
    if (active && !active()) return { ok: false, canceled: true };
    const raw = await controlRequest(
      socketPath,
      { cmd: "addProject", path: root, ...(name ? { name } : {}) },
      15_000,
    );
    if (active && !active()) return { ok: false, canceled: true };
    const project = toPublicProject(LocalProject.parse(raw));
    // Folder name only: web content never sees a path (AGENTS principle 7).
    const notice = git
      ? undefined
      : `${basename(root)} has no git repository: sessions work; changes and worktrees are off.`;
    notify(
      "Project added",
      `${project.name} is ready for Work Zone sessions on this computer.${notice ? ` ${notice}` : ""}`,
    );
    void pollStatus();
    return { ok: true, project, ...(notice ? { notice } : {}) };
  } catch (err) {
    if (active && !active()) return { ok: false, canceled: true };
    const error =
      err instanceof ProjectPathError
        ? err.message
        : err instanceof ControlError
          ? `The local runtime could not add the project: ${err.message}.`
          : "Could not add the project.";
    notify("Project not added", error);
    return { ok: false, canceled: false, error };
  }
}

/** ADR-0128: the picker behind "A folder I already have" in New project; the path goes to the local runtime only. */
async function pickExistingFolder(): Promise<string | null> {
  const options: Electron.OpenDialogOptions = {
    title: "Choose a folder",
    buttonLabel: "Use this folder",
    message: "Its files stay on this computer. The server sees the folder's name, never its path.",
    properties: ["openDirectory"],
  };
  const picked = mainWindow
    ? await dialog.showOpenDialog(mainWindow, options)
    : await dialog.showOpenDialog(options);
  return picked.canceled ? null : (picked.filePaths[0] ?? null);
}

/**
 * 07.22 (D-04, T-07.22-05-03) "Projects folder…": where members' new projects are created on this computer (one
 * subfolder per team). Main process only: a native chooser, the daemon's folder rule, runtime.json, `reloadConfig`.
 * Without a choice the daemon uses ~/OCW Projects. The path is never logged and never leaves this computer.
 */
async function chooseProjectsFolder(): Promise<void> {
  const failed = (detail: string) => dialog.showErrorBox("The projects folder was not changed", detail);
  let current: string | null;
  try {
    current = await readDaemonProjectsRoot(ocwHome);
  } catch (err) {
    failed(err instanceof Error ? err.message : "The runtime configuration could not be read.");
    return;
  }
  const parent = BrowserWindow.getFocusedWindow() ?? mainWindow ?? undefined;
  const options: Electron.OpenDialogOptions = {
    title: "Projects folder",
    buttonLabel: "Use this folder",
    message:
      "Projects members create from the web are made in this folder, one subfolder per team. It stays on this computer; the server never sees its path.",
    defaultPath: current ?? join(app.getPath("home"), "OCW Projects"),
    properties: ["openDirectory", "createDirectory"],
  };
  const picked = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options);
  const chosen = picked.filePaths[0];
  if (picked.canceled || !chosen) return;
  const checked = await checkProjectsFolder(chosen, {
    home: app.getPath("home"),
    forbidden: [ocwHome, app.getPath("userData")],
  }).catch(() => ({ ok: false as const, error: "That folder could not be checked." }));
  if (!checked.ok) {
    failed(checked.error);
    return;
  }
  try {
    // The folder as chosen (like `ocw-runtime projects-root`); the daemon resolves and re-checks it before each use.
    await writeDaemonProjectsRoot(ocwHome, chosen);
  } catch (err) {
    failed(err instanceof Error ? err.message : "The runtime configuration could not be written.");
    return;
  }
  await controlRequest(socketPath, { cmd: "reloadConfig" }).catch(() => undefined); // daemon down: read at start
  log("projects folder changed on this computer");
  notify("Projects folder set", `New projects from the web are created in “${basename(chosen)}”.`);
}

async function listProjects(): Promise<PublicProject[]> {
  const raw = await controlRequest(socketPath, { cmd: "listProjects" });
  return LocalProject.array().parse(raw).map(toPublicProject);
}

// ---- windows --------------------------------------------------------------------------------

function onboardingUrlOk(url: string): boolean {
  return url === pathToFileURL(join(DIST, "renderer", "onboarding", "index.html")).href;
}

/** Linux takes the window icon from here; macOS and Windows from the app bundle / executable. */
function windowIcon(): { icon?: string } {
  return process.platform === "linux" ? { icon: asset("icon.png") } : {};
}

function openOnboarding(): void {
  if (onboardingWindow && !onboardingWindow.isDestroyed()) {
    onboardingWindow.show();
    onboardingWindow.focus();
    return;
  }
  const win = new BrowserWindow({
    width: 560,
    height: 700,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    title: `Welcome to ${PRODUCT_NAME}`,
    // hiddenInset exists only on macOS; elsewhere a hidden title bar would leave no close button.
    ...(process.platform === "darwin" ? { titleBarStyle: "hiddenInset" as const } : {}),
    ...windowIcon(),
    backgroundColor: background(),
    show: false,
    webPreferences: hardenedPreferences(join(DIST, "preload", "onboarding.cjs")),
  });
  // Windows and Linux: no File / Edit / Runtime bar over the welcome card; the keyboard shortcuts still work.
  if (process.platform !== "darwin") win.setMenuBarVisibility(false);
  onboardingWindow = win;
  win.webContents.on("did-start-navigation", (event) => {
    if (event.isMainFrame) onboardingNavigation++;
  });
  restrictNavigation(win.webContents, () => null);
  win.once("ready-to-show", () => win.show());
  win.on("closed", () => {
    if (onboardingWindow === win) {
      onboardingWindow = null;
      const prior = enrollment;
      prior?.handle({ action: "cancel" });
      void prior?.settled().then(() => {
        if (enrollment === prior) enrollment = undefined;
      });
    }
  });
  void win.loadFile(join(DIST, "renderer", "onboarding", "index.html"));
}

type InstalledWindow = ReturnType<typeof createInstalledWindow>;
let primary: InstalledWindow | undefined;
let sessionEditor: ReturnType<typeof createSessionEditor> | undefined;
const detached = new WeakMap<BrowserWindow, InstalledWindow>();

function retireViewer() {
  sessionEditor?.retire();
  invalidateFolderContext();
  cancelAllChatgptLoopbacks();
  cancelAllConnectorLoopbacks();
  quickChat.close();
  chatWindows.closeAll();
  fileWindows.closeAll();
  app.setBadgeCount(0);
  if (!quitting) refreshChrome();
}

function openMain(target?: string): void {
  if (quitting) return;
  const server = webOrigin();
  if (!server || !store.config.onboarded) {
    openOnboarding();
    return;
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    if (target) primary?.route(target);
    mainWindow.show();
    mainWindow.focus();
    return;
  }
  const api = store.config.apiUrl ?? deriveApiUrl(server);
  const current = createInstalledWindow({
    role: "main",
    promptOrigin,
    persist: workspaceSessions,
    server,
    api,
    options: {
      width: 1360,
      height: 880,
      // The installed layout reflows at the same narrow widths as a detached Files view.
      minWidth: 360,
      minHeight: 600,
      title: PRODUCT_NAME,
      ...windowIcon(),
      // The page draws the title bar; only the native window buttons stay (window-chrome.ts).
      ...mainWindowChrome(process.platform, nativeTheme.shouldUseDarkColors ? "dark" : "light"),
      backgroundColor: background(),
    },
    live: () =>
      primary === current &&
      !quitting &&
      !resetting &&
      webOrigin() === server &&
      (store.config.apiUrl ?? deriveApiUrl(server)) === api,
    invalidate: () => {
      if (primary === current) retireViewer();
    },
    authenticated: () => refreshChrome(),
  });
  const { win } = current;
  primary = current;
  mainWindow = win;
  sessionEditor = createSessionEditor(current, (api, viewer) => {
    const selected = supervisedOwner(api, viewer);
    if (!selected) return null;
    const live = () => primary === current && isDeepStrictEqual(selected, supervisedOwner(api, viewer));
    return {
      contents: win.webContents,
      source: { control: () => (live() ? control() : null), instanceId: selected.instanceId },
      socketPath,
      owner: selected.owner,
      current: live,
    };
  });
  win.once("ready-to-show", () => win.show());
  win.once("closed", () => {
    if (primary !== current) return;
    primary = undefined;
    mainWindow = null;
    retireViewer();
    sessionEditor = undefined;
  });
  void current.start().catch(() => log("Could not open the installed workspace"));
}

function openDetached(role: "chat" | "file" | "quick", path: string) {
  const attachment = primary?.attach();
  if (!attachment) throw new Error("No active workspace");
  const options =
    role === "quick"
      ? QUICK_CHAT_WINDOW_OPTIONS
      : role === "chat"
        ? CHAT_WINDOW_OPTIONS
        : FILE_WINDOW_OPTIONS;
  const window = createInstalledWindow({
    role,
    path,
    attachment,
    server: attachment.server,
    api: attachment.api,
    options: { ...options, title: PRODUCT_NAME, ...windowIcon(), backgroundColor: background() },
    live: () => !quitting && !resetting && detached.get(window.win) === window,
  });
  const { win } = window;
  detached.set(win, window);
  if (role !== "quick") win.once("ready-to-show", () => win.show());
  win.once("closed", () => detached.delete(win));
  void window.start().catch(() => log("Could not open this workspace window"));
  return win;
}

function quickOrigin(): string | null {
  return store?.config.onboarded && !quitting && primary?.attach() ? webOrigin() : null;
}
function openMainAt(conversationId: string) {
  const url = mainChatUrl(quickOrigin(), conversationId);
  if (!url) throw new Error("No workspace available");
  openMain(url);
  quickChat.hide();
}
const quickChat = createQuickChatWindow({
  origin: quickOrigin,
  workArea: () => screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea,
  create: (path) => {
    const win = openDetached("quick", path);
    // The empty state links to the signed-in app without inventing a chat id.
    win.webContents.on("will-navigate", (event, destination) => {
      event.preventDefault();
      if (
        destination === new URL("/agent", LOGIN).href &&
        quickChat.current() === win &&
        event.initiator === win.webContents.mainFrame &&
        win.webContents.getURL() === LOGIN &&
        quickOrigin()
      ) {
        openMain("/agent");
        win.hide();
      }
    });
    return win;
  },
});

// Electron versions exposing a portal event can confirm a Wayland binding asynchronously.
const shortcuts: Electron.GlobalShortcut & {
  on?: (name: "registration-resolved", callback: (event: unknown, result?: unknown) => void) => void;
} = globalShortcut;
const quickShortcut = createQuickShortcut({
  platform: process.platform,
  hotkeys: shortcuts,
  toggle: quickChat.toggle,
  portal: process.platform === "linux" && !!process.env.WAYLAND_DISPLAY && typeof shortcuts.on === "function",
  changed: (stored) => {
    if (stored)
      void store.update({ quickChatShortcut: stored }).catch(() => log("Could not save quick chat shortcut"));
    refreshChrome();
  },
});
function startQuickShortcut() {
  quickShortcut.start(store.config.onboarded && !quitting, store.config.quickChatShortcut);
}
function quickChatItems(): MenuItemConstructorOptions[] {
  const enabled = !!quickOrigin();
  const current = quickShortcut.current();
  const submenu = quickShortcutMenu(process.platform, current, quickShortcut.state()).map(
    (item): MenuItemConstructorOptions => {
      const key = item.key;
      if (!key) return { label: item.label, enabled: false };
      return {
        label: item.label,
        type: "radio",
        checked: !!item.checked,
        click: () => quickShortcut.choose(key),
      };
    },
  );
  return [
    {
      label: "Quick chat",
      enabled,
      registerAccelerator: false,
      ...(current === "Off" ? {} : { accelerator: current }),
      click: quickChat.toggle,
    },
    { label: "Quick chat shortcut", enabled, submenu },
  ];
}

// ---- open at login --------------------------------------------------------------------------

const loginSystem: LoginItemSystem = {
  read: () => app.getLoginItemSettings(process.platform === "win32" ? { args: [AT_LOGIN_ARG] } : undefined),
  write: (openAtLogin) =>
    app.setLoginItemSettings({
      openAtLogin,
      ...(process.platform === "win32" ? { args: [AT_LOGIN_ARG] } : {}),
    }),
};
const loginItem = createLoginItem({
  platform: process.platform,
  place: () => loginItemPlace(process.platform, app.isPackaged, app.getPath("exe")),
  system: loginSystem,
  version: app.getVersion(),
  bootedAt: Math.max(0, Math.round(Date.now() - uptime() * 1000)),
  record: () => store.config.loginItem,
  save: (next) => store.update({ loginItem: next }),
  paired: () => store.paired && store.config.onboarded,
  ready: () =>
    !!mainWindow &&
    !mainWindow.isDestroyed() &&
    mainWindow.isFocused() &&
    !quitting &&
    !resetting &&
    !lifecycleAction &&
    !pairing &&
    !enrollment?.busy,
  ask: async (reason) => {
    if (!mainWindow || mainWindow.isDestroyed()) return false;
    const { message, detail, yes, no } = loginItemQuestion(process.platform, reason);
    const { response } = await dialog.showMessageBox(mainWindow, {
      type: "question",
      title: PRODUCT_NAME,
      message,
      detail,
      buttons: [no, yes],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });
    return response === 1 && !quitting;
  },
  refused: () => void loginItemRefused(),
  changed: () => refreshChrome(),
});
/** The person's own switch in the system wins: say where it is instead of insisting. */
async function loginItemRefused(): Promise<void> {
  const mac = process.platform === "darwin";
  const { response } = await dialog.showMessageBox({
    type: "info",
    title: PRODUCT_NAME,
    message: mac
      ? `macOS keeps ${PRODUCT_NAME} from opening at login`
      : `Windows keeps ${PRODUCT_NAME} from opening at login`,
    detail: mac
      ? `Turn ${PRODUCT_NAME} on in System Settings, General, Login Items.`
      : `Turn ${PRODUCT_NAME} on in Settings, Apps, Startup.`,
    buttons: ["Close", "Open settings"],
    defaultId: 1,
    cancelId: 0,
    noLink: true,
  });
  if (response !== 1) return;
  await shell
    .openExternal(
      mac ? "x-apple.systempreferences:com.apple.LoginItems-Settings.extension" : "ms-settings:startupapps",
    )
    .catch(() => log("Could not open the system's login settings"));
}
function loginItemMenu(): MenuItemConstructorOptions[] {
  const item = loginItem.menu();
  return item ? [{ ...item, type: "checkbox", click: () => void loginItem.toggle() }] : [];
}

// Detached views use only the workspace transport. Native calls stay in
// the current main window, with a separate minimal bridge for quick chat.
const chatWindows = createChatWindows({
  origin: quickOrigin,
  create: (path) => openDetached("chat", path),
});
const fileWindows = createFileWindows({
  origin: quickOrigin,
  create: (path) => openDetached("file", path),
});

// ---- IPC ------------------------------------------------------------------------------------

function handle(
  channel: string,
  trusted: (e: IpcMainInvokeEvent) => (() => boolean) | null,
  fn: (arg: unknown, event: IpcMainInvokeEvent, active: () => boolean) => Promise<unknown> | unknown,
): void {
  ipcMain.handle(channel, async (event, ...args: unknown[]) => {
    const active = trusted(event);
    if (!active?.()) throw new Error("forbidden");
    if (args.length > 1) throw new Error("invalid arguments");
    const result = await fn(args[0], event, active);
    if (channel !== Channels.onboardingFinish && !active()) throw new Error("forbidden");
    return result;
  });
}

async function localFolderFlow(
  e: IpcMainInvokeEvent,
  raw: unknown,
  operation?:
    | "preview"
    | "export"
    | "compare"
    | "compare-file"
    | "apply"
    | "apply-interrupt"
    | "recovery-list"
    | "recovery-copy",
) {
  const win = mainWindow;
  const channel = folderPipe;
  const workspace = primary;
  const active = workspace?.authorize(e);
  const { apiUrl, deviceId, organizationId } = store.config;
  const permitted = () =>
    !quitting &&
    !resetting &&
    !paused &&
    !stoppedByUser &&
    storageGate().start &&
    (process.platform === "darwin" || process.platform === "linux") &&
    !!channel &&
    channel.matches(supervisor.instanceId);
  if (!win || !channel || !apiUrl || !deviceId || !permitted() || !active || !workspace)
    return { kind: "refused", code: "unavailable" };
  return channel.run(async (current, signal) => {
    const frame = e.senderFrame,
      initial = frame?.url,
      navigation = folderNavigation;
    const trusted = () =>
      !win.isDestroyed() &&
      win === mainWindow &&
      current() &&
      permitted() &&
      channel === folderPipe &&
      navigation === folderNavigation &&
      store.config.apiUrl === apiUrl &&
      store.config.deviceId === deviceId &&
      store.config.organizationId === organizationId &&
      !!frame &&
      frame === win.webContents.mainFrame &&
      frame.url === initial &&
      active();
    let narrowOnly = false;
    const identity = async () => {
      if (!trusted()) throw Error();
      const identity = await workspace.folderIdentity(e, deviceId, signal).catch(() => {
        if (trusted()) folderIdentity = null;
        throw Error("Folder access unavailable");
      });
      if (!trusted()) throw Error();
      if (!identity) {
        if (
          !FolderManage.safeParse(raw).success ||
          !trusted() ||
          !folderIdentity ||
          folderIdentity.navigation !== navigation ||
          folderIdentity.pipe !== channel ||
          Date.now() - folderIdentity.at > 15 * 60_000
        )
          throw Error();
        narrowOnly = true;
        return folderIdentity.subject;
      }
      folderIdentity = null;
      if (identity.deviceId !== deviceId || (organizationId && identity.organizationId !== organizationId))
        throw Error();
      if (!trusted()) throw Error();
      folderIdentity = { subject: identity, at: Date.now(), navigation, pipe: channel };
      return identity;
    };
    if (raw === undefined) {
      const subject = await identity();
      const status = await channel.request({ step: "access", identity: subject }, trusted);
      if (status.kind !== "access" || !trusted()) throw Error();
      const { organizationId, deviceId, ownerId } = subject;
      return { organizationId, deviceId, ownerId, local: status.local, connected: status.connected };
    }
    if (operation) {
      const context = {
        trusted,
        identity,
        narrowOnly: () => narrowOnly,
        request: channel.request,
        confirm: async (detail: string) => {
          const result = await dialog.showMessageBox(win, {
            type: "question",
            title:
              operation === "apply"
                ? "Apply selected"
                : operation === "recovery-copy"
                  ? "Save a copy"
                  : "Review transfer",
            message:
              operation === "apply"
                ? "Apply the reviewed changes on this computer?"
                : operation === "recovery-copy"
                  ? "Save this recovery copy to a new file?"
                  : "Send this snapshot to the server?",
            detail,
            buttons: [
              "Cancel",
              operation === "apply"
                ? "Apply selected"
                : operation === "recovery-copy"
                  ? "Save a copy"
                  : "Send and start",
            ],
            defaultId: 0,
            cancelId: 0,
            noLink: true,
          });
          return trusted() && result.response === 1;
        },
      };
      if (operation === "apply") return applyFolderSelection(raw, context);
      if (operation === "apply-interrupt") return stopFolderSelection(raw, context);
      if (operation === "recovery-list") return listFolderRecovery(raw, context);
      if (operation === "recovery-copy") return saveFolderRecovery(raw, context);
      if (operation === "compare") return compareFolderResult(raw, context);
      if (operation === "compare-file") return compareFolderFile(raw, context);
      return operation === "preview" ? previewFolderExport(raw, context) : confirmFolderExport(raw, context);
    }
    return confirmFolderConsent(raw, {
      trusted,
      identity,
      narrowOnly: () => narrowOnly,
      choose: async () => {
        const result = await dialog.showOpenDialog(win, {
          title: "Add folder",
          buttonLabel: "Review access",
          properties: ["openDirectory"],
        });
        return result.canceled || !trusted() ? null : (result.filePaths[0] ?? null);
      },
      confirm: async (detail) => {
        const result = await dialog.showMessageBox(win, {
          type: "question",
          title: "Review access",
          message: "Confirm local folder access",
          detail,
          buttons: ["Cancel", "Confirm access"],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
        });
        return trusted() && result.response === 1;
      },
      request: channel.request,
    });
  });
}

function registerIpc(): void {
  const fromWeb = (e: IpcMainInvokeEvent) => primary?.authorize(e) ?? null;
  const fromQuick = (e: IpcMainInvokeEvent) => {
    const win = quickChat.current();
    return win && isQuickSender(e, win.webContents, quickOrigin())
      ? (detached.get(win)?.authorize(e) ?? null)
      : null;
  };
  handle(Channels.quickChatOpenInApp, fromQuick, (arg) => openMainAt(parseArgs(QuickChatOpenInAppArgs, arg)));
  handle(Channels.quickChatHide, fromQuick, (arg) => {
    parseArgs(NoArgs, arg);
    quickChat.hide();
  });
  handle(Channels.quickChatSize, fromQuick, (arg) => quickChat.setSize(parseArgs(QuickChatSizeArgs, arg)));

  const fromOnboarding = (e: IpcMainInvokeEvent) => {
    const win = onboardingWindow;
    const frame = e.senderFrame;
    const navigation = onboardingNavigation;
    const valid = () =>
      !!win &&
      win === onboardingWindow &&
      !win.isDestroyed() &&
      !quitting &&
      frame === e.senderFrame &&
      navigation === onboardingNavigation &&
      isTrustedSender(e, win.webContents, onboardingUrlOk);
    return valid() ? valid : null;
  };

  // window.ocwDesktop
  handle(
    Channels.sessionEditor,
    fromWeb,
    (arg, event, active) => sessionEditor?.run(arg, event, active) ?? { status: "unavailable" },
  );
  handle(Channels.status, fromWeb, (arg) => {
    parseArgs(NoArgs, arg);
    return status ?? computeStatus();
  });
  handle(Channels.listProjects, fromWeb, (arg) => {
    parseArgs(NoArgs, arg);
    return listProjects();
  });
  handle(Channels.applyFolderSelection, fromWeb, (arg, e) =>
    localFolderFlow(e, parseArgs(ApplyFolderArgs, arg), "apply"),
  );
  handle(Channels.stopFolderSelection, fromWeb, (arg, e) =>
    localFolderFlow(e, parseArgs(InterruptFolderArgs, arg), "apply-interrupt"),
  );
  handle(Channels.listFolderRecovery, fromWeb, (arg, e) =>
    localFolderFlow(e, parseArgs(ListRecoveryArgs, arg), "recovery-list"),
  );
  handle(Channels.saveFolderRecovery, fromWeb, (arg, e) =>
    localFolderFlow(e, parseArgs(SaveRecoveryArgs, arg), "recovery-copy"),
  );
  handle(Channels.compareFolderResult, fromWeb, (arg, e) =>
    localFolderFlow(e, parseArgs(CompareFolderResultArgs, arg), "compare"),
  );
  handle(Channels.compareFolderFile, fromWeb, (arg, e) =>
    localFolderFlow(e, parseArgs(CompareFolderFileArgs, arg), "compare-file"),
  );
  handle(Channels.previewFolderExport, fromWeb, (arg, e) =>
    localFolderFlow(e, parseArgs(FolderExportSelection, arg), "preview"),
  );
  handle(Channels.confirmFolderExport, fromWeb, (arg, e) =>
    localFolderFlow(e, parseArgs(FolderExportProof, arg), "export"),
  );
  handle(Channels.localFolderDevice, fromWeb, (arg, e) => localFolderFlow(e, parseArgs(NoArgs, arg)));
  handle(Channels.chooseLocalFolder, fromWeb, (arg, e) => localFolderFlow(e, parseArgs(FolderChoose, arg)));
  handle(Channels.manageLocalFolder, fromWeb, (arg, e) => localFolderFlow(e, parseArgs(FolderManage, arg)));
  handle(Channels.addProject, fromWeb, (arg, _event, active) =>
    addProjectFlow(parseArgs(AddProjectArgs, arg)?.name, active),
  );
  handle(Channels.pairComputer, fromWeb, (arg, event, active) =>
    pairThisComputer(event, parseArgs(PairComputerArgs, arg).language, active),
  );
  handle(Channels.chooseProjectFolder, fromWeb, (arg, _event, active) =>
    chooseProjectFolder(parseArgs(ChooseProjectFolderArgs, arg).deviceId, {
      deviceId: store.config.deviceId ?? null,
      active,
      pick: pickExistingFolder,
      offer: (path) => controlRequest(socketPath, { cmd: "offerFolder", path }, 15_000),
    }),
  );
  // CHAT-10 (T-04-11-01): the web app's unread mention count on the dock/taskbar badge. Trusted web sender only,
  // a validated integer, and nothing else reachable through it.
  handle(Channels.setBadgeCount, fromWeb, (arg) => {
    app.setBadgeCount(parseArgs(SetBadgeCountArgs, arg));
  });
  // 05-07 "Sign in with ChatGPT" without pasting (T-05-07-03/04): trusted web sender only; the one-shot listener binds
  // 127.0.0.1, serves one callback and closes (chatgpt-loopback.ts). Dev builds may open the e2e fake's
  // http://127.0.0.1 authorize page; packaged builds open https only.
  handle(Channels.chatgptLoopbackPrepare, fromWeb, (arg, _event, active) => {
    parseArgs(NoArgs, arg);
    return prepareChatgptLoopback({ allowLoopbackAuthorize: !app.isPackaged, active });
  });
  handle(Channels.chatgptLoopbackAwait, fromWeb, (arg) => {
    const { flowToken, authorizeUrl } = parseArgs(ChatgptLoopbackAwaitArgs, arg);
    return awaitChatgptCallback(flowToken, authorizeUrl, (url) => shell.openExternal(url));
  });
  handle(Channels.chatgptLoopbackCancel, fromWeb, (arg) => {
    cancelChatgptLoopback(parseArgs(ChatgptLoopbackCancelArgs, arg).flowToken);
  });
  // 07.23 (D-18, T-07.23-04-01/02): trusted web sender only (a chat window or a subframe is refused), a conversation id
  // only; the URL is built here, never taken from the renderer.
  handle(Channels.openChatWindow, fromWeb, (arg) => chatWindows.open(parseArgs(OpenChatWindowArgs, arg)));
  // 07.25 (D-24, D-48, T-0725-13-T): the same checks for a file window: trusted web sender only, `{ agentId, root, ref }`
  // only (strict); the URL is built here from the configured origin, never taken from the renderer.
  handle(Channels.openFileWindow, fromWeb, (arg) => fileWindows.open(parseArgs(OpenFileWindowArgs, arg)));
  // The drawn title bar: the app update (every platform), and the menu and button colours on Windows and Linux. The
  // login screen uses them too (pairing lives in that menu), so the sender is the main window's installed document,
  // signed in or not; none of them reaches the workspace.
  const fromMainChrome = (e: IpcMainInvokeEvent) => {
    const win = mainWindow;
    if (!drawsTitleBar(process.platform) || !win || win.isDestroyed()) return null;
    const live = () => mainWindow === win && !win.isDestroyed() && isMainChromeSender(e, win.webContents);
    return live() ? live : null;
  };
  const fromMenuChrome = (e: IpcMainInvokeEvent) =>
    drawsWindowButtons(process.platform) ? fromMainChrome(e) : null;
  handle(Channels.appUpdate, fromMainChrome, (arg) => {
    parseArgs(NoArgs, arg);
    return appUpdate ? titleBarUpdate(appUpdate.view()) : null;
  });
  handle(Channels.appUpdateAction, fromMainChrome, (arg) =>
    runTitleBarAction(parseArgs(TitleBarUpdateActionArgs, arg)),
  );
  handle(Channels.showAppMenu, fromMenuChrome, (arg) => {
    const { x, y } = parseArgs(ShowAppMenuArgs, arg);
    const win = mainWindow;
    if (win && !win.isDestroyed()) appMenu().popup({ window: win, x, y });
  });
  handle(Channels.setTitleBarTheme, fromMenuChrome, (arg) => {
    const theme = parseArgs(TitleBarThemeArgs, arg);
    const win = mainWindow;
    if (win && !win.isDestroyed()) win.setTitleBarOverlay(titleBarOverlay(theme));
  });

  // window.ocwOnboarding
  handle(Channels.onboardingDefaults, fromOnboarding, (arg) => {
    parseArgs(NoArgs, arg);
    const webUrl = store.config.webUrl ?? process.env.OCW_WEB_URL ?? DEFAULT_WEB_URL;
    return {
      webUrl,
      apiUrl: store.config.apiUrl ?? deriveApiUrl(normalizeServerUrl(webUrl)),
      deviceName: store.config.deviceName ?? hostname().replace(/\.local$/, ""),
      paired: store.paired,
      platform: process.platform,
    };
  });
  handle(Channels.onboardingStatus, fromOnboarding, (arg) => {
    parseArgs(NoArgs, arg);
    return onboardingStatus();
  });
  let checking = 0;
  handle(Channels.onboardingCheckServer, fromOnboarding, async (arg, _event, active) => {
    const request = ++checking;
    const input = parseArgs(CheckServerArgs, arg);
    try {
      const webUrl = normalizeServerUrl(input.webUrl);
      const apiUrl = input.apiUrl?.trim() ? normalizeServerUrl(input.apiUrl) : deriveApiUrl(webUrl);
      if (enrollment?.busy) return { ok: false, message: "Finish or cancel the pairing request first." };
      if (
        (store.paired || store.config.encryptedPending) &&
        (store.config.apiUrl !== apiUrl || store.config.webUrl !== webUrl)
      )
        return {
          ok: false,
          message: "This computer is linked to a different workspace. Unpair it before switching servers.",
        };
      const res = await checkServer(webUrl, apiUrl);
      if (!active() || request !== checking || resetting)
        return { ok: false, message: "The selected workspace changed." };
      if (res.api) {
        if (enrollment?.busy) return { ok: false, message: "Finish or cancel the pairing request first." };
        retireChangedServer(webUrl, apiUrl);
        await store.update({ webUrl, apiUrl });
      }
      return { ok: res.api, webUrl, apiUrl, message: res.message };
    } catch (err) {
      return { ok: false, message: err instanceof UrlError ? err.message : "Could not check that server." };
    }
  });
  handle(Channels.onboardingEnroll, fromOnboarding, async (arg, _event, active) => {
    const args = parseArgs(EnrollArgs, arg);
    if (resetting) return { state: "locked" };
    if (store.config.version === 1) {
      try {
        await store.migrate();
      } catch {
        return { state: "locked" };
      }
    }
    if (resetting || !active()) return { state: "locked" };
    if (!enrollment?.busy && removedFromWorkspace()) {
      if (args.action !== "again") return { state: "removed" };
      await unpair(true);
      if (resetting || !active()) return { state: "locked" };
      if (removedFromWorkspace()) return { state: "removed" };
    }
    return parseArgs(
      EnrollResult,
      desktopEnrollment().handle(args.action === "again" ? { action: "status" } : args),
    );
  });
  // The page names an action only. Opening the review never approves it: a signed-in person does, in the browser.
  handle(Channels.onboardingPairingCode, fromOnboarding, async (arg) => {
    const action = parseArgs(PairingCodeArgs, arg);
    const approval = enrollment?.approval();
    if (!approval) return false;
    if (action === "copy") await clipboard.writeText(approval.userCode);
    else await shell.openExternal(approval.url);
    return true;
  });
  // 07.13.1 (D-09, T-07.13.1-06-01/02): the update panel's buttons run the menu's action, from a closed list and the
  // onboarding page only. Its release link stays an <a> the window-open guard checks, so it is not an action.
  handle(Channels.onboardingUpdateAction, fromOnboarding, (arg) => {
    runUpdateAction(parseArgs(UpdateActionArgs, arg));
  });
  handle(Channels.onboardingRetryRuntime, fromOnboarding, async (arg) => {
    parseArgs(NoArgs, arg);
    await retryRuntime();
  });
  handle(Channels.onboardingFinish, fromOnboarding, async (arg, _event, active) => {
    const { skipPairing } = parseArgs(FinishArgs, arg);
    if (enrollment?.busy || (!skipPairing && store.identity().state !== "signed")) return { ok: false };
    await store.update({ onboarded: true });
    if (!active()) return { ok: false };
    startQuickShortcut();
    openMain();
    onboardingWindow?.close();
    return { ok: true };
  });
}

// ---- tray + menu ----------------------------------------------------------------------------

function statusDot(s: DesktopStatus): string {
  return s.state === "online" ? "●" : s.state === "connecting" ? "◐" : "○";
}

/** Only native menus can change the local execution lifecycle. */
function changeRuntime(action: "pause" | "stop" | "start", instanceId: string | undefined) {
  if (lifecycleAction || quitting || resetting || externalDaemon) return;
  lifecycleAction = Promise.resolve()
    .then(async () => {
      if (action === "start") {
        paused = false;
        stoppedByUser = false;
        await startDaemon();
      } else {
        await starting;
        if (!(await supervisor.stopInstance(instanceId))) {
          notify(
            "Runtime unavailable",
            "The runtime did not confirm shutdown. Check its status before retrying.",
          );
          return;
        }
        paused = action === "pause";
        stoppedByUser = action === "stop";
      }
    })
    .finally(() => {
      lifecycleAction = undefined;
      publishStatus();
      refreshChrome();
      void pollStatus();
    });
  refreshChrome();
}

async function unpair(again = false): Promise<void> {
  if (resetting) return;
  const { response } = await dialog.showMessageBox({
    type: "question",
    buttons: [again ? "Pair again" : "Unpair", "Cancel"],
    defaultId: 1,
    cancelId: 1,
    message: again ? "Pair this computer again?" : "Unpair this computer?",
    detail: again
      ? "Tandem forgets the old pairing and asks for a new code. The files on this computer stay as they are."
      : "The local runtime stops accepting Work Zone sessions until you pair it again.",
  });
  if (response !== 0 || resetting) return;
  resetting = true;
  // ADR-0138: a confirmed unpair drops the stored sign-in even if the unpair itself fails. clear() never rejects.
  await workspaceSessions?.clear();
  try {
    enrollment?.handle({ action: "cancel" });
    await enrollment?.settled();
    enrollment = undefined;
    await starting;
    await store.migrate();
    await store.unpair(async () => {
      if (externalDaemon || quitting) return false;
      const stopped =
        store.storageState() === "revoked" ? await supervisor.retireExited() : await supervisor.stop();
      if (!stopped) return false;
      return !quitting && !externalDaemon && supervisor.state === "stopped" && supervisor.pid === undefined;
    });
    lastReport = null;
    quickShortcut.dispose();
    quickChat.close();
  } catch {
    notify("Unpairing did not finish", "Check secure storage and stop any external runtime before retrying.");
    return;
  } finally {
    resetting = false;
    publishStatus();
  }
  if (!paused) await startDaemon();
  openOnboarding();
}

// ADR-0012 §Decision 5: say it in plain words before the owner enables it.
const FULL_ACCESS_WARNING =
  "Full access lets agents run any command and edit any file your user can reach on this computer, without asking. " +
  "Recommended only on a dedicated machine such as a server or VM. Your organization must also allow it.";

async function readLocalFullAccess(): Promise<void> {
  try {
    localFullAccess = await readDaemonFullAccess(ocwHome);
  } catch {
    localFullAccess = false; // a malformed runtime.json is reported when the owner tries to change it
  }
}

/**
 * The device owner's Full access opt-in. Turning it on needs the native confirmation (Cancel is the default);
 * turning it off is immediate. The daemon reloads runtime.json at once (no restart): an opt-out interrupts running
 * Full access turns and tells the server. Never reachable from web content.
 */
async function setFullAccess(on: boolean): Promise<void> {
  if (on) {
    const { response } = await dialog.showMessageBox({
      type: "warning",
      buttons: ["Allow Full access", "Cancel"],
      defaultId: 1,
      cancelId: 1,
      message: "Allow Full access on this device?",
      detail: FULL_ACCESS_WARNING,
    });
    if (response !== 0) {
      refreshChrome(); // the checkbox flipped itself on click; put it back
      return;
    }
  }
  try {
    await writeDaemonFullAccess(ocwHome, on);
    localFullAccess = on;
  } catch (err) {
    dialog.showErrorBox(
      "Full access was not changed",
      err instanceof Error ? err.message : "The runtime configuration could not be written.",
    );
    refreshChrome();
    return;
  }
  await controlRequest(socketPath, { cmd: "reloadConfig" }).catch(() => undefined); // daemon down: read at start
  log(`full access ${on ? "enabled" : "disabled"} on this device`);
  await pollStatus();
  refreshChrome();
}

// 07.13 (D-10, PD-27): what the owner allows, in plain words, before the browser is turned on.
const BROWSER_WARNING =
  "Agents in Work Zone sessions on this computer can open web pages, your localhost included, in a separate browser " +
  "with its own empty profile. Your own browser and its cookies are never used.";

/** `OCW_ALLOW_BROWSER` in this app's environment reaches the daemon it starts and wins over runtime.json (PD-27). */
function browserEnv(): boolean | null {
  if (externalDaemon) return null;
  const raw = process.env.OCW_ALLOW_BROWSER;
  if (raw === "1" || raw === "true") return true;
  if (raw === "0" || raw === "false") return false;
  return null;
}

async function readLocalBrowser(): Promise<void> {
  try {
    localBrowser = await readDaemonBrowser(ocwHome);
  } catch {
    localBrowser = false; // a malformed runtime.json is reported when the owner tries to change it
  }
}

/**
 * The device owner's browser opt-in (07.13, D-10, PD-27), one of the three switches the browser needs (the
 * organization's policy and a capable device are the others). Turning it on needs the native confirmation (Cancel is
 * the default); turning it off is immediate. Written to runtime.json; the daemon reloads it at once. Main-process menu
 * only: never reachable from web content or the preload API.
 */
async function setBrowser(on: boolean): Promise<void> {
  if (on) {
    const { response } = await dialog.showMessageBox({
      type: "warning",
      buttons: ["Allow the browser", "Cancel"],
      defaultId: 1,
      cancelId: 1,
      message: "Allow the browser on this computer?",
      detail: BROWSER_WARNING,
    });
    if (response !== 0) {
      refreshChrome(); // the checkbox flipped itself on click; put it back
      return;
    }
  }
  try {
    await writeDaemonBrowser(ocwHome, on);
    localBrowser = on;
  } catch (err) {
    dialog.showErrorBox(
      "The browser setting was not changed",
      err instanceof Error ? err.message : "The runtime configuration could not be written.",
    );
    refreshChrome();
    return;
  }
  await controlRequest(socketPath, { cmd: "reloadConfig" }).catch(() => undefined); // daemon down: read at start
  log(`browser ${on ? "allowed" : "turned off"} on this computer`);
  await pollStatus();
  refreshChrome();
}

function browserItem(): MenuItemConstructorOptions {
  const fromEnv = browserEnv();
  return {
    label:
      fromEnv === null
        ? "Allow the browser on this computer…"
        : "Allow the browser on this computer… (set by OCW_ALLOW_BROWSER)",
    type: "checkbox",
    checked: fromEnv ?? localBrowser,
    enabled: fromEnv === null,
    click: () => void setBrowser(!localBrowser),
  };
}

// ADR-0203: what the owner allows, in plain words, before terminals are turned on.
const TERMINAL_WARNING =
  "You can open terminals on this computer from your own Work Zone, on any device where you are signed in. A terminal " +
  "can do anything your user account can. Only you can open, see or type in them. Turning this off closes them.";

/** `OCW_ALLOW_TERMINAL` in this app's environment reaches the daemon it starts and wins over runtime.json. */
function terminalEnv(): boolean | null {
  if (externalDaemon) return null;
  const raw = process.env.OCW_ALLOW_TERMINAL?.trim().toLowerCase();
  if (raw === "1" || raw === "true") return true;
  if (raw === "0" || raw === "false") return false;
  return null;
}

async function readLocalTerminal(): Promise<void> {
  try {
    localTerminal = await readDaemonTerminal(ocwHome);
  } catch {
    localTerminal = false; // a malformed runtime.json is reported when the owner tries to change it
  }
}

/**
 * The device owner's terminals opt-in (ADR-0203), beside the organization's rule. On needs the native confirmation
 * (Cancel is the default); off is immediate and ends every open terminal. Main-process menu only: never reachable from
 * web content or the preload API.
 */
async function setTerminal(on: boolean): Promise<void> {
  if (on) {
    const { response } = await dialog.showMessageBox({
      type: "warning",
      buttons: ["Allow terminals", "Cancel"],
      defaultId: 1,
      cancelId: 1,
      message: "Allow terminals on this computer?",
      detail: TERMINAL_WARNING,
    });
    if (response !== 0) {
      refreshChrome(); // the checkbox flipped itself on click; put it back
      return;
    }
  }
  try {
    await writeDaemonTerminal(ocwHome, on);
    localTerminal = on;
  } catch (err) {
    dialog.showErrorBox(
      "The terminals setting was not changed",
      err instanceof Error ? err.message : "The runtime configuration could not be written.",
    );
    refreshChrome();
    return;
  }
  await controlRequest(socketPath, { cmd: "reloadConfig" }).catch(() => undefined); // daemon down: read at start
  log(`terminals ${on ? "allowed" : "turned off"} on this computer`);
  await pollStatus();
  refreshChrome();
}

function terminalItem(): MenuItemConstructorOptions {
  const fromEnv = terminalEnv();
  return {
    label:
      fromEnv === null
        ? "Allow terminals on this computer…"
        : "Allow terminals on this computer… (set by OCW_ALLOW_TERMINAL)",
    type: "checkbox",
    checked: fromEnv ?? localTerminal,
    enabled: fromEnv === null,
    click: () => void setTerminal(!localTerminal),
  };
}

/** ADR-0162: an unpaired computer's own updates level (null once paired: its runtime reports the effective one). */
function unpairedLevel(): DesktopRuntimeUpdatesLevel | null {
  if (store.storageState() !== "unpaired") return null;
  const env = DesktopRuntimeUpdatesLevel.safeParse(process.env.OCW_RUNTIME_UPDATES?.trim().toLowerCase());
  return env.success ? env.data : localUpdatesLevel;
}

async function readLocalUpdatesLevel(): Promise<void> {
  try {
    localUpdatesLevel = await readDaemonRuntimeUpdates(ocwHome);
  } catch {
    localUpdatesLevel = "automatic"; // a malformed runtime.json is reported when the owner tries to change it
  }
}

/**
 * The device owner's runtime updates level (07.11, D-02): it can only lower the organization's level, so no
 * confirmation. Written to runtime.json; the daemon reloads it at once (no restart), drops a pending automatic update
 * when lowered and tells the server. Never reachable from web content.
 */
async function setRuntimeUpdatesLevel(level: DesktopRuntimeUpdatesLevel): Promise<void> {
  try {
    await writeDaemonRuntimeUpdates(ocwHome, level);
    localUpdatesLevel = level;
  } catch (err) {
    dialog.showErrorBox(
      "Runtime updates were not changed",
      err instanceof Error ? err.message : "The runtime configuration could not be written.",
    );
    refreshChrome(); // the radio item moved itself on click; put it back
    return;
  }
  await controlRequest(socketPath, { cmd: "reloadConfig" }).catch(() => undefined); // daemon down: read at start
  log(`runtime updates set to ${level} on this device`);
  await pollStatus();
  refreshChrome();
}

/** Each runtime's update status (disabled lines) and the "Runtime updates" submenu; nothing from an older daemon. */
function runtimeUpdatesItems(): MenuItemConstructorOptions[] {
  const lines = runtimeUpdateLines(lastReport);
  const model = runtimeUpdatesMenuModel(lastReport, localUpdatesLevel);
  if (lines.length === 0 && !model) return [];
  const items: MenuItemConstructorOptions[] = [
    { type: "separator" },
    ...lines.map((label): MenuItemConstructorOptions => ({ label, enabled: false })),
  ];
  if (model) {
    items.push({
      label: model.label,
      submenu: [
        ...(model.note
          ? ([{ label: model.note, enabled: false }, { type: "separator" }] as MenuItemConstructorOptions[])
          : []),
        ...model.items.map(
          (i): MenuItemConstructorOptions => ({
            label: i.label,
            type: "radio",
            checked: i.checked,
            enabled: i.enabled,
            click: () => {
              if (!i.checked) void setRuntimeUpdatesLevel(i.level);
            },
          }),
        ),
      ],
    });
  }
  return items;
}

function fullAccessItem(s: DesktopStatus): MenuItemConstructorOptions {
  const fromEnv = lastReport?.fullAccessSource === "env";
  return {
    label: fromEnv
      ? "Allow Full access on this device… (set by OCW_ALLOW_FULL_ACCESS)"
      : "Allow Full access on this device…",
    type: "checkbox",
    checked: s.fullAccessOptIn,
    enabled: !fromEnv,
    click: () => void setFullAccess(!s.fullAccessOptIn),
  };
}

function folderMenuState() {
  if (!store.paired || !supervisor.instanceId || folderPipe?.matches(supervisor.instanceId)) return null;
  return folderRestoreState(process.platform, supervisor.report);
}

/** Only the native menu can request retirement of an adopted owner. A
 * folder request, an ordinary relaunch or a wake never triggers this path. */
function restoreFolders(instanceId: string) {
  if (lifecycleAction || !folderMenuState()?.enabled || supervisor.instanceId !== instanceId) return;
  const expected = desktopScope();
  if (!expected?.deviceId) return;
  const allowed = () =>
    !quitting &&
    !resetting &&
    !enrollment?.busy &&
    !paused &&
    !stoppedByUser &&
    !externalDaemon &&
    !updateRequested &&
    !updateHold &&
    !holdOwner &&
    !folderPipe &&
    isDeepStrictEqual(expected, desktopScope());
  const request = authenticatedControlRequest({ control, instanceId });
  lifecycleAction = Promise.resolve()
    .then(async () => {
      await starting;
      const started = await restoreLocalFolders({
        instanceId,
        supervisor,
        allowed,
        hold: (drain) => request(socketPath, { cmd: "appUpdateHold", drain }),
        release: (holdId) => request(socketPath, { cmd: "appUpdateRelease", holdId }),
        launch: startDaemon,
      });
      if (!started && !quitting)
        notify("Local folders", "Local folders are unavailable. Try again when the runtime is idle.");
    })
    .finally(() => {
      lifecycleAction = undefined;
      publishStatus();
      refreshChrome();
      void pollStatus();
    });
  refreshChrome();
}

function runtimeItems(s: DesktopStatus): MenuItemConstructorOptions[] {
  const instanceId = supervisor.instanceId;
  const state = runtimeStorageState();
  const blocked = !protectedRuntimeState(state).start;
  const limited = folderMenuState();
  const problem = currentRuntimeProblem();
  return [
    { label: `${statusDot(s)}  ${s.label}`, enabled: false },
    ...(problem
      ? [
          { label: problem, enabled: false },
          { label: "Retry now", enabled: !lifecycleAction, click: () => void retryRuntime() },
        ]
      : []),
    ...(s.deviceName ? [{ label: `This device: ${s.deviceName}`, enabled: false }] : []),
    { type: "separator" },
    ...pairingMenuItems(
      state,
      s.state,
      {
        onboard: openOnboarding,
        unpair: () => void unpair(),
        retry: () => void startDaemon(),
      },
      s.pairAgain,
    ),
    { label: "Open workspace", accelerator: "CmdOrCtrl+O", click: () => openMain() },
    ...quickChatItems(),
    { label: "Add project…", click: () => void addProjectFlow() },
    { label: "Projects folder…", click: () => void chooseProjectsFolder() },
    ...(limited && instanceId
      ? [
          { label: limited.message, enabled: false },
          {
            label: "Restore local folders",
            enabled: limited.enabled && !blocked && !resetting && !lifecycleAction,
            click: () => restoreFolders(instanceId),
          },
        ]
      : []),
    {
      label: paused
        ? "Resume runtime"
        : stoppedByUser || s.daemon === "unavailable"
          ? "Start runtime"
          : "Pause runtime",
      enabled:
        !externalDaemon &&
        !blocked &&
        !resetting &&
        !lifecycleAction &&
        (paused || stoppedByUser || s.daemon === "running" || s.daemon === "unavailable"),
      click: () =>
        changeRuntime(paused || stoppedByUser || s.daemon === "unavailable" ? "start" : "pause", instanceId),
    },
    {
      label: "Stop runtime",
      enabled: s.daemon === "running" && !blocked && !resetting && !lifecycleAction,
      click: () => changeRuntime("stop", instanceId),
    },
    { type: "separator" },
    fullAccessItem(s),
    browserItem(),
    terminalItem(),
    ...loginItemMenu(),
    ...runtimeUpdatesItems(),
  ];
}

/** macOS tints black template images; Windows and Linux get the coloured icon (faded when offline). */
function trayImage(online: boolean): Electron.NativeImage {
  const name =
    process.platform === "darwin"
      ? online
        ? "trayTemplate.png"
        : "trayOfflineTemplate.png"
      : online
        ? "trayColor.png"
        : "trayColorOffline.png";
  return nativeImage.createFromPath(asset("tray", name));
}

function refreshChrome(): void {
  const s = status ?? computeStatus();
  if (tray) {
    const online = s.state === "online";
    tray.setImage(trayImage(online));
    tray.setToolTip(`${PRODUCT_NAME} · ${s.label}`);
    tray.setContextMenu(
      Menu.buildFromTemplate([
        ...appUpdateItems(),
        ...runtimeItems(s),
        { type: "separator" },
        { label: `Quit ${PRODUCT_NAME}`, role: "quit" },
      ]),
    );
  }
  const isMac = process.platform === "darwin";
  const template: MenuItemConstructorOptions[] = [
    isMac
      ? {
          label: PRODUCT_NAME,
          submenu: [
            { role: "about", label: `About ${PRODUCT_NAME}` },
            { type: "separator" },
            ...accountItems(s),
            { type: "separator" },
            { role: "services" },
            { type: "separator" },
            { role: "hide", label: `Hide ${PRODUCT_NAME}` },
            { role: "hideOthers" },
            { role: "unhide" },
            { type: "separator" },
            { role: "quit", label: `Quit ${PRODUCT_NAME}` },
          ],
        }
      : // Windows and Linux had no place for pairing outside the tray: the same OCW menu, first.
        {
          label: PRODUCT_NAME,
          submenu: [
            ...accountItems(s),
            { type: "separator" },
            { label: `Quit ${PRODUCT_NAME}`, role: "quit" },
          ],
        },
    { role: "fileMenu" },
    { role: "editMenu" },
    { label: "View", submenu: viewItems() },
    { label: "Runtime", submenu: runtimeMenuItems(s) },
    { role: "windowMenu" },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/** Pairing and the server, wherever the platform puts the app's own menu. */
function accountItems(s: DesktopStatus): MenuItemConstructorOptions[] {
  return [
    { label: "Server and pairing…", click: () => openOnboarding() },
    ...(s.pairAgain ? [{ label: "Pair this computer again…", click: () => openOnboarding() }] : []),
    ...(s.paired ? [{ label: "Unpair this computer…", click: () => void unpair() }] : []),
  ];
}

function viewItems(): MenuItemConstructorOptions[] {
  return [
    { role: "reload" },
    { role: "forceReload" },
    { role: "toggleDevTools" },
    { type: "separator" },
    { role: "resetZoom" },
    { role: "zoomIn" },
    { role: "zoomOut" },
    { type: "separator" },
    { role: "togglefullscreen" },
  ];
}

function runtimeMenuItems(s: DesktopStatus): MenuItemConstructorOptions[] {
  return [
    ...appUpdateItems(),
    ...runtimeItems(s),
    { type: "separator" },
    {
      label: "Show runtime log",
      click: () => shell.showItemInFolder(join(app.getPath("userData"), "logs", "daemon.log")),
    },
  ];
}

/** Windows and Linux: what the drawn title bar's OCW button opens, built fresh so it shows the current state. */
function appMenu(): Menu {
  const s = status ?? computeStatus();
  return Menu.buildFromTemplate([
    ...accountItems(s),
    { type: "separator" },
    { label: "Runtime", submenu: runtimeMenuItems(s) },
    { label: "Edit", role: "editMenu" },
    { label: "View", submenu: viewItems() },
    { type: "separator" },
    { label: `Quit ${PRODUCT_NAME}`, role: "quit" },
  ]);
}

// ---- lifecycle ------------------------------------------------------------------------------

function matchesUpdateOwner(owner: UpdateOwner) {
  return supervisor.instanceId === owner.instanceId && isDeepStrictEqual(owner.scope, desktopScope());
}

/** Both a requested restart and an idle install on ordinary quit require
 * a fresh owner proof. An ordinary quit with no install still detaches. */
async function shutdown(
  holdId: string | null = updateHold?.holdId ?? null,
  current: () => boolean = () => true,
  automatic: boolean | "required" = false,
): Promise<boolean> {
  const scope = desktopScope();
  const hold = updateHold;
  const valid = () =>
    current() &&
    !externalDaemon &&
    !resetting &&
    !lifecycleAction &&
    !enrollment?.busy &&
    isDeepStrictEqual(scope, desktopScope()) &&
    updateHold === hold;
  if (!scope || holdId !== (hold?.holdId ?? null) || !valid()) return false;
  await starting;
  if (!valid() || (hold && !matchesUpdateOwner(hold))) return false;
  recordedDaemonPid = supervisor.pid ?? 0;
  if (!(await supervisor.stopForInstall(hold, valid, automatic)) || !valid()) return false;
  updateHold = null;
  return true;
}
function detach() {
  releaseLaunch?.();
  folderPipe?.close();
  folderPipe = null;
  invalidateFolderContext();
  supervisor.detach();
  lastReport = null;
}

/** How long after the system said that it ends a quit is taken as part of that. */
const SYSTEM_END_MS = 60_000;

async function main(): Promise<void> {
  // ADR-0165: an identity, not the visible name. It decides the keychain entry that opens the stored session.
  app.setName("OCW");
  app.setAboutPanelOptions({
    applicationName: PRODUCT_NAME,
    applicationVersion: app.getVersion(),
    copyright: "Tandem · AGPL-3.0",
  });

  app.on("second-instance", (_event, argv) => {
    // During a quit (an update's restart included) a second start must not reopen windows (T-07.13.1-05-05).
    if (quitting) return;
    // Windows opened the app at login and it was already open: nobody asked for a window.
    if (process.platform === "win32" && argv.includes(AT_LOGIN_ARG)) return;
    if (store?.config.onboarded) openMain();
    else openOnboarding();
  });

  await app.whenReady();

  const cipher: TokenCipher = {
    isAvailable: () => safeStorage.isEncryptionAvailable(),
    ...(process.platform === "linux" ? { backend: () => safeStorage.getSelectedStorageBackend() } : {}),
    encrypt: (s) => safeStorage.encryptString(s),
    decrypt: (b) => safeStorage.decryptString(b),
  };
  store = new ConfigStore(app.getPath("userData"), cipher);
  workspaceSessions = createWorkspaceSessionStore(app.getPath("userData"), cipher);
  await store.load();
  await store.migrate().catch(() => log("Protected storage needs attention"));
  await readLocalFullAccess();
  await readLocalBrowser();
  await readLocalTerminal();
  await readLocalUpdatesLevel();

  supervisor = new DaemonSupervisor({
    ownership: new DesktopOwnership({ home: ocwHome, scope: desktopScope, control }),
    spawn: spawnDaemon,
    requestStop: async ({ instanceId }, holdId) => {
      await authenticatedControlRequest({ control, instanceId })(
        socketPath,
        { cmd: "shutdown", ...(holdId ? { holdId } : {}) },
        3000,
      );
    },
    // A survivor another version of this app launched: the update's idle hold, never a drain, never a cut turn.
    holdIdle: ({ instanceId }) =>
      quitting || paused || stoppedByUser || resetting || lifecycleAction || !storageGate().start
        ? Promise.resolve(null)
        : requestIdleHold({ control, instanceId }, socketPath),
    releaseHold: ({ instanceId }, holdId) => releaseIdleHold({ control, instanceId }, socketPath, holdId),
    unpairedLevel,
  });
  supervisor.on("state", () => {
    powerStatus.parkedOwner = undefined;
    externalDaemon = supervisor.state === "external";
    runtimeSince = Date.now();
    lastReport = supervisor.report;
    publishStatus();
  });
  supervisor.on("refused", (code: StartRefusal | null) => {
    if (code) logRefusedStart(code);
    publishStatus();
  });
  supervisor.on("restart-scheduled", (ms: number) => log(`daemon exited; restarting in ${ms} ms`));
  supervisor.on("spawn-error", () => {
    runtimeExit = "blocked";
    log("daemon failed to spawn");
  });
  supervisor.on("exit", ({ code }: { code: number | null }) => {
    if (code !== null) runtimeExit = code;
  });
  const closePower = bindPower(powerMonitor, supervisor, {
    enabled: () =>
      !quitting && !resetting && !paused && !stoppedByUser && !lifecycleAction && !externalDaemon,
    request: (command, signal) =>
      authenticatedControlRequest({
        control: () =>
          storageGate().start && supervisor.instanceId === command.instanceId ? control() : null,
        instanceId: command.instanceId,
      })(socketPath, command, LOCAL_CONTROL_PROOF_MS, signal),
    refresh: (command, accepted) => {
      powerStatus.received(command, accepted);
      // A notification cannot establish online status. Wait for fresh proof
      // and keep projection on the current viewer's existing status channel.
      if (lastReport) lastReport = { ...lastReport, connected: false };
      publishStatus();
      void pollStatus();
    },
    recover: () => void startDaemon(),
  });

  const updateMode = updaterMode({
    isPackaged: app.isPackaged,
    releaseBuild: RELEASE_BUILD,
    unsignedReleaseBuild: UNSIGNED_RELEASE_BUILD,
    env: process.env,
  });
  setUpAppUpdate(updateMode);

  installGlobalGuards(app, () => null);
  registerIpc();

  if (process.platform === "darwin" && !app.isPackaged) app.dock?.setIcon(asset("icon.png"));
  tray = new Tray(trayImage(false));
  if (process.platform === "linux")
    shortcuts.on?.("registration-resolved", (event, result) => quickShortcut.resolved(result ?? event));
  startQuickShortcut();
  refreshChrome();

  app.on("activate", () => (store.config.onboarded ? openMain() : openOnboarding()));
  // Window lifetime never decides whether the runtime or the tray should exit.
  app.on("window-all-closed", () => {});
  const interrupt = () => appUpdate?.interrupt();
  powerMonitor.on("suspend", interrupt);
  powerMonitor.on("resume", interrupt);
  const leave = () => {
    if (cleanedUp) return;
    powerMonitor.off("suspend", interrupt);
    powerMonitor.off("resume", interrupt);
    closePower();
    quickShortcut.dispose();
    quickChat.close();
    cancelAllChatgptLoopbacks();
    cancelAllConnectorLoopbacks();
    chatWindows.closeAll();
    fileWindows.closeAll();
    appUpdate?.stop();
    detach();
    cleanedUp = true;
  };
  // ADR-0210: a quit that is put off while the computer shuts down or signs out makes macOS cancel that. Nothing has to be
  // asked then: the runtime ends with the session, and an update waits for the next quit.
  let systemEnds = 0;
  powerMonitor.on("shutdown", () => {
    systemEnds = Date.now();
  });
  app.on("before-quit", (event) => {
    if (cleanedUp) return;
    if (Date.now() - systemEnds < SYSTEM_END_MS) {
      quitting = true;
      leave();
      return;
    }
    event.preventDefault();
    if (quitting) return;
    quitting = true;
    const requested = updateRequested;
    const wasRunning = supervisor.state === "running";
    const prepare = async () => {
      if (!requested && lifecycleAction) {
        appUpdate?.cancelWait();
        await lifecycleAction;
        return false;
      }
      return (await appUpdate?.prepareQuit(requested)) ?? false;
    };
    void prepare()
      .catch(() => false)
      .then(async (ready) => {
        installReady = ready;
        if (requested && !ready) {
          updateRequested = false;
          quitting = false;
          appUpdate?.cancelWait();
          if (wasRunning && supervisor.state === "stopped") await startDaemon();
          publishStatus();
          refreshChrome();
          void pollStatus();
          return;
        }
        // Keep windows, intents and power listeners intact until authorization.
        leave();
        app.quit();
      });
  });
  // An ordinary quit, including a staged download, never interrupts a turn.
  app.on("quit", () => {
    if (installReady) appUpdate?.onQuit();
  });

  // Opened at login: the tray and the runtime, without a window.
  const atLogin = openedAtLogin(process.platform, process.argv, loginSystem);
  await loginItem.start(atLogin);
  // Opened again by an update that found no window open: the same. macOS had brought the app to the front.
  const attempt = await readUpdateAttempt(app.getPath("userData"), app.getVersion());
  if (attempt.withoutWindow) app.hide?.();
  if (!atLogin && !attempt.withoutWindow) {
    if (store.config.onboarded && store.config.webUrl) openMain();
    else openOnboarding();
  }
  setInterval(() => void loginItem.check(), LOGIN_ITEM_CHECK_MS).unref();
  // Back from the system's settings: the menu shows what the person just changed there.
  app.on("browser-window-focus", () => void loginItem.check());

  // Before the daemon starts: the first automatic check waits for its first status, so the leftover sweep is done
  // before any download can stage a new update beside the app.
  await afterUpdateNotices(updateMode, attempt.failed);
  if (quitting) return;
  await startDaemon();
  if (quitting) return;
  publishStatus();
  setInterval(() => void pollStatus(), STATUS_POLL_MS).unref();
  void pollStatus();
  void runUpdateCheck();
  setInterval(() => void runUpdateCheck(), UPDATE_CHECK_INTERVAL_MS).unref();
}

if (process.env.APPIMAGE_EXIT_AFTER_INSTALL === "true") {
  // electron-updater runs the new AppImage once with this variable after replacing the file on a normal quit (no
  // relaunch wanted): that instance exits at once, before any window, tray or daemon (Pitfall 6).
  app.exit(0);
} else {
  // Review WR-02: the instance the AppImage updater relaunched waits (bounded) for the old one to let go of the lock.
  void acquireSingleInstanceLock({ request: () => app.requestSingleInstanceLock(), env: process.env }).then(
    (locked) => (locked ? main() : app.quit()),
  );
}
