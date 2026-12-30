"use client";

import { type Attachment, viewerKindOf } from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import {
  Download,
  Ellipsis,
  File,
  FileArchive,
  FileCode,
  FileImage,
  FileMusic,
  FileSpreadsheet,
  FileText,
  FileVideoCamera,
  type LucideIcon,
  Presentation,
} from "lucide-react";
import {
  type KeyboardEvent,
  type MouseEvent,
  type ReactElement,
  type ReactNode,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { chatTitle } from "@/components/agent/model";
import {
  FileActionContextMenu,
  type FileActionHandlers,
  FileActionMenu,
} from "@/components/files/file-action-menu";
import { useModule } from "@/components/shell/module-gate";
import { useRightDock } from "@/components/shell/right-dock";
import { useIsDesktop, useMediaQuery } from "@/hooks/use-media-query";
import { cachedAgentChat, usePersonalAgents } from "@/lib/agent-queries";
import { useRuntimeConfig } from "@/lib/config";
import { focusAskField } from "@/lib/file-action-runner";
import type { FileAgent, FileHostContext, FileItem } from "@/lib/file-actions";
import { locatorKey } from "@/lib/file-refs";
import { requestFileViewer } from "@/lib/file-viewer-request";
import { useSavedQuota } from "@/lib/files-queries";
import { cn } from "@/lib/utils";
import { type FileKind, fileKind, formatBytes, middleEllipsis } from "./files";

const ICONS: Record<FileKind, { icon: LucideIcon; tone: string }> = {
  pdf: { icon: FileText, tone: "bg-red-500/10 text-red-600 dark:bg-red-400/15 dark:text-red-300" },
  doc: { icon: FileText, tone: "bg-blue-500/10 text-blue-600 dark:bg-blue-400/15 dark:text-blue-300" },
  sheet: {
    icon: FileSpreadsheet,
    tone: "bg-emerald-500/10 text-emerald-700 dark:bg-emerald-400/15 dark:text-emerald-300",
  },
  slides: {
    icon: Presentation,
    tone: "bg-orange-500/10 text-orange-600 dark:bg-orange-400/15 dark:text-orange-300",
  },
  archive: {
    icon: FileArchive,
    tone: "bg-amber-500/10 text-amber-700 dark:bg-amber-400/15 dark:text-amber-300",
  },
  code: {
    icon: FileCode,
    tone: "bg-violet-500/10 text-violet-600 dark:bg-violet-400/15 dark:text-violet-300",
  },
  text: { icon: FileText, tone: "bg-slate-500/10 text-slate-600 dark:bg-slate-400/15 dark:text-slate-300" },
  image: { icon: FileImage, tone: "bg-sky-500/10 text-sky-600 dark:bg-sky-400/15 dark:text-sky-300" },
  audio: { icon: FileMusic, tone: "bg-pink-500/10 text-pink-600 dark:bg-pink-400/15 dark:text-pink-300" },
  video: {
    icon: FileVideoCamera,
    tone: "bg-indigo-500/10 text-indigo-600 dark:bg-indigo-400/15 dark:text-indigo-300",
  },
  other: { icon: File, tone: "bg-muted text-muted-foreground" },
};

export function attachmentTypeIcon(contentType: string, name: string): LucideIcon {
  return ICONS[fileKind(contentType, name)].icon;
}

/** A tinted file-type icon (PDF red, sheets green, archives amber…). */
export function FileIcon({
  contentType,
  name,
  className,
}: {
  contentType: string;
  name: string;
  className?: string;
}) {
  const { icon: Icon, tone } = ICONS[fileKind(contentType, name)];
  return (
    <span className={cn("flex shrink-0 items-center justify-center rounded-md", tone, className)} aria-hidden>
      <Icon className="size-[18px]" />
    </span>
  );
}

/** "PDF", "ZIP", "PNG": the extension when there is one, else the type family. */
function typeLabel(a: Attachment): string {
  const dot = a.filename.lastIndexOf(".");
  const ext = dot > 0 ? a.filename.slice(dot + 1) : "";
  if (ext && ext.length <= 5) return ext.toUpperCase();
  const kind = fileKind(a.contentType, a.filename);
  return kind === "other" ? "File" : kind[0]!.toUpperCase() + kind.slice(1);
}

// ---------------------------------------------------------------- the chat as a file host (07.25 D-21, D-41, D-42)

/** The chat a message's files are shown in, and whether the viewer may post there (the Ask target, D-41). */
export interface CardViewer {
  conversationId: string;
  canPost: boolean;
}

/**
 * What the chat knows live about the viewer and the place. Every field is optional: an unknown fact never disables an
 * action (the API decides each act again), the same rule as module access while it loads.
 */
export interface CardLive {
  /** The message the file belongs to: Go to message is hidden there. */
  messageId?: string | null;
  /** The chat's title as the viewer sees it (the Ask target line). */
  title?: string;
  hasPersonalAgent?: boolean;
  savedFull?: boolean;
  memoryOn?: boolean;
  /** Windows can open here (viewport ≥ 768). */
  windows?: boolean;
  /** No Open in panel: no dock here (the agent window), or the dock already shows this file. */
  dockShowsIt?: boolean;
  /** The menu is inside the file's own viewer (the lightbox). */
  inViewer?: boolean;
}

/**
 * A message attachment as the action model's item (plan 11): the `attachment` root named by its id, under the agent
 * whose Files view holds it (the viewer's personal agent of this chat, else none). An attachment is never edited,
 * renamed, moved or deleted from here: it is part of a message. Nothing depends on who sent it (D-05).
 */
export function cardFileItem(attachment: Attachment, agent: FileAgent | null = null): FileItem {
  return {
    locator: { root: "attachment", agentId: agent?.id ?? null, ref: attachment.id },
    name: attachment.filename,
    size: attachment.size,
    contentType: attachment.contentType,
    viewerKind: viewerKindOf(attachment.filename),
    // An attachment never changes: its id is its version.
    version: attachment.id,
    location: ["Uploads", "In chats"],
    editable: false,
    canChange: false,
    readOnly: false,
    agent,
    ...(attachment.messageId
      ? { message: { conversationId: attachment.conversationId, messageId: attachment.messageId, title: "" } }
      : {}),
  };
}

/** The chat as the menu's host: the place it was opened from is the Ask target when the viewer may post (D-41). */
export function cardHostContext(viewer: CardViewer, live: CardLive = {}): FileHostContext {
  return {
    host: "chat",
    inViewer: live.inViewer ?? false,
    dockShowsIt: live.dockShowsIt ?? false,
    windows: live.windows ?? false,
    messageId: live.messageId ?? null,
    memoryOn: live.memoryOn ?? true,
    savedFull: live.savedFull ?? false,
    hasPersonalAgent: live.hasPersonalAgent ?? true,
    openedFrom: { conversationId: viewer.conversationId, title: live.title ?? "", canPost: viewer.canPost },
  };
}

const sameId = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * The viewer's personal agent of a chat, from what is already known (never a new request per chat): the agent whose DM
 * this is, else the agent of a cached agent chat. Also the chat's title for the Ask target line, and whether the viewer
 * has any personal agent (undefined while unknown).
 */
export function useConversationAgent(conversationId: string | null): {
  agent: FileAgent | null;
  title: string | null;
  hasPersonalAgent: boolean | undefined;
} {
  const qc = useQueryClient();
  const personal = usePersonalAgents({ enabled: conversationId !== null });
  const bots = personal.data?.bots;
  if (!conversationId) return { agent: null, title: null, hasPersonalAgent: undefined };
  const row = cachedAgentChat(qc, conversationId);
  const bot = row
    ? bots?.find((b) => sameId(b.id, row.agentId))
    : bots?.find((b) => b.dmId !== null && sameId(b.dmId, conversationId));
  return {
    agent: bot ? { id: bot.id, name: bot.name, personal: true, enabled: bot.status !== "disabled" } : null,
    title: row ? chatTitle(row) : (bot?.name ?? null),
    hasPersonalAgent: bots ? bots.length > 0 : undefined,
  };
}

/**
 * One chat file's item and menu context, with what the shell knows live: the chat's agent and title, whether windows
 * open here, the dock, memory and (only while its menu is open) the Saved quota.
 */
export function useChatFile(
  attachment: Attachment,
  viewer: CardViewer,
  opts: { menuOpen?: boolean; inViewer?: boolean } = {},
): { item: FileItem; ctx: FileHostContext } {
  const { agent, title, hasPersonalAgent } = useConversationAgent(viewer.conversationId);
  const windows = useIsDesktop();
  const dock = useRightDock();
  const memory = useModule("memory");
  const quota = useSavedQuota({ enabled: opts.menuOpen === true });
  const item = cardFileItem(attachment, agent);
  const docked =
    dock?.item?.kind === "file" &&
    locatorKey({ root: dock.item.root, agentId: dock.item.agentId, ref: dock.item.ref }) ===
      locatorKey(item.locator);
  const q = quota.data;
  const ctx = cardHostContext(viewer, {
    messageId: attachment.messageId,
    ...(title !== null ? { title } : {}),
    ...(hasPersonalAgent !== undefined ? { hasPersonalAgent } : {}),
    ...(q ? { savedFull: q.usedBytes >= q.maxBytes || q.usedCount >= q.maxCount } : {}),
    memoryOn: memory !== "off",
    windows,
    dockShowsIt: dock === null || docked,
    inViewer: opts.inViewer ?? false,
  });
  return { item, ctx };
}

/** Shows a chat attachment in the shared viewer (plan 22's request; the host renders it), the attachment as its seed. */
export function openChatFile(
  item: FileItem,
  attachment: Attachment,
  ctx: FileHostContext,
  returnFocus: HTMLElement | null,
  intent?: "ask",
): void {
  requestFileViewer(item.locator, {
    returnFocus,
    openedFrom: ctx.openedFrom,
    attachment,
    ...(intent ? { intent } : {}),
  });
}

/**
 * The menu's Open and Ask about this for a chat file: they open the shared viewer with the attachment as its seed (the
 * runner's own Open knows only the locator), Ask then focusing the composer under it. `open` replaces Open (an image
 * tile opens the message's lightbox); `beforeAsk` runs first (the lightbox closes, the viewer dialog takes over).
 */
export function chatFileHandlers(
  item: FileItem,
  attachment: Attachment,
  ctx: FileHostContext,
  returnFocus: () => HTMLElement | null,
  opts: { open?: () => void; beforeAsk?: () => void } = {},
): FileActionHandlers {
  return {
    open: opts.open ?? (() => openChatFile(item, attachment, ctx, returnFocus())),
    ask: () => {
      opts.beforeAsk?.();
      openChatFile(item, attachment, ctx, returnFocus(), "ask");
      focusAskField();
    },
  };
}

/** Shift+F10 or the menu key: the keys that open a focused element's menu. */
export const isMenuKey = (e: { key: string; shiftKey: boolean }) =>
  e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey);

