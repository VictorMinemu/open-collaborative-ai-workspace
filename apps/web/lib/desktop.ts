"use client";

import type {
  LocalEditorOperation,
  LocalSessionEditorResult,
  SharedFileRef,
  WorkSessionEditorRequest,
} from "@ocw/contracts";
import type {
  FolderApplication,
  FolderChoose,
  FolderComparisonFileOutcome,
  FolderComparisonOutcome,
  FolderComparisonProof,
  FolderComparisonRequest,
  FolderComparisonTarget,
  FolderCopyOutcome,
  FolderDevice,
  FolderExportOutcome,
  FolderExportProof,
  FolderExportSelection,
  FolderInterruptOutcome,
  FolderManage,
  FolderOutcome,
  FolderPreviewOutcome,
  FolderRecoveryOutcome,
  FolderRecoveryQuery,
  FolderRecoveryRequest,
  FolderSelection,
} from "@ocw/contracts/folder-native";
import { useEffect, useState, useSyncExternalStore } from "react";
import type { FileRootKey } from "./file-refs";

/**
 * Feature detection of the Electron desktop shell (`window.ocwDesktop`, exposed by its preload). Mirrors
 * the subset of apps/desktop/src/shared/desktop-api.d.ts the web uses; absolute paths never cross it.
 */
export interface DesktopProject {
  localId: string;
  name: string;
  gitRemote: string | null;
  defaultBranch: string | null;
  addedAt: string;
}

export type DesktopAddProjectResult =
  /** `notice`: a short note to show (e.g. the folder has no git repository). Absent in older desktop builds. */
  | { ok: true; project: DesktopProject; notice?: string }
  | { ok: false; canceled: true }
  | { ok: false; canceled: false; error: string };

/** Mirrors apps/desktop/src/shared/ipc.ts `ChooseProjectFolderResult`: a reference and a name, never a path. */
export type DesktopChooseFolderResult =
  | { ok: true; folder: string; name: string }
  | { ok: false; reason: "other_device" | "canceled" | "refused" | "in_use" | "failed" };

/** Mirrors apps/desktop/src/shared/ipc.ts `PairComputerResult`: a state, never a pairing code. */
export type DesktopPairResult = { state: "connecting" | "canceled" | "window" | "stopped" | "failed" };

export interface DesktopStatus {
  state: "online" | "connecting" | "offline" | "needs_pairing" | "paused";
  label: string;
  paired: boolean;
  deviceName: string | null;
  /** The device this app is paired as. Absent in older desktop builds and while it is not paired. */
  deviceId?: string;
  /** The workspace no longer recognizes this computer. Absent in older desktop builds. */
  pairAgain?: true;
  projects: number;
}

/** "Sign in with ChatGPT" without pasting (05-07): the desktop main process's one-shot 127.0.0.1 listener. */
export interface DesktopChatgptLoopbackPrepared {
  flowToken: string;
  port: number;
}

export type DesktopChatgptLoopbackResult =
  | { ok: true; redirectUrl: string }
  | { ok: false; reason: "timeout" | "cancelled" | "invalid_url" };

export type SessionEditorInput = Pick<
  LocalEditorOperation,
  "kind" | "editor" | "sessionId" | "checkoutGeneration"
> &
  Pick<WorkSessionEditorRequest, "handle"> & { actionId: string };

export interface OcwDesktopApi {
  readonly isDesktop: true;
  readonly platform: string;
  /** Primary installed workspace only. A trusted matching button click is required for editorOpen. */
  sessionEditor?(input: SessionEditorInput): Promise<LocalSessionEditorResult>;
  applyFolderSelection?(input: FolderSelection): Promise<FolderApplication>;
  stopFolderSelection?(input: FolderComparisonProof): Promise<FolderInterruptOutcome>;
  listFolderRecovery?(input: FolderRecoveryQuery): Promise<FolderRecoveryOutcome>;
  saveFolderRecovery?(input: FolderRecoveryRequest): Promise<FolderCopyOutcome>;
  compareFolderResult?(input: FolderComparisonTarget): Promise<FolderComparisonOutcome>;
  compareFolderFile?(input: FolderComparisonRequest): Promise<FolderComparisonFileOutcome>;
  previewFolderExport?(input: FolderExportSelection): Promise<FolderPreviewOutcome>;
  confirmFolderExport?(input: FolderExportProof): Promise<FolderExportOutcome>;
  localFolderDevice?(): Promise<FolderDevice | null>;
  chooseLocalFolder?(input: FolderChoose): Promise<FolderOutcome>;
  manageLocalFolder?(input: FolderManage): Promise<FolderOutcome>;
  status(): Promise<DesktopStatus>;
  addProject(options?: { name?: string }): Promise<DesktopAddProjectResult>;
  /** ADR-0128: the native folder picker for New project. Optional: older desktop builds lack it. */
  chooseProjectFolder?(deviceId: string): Promise<DesktopChooseFolderResult>;
  /** ADR-0185: links this computer after a native question. Optional: older desktop builds lack it. */
  pairComputer?(input: { language: "en" | "es" }): Promise<DesktopPairResult>;
  listProjects(): Promise<DesktopProject[]>;
  onStatus(callback: (status: DesktopStatus) => void): () => void;
  /** Dock/taskbar badge = unread mentions (0 clears). Optional: desktop builds before 04-11 lack it. */
  setBadgeCount?(count: number): Promise<void>;
  /** ChatGPT sign-in without pasting. Optional: desktop builds before 05-07 lack them (the web falls back to paste). */
  chatgptLoopbackPrepare?(): Promise<DesktopChatgptLoopbackPrepared>;
  chatgptLoopbackAwait?(flowToken: string, authorizeUrl: string): Promise<DesktopChatgptLoopbackResult>;
  chatgptLoopbackCancel?(flowToken: string): Promise<void>;
  /**
   * 07.23 (D-18): opens an agent chat in its own window, or focuses the one already open. Only the id crosses; the main
   * process validates it and builds the same-origin URL. Optional: desktop builds before 07.23 lack it (the web then
   * opens a popup).
   */
  openChatWindow?(conversationId: string): Promise<DesktopOpenChatWindowResult>;
  /**
   * 07.25 (D-48): opens a file of an agent's Files view in its own window, or focuses the one already open. Only the
   * agent id, the root and the root-relative ref cross; the main process validates them and builds the same-origin
   * `/agent/<agentId>/files/<root>/<ref…>?window=1` URL. Optional: desktop builds before 07.25 lack it (the web then
   * opens a popup).
   */
  openFileWindow?(
    target:
      | SharedFileRef
      | {
          agentId: string;
          root: FileRootKey;
          ref: string;
        },
  ): Promise<DesktopOpenFileWindowResult>;
  /** Main window only: the app update its title bar shows (ADR-0162), or null while there is nothing to do. */
  appUpdate?(): Promise<DesktopAppUpdate | null>;
  onAppUpdate?(callback: (update: DesktopAppUpdate | null) => void): () => void;
  /** Runs an action the title bar offers now; the main process ignores any other. */
  appUpdateAction?(action: DesktopAppUpdateAction): Promise<void>;
  /**
   * Windows and Linux main window only: the page draws the title bar. Opens the app menu (pairing, runtime, view) at
   * a point in the window, and matches the native window buttons to the page's theme.
   */
  showAppMenu?(at: { x: number; y: number }): Promise<void>;
  setTitleBarTheme?(theme: "light" | "dark"): Promise<void>;
}

