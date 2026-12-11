"use client";

import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { AppWindow, ArrowUpRight, Ellipsis, PanelRightClose, X } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { type ReactNode, useMemo } from "react";
import { AgentColorDot } from "@/components/agent/agent-color-dot";
import { agentChatPath, agentColorVar } from "@/components/agent/model";
import { FileIcon } from "@/components/chat/attachments/file-card";
import { AskAboutFile } from "@/components/files/ask-about-file";
import { FileActionMenu } from "@/components/files/file-action-menu";
import { FileViewer, type FileViewerAdapters } from "@/components/files/file-viewer";
import type { DockChrome, DockView } from "@/components/shell/dock-content";
import { useModule } from "@/components/shell/module-gate";
import { Button, buttonVariants } from "@/components/ui/button";
import { SheetTitle } from "@/components/ui/sheet";
import { Spinner } from "@/components/ui/spinner";
import { usePersonalAgents } from "@/lib/agent-queries";
import { isApiError } from "@/lib/api";
import { askTarget, type FileHost, type FileHostContext, type FileItem } from "@/lib/file-actions";
import { type FileLocator, type FileRootKey, filesPath } from "@/lib/file-refs";
import { type FileSourceState, useFileSource } from "@/lib/file-sources";
import { useOpenFileWindow } from "@/lib/file-window";
import { useSavedQuota } from "@/lib/files-queries";
import type { DockItem } from "@/lib/right-dock";
import { cn } from "@/lib/utils";

/**
 * A file pinned in the right dock (07.25 D-24; UI-SPEC § 3.3.2): the `file` kind's `DockView`. The frame
 * (`right-dock.tsx`) keeps its region, separator, strip and sheet and takes its labels from `noun: "file"`; this view
 * gives it the header (type tile, name, "{Agent} · {location}" caption, Open in Files, Open in window, File actions,
 * Collapse, Close pinned file) and the body: the shared viewer in the dock host (its title row is this header) with the
 * Ask composer. A file that is gone or no longer readable, or whose agent is gone, is one unavailable state with Close.
 *
 * The item comes from browser storage and is untrusted (T-0725-32-T): `parseDockItem` (plan 11) already refused a
 * malformed one, and every read is the API's decision through `useFileSource`.
 */

type FileDockItem = Extract<DockItem, { kind: "file" }>;

const iconButton = cn(
  buttonVariants({ variant: "ghost", size: "icon-sm" }),
  "shrink-0 text-muted-foreground data-popup-open:bg-accent max-lg:size-11",
);

const clientError = (err: unknown) => isApiError(err) && err.status < 500;
const sameId = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The caption under a pinned file's name (§ 3.3.2): "Nova · Uploads › Saved › contracts". */
export function fileDockCaption(agentName: string, location: readonly string[]): string {
  return location.length > 0 ? `${agentName} · ${location.join(" › ")}` : agentName;
}

/**
 * The menu's and Ask's context for a file shown by itself (the dock, the window): inside its own viewer, with no chat it
 * was opened from. The flags only hide or explain items; the API decides every act (T-0725-11-I).
 */
export function useStandaloneFileContext(
  host: Extract<FileHost, "dock" | "window">,
  root: FileRootKey,
  { windows }: { windows: boolean },
): FileHostContext {
  const agents = usePersonalAgents();
  const memory = useModule("memory");
  // Only a chat attachment offers Save to Files, the one action the Saved quota decides.
  const quota = useSavedQuota({ enabled: root === "attachment" });
  const savedFull = quota.data
    ? quota.data.usedBytes >= quota.data.maxBytes || quota.data.usedCount >= quota.data.maxCount
    : false;
  return {
    host,
    inViewer: true,
    dockShowsIt: host === "dock",
    windows,
    messageId: null,
    memoryOn: memory !== "off",
    savedFull,
    hasPersonalAgent: (agents.data?.bots.length ?? 0) > 0,
    openedFrom: null,
  };
}

/** Try again after a failed read: refetches the file's errored queries (whichever root it is in). */
export function retryFailedReads(qc: QueryClient): void {
  void qc.refetchQueries({ type: "active", predicate: (q) => q.state.status === "error" });
}

/** The § 3.3.2 type tile (a generic file while the file loads). */
function FileTile({ item }: { item: Pick<FileItem, "contentType" | "name"> | null }) {
  return (
    <span data-testid="dock-tile" className="contents">
      <FileIcon
        contentType={item?.contentType ?? "application/octet-stream"}
        name={item?.name ?? ""}
        className="size-7"
      />
    </span>
  );
}

