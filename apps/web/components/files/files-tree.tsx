"use client";

import {
  hotkeysCoreFeature,
  type ItemInstance,
  selectionFeature,
  syncDataLoaderFeature,
  type TreeConfig,
  type TreeInstance,
} from "@headless-tree/core";
import { useTree } from "@headless-tree/react";
import type { MemoryScope } from "@ocw/contracts";
import {
  CalendarClock,
  Container,
  File,
  FileCode,
  FileImage,
  FileText,
  Folder,
  FolderDown,
  FolderOpen,
  Import,
  type LucideIcon,
  MessagesSquare,
  NotebookText,
  Paperclip,
  Plug,
  Puzzle,
  RotateCcw,
} from "lucide-react";
import {
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  expandOrDownHotkey,
  TREE_INDENT,
  type TreeOpenVia,
  TreeRowView,
  TruncatedName,
  treeTabStop,
  useTreeKeyboard,
} from "@/components/common/tree-row";
import { scopeIcon, scopeTag } from "@/components/memory/memory-tree";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import type { FileAction } from "@/lib/file-actions";
import type { FilesIcon, FilesNode, FilesTreeModel } from "@/lib/files-tree";
import { cn } from "@/lib/utils";

/**
 * The Files tree (Phase 07.25, D-02, D-23, UI-SPEC § 2.2, Interaction › Tree): Memory, Sandbox and Uploads as one
 * WAI-ARIA tree over `@headless-tree` with the shared 07.2 rows and keys (`TreeRowView`, `useTreeKeyboard`,
 * `expandOrDownHotkey`, `treeTabStop`). It draws only what `buildFilesTree` describes: a root the viewer may not see is
 * not in the model, so it leaves no row here. Names are text nodes only (T-0725-23-T).
 *
 * Keys: ↑/↓, → expands then enters, ← collapses then goes to the parent, Home/End, type-ahead, `*`, Enter/Space opens a
 * file (or Show 50 more, or a Try again row) and toggles a folder, Shift+F10 / the context-menu key opens a file row's
 * menu, F2 and Delete run Rename… and Delete… when allowed and otherwise announce the reason.
 */

const ROOT = "files:root";
const ROOT_NODE: FilesNode = {
  id: ROOT,
  kind: "root",
  root: "uploads",
  label: "",
  name: "",
  accessibleName: "",
  ref: "",
  parent: null,
  icon: "file",
};

const FOLDERISH: ReadonlySet<FilesNode["kind"]> = new Set(["root", "group", "scope", "folder"]);
const isFolderish = (node: FilesNode) => FOLDERISH.has(node.kind);
/** Rows Enter or a click opens: a file, Show 50 more, a status row with Try again. */
const isOpenable = (node: FilesNode) => node.kind === "file" || node.kind === "more" || !!node.retry;
const isHeading = (node: FilesNode) => node.kind === "root" || node.kind === "group";

const ICONS: Record<Exclude<FilesIcon, "scope">, LucideIcon> = {
  notebook: NotebookText,
  automation: CalendarClock,
  connector: Plug,
  "skill-card": Puzzle,
  container: Container,
  paperclip: Paperclip,
  messages: MessagesSquare,
  "folder-down": FolderDown,
  folder: Folder,
  "folder-open": FolderOpen,
  "file-text": FileText,
  "file-code": FileCode,
  "file-image": FileImage,
  file: File,
  more: File,
  status: File,
};

/** An icon key's lucide icon (a scope row uses the memory tree's icon for its scope). */
export function filesIcon(icon: FilesIcon, scope?: MemoryScope): LucideIcon {
  if (icon === "scope") return scope ? scopeIcon(scope) : Folder;
  return ICONS[icon];
}

/** A node's lucide icon. */
export const filesNodeIcon = (node: FilesNode): LucideIcon => filesIcon(node.icon, node.scope);

export type FilesRowAction = "rename" | "delete";
/** What a row key may do: `null` hides the act (the key does nothing), else enabled or disabled with its reason. */
export type FilesRowActionState = Pick<FileAction, "enabled" | "reason"> | null;

