// Type of `window.ocwDesktop` for web code that wants to feature-detect the desktop shell.
import type { LocalSessionEditorResult } from "@ocw/contracts";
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
import type {
  AddProjectResult,
  ChatgptLoopbackPrepared,
  ChatgptLoopbackResult,
  ChooseProjectFolderResult,
  DesktopStatus,
  OpenChatWindowResult,
  OpenFileWindowArgs,
  OpenFileWindowResult,
  PairComputerArgs,
  PairComputerResult,
  PublicProject,
  SessionEditorInput,
  TitleBarUpdate,
  TitleBarUpdateAction,
} from "./ipc";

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
  addProject(options?: { name?: string }): Promise<AddProjectResult>;
  /** The native picker for New project (ADR-0128). Absent in desktop builds before it. */
  chooseProjectFolder?(deviceId: string): Promise<ChooseProjectFolderResult>;
  /** Connects this computer after a native question (ADR-0185). Absent in desktop builds before it. */
  pairComputer?(input: PairComputerArgs): Promise<PairComputerResult>;
  listProjects(): Promise<PublicProject[]>;
  onStatus(callback: (status: DesktopStatus) => void): () => void;
  /** Dock/taskbar badge (unread mentions, 0 clears). Absent in desktop builds before 04-11. */
  setBadgeCount?(count: number): Promise<void>;
  /** "Sign in with ChatGPT" without pasting (05-07). Absent in desktop builds before 05-07. */
  chatgptLoopbackPrepare?(): Promise<ChatgptLoopbackPrepared>;
  chatgptLoopbackAwait?(flowToken: string, authorizeUrl: string): Promise<ChatgptLoopbackResult>;
  chatgptLoopbackCancel?(flowToken: string): Promise<void>;
  /**
   * Open (or focus) this chat's own window (07.23, D-18); the main process builds the URL. Absent in desktop builds
   * before 07.23.
   */
  openChatWindow?(conversationId: string): Promise<OpenChatWindowResult>;
  /**
   * Open (or focus) one file's own window (07.25, D-24, D-48): the route's root and root-relative ref, never a URL; the
   * main process checks them and builds the URL. Absent in desktop builds before 07.25.
   */
  openFileWindow?(args: OpenFileWindowArgs): Promise<OpenFileWindowResult>;
  /** Main window only (ADR-0162): what its title bar shows about the app update, or null while there is nothing. */
  appUpdate?(): Promise<TitleBarUpdate | null>;
  onAppUpdate?(callback: (update: TitleBarUpdate | null) => void): () => void;
  /** Runs one of the actions the title bar offers now; anything else is ignored. */
  appUpdateAction?(action: TitleBarUpdateAction): Promise<void>;
  /** Windows and Linux main window only: opens the application menu below the drawn title bar's button. */
  showAppMenu?(at: { x: number; y: number }): Promise<void>;
  /** Windows and Linux main window only: matches the native window buttons to the page's theme. */
  setTitleBarTheme?(theme: "light" | "dark"): Promise<void>;
}

/** Only in the quick chat window, on its own sandboxed preload. */
export interface OcwQuickApi {
  openInApp(conversationId: string): Promise<void>;
  hide(): Promise<void>;
  setSize(size: "compact" | "expanded"): Promise<void>;
}
