"use client";

import {
  AppWindow,
  ArrowUpRight,
  BadgeCheck,
  Copy,
  Download,
  FolderInput,
  MessageCircleQuestionMark,
  NotebookPen,
  PanelRight,
  Pencil,
  Save,
  Send,
  Share2,
  Trash2,
} from "lucide-react";
import {
  type ComponentType,
  cloneElement,
  Fragment,
  type KeyboardEvent,
  type MouseEvent,
  type ReactElement,
  type ReactNode,
  type Ref,
  type RefObject,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { AiChatMenu, AiChatMenuItem, AiChatMenuSeparator } from "@/components/ai-chat/ai-chat-header";
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "@/components/ui/context-menu";
import { Spinner } from "@/components/ui/spinner";
import { useSheetSurface } from "@/components/work-zone/control-surface";
import { type FileActionRunner, useFileActionRunner } from "@/lib/file-action-runner";
import {
  type FileAction,
  type FileActionId,
  type FileHostContext,
  type FileItem,
  fileActions,
} from "@/lib/file-actions";
import { memoryRefParts } from "@/lib/file-mutations";
import { DeleteFileDialog } from "./delete-file-dialog";
import { MarkReviewedDialog } from "./mark-reviewed-dialog";
import { MoveFileDialog } from "./move-file-dialog";
import { RenameFileDialog } from "./rename-file-dialog";
import { SaveToMemoryDialog } from "./save-to-memory-dialog";
import { SendToChatDialog } from "./send-to-chat-dialog";
import { ShareSelectionDialog } from "./share-selection-dialog";

/**
 * The one file menu (07.25 D-21, D-23; UI-SPEC § 11.1-11.3, Menu interaction): every host (Files, the chat card and
 * lightbox, the viewer header, the dock, the window, the Sandbox tab, `/memory`) shows exactly `fileActions(item,
 * ctx)`, in D-21's order with a separator between the open, share and change groups. A dropdown from 640 px, a bottom
 * sheet titled with the file name below (`AiChatMenu`); right-click opens the same items (`FileActionContextMenu`).
 * Hidden actions are absent; disabled ones stay focusable and read their reason (the item's second line and its
 * `aria-describedby`). Every act goes through the runner (or a host's `handlers`), which the API decides again.
 */

export type FileActionGroup = "open" | "share" | "change";

/** Which group each action sits in (separators fall between non-empty groups). */
export const FILE_ACTION_GROUPS: Readonly<Record<FileActionId, FileActionGroup>> = Object.freeze({
  open: "open",
  panel: "open",
  window: "open",
  go: "open",
  download: "share",
  ask: "share",
  save: "share",
  memory: "share",
  send: "share",
  share: "share",
  "copy-path": "share",
  review: "change",
  rename: "change",
  move: "change",
  delete: "change",
});

const GROUP_ORDER: readonly FileActionGroup[] = ["open", "share", "change"];

/** Labels and icons (UI-SPEC § 11.1, verbatim). An ellipsis means a dialog follows. */
const ITEMS: Readonly<Record<FileActionId, { label: string; icon: ComponentType }>> = {
  open: { label: "Open", icon: ArrowUpRight },
  panel: { label: "Open in panel", icon: PanelRight },
  window: { label: "Open in window", icon: AppWindow },
  go: { label: "Go to message", icon: ArrowUpRight },
  download: { label: "Download", icon: Download },
  ask: { label: "Ask about this", icon: MessageCircleQuestionMark },
  save: { label: "Save to Files", icon: Save },
  memory: { label: "Save to memory…", icon: NotebookPen },
  send: { label: "Send to a chat…", icon: Send },
  share: { label: "Share", icon: Share2 },
  "copy-path": { label: "Copy path", icon: Copy },
  review: { label: "Mark as reviewed", icon: BadgeCheck },
  rename: { label: "Rename…", icon: Pencil },
  move: { label: "Move…", icon: FolderInput },
  delete: { label: "Delete…", icon: Trash2 },
};

export type FileActionHandlers = Partial<Record<FileActionId, () => void>>;
export type FileActionTestIds = Partial<Record<FileActionId, string>>;

// ---------------------------------------------------------------- type-ahead (the sheet; the dropdown has its own)

const TYPEAHEAD_MS = 500;

/**
 * The item type-ahead moves to: one character (or the same one repeated) cycles through the labels starting with it
 * after `current`; a longer buffer matches from `current` itself. Case-insensitive; no match keeps `current`.
 */
export function nextTypeaheadIndex(labels: readonly string[], current: number, buffer: string): number {
  const query = buffer.toLowerCase();
  if (query.length === 0 || labels.length === 0) return current;
  const repeated = [...query].every((ch) => ch === query[0]);
  const needle = repeated ? (query[0] ?? "") : query;
  const start = repeated ? current + 1 : Math.max(current, 0);
  for (let step = 0; step < labels.length; step++) {
    const i = (((start + step) % labels.length) + labels.length) % labels.length;
    if ((labels[i] ?? "").trim().toLowerCase().startsWith(needle)) return i;
  }
  return current;
}

/** The parts of a key event the type-ahead reads (a React keyboard event fits). */
export interface TypeaheadEvent {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  preventDefault(): void;
  currentTarget: {
    ownerDocument: { activeElement: unknown } | null;
    querySelectorAll(selector: string): ArrayLike<{ textContent: string | null; focus(): void }>;
  };
}

/**
 * The sheet's type-ahead: a printable character without Ctrl, Meta or Alt moves focus among the surface's items
 * (disabled ones included); every other key passes through untouched, so the surface's arrows, Home and End still move.
 */
export function typeaheadKeyDown(
  e: TypeaheadEvent,
  state: { buffer: string; at: number },
  now: number,
): void {
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if ([...e.key].length !== 1 || e.key.trim() === "") return;
  const items = Array.from(e.currentTarget.querySelectorAll("[data-surface-item]"));
  if (items.length === 0) return;
  state.buffer = now - state.at > TYPEAHEAD_MS ? e.key : state.buffer + e.key;
  state.at = now;
  const current = items.indexOf(e.currentTarget.ownerDocument?.activeElement as (typeof items)[number]);
  const next = nextTypeaheadIndex(
    items.map((item) => item.textContent ?? ""),
    current,
    state.buffer,
  );
  e.preventDefault();
  if (next >= 0 && next !== current) items[next]?.focus();
}

// ---------------------------------------------------------------- items

function FileActionItems({
  actions,
  runner,
  handlers,
  testIds,
  opener,
}: {
  actions: readonly FileAction[];
  runner: FileActionRunner;
  handlers: FileActionHandlers | undefined;
  testIds: FileActionTestIds | undefined;
  opener: RefObject<HTMLElement | null>;
}) {
  const groups = GROUP_ORDER.map((g) => actions.filter((a) => FILE_ACTION_GROUPS[a.id] === g)).filter(
    (g) => g.length > 0,
  );
  return groups.map((group, i) => (
    <Fragment key={FILE_ACTION_GROUPS[group[0]?.id ?? "open"]}>
      {i > 0 ? <AiChatMenuSeparator /> : null}
      {group.map((action) => {
        const { label, icon: Icon } = ITEMS[action.id];
        const custom = handlers?.[action.id];
        return (
          <AiChatMenuItem
            key={action.id}
            icon={action.id === "save" && runner.saving ? <Spinner /> : <Icon />}
            testId={testIds?.[action.id] ?? `file-action-${action.id}`}
            variant={action.id === "delete" ? "destructive" : "default"}
            disabled={!action.enabled}
            description={action.reason}
            onSelect={() => {
              if (!action.enabled) return;
              if (custom && action.id !== "share") custom();
              else runner.run(action.id, { returnFocus: opener.current });
            }}
          >
            {label}
          </AiChatMenuItem>
        );
      })}
    </Fragment>
  ));
}

/** The menu's content: one wrapper (the e2e scope, `data-root`) holding the rows, with the sheet's type-ahead. */
function MenuBody({ item, children }: { item: FileItem; children: ReactNode }) {
  const sheet = useSheetSurface();
  const typeahead = useRef({ buffer: "", at: 0 });
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: the keys are the menu items' (type-ahead among them)
    <div
      role="presentation"
      data-testid="file-action-menu"
      data-root={item.locator.root}
      onKeyDown={
        sheet
          ? (e: KeyboardEvent<HTMLDivElement>) => typeaheadKeyDown(e, typeahead.current, Date.now())
          : undefined
      }
    >
      {children}
    </div>
  );
}

