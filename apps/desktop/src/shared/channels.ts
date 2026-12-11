// IPC channel names (no dependencies, so the sandboxed preloads can import them cheaply).

export const Channels = {
  // window.ocwDesktop (web app, remote origin)
  status: "ocw:status",
  addProject: "ocw:add-project",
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
  /**
   * 07.25 (D-24, D-48): "Open in window" for one file. The renderer passes only `{ agentId, root, ref }` (the route's
   * root and root-relative tail); the main process checks them, builds the same-origin URL itself and opens (or
   * focuses) one window per file.
   */
  openFileWindow: "ocw:open-file-window",
  // window.ocwOnboarding (bundled local page)
  onboardingDefaults: "ocw-onboarding:defaults",
  onboardingStatus: "ocw-onboarding:status",
  onboardingCheckServer: "ocw-onboarding:check-server",
  onboardingEnroll: "ocw-onboarding:enroll",
  onboardingFinish: "ocw-onboarding:finish",
  /** 07.13.1 (D-09): the app update's actions (`UpdateActionArgs`), from the onboarding window only. */
  onboardingUpdateAction: "ocw-onboarding:update-action",
} as const;
