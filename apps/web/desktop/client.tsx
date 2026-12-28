import {
  Id,
  INSTALLED_WORKSPACE_ORIGIN,
  MeResponse,
  WorkLaunchOpen,
  type WorkspaceBridge,
  type WorkspaceReply,
  type WorkspaceRequest,
  type WorkspaceViewer,
  workspaceOperation,
  workspaceViewerKey,
} from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import AuthLayout from "@/app/(auth)/layout";
import LoginPage from "@/app/(auth)/login/page";
import { Providers } from "@/app/providers";
import { FullPageLoader } from "@/components/common/full-page-loader";
import { ServerUnreachable } from "@/components/common/server-unreachable";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { RuntimeConfig } from "@/lib/config";
import { useMe } from "@/lib/queries";
import { useRealtimeStatus } from "@/lib/realtime";
import { clearAdmissions } from "@/lib/work-admission";
import { clearHeldPrompts } from "@/lib/work-outbox";
import { DesktopNavigation, type LoginRouter, useRouter } from "./navigation";
import { type LocalRoute, localRoute, rememberRoute, useInstalledRouter } from "./router";
import { InstalledRoutes } from "./routes";
import { DesktopTitleBar } from "./title-bar";

declare global {
  interface Window {
    ocwRoutes?: {
      initial?(): Promise<unknown>;
      subscribe?(receive: (path: string) => void): () => void;
    };
  }
}

// A detached window never renders an independent sign-in form. Its first
// read must confirm the same account as the primary workspace.
function DetachedStartup() {
  const me = useMe();
  return me.isError ? (
    <ServerUnreachable onRetry={() => me.refetch()} retrying={me.isFetching} />
  ) : (
    <FullPageLoader />
  );
}

const Setup = lazy(() => import("@/app/(auth)/setup/page"));
const Invitation = lazy(() => import("@/app/(auth)/invite/[id]/page"));
const Reset = lazy(() => import("@/app/(auth)/reset-password/page"));
const AppLayout = lazy(() => import("@/app/(app)/layout"));

// Accept only the path portion of a link for the already selected workspace.
// A recovery value stays in memory for this form and never enters document history.
function OpenWorkspacePath() {
  const router = useRouter();
  const [error, showError] = useState(false);
  const details = useRef<HTMLDetailsElement>(null);
  return (
    <details ref={details} className="mt-5 text-sm text-muted-foreground">
      <summary data-testid="open-workspace-path" className="cursor-pointer text-center">
        Open a workspace link
      </summary>
      <form
        className="mt-3 grid gap-2"
        autoComplete="off"
        onSubmit={(event) => {
          event.preventDefault();
          const form = event.currentTarget;
          const raw = new FormData(form).get("destination");
          const target = typeof raw === "string" ? localRoute(raw) : null;
          form.reset();
          showError(!target);
          if (!target) return;
          if (details.current) details.current.open = false;
          router.replace(target.href);
        }}
      >
        <label htmlFor="workspace-path">
          Paste the path after this workspace’s address, starting with /.
        </label>
        <div className="flex gap-2">
          <Input
            id="workspace-path"
            name="destination"
            data-testid="workspace-path"
            type="password"
            maxLength={2048}
            autoComplete="off"
            required
          />
          <Button type="submit">Open</Button>
        </div>
        {error ? <p role="alert">Use a supported path from this workspace.</p> : null}
      </form>
    </details>
  );
}

function LocalContent({
  authenticated,
  route,
}: {
  authenticated: boolean;
  route: NonNullable<ReturnType<typeof localRoute>>;
}) {
  const client = useQueryClient();
  const status = useRealtimeStatus();
  useEffect(
    () => () => {
      void client.cancelQueries();
      client.clear();
    },
    [client],
  );
  if (!authenticated)
    return (
      <AuthLayout>
        <Suspense fallback={<FullPageLoader />}>
          {route.kind === "setup" ? (
            <Setup />
          ) : route.kind === "invite" ? (
            <Invitation key={route.params.id} />
          ) : route.kind === "reset" ? (
            <Reset />
          ) : (
            <LoginPage />
          )}
        </Suspense>
        {route.kind === "login" ? <OpenWorkspacePath /> : null}
      </AuthLayout>
    );
  return (
    <div
      id="installed-route"
      tabIndex={-1}
      data-testid="installed-session"
      className="h-app overflow-hidden outline-none"
    >
      <div data-testid="workspace-status" data-state={status} className="sr-only" role="status">
        {status === "open" ? "Connected to your workspace." : "Connecting to your workspace."}
      </div>
      <Suspense fallback={<FullPageLoader />}>
        <AppLayout>
          <InstalledRoutes route={route} />
        </AppLayout>
      </Suspense>
    </div>
  );
}

/** The installed shell must discard replies for a retired viewer even when
 * the IPC call completed successfully. Detached surfaces retain their own
 * conversation reads, never the primary window's launch authority. */
export async function installedRequest(
  send: WorkspaceBridge["request"],
  viewer: WorkspaceViewer | undefined,
  detached: boolean,
  live: () => boolean,
  input: WorkspaceRequest,
): Promise<WorkspaceReply> {
  const operation = workspaceOperation(input.method, input.path);
  const owner = viewer && workspaceViewerKey(viewer);
  const current = () =>
    live() &&
    (!operation?.primary ||
      (!detached &&
        !!owner &&
        !!viewer &&
        workspaceViewerKey(viewer) === owner &&
        "viewer" in input &&
        !!input.viewer &&
        workspaceViewerKey(input.viewer) === owner));
  const refused = { status: 403, data: null };
  if (!current()) return refused;
  const reply = await send(input);
  if (!current()) return refused;
  if (reply.status === 200 && operation?.reply === WorkLaunchOpen) {
    const target = WorkLaunchOpen.safeParse(reply.data);
    if (!target.success || localRoute(target.data.target)?.kind !== "work-session")
      return { status: 502, data: null };
    return { status: 200, data: target.data };
  }
  return reply;
}

