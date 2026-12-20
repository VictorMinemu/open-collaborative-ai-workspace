"use client";

import type { SharedFile, SharedFileRef } from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { AppWindow, ChevronRight, FileText, FolderOpen, FolderSymlink, PanelRight } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { type ReactElement, type ReactNode, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { AgentPagePane } from "@/components/agent/agent-page-pane";
import { AiChatMenu, AiChatMenuItem } from "@/components/ai-chat/ai-chat-header";
import { pinSharedFile } from "@/components/shell/shell-context";
import { Button } from "@/components/ui/button";
import { isApiError } from "@/lib/api";
import { useDesktop } from "@/lib/desktop";
import { filesPath, parseSharedRoute, sharedFilePath } from "@/lib/file-refs";
import { latestShared, sharedDetail, sharedList } from "@/lib/file-sharing-queries";
import { openSharedWindow } from "@/lib/file-window";
import { useLinksOpenInOpener } from "@/lib/links-open-in-opener";
import { useRealtimeStatus } from "@/lib/realtime";
import { readLease, useShareScope } from "@/lib/shared-visibility";
import { FileViewer, type ViewerHost } from "./file-viewer";
import { PublicLinkAccess } from "./public-link-review";
import { buildSharedSource } from "./shared-source";

const root = "/agent/files/shared";
export function SharedList({ items }: { items: readonly SharedFile[] }) {
  if (!items.length)
    return (
      <div className="grid min-w-0 grid-cols-1 justify-items-center gap-3 px-3 py-16 text-center text-muted-foreground">
        <FolderOpen aria-hidden className="size-8" />
        <p>No files have been shared with you.</p>
      </div>
    );
  return (
    <ul className="w-full min-w-0 divide-y">
      {items.map((file) => (
        <li key={sharedFilePath(file.ref)} className="min-w-0">
          <Link
            prefetch={false}
            href={sharedFilePath(file.ref)}
            className="grid min-h-16 w-full min-w-0 grid-cols-1 gap-1.5 rounded-lg px-2 py-3 hover:bg-muted focus-visible:ring-2 sm:grid-cols-[auto_minmax(0,1fr)_auto] sm:items-center sm:gap-3 sm:px-3"
          >
            <FileText aria-hidden className="hidden size-5 text-muted-foreground sm:block" />
            <span className="grid min-w-0 grid-cols-1 gap-1">
              <span className="wrap-anywhere font-medium text-sm">
                <bdi>
                  {file.relativeFolder}
                  {file.name}
                </bdi>
              </span>
              <span className="flex min-w-0 flex-wrap gap-x-2 gap-y-1 wrap-anywhere text-muted-foreground text-xs">
                <span>Version {file.ref.version}</span>
                <span className="wrap-anywhere">{file.type}</span>
                <time dateTime={file.updatedAt}>{file.updatedAt.slice(0, 10)}</time>
              </span>
            </span>
            <span className="flex min-w-0 items-center justify-between gap-2 sm:gap-3">
              <span className="min-w-0 wrap-anywhere rounded-md border px-2 py-1 font-medium text-xs">
                {file.role === "editor" ? "Editor" : "Viewer"}
              </span>
              <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground" />
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
}
function SharedCollection() {
  const qc = useQueryClient();
  const [items, setItems] = useState<SharedFile[]>();
  const [request, setRequest] = useState<{ after: string | null }>({ after: null }),
    [more, setMore] = useState<string | null>(null);
  const [busy, setBusy] = useState(true),
    [error, setError] = useState(false);
  useEffect(() => {
    const { signal, release } = readLease(qc);
    setBusy(true);
    setError(false);
    const { after } = request;
    void sharedList(after, signal)
      .then((page) => {
        if (signal.aborted) return;
        setItems((active) => (after ? [...(active ?? []), ...page.items] : page.items));
        setMore(page.nextCursor);
        setBusy(false);
      })
      .catch(() => {
        if (signal.aborted) return;
        setError(true);
        setBusy(false);
        setItems(undefined);
        setMore(null);
      });
    return release;
  }, [request, qc]);
  return (
    <div className="grid w-full min-w-0 grid-cols-1 gap-3">
      {items ? <SharedList items={items} /> : null}
      <PublicLinkAccess onlyExisting />
      {busy ? <p role="status">Checking access…</p> : null}
      {error ? (
        <div role="alert" className="space-y-3">
          <p>Could not load shared files.</p>
          <Button variant="outline" className="max-lg:min-h-11" onClick={() => setRequest({ after: null })}>
            Try again
          </Button>
        </div>
      ) : null}
      {more && !busy ? (
        <Button variant="outline" className="max-lg:min-h-11" onClick={() => setRequest({ after: more })}>
          Show more files
        </Button>
      ) : null}
    </div>
  );
}

export function SharedUnavailable({ children }: { children?: ReactNode }) {
  const back = useRef<HTMLAnchorElement>(null);
  useEffect(() => {
    back.current?.focus();
  }, []);
  return (
    <div className="grid place-content-center justify-items-center gap-4 p-6 text-center text-sm">
      <p role="status">{children ?? "This file is unavailable."}</p>
      <Link
        ref={back}
        href={root}
        className="inline-flex min-h-11 items-center rounded-md border px-4 font-medium hover:bg-muted focus:ring-2 focus:ring-ring focus:ring-offset-2"
      >
        Back to Files
      </Link>
    </div>
  );
}

export function SharedWindow({ target }: { target: SharedFileRef }) {
  useLinksOpenInOpener();
  const router = useRouter();
  return (
    <main className="flex h-dvh min-w-0 flex-col overflow-hidden" aria-label="Shared file">
      <SharedViewer
        host="window"
        target={target}
        onClose={() => window.close()}
        openCurrent={(ref) => router.replace(`${sharedFilePath(ref)}?window=1`)}
      />
    </main>
  );
}
function SharedActions({
  target,
  trigger,
  panel,
}: {
  target: SharedFileRef;
  trigger: ReactElement;
  panel: boolean;
}) {
  const desktop = useDesktop(),
    router = useRouter(),
    [open, setOpen] = useState(false);
  return (
    <AiChatMenu
      trigger={trigger}
      title="Shared file"
      open={open}
      onOpenChange={setOpen}
      testId="shared-file-actions"
    >
      {panel ? (
        <AiChatMenuItem
          icon={<PanelRight />}
          onSelect={() => {
            pinSharedFile(target);
            router.push(root);
          }}
        >
          Open in panel
        </AiChatMenuItem>
      ) : null}
      <AiChatMenuItem
        icon={<AppWindow />}
        onSelect={() => {
          void openSharedWindow(target, desktop).then((result) => {
            if (result === "failed" || result === "blocked")
              toast.error("Could not open this file in a window.");
          });
        }}
      >
        Open in window
      </AiChatMenuItem>
    </AiChatMenu>
  );
}

type Ready = ReturnType<typeof buildSharedSource>;
type Read =
  | { kind: "ready"; source: Ready }
  | { kind: "loading" | "failed" | "unavailable" }
  | { kind: "conflict"; latest: SharedFileRef };
function CheckedViewer({
  target,
  scope,
  host,
  onClose,
  openCurrent,
}: {
  target: SharedFileRef;
  scope: string;
  host: ViewerHost;
  onClose?: () => void;
  openCurrent: (ref: SharedFileRef) => void;
}) {
  const qc = useQueryClient(),
    [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<Read>({ kind: "loading" });
  const saved = useRef(openCurrent);
  saved.current = openCurrent;
  const { itemId, generation, version } = target;
  useEffect(() => {
    const { signal, release } = readLease(qc);
    const ref = { root: "shared" as const, itemId, version, generation };
    const lost = () => {
      if (!signal.aborted) setState({ kind: "unavailable" });
      release();
    };
    const conflict = async () => {
      if (signal.aborted) return;
      setState({ kind: "loading" });
      try {
        // Only an independently reauthorized item from this viewer's current list
        // can offer relocation. The expired pointer never reads another version.
        const next = await latestShared(itemId, signal);
        if (signal.aborted) return;
        if (next && next.ref.version > version && next.ref.generation > generation) {
          setState({ kind: "conflict", latest: next.ref });
        } else lost();
      } catch {
        lost();
      }
    };
    const load = async () => {
      setState({ kind: "loading" });
      try {
        const file = await sharedDetail(ref, signal);
        if (signal.aborted) return;
        if (sharedFilePath(file.ref) !== sharedFilePath(ref)) {
          lost();
          return;
        }
        const source = buildSharedSource(file, {
          scope: JSON.stringify([scope, attempt]),
          signal,
          lost,
          saved: (next) => saved.current(next),
          conflict: () => void conflict(),
        });
        setState({ kind: "ready", source });
      } catch (error) {
        if (signal.aborted) return;
        if (isApiError(error, 404)) await conflict();
        else if (isApiError(error, 403) || isApiError(error, 401)) lost();
        else setState({ kind: "failed" });
      }
    };
    void load();
    return release;
  }, [attempt, generation, itemId, qc, scope, version]);
  if (state.kind === "conflict")
    return (
      <div role="alert" className="grid place-content-center justify-items-center gap-4 p-6">
        <p>A newer version was saved.</p>
        <Button className="max-lg:min-h-11" onClick={() => openCurrent(state.latest)}>
          Reload current version
        </Button>
        <Button
          variant="outline"
          className="max-lg:min-h-11"
          onClick={() => setState({ kind: "unavailable" })}
        >
          Cancel
        </Button>
      </div>
    );
  if (state.kind === "failed")
    return (
      <div className="grid justify-items-center gap-3 p-4">
        <p>Could not load this file.</p>
        <Button variant="outline" className="max-lg:min-h-11" onClick={() => setAttempt((n) => n + 1)}>
          Try again
        </Button>
      </div>
    );
  if (state.kind === "unavailable") return <SharedUnavailable />;
  if (state.kind !== "ready")
    return (
      <p role="status" className="p-4">
        Checking access…
      </p>
    );
  return (
    <FileViewer
      source={state.source.source}
      adapters={state.source.adapters}
      host={host}
      autoFocusName
      {...(host !== "window"
        ? {
            menu: (trigger: ReactElement) => (
              <SharedActions trigger={trigger} panel={host === "files"} target={target} />
            ),
          }
        : {})}
      {...(onClose ? { onClose } : {})}
    />
  );
}

export function SharedViewer({
  target,
  host,
  onClose,
  openCurrent,
}: {
  target: SharedFileRef;
  host: ViewerHost;
  onClose?: () => void;
  openCurrent: (ref: SharedFileRef) => void;
}) {
  const scope = useShareScope(),
    status = useRealtimeStatus();
  if (!scope || status !== "open")
    return <SharedUnavailable>Waiting for a connection to check access.</SharedUnavailable>;
  return (
    <CheckedViewer
      key={scope + sharedFilePath(target)}
      target={target}
      scope={scope}
      host={host}
      {...(onClose ? { onClose } : {})}
      openCurrent={openCurrent}
    />
  );
}
export function SharedWithMe({ slug, agentId }: { slug: readonly string[]; agentId: string | null }) {
  const scope = useShareScope(),
    status = useRealtimeStatus();
  const router = useRouter();
  const target = parseSharedRoute(slug);
  const list = slug.length === 2;
  const back = list ? (agentId ? filesPath(agentId) : "/agent") : root;
  return (
    <AgentPagePane
      page="files"
      icon={FolderSymlink}
      title="Shared with me"
      status=""
      layout={list ? "column" : "panes"}
      backHref={back}
      backLabel={list ? "Back to Files" : "Back to shared files"}
    >
      {list ? (
        scope && status === "open" ? (
          <SharedCollection key={scope} />
        ) : (
          <p role="status">Waiting for a connection to check access.</p>
        )
      ) : target ? (
        <SharedViewer
          target={target}
          host="files"
          onClose={() => router.push(root)}
          openCurrent={(ref) => router.replace(sharedFilePath(ref))}
        />
      ) : (
        <SharedUnavailable />
      )}
    </AgentPagePane>
  );
}
