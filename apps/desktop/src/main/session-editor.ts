import { isDeepStrictEqual } from "node:util";
import { INSTALLED_WORKSPACE_ORIGIN, LocalSessionEditorResult, workspaceViewerKey } from "@ocw/contracts";
import type { IpcMainInvokeEvent, WebContents } from "electron";
import { parseArgs, SessionEditorArgs, type WorkspaceEditorInput } from "../shared/ipc";
import { isTrustedSender } from "./security";
import type { createWorkspaceTransport, WorkspaceEditorSource } from "./workspace-transport";

type Primary = Pick<ReturnType<typeof createWorkspaceTransport>, "attach" | "sessionEditor"> & {
  win: { webContents: WebContents };
};

const login = `${INSTALLED_WORKSPACE_ORIGIN}/login`;
const unavailable = { status: "unavailable" } as const;
type Checked = {
  target: Omit<WorkspaceEditorInput, "kind">;
  expires: number;
  current(): boolean;
};

/** Only the isolated primary preload can send this IPC. An action ID correlates a
 * click with a previously checked target. Both calls obtain fresh host decisions. */
export function createSessionEditor(primary: Primary, source: WorkspaceEditorSource) {
  const contents = primary.win.webContents;
  const checked = new Map<string, Checked>();
  const pending = new Set<string>();
  let lifetime = new AbortController();
  let opening = false;

  function retire() {
    lifetime.abort();
    lifetime = new AbortController();
    checked.clear();
  }

  // The installed router uses pushState/replaceState at a single document URL.
  contents.on("did-start-navigation", (event) => {
    if (event.isMainFrame) retire();
  });
  contents.on("did-navigate-in-page", (_event, _url, main) => {
    if (main) retire();
  });
  contents.on("render-process-gone", retire);
  contents.once("destroyed", retire);

  async function run(
    raw: unknown,
    event: IpcMainInvokeEvent,
    active: () => boolean,
  ): Promise<LocalSessionEditorResult> {
    try {
      const { input, route } = parseArgs(SessionEditorArgs, raw);
      const { actionId, kind, ...target } = input;
      const open = kind === "editorOpen";
      const { signal } = lifetime;
      const trusted = () =>
        !signal.aborted &&
        !contents.isDestroyed() &&
        active() &&
        isTrustedSender(event, contents, (url) => url === login) &&
        contents.getURL() === login;
      if (!trusted() || route.sessionId !== target.sessionId || pending.has(actionId)) return unavailable;
      const scope = primary.attach();
      if (!scope?.valid() || workspaceViewerKey(scope.viewer) !== route.viewer) return unavailable;
      const now = Date.now();
      for (const [id, value] of checked) if (value.expires <= now) checked.delete(id);
      const prior = checked.get(actionId);
      checked.delete(actionId);
      if (
        open &&
        (!prior ||
          opening ||
          !contents.isFocused() ||
          !isDeepStrictEqual(target, prior.target) ||
          !prior.current())
      )
        return unavailable;

      const binding = source(scope.api, scope.viewer);
      if (
        !binding ||
        binding.contents !== contents ||
        binding.owner.organizationId !== scope.viewer.organizationId ||
        binding.owner.ownerUserId !== scope.viewer.userId
      )
        return unavailable;
      const current = () => trusted() && scope.valid() && binding.current();
      if (!current()) return unavailable;
      const live: WorkspaceEditorSource = (api, viewer) =>
        api === scope.api && workspaceViewerKey(viewer) === route.viewer && current()
          ? { ...binding, current }
          : null;

      pending.add(actionId);
      if (open) opening = true;
      try {
        const reply = LocalSessionEditorResult.parse(
          await primary.sessionEditor(event, { ...target, kind }, live, signal),
        );
        if (!current() || reply.status !== (open ? "opened" : "available")) return unavailable;
        if (!open) {
          // Bound remembered controls independently of server/daemon selection expiry.
          if (checked.size >= 128) {
            const first = checked.keys().next();
            if (!first.done) checked.delete(first.value);
          }
          checked.set(actionId, { target, expires: Date.now() + 5 * 60_000, current });
        }
        return reply;
      } finally {
        pending.delete(actionId);
        if (open) opening = false;
      }
    } catch {
      return unavailable;
    }
  }
  return { run, retire };
}