export interface FilesTreeConfigOptions {
  expanded: readonly string[];
  onExpandedChange: (ids: string[]) => void;
  /** The open file's node id (`aria-selected`, `aria-current="page"`). */
  selectedId: string | null;
  onOpen: (node: FilesNode, via: TreeOpenVia) => void;
  /** A sandbox folder (or the Sandbox root) was opened: the page loads its listing. */
  onExpandFolder?: (node: FilesNode) => void;
  /** A root heading or In chats / Saved clicked or opened with Enter (it also toggles): the page's `RootPanel`. */
  onHeadingOpen?: (node: FilesNode, via: TreeOpenVia) => void;
}

/**
 * The headless-tree config the component and the tests share: a sync loader over the model, the open file as the only
 * selection, controlled expansion (newly opened sandbox folders reported to `onExpandFolder`) and the 07.2 → key.
 */
export function filesTreeConfig(model: FilesTreeModel, opts: FilesTreeConfigOptions): TreeConfig<FilesNode> {
  const get = (id: string) => model.nodes.get(id);
  // The expanded ids already reported in this render (several expands can run before the parent re-renders).
  let last: readonly string[] = opts.expanded;
  return {
    rootItemId: ROOT,
    getItemName: (item) => item.getItemData().label,
    isItemFolder: (item) => isFolderish(item.getItemData()),
    dataLoader: {
      getItem: (id) => get(id) ?? ROOT_NODE,
      getChildren: (id) => (id === ROOT ? [...model.rootIds] : [...(get(id)?.children ?? [])]),
    },
    // The caller's array itself: a new array every render would read as an outside change and rebuild each time.
    state: {
      expandedItems: opts.expanded as string[],
      selectedItems: opts.selectedId ? [opts.selectedId] : [],
    },
    setExpandedItems: (updater) => {
      const next = typeof updater === "function" ? updater([...last]) : updater;
      const before = new Set(last);
      last = next;
      for (const id of next) {
        if (before.has(id)) continue;
        const node = get(id);
        if (node?.root === "sandbox" && (node.kind === "folder" || node.kind === "root"))
          opts.onExpandFolder?.(node);
      }
      opts.onExpandedChange(next);
    },
    // Selection is the open file (from the URL), never a separate multi-select.
    setSelectedItems: () => {},
    onPrimaryAction: (item) => {
      const node = item.getItemData();
      if (isOpenable(node)) opts.onOpen(node, "pointer");
      else if (isHeading(node)) opts.onHeadingOpen?.(node, "pointer");
    },
    hotkeys: { expandOrDown: expandOrDownHotkey },
    features: [syncDataLoaderFeature, selectionFeature, hotkeysCoreFeature],
  };
}

export interface FilesTreeKeysOptions {
  tree: TreeInstance<FilesNode>;
  onOpen: (node: FilesNode, via: TreeOpenVia) => void;
  rowAction: (node: FilesNode, action: FilesRowAction) => FilesRowActionState;
  onRowAction: (node: FilesNode, action: FilesRowAction) => void;
  /** The page's status node: the reason a key's act is disabled ("Part of a message."). */
  onAnnounce: (text: string) => void;
  /** Shift+F10 / the context-menu key on a file row. */
  onMenu: (node: FilesNode) => void;
}

/** The tree's keys on top of headless-tree: the shared 07.2 keyboard with the Files acts mapped through `rowAction`. */
export function useFilesTreeKeys(opts: FilesTreeKeysOptions) {
  return useTreeKeyboard<FilesNode>({
    tree: opts.tree,
    onOpen: (item) => {
      const node = item.getItemData();
      if (isOpenable(node)) opts.onOpen(node, "keyboard");
    },
    expandMany: (ids) => {
      for (const id of ids) opts.tree.getItemInstance(id).expand();
    },
    onRowKey: (item, key) => {
      const node = item.getItemData();
      if (node.kind !== "file") return false;
      const action: FilesRowAction = key === "F2" ? "rename" : "delete";
      const state = opts.rowAction(node, action);
      if (!state) return false;
      if (state.enabled) opts.onRowAction(node, action);
      else if (state.reason) opts.onAnnounce(state.reason);
      return true;
    },
    onMenuKey: (item) => {
      const node = item.getItemData();
      if (node.kind === "file" || (node.kind === "folder" && node.root === "saved")) opts.onMenu(node);
    },
  });
}

