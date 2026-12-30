// IPC channel names (no dependencies, so the sandboxed preloads can import them cheaply).

// Isolated installed login. Keep its sandbox preload independent of the full schema bundle.
export const WorkspaceChannels = {
  request: "workspace:request",
  socket: "workspace:socket",
  event: "workspace:event",
  route: "workspace:route",
  /** ADR-0116: main's one-shot loopback for an installed connector sign-in. */
  connectorLoopback: "workspace:connector-loopback",
} as const;

export const Channels = {
  // window.ocwDesktop (installed main window)
  status: "ocw:status",
  // Reserved for the checked primary workspace handler. Never a generic workspace request.
  sessionEditor: "ocw:session-editor",
  applyFolderSelection: "ocw:apply-folder-selection",
  stopFolderSelection: "ocw:stop-folder-selection",
  listFolderRecovery: "ocw:list-folder-recovery",
  saveFolderRecovery: "ocw:save-folder-recovery",
  compareFolderResult: "ocw:compare-folder-result",
  compareFolderFile: "ocw:compare-folder-file",
  previewFolderExport: "ocw:preview-folder-export",
  confirmFolderExport: "ocw:confirm-folder-export",
  localFolderDevice: "ocw:local-folder-device",
  chooseLocalFolder: "ocw:choose-local-folder",
  manageLocalFolder: "ocw:manage-local-folder",
  addProject: "ocw:add-project",
  /** ADR-0128: the native picker for New project; only the device's reference and the folder's name come back. */
  chooseProjectFolder: "ocw:choose-project-folder",
  pairComputer: "ocw:pair-computer",
  listProjects: "ocw:list-projects",
  statusChanged: "ocw:status-changed",
  /** Dock/taskbar badge = the unread mention count (CHAT-10); the only thing web content may set. */
  setBadgeCount: "ocw:set-badge-count",
  /**
   * "Sign in with ChatGPT" without pasting (05-07): a one-shot 127.0.0.1 callback listener in the main process.
   * prepare → { flowToken, port }; await(flowToken, authorizeUrl) opens the system browser and resolves with the
   * loopback URL; cancel(flowToken) closes it.
   */
  chatgptLoopbackPrepare: "ocw:chatgpt-loopback-prepare",
  chatgptLoopbackAwait: "ocw:chatgpt-loopback-await",
  chatgptLoopbackCancel: "ocw:chatgpt-loopback-cancel",
  /**
   * 07.23 (D-18): "Open in a window" for one agent chat. The renderer passes only the conversation id; the main process
   * builds the same-origin URL itself and opens (or focuses) one window per chat.
   */
  openChatWindow: "ocw:open-chat-window",
  quickChatOpenInApp: "ocw:quick-chat-open-in-app",
  quickChatHide: "ocw:quick-chat-hide",
  quickChatSize: "ocw:quick-chat-size",
  /**
   * 07.25 (D-24, D-48): "Open in window" for one file. The renderer passes only `{ agentId, root, ref }` (the route's
   * root and root-relative tail); the main process checks them, builds the same-origin URL itself and opens (or
   * focuses) one window per file.
   */
  openFileWindow: "ocw:open-file-window",
  /** Windows and Linux: the drawn title bar opens the application menu and recolours the native window buttons. */
  showAppMenu: "ocw:show-app-menu",
  setTitleBarTheme: "ocw:set-title-bar-theme",
  /** ADR-0162: the app update in the main window's title bar: its state, its changes, and one of its actions. */
  appUpdate: "ocw:app-update",
  appUpdateChanged: "ocw:app-update-changed",
  appUpdateAction: "ocw:app-update-action",
  // window.ocwOnboarding (bundled local page)
  onboardingDefaults: "ocw-onboarding:defaults",
  onboardingStatus: "ocw-onboarding:status",
  onboardingCheckServer: "ocw-onboarding:check-server",
  onboardingEnroll: "ocw-onboarding:enroll",
  /** Copy the waiting pairing code, or open its review in the browser (`PairingCodeArgs`). */
  onboardingPairingCode: "ocw-onboarding:pairing-code",
  onboardingFinish: "ocw-onboarding:finish",
  /** 07.13.1 (D-09): the app update's actions (`UpdateActionArgs`), from the onboarding window only. */
  onboardingUpdateAction: "ocw-onboarding:update-action",
  /** Retry a local runtime that did not start, from the onboarding window only. */
  onboardingRetryRuntime: "ocw-onboarding:retry-runtime",
} as const;