/** Assigns `node` to a callback or object ref. */
function assignRef<T>(ref: Ref<T> | undefined, node: T | null): void {
  if (typeof ref === "function") ref(node);
  else if (ref && typeof ref === "object") (ref as { current: T | null }).current = node;
}

// ---------------------------------------------------------------- dialogs

/**
 * The dialog the runner has open (plan 12's dialogs, UI-SPEC § 11.5-11.9), each closing through the runner with focus
 * back on the menu's opener. Rendered beside the menu's popup, never inside it, so closing the menu keeps the dialog.
 */
export function FileActionDialogs({
  runner,
  item,
  returnFocus,
}: {
  runner: FileActionRunner;
  item: FileItem;
  returnFocus?: RefObject<HTMLElement | null>;
}) {
  const fallbackFocus = useRef<HTMLElement | null>(null);
  const focus = returnFocus ?? fallbackFocus;
  const onOpenChange = (open: boolean) => {
    if (!open) runner.closeDialog();
  };
  const { root, ref } = item.locator;
  switch (runner.dialog?.kind) {
    case "share":
      return (
        <ShareSelectionDialog
          target={runner.dialog.target}
          onClose={runner.closeDialog}
          returnFocus={focus}
        />
      );
    case "rename":
      return (
        <RenameFileDialog
          open
          name={item.name}
          validate={runner.validateName}
          onSubmit={runner.rename}
          onOpenChange={onOpenChange}
          returnFocus={focus}
        />
      );
    case "move":
      return (
        <MoveFileDialog
          open
          name={item.name}
          rootLabel={runner.rootLabel}
          folders={runner.moveFolders}
          current={runner.currentFolder}
          onSubmit={runner.move}
          onOpenChange={onOpenChange}
          onExpand={root === "sandbox" ? runner.expandFolder : undefined}
          returnFocus={focus}
        />
      );
    case "delete":
      if (root === "attachment") return null;
      return (
        <DeleteFileDialog
          open
          root={root}
          name={item.name}
          path={root === "memory" ? memoryRefParts(ref).path : undefined}
          scopeLabel={runner.scopeLabel ?? undefined}
          agentName={item.agent?.name}
          onConfirm={runner.remove}
          onOpenChange={onOpenChange}
          returnFocus={focus}
        />
      );
    case "review":
      return (
        <MarkReviewedDialog
          open
          name={item.name}
          agentName={item.agent?.name}
          onConfirm={runner.markReviewed}
          onOpenChange={onOpenChange}
          returnFocus={focus}
        />
      );
    case "memory":
      return (
        <SaveToMemoryDialog
          open
          name={item.name}
          folders={runner.memoryFolders}
          onSubmit={runner.saveToMemory}
          onOpenChange={onOpenChange}
          returnFocus={focus}
        />
      );
    case "send":
      return (
        <SendToChatDialog
          open
          size={item.size}
          onPick={runner.sendTo}
          onOpenChange={onOpenChange}
          returnFocus={focus}
        />
      );
    default:
      return null;
  }
}