/** A keyboard-made `contextmenu` follows the key that opened the ⋯ menu: the right-click menu ignores it this long. */
const KEY_OPEN_GRACE_MS = 800;

/**
 * The right-click twin around a chat file (a card, a tile), only where a pointer can right-click: on touch screens the
 * long press belongs to the message (its action sheet) and the ⋯ button or the lightbox carry the menu. A `contextmenu`
 * the keyboard made right after Shift+F10 opened the ⋯ menu never opens a second menu.
 */
export function ChatFileContextMenu({
  item,
  ctx,
  handlers,
  keyOpenedAt,
  className,
  children,
}: {
  item: FileItem;
  ctx: FileHostContext;
  handlers: FileActionHandlers;
  keyOpenedAt?: { current: number | null };
  className?: string;
  children: ReactNode;
}) {
  const pointer = useMediaQuery("(hover: hover)");
  if (!pointer) return <div className={className}>{children}</div>;
  const swallowKeyMade = (e: MouseEvent) => {
    const at = keyOpenedAt?.current ?? null;
    if (at !== null && Date.now() - at < KEY_OPEN_GRACE_MS) {
      e.preventDefault();
      e.stopPropagation();
    }
  };
  return (
    <FileActionContextMenu item={item} ctx={ctx} handlers={handlers} className={className}>
      {/* Only swallows the keyboard's echo of Shift+F10 (see `swallowKeyMade`). */}
      <div className="contents" onContextMenuCapture={swallowKeyMade}>
        {children}
      </div>
    </FileActionContextMenu>
  );
}