export interface FilesTreeProps {
  model: FilesTreeModel;
  agentName: string;
  expanded: readonly string[];
  onExpandedChange: (ids: string[]) => void;
  selectedId: string | null;
  onOpen: (node: FilesNode, via: TreeOpenVia) => void;
  onExpandFolder?: (node: FilesNode) => void;
  onHeadingOpen?: (node: FilesNode, via: TreeOpenVia) => void;
  rowAction: (node: FilesNode, action: FilesRowAction) => FilesRowActionState;
  onRowAction: (node: FilesNode, action: FilesRowAction) => void;
  onAnnounce: (text: string) => void;
  /** A file row's ⋯ menu (plan 22's `FileActionMenu`, `aria-label="Actions for {name}"`). A Saved folder supports reviewed access. */
  renderMenu?: (node: FilesNode, menu: { open: boolean; onOpenChange: (open: boolean) => void }) => ReactNode;
  /** Below 1024: 44 px rows (56 px headings), the menu always shown. */
  stacked: boolean;
  /** Focuses a row once it is rendered (after Close, All files, rename, move, delete); a new `seq` asks again. */
  focusRequest?: { id: string; seq: number } | null;
  /** `/` in the tree: the page focuses the name search. */
  onSearchKey?: () => void;
  className?: string;
}

export function FilesTree({
  model,
  agentName,
  expanded,
  onExpandedChange,
  selectedId,
  onOpen,
  onExpandFolder,
  onHeadingOpen,
  rowAction,
  onRowAction,
  onAnnounce,
  renderMenu,
  stacked,
  focusRequest,
  onSearchKey,
  className,
}: FilesTreeProps) {
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const callbacks = useRef({ onOpen, onExpandFolder, onExpandedChange, onHeadingOpen });
  callbacks.current = { onOpen, onExpandFolder, onExpandedChange, onHeadingOpen };

  const tree = useTree<FilesNode>({
    ...filesTreeConfig(model, {
      expanded,
      selectedId,
      onExpandedChange: (ids) => callbacks.current.onExpandedChange(ids),
      onOpen: (node, via) => callbacks.current.onOpen(node, via),
      onExpandFolder: (node) => callbacks.current.onExpandFolder?.(node),
      onHeadingOpen: (node, via) => callbacks.current.onHeadingOpen?.(node, via),
    }),
    initialState: { focusedItem: selectedId },
  });

  // The model is synchronous: the flat row list is rebuilt lazily on the next `getItems()` of this render, so new data
  // (a folder listing, a saved file) and the very first render (static markup included) draw their rows at once.
  // biome-ignore lint/correctness/useExhaustiveDependencies: rebuild when the data changes
  useMemo(() => tree.scheduleRebuildTree(), [tree, model]);

  const handled = useRef<number | null>(null);
  const items = tree.getItems();
  useEffect(() => {
    if (!focusRequest || handled.current === focusRequest.seq) return;
    if (!items.some((i) => i.getId() === focusRequest.id)) return;
    handled.current = focusRequest.seq;
    tree.getItemInstance(focusRequest.id).setFocused();
    tree.updateDomFocus();
  }, [focusRequest, items, tree]);

  // The open file (deep link, search result) scrolls into view without animation.
  useEffect(() => {
    if (!selectedId || !model.nodes.has(selectedId)) return;
    tree.getItemInstance(selectedId).getElement()?.scrollIntoView({ block: "nearest", behavior: "auto" });
  }, [selectedId, model, tree]);

  const keys = useFilesTreeKeys({
    tree,
    onOpen: (node, via) => callbacks.current.onOpen(node, via),
    rowAction,
    onRowAction,
    onAnnounce,
    onMenu: (node) => {
      if (renderMenu) setMenuFor(node.id);
    },
  });
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "/" && onSearchKey && !e.altKey && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      onSearchKey();
      return;
    }
    if (e.key === "Enter" && (e.target as HTMLElement).getAttribute("role") === "treeitem") {
      const node = tree.getFocusedItem()?.getItemData();
      if (node && isHeading(node)) callbacks.current.onHeadingOpen?.(node, "keyboard");
    }
    keys(e);
  };

  const tabStop = treeTabStop(tree, selectedId);

  // grid-cols-1 is one minmax(0, 1fr) column: a long name deep in the tree truncates inside the pane instead of
  // widening every row past it (badges and ⋯ cut at the pane's edge).
  return (
    <div
      {...tree.getContainerProps(`Docs for ${agentName}`)}
      role="tree"
      data-testid="files-tree"
      onKeyDown={onKeyDown}
      // One shrinkable column: a row wider than the pane truncates its name instead of widening the tree.
      className={cn("grid grid-cols-1 gap-px outline-none", className)}
    >
      {items.map((item) => {
        const node = item.getItemData();
        const id = item.getId();
        const menuOpen = menuFor === id;
        return node.kind === "status" || node.kind === "more" ? (
          <NoteRow key={id} item={item} node={node} tabStop={id === tabStop} stacked={stacked} />
        ) : (
          <FilesRow
            key={id}
            item={item}
            node={node}
            selected={id === selectedId}
            tabStop={id === tabStop}
            stacked={stacked}
            menu={
              (node.kind === "file" || (node.kind === "folder" && node.root === "saved")) && renderMenu
                ? renderMenu(node, { open: menuOpen, onOpenChange: (open) => setMenuFor(open ? id : null) })
                : null
            }
            menuOpen={menuOpen}
            onContextMenu={
              (node.kind === "file" || (node.kind === "folder" && node.root === "saved")) && renderMenu
                ? (e) => {
                    e.preventDefault();
                    item.setFocused();
                    setMenuFor(id);
                  }
                : undefined
            }
          />
        );
      })}
    </div>
  );
}