// ---------------------------------------------------------------- the ⋯ menu

export interface FileActionMenuProps {
  item: FileItem;
  ctx: FileHostContext;
  /** The ⋯ button (its own name and test id). Without one the menu is a sheet at every width (a row's Shift+F10). */
  trigger?: ReactElement;
  /** Controlled open state (memory rows, the tree's Shift+F10); uncontrolled when absent. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Replace the runner for these items (the Sandbox tab's Delete, `/memory`'s Rename, Move and Delete). */
  handlers?: FileActionHandlers;
  /** Replace these items' test ids (the Sandbox tab's `sandbox-delete`). */
  testIds?: FileActionTestIds;
  align?: "start" | "end";
}

export function FileActionMenu({
  item,
  ctx,
  trigger,
  open,
  onOpenChange,
  handlers,
  testIds,
  align = "end",
}: FileActionMenuProps) {
  const [localOpen, setLocalOpen] = useState(false);
  const isOpen = open ?? localOpen;
  const runner = useFileActionRunner(item, ctx, isOpen);
  const triggerRef = useRef<HTMLElement | null>(null);
  /** Where focus returns after the viewer or a dialog: the trigger, else what had focus when the menu opened. */
  const opener = useRef<HTMLElement | null>(null);

  // Layout effect: runs before the menu moves focus into itself, so a trigger-less open still knows the row it came from.
  useLayoutEffect(() => {
    if (!isOpen) return;
    const active = document.activeElement;
    opener.current = triggerRef.current ?? (active instanceof HTMLElement ? active : null);
  }, [isOpen]);

  const setOpen = (next: boolean) => {
    if (open === undefined) setLocalOpen(next);
    onOpenChange?.(next);
  };
  const anchored = trigger
    ? cloneElement(trigger as ReactElement<{ ref?: Ref<HTMLElement> }>, {
        ref: (node: HTMLElement | null) => {
          triggerRef.current = node;
          assignRef((trigger.props as { ref?: Ref<HTMLElement> }).ref, node);
        },
      })
    : undefined;

  return (
    <>
      <AiChatMenu
        trigger={anchored}
        title={item.name}
        open={isOpen}
        onOpenChange={setOpen}
        testId="file-action-surface"
        portalLabel={`Actions for ${item.name}`}
        align={align}
        contentClassName="w-64 z-[60]"
      >
        <MenuBody item={item}>
          <FileActionItems
            actions={fileActions(item, ctx, runner.sharing)}
            runner={runner}
            handlers={handlers}
            testIds={testIds}
            opener={opener}
          />
        </MenuBody>
      </AiChatMenu>
      <FileActionDialogs runner={runner} item={item} returnFocus={opener} />
    </>
  );
}

