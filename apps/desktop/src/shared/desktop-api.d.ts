// Type of `window.ocwDesktop` for web code that wants to feature-detect the desktop shell.
import type {
  AddProjectResult,
  ChatgptLoopbackPrepared,
  ChatgptLoopbackResult,
  DesktopStatus,
  OpenChatWindowResult,
  OpenFileWindowResult,
  PublicProject,
} from "./ipc";

export interface OcwDesktopApi {
  readonly isDesktop: true;
  readonly platform: string;
  status(): Promise<DesktopStatus>;
  addProject(options?: { name?: string }): Promise<AddProjectResult>;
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
  openFileWindow?(args: {
    agentId: string;
    root: "memory" | "sandbox" | "uploads" | "saved" | "attachment";
    ref: string;
  }): Promise<OpenFileWindowResult>;
}