/** Mirrors apps/desktop/src/shared/ipc.ts `TitleBarUpdateActionArgs`. */
export type DesktopAppUpdateAction =
  | "check"
  | "restart"
  | "cancelWait"
  | "postpone"
  | "openRelease"
  | "moveToApplications";

/** Mirrors apps/desktop/src/shared/ipc.ts `TitleBarUpdate`: every word is chosen by the main process. */
export interface DesktopAppUpdate {
  tone: "info" | "progress" | "attention" | "problem";
  label: string;
  detail: string;
  percent?: number;
  restartAt?: number;
  choose?: true;
  primary?: { action: DesktopAppUpdateAction; label: string };
  secondary?: { action: DesktopAppUpdateAction; label: string };
}

/** Mirrors apps/desktop/src/shared/ipc.ts `OpenChatWindowResult`. */
export type DesktopOpenChatWindowResult = { ok: true; focused: boolean } | { ok: false; reason: "no_server" };

/** Mirrors apps/desktop/src/shared/ipc.ts `OpenFileWindowResult` (the chat result's shape). */
export type DesktopOpenFileWindowResult = { ok: true; focused: boolean } | { ok: false; reason: "no_server" };

declare global {
  interface Window {
    ocwDesktop?: OcwDesktopApi;
  }
}

/** The desktop bridge when running inside the desktop app, else null (always null during SSR). */
export function useDesktop(): OcwDesktopApi | null {
  const [api, setApi] = useState<OcwDesktopApi | null>(null);
  useEffect(() => {
    setApi(window.ocwDesktop?.isDesktop ? window.ocwDesktop : null);
  }, []);
  return api;
}

/** The device id of the computer this desktop app runs on; null in a browser, unpaired, or on an older build. */
export function useThisDeviceId(): string | null {
  return useDesktopStatus()?.deviceId ?? null;
}

/** The installed app's page in a window of its own (one chat, one file), which has only a part of the workspace. */
export function useDetachedWindow(): boolean {
  return useSyncExternalStore(
    () => () => {},
    () => !!(window as { ocwRoutes?: { initial?: unknown } }).ocwRoutes?.initial,
    () => false,
  );
}

/** This desktop app's runtime, live; null in a browser and until the app answers. */
export function useDesktopStatus(): DesktopStatus | null {
  const desktop = useDesktop();
  const [shown, setShown] = useState<DesktopStatus | null>(null);
  useEffect(() => {
    if (!desktop) return;
    let live = true;
    const show = (status: DesktopStatus) => {
      if (live) setShown(status);
    };
    desktop
      .status()
      .then(show)
      .catch(() => undefined);
    const off = desktop.onStatus(show);
    return () => {
      live = false;
      off();
    };
  }, [desktop]);
  return shown;
}

/** The desktop's ChatGPT loopback bridge when all three functions exist, else null (browser, older desktop builds). */
export function desktopChatgptLoopback(api: OcwDesktopApi | null): {
  prepare(): Promise<DesktopChatgptLoopbackPrepared>;
  await(flowToken: string, authorizeUrl: string): Promise<DesktopChatgptLoopbackResult>;
  cancel(flowToken: string): Promise<void>;
} | null {
  const prepare = api?.chatgptLoopbackPrepare;
  const wait = api?.chatgptLoopbackAwait;
  const cancel = api?.chatgptLoopbackCancel;
  if (!prepare || !wait || !cancel) return null;
  return {
    prepare: () => prepare(),
    await: (flowToken, authorizeUrl) => wait(flowToken, authorizeUrl),
    cancel: (flowToken) => cancel(flowToken),
  };
}