export function FileDock({
  item,
  children,
}: {
  item: FileDockItem;
  children: (view: DockView) => ReactNode;
}) {
  const { root, ref, agentId } = item;
  const locator = useMemo<FileLocator>(() => ({ root, agentId, ref }), [root, agentId, ref]);
  const file: FileSourceState = useFileSource(locator);
  const agents = usePersonalAgents();
  const qc = useQueryClient();
  const router = useRouter();
  const openWindow = useOpenFileWindow();
  // The sheet (phones) offers no window: the frame tells the header its mode; the menu follows the same rule.
  const pushCtx = useStandaloneFileContext("dock", root, { windows: true });

  const agent = agents.data?.bots.find((b) => sameId(b.id, agentId)) ?? null;
  const unavailable =
    file.status === "unavailable" ||
    (agents.isSuccess && !agent) ||
    (agents.isError && clientError(agents.error));
  const failed = !unavailable && (file.status === "error" || agents.isError);
  const source = unavailable ? null : file.source;
  const fileItem = source?.item ?? null;

  const title = fileItem?.name ?? "";
  const accent = agent ? agentColorVar(agent.color) : null;
  const soft = agent ? agentColorVar(agent.color, "soft") : null;
  const tile = <FileTile item={fileItem} />;

  const header = (chrome: DockChrome) => {
    const sheet = chrome.mode === "sheet";
    const ctx = sheet ? { ...pushCtx, windows: false } : pushCtx;
    const titleClass = "truncate font-semibold text-sm leading-5";
    return (
      <div className="flex h-12 shrink-0 items-center gap-1 px-2" data-testid="dock-header">
        {tile}
        <div className="flex min-w-0 flex-1 flex-col justify-center px-1">
          {sheet ? (
            <SheetTitle className={titleClass}>{title || "Pinned file"}</SheetTitle>
          ) : (
            <p className={titleClass} title={title || undefined}>
              {title}
            </p>
          )}
          {agent ? (
            <p className="flex min-w-0 items-center gap-1.5 text-muted-foreground text-xs leading-4">
              <AgentColorDot color={agent.color} />
              <span className="truncate">{fileDockCaption(agent.name, fileItem?.location ?? [])}</span>
            </p>
          ) : null}
        </div>
        {unavailable ? null : (
          <Link
            href={filesPath(agentId, root, ref)}
            aria-label="Open in Files"
            title="Open in Files"
            data-testid="dock-open-files"
            className={iconButton}
            onClick={sheet ? chrome.onClose : undefined}
          >
            <ArrowUpRight />
          </Link>
        )}
        {/* § 3.3.2: not in the phone sheet (a popup there is only another tab). */}
        {sheet || unavailable ? null : (
          <button
            type="button"
            aria-label="Open in window"
            title="Open in window"
            data-testid="dock-open-window"
            className={iconButton}
            onClick={() => openWindow(locator)}
          >
            <AppWindow />
          </button>
        )}
        {fileItem ? (
          <FileActionMenu
            item={fileItem}
            ctx={ctx}
            trigger={
              <button
                type="button"
                aria-label="File actions"
                title="File actions"
                data-testid="file-viewer-menu"
                className={iconButton}
              >
                <Ellipsis />
              </button>
            }
          />
        ) : null}
        {chrome.onCollapse ? (
          <button
            type="button"
            aria-label="Collapse"
            title="Collapse"
            aria-expanded="true"
            data-testid="dock-collapse"
            className={iconButton}
            onClick={chrome.onCollapse}
          >
            <PanelRightClose />
          </button>
        ) : null}
        {sheet ? (
          <Button
            variant="ghost"
            size="sm"
            data-testid="dock-unpin"
            className="shrink-0 max-lg:h-11"
            onClick={chrome.onUnpin}
          >
            Unpin
          </Button>
        ) : null}
        <button
          ref={chrome.closeRef}
          type="button"
          aria-label="Close pinned file"
          title="Close pinned file"
          data-testid="dock-close"
          className={iconButton}
          onClick={chrome.onClose}
        >
          <X />
        </button>
      </div>
    );
  };

  const body = (chrome: DockChrome) => {
    if (unavailable) return <FileDockUnavailable onClose={chrome.onUnpin} />;
    if (failed) {
      return (
        <div role="alert" className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
          <p className="text-[13px] text-muted-foreground">Couldn't open this file.</p>
          <Button variant="outline" size="sm" className="max-lg:h-11" onClick={() => retryFailedReads(qc)}>
            Try again
          </Button>
        </div>
      );
    }
    if (!source || !agent) {
      return (
        <div className="flex flex-1 items-center justify-center text-muted-foreground" aria-busy>
          <Spinner />
        </div>
      );
    }
    const sheet = chrome.mode === "sheet";
    return (
      <FileViewer
        source={source}
        adapters={file.adapters as FileViewerAdapters}
        host="dock"
        hostHeader
        ask={
          <AskAboutFile
            source={source}
            target={askTarget(source.item, pushCtx)}
            // § 9.3: the dock shows "Sent to «…» · Open chat"; from the phone sheet the chat opens in its place.
            onOpenChat={
              sheet
                ? (conversationId) => {
                    chrome.onClose();
                    router.push(agentChatPath(agentId, conversationId));
                  }
                : undefined
            }
          />
        }
      />
    );
  };

  return children({ noun: "file", title, accent, soft, glyph: "📄", tile, unread: false, header, body });
}

/** § 3.3.2: the pinned file is gone or no longer the viewer's: one sentence and Close, which clears the item. */
function FileDockUnavailable({ onClose }: { onClose: () => void }) {
  return (
    <div
      className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center"
      data-testid="dock-unavailable"
    >
      <p className="text-[13px] text-muted-foreground">This file isn't available anymore.</p>
      <Button
        variant="outline"
        size="sm"
        className="max-lg:h-11"
        data-testid="dock-unavailable-close"
        onClick={onClose}
      >
        Close
      </Button>
    </div>
  );
}