const rowAttrs = (node: FilesNode, selected = false) => ({
  "data-testid": "files-tree-row",
  "data-root": node.root,
  "data-kind": node.kind,
  "data-ref": node.ref,
  "data-selected": selected || undefined,
});

function FilesRow({
  item,
  node,
  selected,
  tabStop,
  stacked,
  menu,
  menuOpen,
  onContextMenu,
}: {
  item: ItemInstance<FilesNode>;
  node: FilesNode;
  selected: boolean;
  tabStop: boolean;
  stacked: boolean;
  menu: ReactNode;
  menuOpen: boolean;
  onContextMenu?: (e: MouseEvent<HTMLDivElement>) => void;
}) {
  const level = item.getItemMeta().level;
  const expanded = item.isExpanded();
  const heading = node.kind === "root";
  const icon =
    node.icon === "folder" || node.icon === "folder-open"
      ? expanded
        ? FolderOpen
        : Folder
      : filesNodeIcon(node);
  const trailing = node.scope ? (
    <Badge aria-hidden variant="outline" className="ml-auto font-normal">
      {scopeTag(node.scope)}
    </Badge>
  ) : node.badge ? (
    // The badge gives way before the name (imported files sit five levels down): it shrinks first, down to its icon.
    <Badge
      aria-hidden
      data-testid={node.badge.testId}
      variant={node.badge.tone === "warning" ? "warning" : "outline"}
      className="ml-auto min-w-6 shrink-[100] overflow-hidden font-normal [&>svg]:shrink-0"
    >
      {node.badge.testId === "file-imported" ? <Import aria-hidden /> : null}
      <span className="truncate">{node.badge.text}</span>
    </Badge>
  ) : node.trailing ? (
    <span
      aria-hidden
      className={cn(
        "ml-auto shrink-0 text-muted-foreground text-xs tabular-nums",
        node.root !== "attachment" && "font-mono",
      )}
    >
      {node.trailing}
    </span>
  ) : null;

  return (
    <TreeRowView
      itemProps={{ ...item.getProps(), onContextMenu }}
      // Tab (or a click) landing on a row makes it the tree's focused item, so the arrows start from it.
      onFocus={(e) => {
        if (e.target === e.currentTarget && !item.isFocused()) item.setFocused();
      }}
      label={node.accessibleName}
      current={selected}
      dataAttributes={rowAttrs(node, selected)}
      className="max-lg:min-h-11"
      level={level}
      folder={isFolderish(node)}
      expanded={expanded}
      heading={heading}
      selected={selected}
      tabStop={tabStop}
      stacked={stacked}
      icon={icon}
      iconTile={heading && stacked}
      trailing={trailing}
      menu={menu}
      menuShown={!!menu}
      menuOpen={menuOpen}
      menuPushRight={!trailing}
    >
      <TruncatedName className={cn("flex-[1_1_auto]", node.hidden && "text-muted-foreground")}>
        {node.root === "memory" && node.name !== node.label ? (
          <span title={node.name}>{node.label}</span>
        ) : (
          node.label
        )}
        {node.cardRef && node.root !== "skill-card" ? (
          <span className="text-muted-foreground">.card</span>
        ) : null}
      </TruncatedName>
    </TreeRowView>
  );
}