/**
 * The lightbox's file menu for a chat image (UI-SPEC § 8): the one menu in the lightbox header before Download, for the
 * image on screen (the lightbox renders `trigger`, `lightbox-menu`). Inside the image's own viewer, so no Open; Ask
 * about this closes the lightbox and opens the viewer dialog with its composer.
 */
export function ChatLightboxMenu({
  attachment,
  viewer,
  trigger,
  onClose,
}: {
  attachment: Attachment;
  viewer: CardViewer;
  trigger: ReactElement;
  onClose: () => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const { item, ctx } = useChatFile(attachment, viewer, { menuOpen, inViewer: true });
  const handlers = chatFileHandlers(item, attachment, ctx, () => null, { beforeAsk: onClose });
  return (
    <FileActionMenu
      item={item}
      ctx={ctx}
      handlers={handlers}
      open={menuOpen}
      onOpenChange={setMenuOpen}
      trigger={trigger}
    />
  );
}

// ---------------------------------------------------------------- the card

/**
 * A non-image attachment under a message (CHAT-12): icon, name, type and size, and a download that goes through the
 * API (it re-checks access, audits and redirects to a short-lived `attachment`-disposition URL). The file's content
 * is never embedded in the page (T-04-12-02).
 *
 * With `viewer` (a chat that hosts the shared viewer, 07.25 D-42; UI-SPEC § 10.1) the icon and name are the Open
 * button (`file-open`) that shows the file in the viewer dialog, the ⋯ button before Download opens the one file menu,
 * and a right-click on the card or Shift+F10 on Open opens the same menu. Download stays its own link, unchanged. A
 * bot's file is the same card (D-05): nothing here depends on who sent it.
 */
export function FileCard({ attachment, viewer }: { attachment: Attachment; viewer?: CardViewer }) {
  if (viewer) return <ViewerFileCard attachment={attachment} viewer={viewer} />;
  return (
    <CardFrame attachment={attachment}>
      <FileIcon contentType={attachment.contentType} name={attachment.filename} className="size-10" />
      <CardText attachment={attachment} />
    </CardFrame>
  );
}

function CardFrame({
  attachment,
  children,
  menu,
}: {
  attachment: Attachment;
  children: ReactNode;
  menu?: ReactNode;
}) {
  const { apiUrl } = useRuntimeConfig();
  return (
    <div
      data-testid="file-card"
      data-attachment-id={attachment.id}
      // A width of its own, not `w-full`: a size container adds nothing to a bubble that fits its content.
      className={cn(
        "flex w-[22rem] max-w-full items-center gap-3 rounded-lg border bg-background py-2 pr-2 pl-2.5 shadow-xs dark:bg-input/20",
        menu && "@container/file-card flex-wrap justify-end",
      )}
    >
      {children}
      {menu}
      <a
        href={`${apiUrl}${attachment.downloadUrl}`}
        data-testid="file-download"
        aria-label={`Download ${attachment.filename}`}
        title="Download"
        rel="noopener"
        className="inline-flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground max-lg:size-11 outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/40"
      >
        <Download className="size-4" />
      </a>
    </div>
  );
}

function CardText({
  attachment,
  metaId,
  className,
}: {
  attachment: Attachment;
  metaId?: string;
  className?: string;
}) {
  return (
    <div className={cn("min-w-0 flex-1", className)}>
      <p className="truncate font-medium text-[13.5px] leading-5" title={attachment.filename}>
        {middleEllipsis(attachment.filename, 36)}
      </p>
      <p id={metaId} className="text-[12px] text-muted-foreground tabular-nums leading-4">
        {typeLabel(attachment)} · {formatBytes(attachment.size)}
      </p>
    </div>
  );
}

const MENU_BUTTON =
  "inline-flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground max-lg:size-11 outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/40 data-popup-open:bg-accent data-popup-open:text-foreground";

function ViewerFileCard({ attachment, viewer }: { attachment: Attachment; viewer: CardViewer }) {
  const [menuOpen, setMenuOpen] = useState(false);
  const { item, ctx } = useChatFile(attachment, viewer, { menuOpen });
  const openRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLButtonElement>(null);
  const keyOpenedAt = useRef<number | null>(null);
  const metaId = `${useId()}-meta`;
  const handlers = chatFileHandlers(item, attachment, ctx, () => openRef.current);

  // Opened with Shift+F10: the first item takes focus, so the arrows and Enter work at once.
  useEffect(() => {
    if (!menuOpen || keyOpenedAt.current === null) return;
    const frame = requestAnimationFrame(() => {
      document
        .querySelector<HTMLElement>('[data-testid="file-action-surface"] [data-testid^="file-action-"]')
        ?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [menuOpen]);

  const onMenuContextMenu = (e: MouseEvent<HTMLElement>) => {
    e.stopPropagation();
    if (!(e.target instanceof Node) || !menuRef.current?.contains(e.target)) return;
    e.preventDefault();
    keyOpenedAt.current = null;
    setMenuOpen(true);
  };

  const onOpenKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (!isMenuKey(e)) return;
    e.preventDefault();
    keyOpenedAt.current = Date.now();
    setMenuOpen(true);
  };

  return (
    <ChatFileContextMenu
      item={item}
      ctx={ctx}
      handlers={handlers}
      keyOpenedAt={keyOpenedAt}
      className="w-[22rem] max-w-full"
    >
      <CardFrame
        attachment={attachment}
        menu={
          // Right-clicks in the ⋯ menu's popup and dialogs (portals that bubble through the React tree) never reach the
          // card's right-click menu; a right-click on ⋯ itself opens its own menu.
          // biome-ignore lint/a11y/noStaticElementInteractions: only routes right-clicks, the controls are inside
          <div className="contents" onContextMenu={onMenuContextMenu}>
            <FileActionMenu
              item={item}
              ctx={ctx}
              handlers={handlers}
              open={menuOpen}
              onOpenChange={(next) => {
                setMenuOpen(next);
                if (!next) keyOpenedAt.current = null;
              }}
              trigger={
                <button
                  ref={menuRef}
                  type="button"
                  aria-label={`Actions for ${attachment.filename}`}
                  title="Actions"
                  data-testid="file-card-menu"
                  className={MENU_BUTTON}
                >
                  <Ellipsis className="size-4" />
                </button>
              }
            />
          </div>
        }
      >
        {/* The Open button covers the icon and the name (a stretched button, so the name stays a paragraph and keeps
            its truncation); the text above it lets the pointer through to it. */}
        <div className="relative flex min-h-11 min-w-0 flex-[1_1_10rem] items-center gap-3 self-stretch">
          <button
            ref={openRef}
            type="button"
            aria-label={`Open ${attachment.filename}`}
            aria-describedby={metaId}
            title={attachment.filename}
            data-testid="file-open"
            onClick={() => openChatFile(item, attachment, ctx, openRef.current)}
            onKeyDown={onOpenKeyDown}
            onFocus={(event) => {
              // The list can move while the viewer is open. Restore keyboard focus inside the pane.
              const button = event.currentTarget;
              if (button.matches(":focus-visible")) {
                button.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
              }
            }}
            className="-inset-y-1 -left-1.5 absolute right-0 scroll-my-1 rounded-md outline-none transition-colors hover:bg-accent/50 focus-visible:ring-[3px] focus-visible:ring-ring/40"
          />
          <FileIcon
            contentType={attachment.contentType}
            name={attachment.filename}
            className="pointer-events-none relative size-10 @max-[10rem]/file-card:hidden"
          />
          <CardText attachment={attachment} metaId={metaId} className="pointer-events-none relative" />
        </div>
      </CardFrame>
    </ChatFileContextMenu>
  );
}