interface Scope {
  detached?: LocalRoute;
  config: RuntimeConfig;
  workspace: WorkspaceBridge;
  viewer?: WorkspaceViewer;
  change: (next: WorkspaceViewer | undefined) => void;
}
function InstalledScope({ config, workspace, viewer, change, detached }: Scope) {
  const owner = viewer ? workspaceViewerKey(viewer) : "";
  const live = useRef(true);
  const { route, router } = useInstalledRouter(owner, live, detached);
  useEffect(() => {
    if (!owner || detached) return;
    return window.ocwRoutes?.subscribe?.((path) => {
      const target = localRoute(path);
      if (
        live.current &&
        target?.kind === "agent" &&
        (target.pathname === "/agent" || /^\/agent\/c\/[a-f0-9-]+$/.test(target.href))
      )
        router.push(target.href);
    });
  }, [owner, detached, router]);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  useEffect(() => {
    if (!viewer) return;
    function download(event: MouseEvent) {
      if (
        !event.isTrusted ||
        event.defaultPrevented ||
        event.button ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        event.altKey ||
        !live.current
      )
        return;
      const anchor = event.target instanceof Element ? event.target.closest("a[href]") : null;
      if (!(anchor instanceof HTMLAnchorElement)) return;
      const match = /^ocw-app:\/\/workspace\/api\/v1\/attachments\/([0-9a-f-]+)\/download$/i.exec(
        anchor.href,
      );
      if (!match || !Id.safeParse(match[1]).success) return;
      event.preventDefault();
      const name = anchor.getAttribute("aria-label")?.replace(/^Download /, "") || "attachment";
      void import("@/lib/file-mutations")
        .then(({ saveInstalledLink }) => {
          if (live.current) return saveInstalledLink(`/api/v1/attachments/${match[1]}/link`, name);
        })
        .catch(() => {
          if (live.current) toast.error("Could not download this attachment.");
        });
    }
    document.addEventListener("click", download, true);
    return () => document.removeEventListener("click", download, true);
  }, [viewer]);
  // A response for an old account can never populate the next query client.
  const bridge = useMemo<WorkspaceBridge>(
    () => ({
      viewer,
      async request(input) {
        const result = await installedRequest(
          (call) => workspace.request(call),
          viewer,
          !!detached,
          () => live.current,
          input,
        );
        if (!live.current) return { status: 403, data: null };
        const signOut = input.path === "/api/auth/sign-out";
        const who =
          input.path === "/api/v1/me" || workspaceOperation(input.method, input.path)?.scope === "join";
        if (
          signOut ||
          (result.status === 401 && viewer && (who || workspaceOperation(input.method, input.path)?.primary))
        ) {
          clearAdmissions();
          // An expired session keeps them: the same person signs in again. Another person never sees them.
          if (signOut) clearHeldPrompts();
          live.current = false;
          window.history.replaceState(rememberRoute(localRoute("/login")!, ""), "");
          change(undefined);
        } else if (who && result.status === 200) {
          const me = MeResponse.parse(result.data);
          const next = { sessionId: me.sessionId, userId: me.user.id, organizationId: me.organization.id };
          if (workspaceViewerKey(next) !== owner) {
            if (viewer) {
              clearAdmissions();
              clearHeldPrompts();
            }
            live.current = false;
            change(next);
          }
        }
        return result;
      },
      socket(command) {
        if (command.op === "close") return workspace.socket(command);
        if (
          !live.current ||
          !viewer ||
          (command.op === "open" && workspaceViewerKey(command.viewer) !== owner)
        )
          return Promise.resolve(false);
        return workspace.socket(command);
      },
      subscribe(listener) {
        return workspace.subscribe((event) => {
          if (live.current) listener(event);
        });
      },
    }),
    [workspace, change, owner, viewer, detached],
  );
  return (
    <DesktopNavigation router={router} route={route}>
      <Providers config={{ ...config, workspace: bridge }}>
        {detached ? null : <DesktopTitleBar />}
        {detached && !viewer ? <DetachedStartup /> : <LocalContent authenticated={!!viewer} route={route} />}
      </Providers>
    </DesktopNavigation>
  );
}

export function WorkspaceLogin({
  config,
  router,
  detached,
}: {
  config: RuntimeConfig;
  router: LoginRouter;
  detached?: LocalRoute;
}) {
  const workspace =
    typeof window !== "undefined" && window.location.href === `${INSTALLED_WORKSPACE_ORIGIN}/login`
      ? (window as Window & { ocwWorkspace?: WorkspaceBridge }).ocwWorkspace
      : undefined;
  const [viewer, setViewer] = useState<WorkspaceViewer>();
  if (workspace) {
    return (
      <InstalledScope
        key={viewer ? workspaceViewerKey(viewer) : "signed-out"}
        detached={detached}
        config={config}
        workspace={workspace}
        viewer={viewer}
        change={setViewer}
      />
    );
  }
  return (
    <DesktopNavigation router={router}>
      <Providers config={config}>
        <AuthLayout>
          <LoginPage />
        </AuthLayout>
      </Providers>
    </DesktopNavigation>
  );
}