/** A status sentence or Show 50 more: a leaf treeitem with the row's indent, opened with Enter or a click. */
function NoteRow({
  item,
  node,
  tabStop,
  stacked,
}: {
  item: ItemInstance<FilesNode>;
  node: FilesNode;
  tabStop: boolean;
  stacked: boolean;
}) {
  const level = item.getItemMeta().level;
  const pad = (stacked ? 4 : 8) + level * TREE_INDENT + (stacked ? 32 : 28);
  const label = node.retry ? `${node.accessibleName} Try again` : node.accessibleName;
  const bars = node.tone === "loading" ? (node.parent?.startsWith("root:") ? 3 : 1) : 0;
  return (
    <div
      {...item.getProps()}
      role="treeitem"
      tabIndex={tabStop ? 0 : -1}
      aria-label={label}
      {...rowAttrs(node)}
      onFocus={(e) => {
        if (e.target === e.currentTarget && !item.isFocused()) item.setFocused();
      }}
      className={cn(
        "relative flex select-none items-center gap-2 rounded-md pr-2 text-xs outline-none",
        "focus-visible:ring-[3px] focus-visible:ring-ring/40 focus-visible:ring-inset",
        bars > 1 ? "py-2" : stacked ? "min-h-11" : "min-h-8",
        "max-lg:min-h-11",
        node.kind === "more"
          ? "cursor-pointer font-medium text-primary-text lg:hover:bg-sidebar-accent/60"
          : "text-muted-foreground",
        node.tone === "error" && "cursor-pointer border border-dashed",
      )}
      style={{ paddingLeft: pad }}
    >
      {bars > 0 ? (
        <span aria-hidden className="grid w-full gap-2">
          {Array.from({ length: bars }, (_, i) => (
            <Skeleton
              // biome-ignore lint/suspicious/noArrayIndexKey: static placeholder bars
              key={i}
              className={cn("h-3 motion-reduce:animate-none", i === 1 ? "w-24" : "w-32")}
            />
          ))}
        </span>
      ) : (
        <>
          {node.tone === "progress" ? <Spinner className="size-3 motion-reduce:animate-none" /> : null}
          <span className="min-w-0 py-1.5">{node.label}</span>
          {node.retry ? (
            <span
              aria-hidden
              className={cn(
                "ml-auto inline-flex shrink-0 items-center gap-1 rounded-md px-2 font-medium text-foreground hover:bg-muted",
                stacked ? "h-11" : "h-6",
              )}
            >
              <RotateCcw className="size-3" />
              Try again
            </span>
          ) : null}
        </>
      )}
    </div>
  );
}