// ---------------------------------------------------------------- right-click

export interface FileActionContextMenuProps {
  item: FileItem;
  ctx: FileHostContext;
  /** What the right-click (or a long press) opens the menu on: a card, a tile, a row. */
  children: ReactNode;
  handlers?: FileActionHandlers;
  testIds?: FileActionTestIds;
  className?: string;
}

/** The ⋯ menu's twin at the pointer: the same items, always the dropdown look. */
export function FileActionContextMenu({
  item,
  ctx,
  children,
  handlers,
  testIds,
  className,
}: FileActionContextMenuProps) {
  const [checking, setChecking] = useState(false);
  const runner = useFileActionRunner(item, ctx, checking);
  const opener = useRef<HTMLElement | null>(null);
  const remember = (e: MouseEvent<HTMLElement>) => {
    const target = e.target instanceof HTMLElement ? e.target : null;
    opener.current = target?.closest<HTMLElement>("button, a[href], [tabindex]") ?? null;
  };
  return (
    <>
      <ContextMenu onOpenChange={setChecking}>
        <ContextMenuTrigger className={className} onContextMenu={remember}>
          {children}
        </ContextMenuTrigger>
        <ContextMenuContent className="w-64">
          <MenuBody item={item}>
            <FileActionItems
              actions={fileActions(item, ctx, runner.sharing)}
              runner={runner}
              handlers={handlers}
              testIds={testIds}
              opener={opener}
            />
          </MenuBody>
        </ContextMenuContent>
      </ContextMenu>
      <FileActionDialogs runner={runner} item={item} returnFocus={opener} />
    </>
  );
}
