"use client";

import { hotkeysCoreFeature, selectionFeature, syncDataLoaderFeature } from "@headless-tree/core";
import { useTree } from "@headless-tree/react";
import { Folder, FolderOpen, type LucideIcon } from "lucide-react";
import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import {
  expandOrDownHotkey,
  TreeRowView,
  TruncatedName,
  treeTabStop,
  useTreeKeyboard,
} from "@/components/common/tree-row";
import { cn } from "@/lib/utils";

/**
 * The folder picker of Move and Save to memory (07.25-12, D-38, UI-SPEC § 11.6): one root only (never across roots,
 * F2), its top row the root itself ("Saved", "Personal", "Sandbox (/workspace)"), the 07.2 rows and keys over
 * `@headless-tree/react` (arrows, Home/End, typeahead among folder names, `*`). A click or Enter/Space picks a folder
 * (and opens it); the current folder says "(current)". Folders are repo-relative paths ending in `/`, the root is "".
 * A lazy root (the sandbox) passes `onExpand` and a longer `folders` list once a folder's children arrive.
 */

export interface FolderNode {
  /** "" for the root, else the folder path with its trailing `/`. */
  path: string;
  name: string;
  children: FolderNode[];
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** The folder hierarchy under one root row; a deep folder brings its parents, siblings sort by name. */
export function folderTree(rootLabel: string, folders: readonly string[]): FolderNode {
  const root: FolderNode = { path: "", name: rootLabel, children: [] };
  const byPath = new Map<string, FolderNode>([["", root]]);
  const ensure = (path: string): FolderNode => {
    const found = byPath.get(path);
    if (found) return found;
    const trimmed = path.slice(0, -1);
    const cut = trimmed.lastIndexOf("/");
    const parent = ensure(cut < 0 ? "" : trimmed.slice(0, cut + 1));
    const node: FolderNode = { path, name: trimmed.slice(cut + 1), children: [] };
    parent.children.push(node);
    byPath.set(path, node);
    return node;
  };
  for (const f of folders) {
    const path = f.endsWith("/") ? f : `${f}/`;
    if (
      path === "/" ||
      path
        .split("/")
        .slice(0, -1)
        .some((s) => s.length === 0)
    )
      continue;
    ensure(path);
  }
  const sort = (n: FolderNode) => {
    n.children.sort((a, b) => collator.compare(a.name, b.name));
    n.children.forEach(sort);
  };
  sort(root);
  return root;
}

/** "" and every parent folder of `path` ("a/b/" → "", "a/"). */
export function folderAncestors(path: string): string[] {
  const out = [""];
  const parts = path.split("/").filter(Boolean);
  for (let i = 1; i < parts.length; i++) out.push(`${parts.slice(0, i).join("/")}/`);
  return out;
}

const HIDDEN_ROOT = "__folders__";
const idOf = (path: string) => `f:${path}`;
const pathOf = (id: string) => id.slice(2);

export interface FolderPickerProps {
  rootLabel: string;
  folders: readonly string[];
  /** The picked folder ("" = the root). */
  selected: string;
  /** The file's folder now, marked "(current)"; absent when there is none (Save to memory). */
  current?: string;
  onSelect: (folder: string) => void;
  /** A lazy root: called when a folder opens so the runner can load its children. */
  onExpand?: (folder: string) => void;
  /** The root row's icon. */
  rootIcon?: LucideIcon;
  className?: string;
}

export function FolderPicker({
  rootLabel,
  folders,
  selected,
  current,
  onSelect,
  onExpand,
  rootIcon = Folder,
  className,
}: FolderPickerProps) {
  const root = useMemo(() => folderTree(rootLabel, folders), [rootLabel, folders]);
  const index = useMemo(() => {
    const m = new Map<string, FolderNode>();
    const walk = (n: FolderNode) => {
      m.set(idOf(n.path), n);
      n.children.forEach(walk);
    };
    walk(root);
    return m;
  }, [root]);

  // The root and the way to the selected and current folders start open.
  const [expanded, setExpanded] = useState<string[]>(() =>
    [...new Set([...folderAncestors(selected), ...folderAncestors(current ?? "")])].map(idOf),
  );
  // A folder made in the picker (or picked by a parent) is revealed.
  useEffect(() => {
    const want = folderAncestors(selected).map(idOf);
    setExpanded((prev) => (want.every((id) => prev.includes(id)) ? prev : [...new Set([...prev, ...want])]));
  }, [selected]);

  const callbacks = useRef({ onSelect, onExpand });
  callbacks.current = { onSelect, onExpand };
  const selectedId = idOf(selected);
  const selectedItems = useMemo(() => [selectedId], [selectedId]);
  const lazy = !!onExpand;

  const tree = useTree<FolderNode>({
    rootItemId: HIDDEN_ROOT,
    getItemName: (item) => item.getItemData()?.name ?? "",
    // A known-empty folder draws no chevron, unless the root loads lazily (its children may be unknown yet).
    isItemFolder: (item) => {
      const node = item.getItemData();
      return !!node && (node.children.length > 0 || lazy);
    },
    dataLoader: {
      getItem: (id) => (id === HIDDEN_ROOT ? root : (index.get(id) ?? root)),
      getChildren: (id) =>
        id === HIDDEN_ROOT ? [idOf("")] : (index.get(id)?.children ?? []).map((c) => idOf(c.path)),
    },
    initialState: { focusedItem: selectedId },
    state: { expandedItems: expanded, selectedItems },
    setExpandedItems: (ids) => {
      const next = typeof ids === "function" ? ids(expanded) : ids;
      for (const id of next) if (!expanded.includes(id)) callbacks.current.onExpand?.(pathOf(id));
      setExpanded(next);
    },
    setSelectedItems: () => {},
    hotkeys: { expandOrDown: expandOrDownHotkey },
    features: [syncDataLoaderFeature, selectionFeature, hotkeysCoreFeature],
  });

  // New folders (a lazy load, a folder made in the picker) rebuild the rows.
  // biome-ignore lint/correctness/useExhaustiveDependencies: rebuild when the data changes
  useEffect(() => {
    tree.rebuildTree();
  }, [tree, root]);

  const keyboard = useTreeKeyboard<FolderNode>({
    tree,
    onOpen: (item) => callbacks.current.onSelect(item.getItemData().path),
    expandMany: (ids) => setExpanded((prev) => [...new Set([...prev, ...ids])]),
  });
  // Enter and Space pick the focused folder (every row is a folder here); the rest is the 07.2 contract.
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    if ((e.key === "Enter" || e.key === " ") && target.getAttribute("role") === "treeitem") {
      e.preventDefault();
      const item = tree.getFocusedItem();
      if (item) callbacks.current.onSelect(item.getItemData().path);
      return;
    }
    keyboard(e);
  };

  const pick = (node: FolderNode) => {
    callbacks.current.onSelect(node.path);
    const id = idOf(node.path);
    if (!expanded.includes(id) && (node.children.length > 0 || lazy)) tree.getItemInstance(id).expand();
  };

  const label = `Folders in ${rootLabel}`;
  const items = tree.getItems();
  const tabStop = items.length > 0 ? treeTabStop(tree, selectedId) : selectedId;
  // Before headless-tree mounts (the first paint, a static render) the rows come from the same data.
  const rows =
    items.length > 0
      ? items.map((item) => ({
          node: item.getItemData(),
          level: item.getItemMeta().level,
          expanded: item.isExpanded(),
          folder: item.isFolder(),
          item,
        }))
      : visibleRows(root, expanded, lazy).map((r) => ({ ...r, item: null }));

  return (
    <div
      {...tree.getContainerProps(label)}
      role="tree"
      aria-label={label}
      data-testid="folder-picker"
      onKeyDown={onKeyDown}
      className={cn(
        "scrollbar-thin grid max-h-72 gap-px overflow-y-auto rounded-lg border p-1 outline-none",
        className,
      )}
    >
      {rows.map(({ node, level, expanded: open, folder, item }) => {
        const id = idOf(node.path);
        const isCurrent = current !== undefined && node.path === current;
        const isSelected = node.path === selected;
        const itemProps = item
          ? {
              ...item.getProps(),
              // A click picks the folder and opens it; it never closes one (← does).
              onClick: () => {
                item.setFocused();
                pick(node);
              },
            }
          : undefined;
        return (
          <TreeRowView
            key={id}
            itemProps={itemProps}
            onFocus={(e) => {
              if (item && e.target === e.currentTarget && !item.isFocused()) item.setFocused();
            }}
            dataAttributes={{
              "data-testid": "folder-picker-row",
              "data-folder": node.path,
              "data-selected": isSelected || undefined,
            }}
            label={isCurrent ? `${node.name}, current folder` : node.name}
            level={level}
            folder={folder}
            expanded={open}
            selected={isSelected}
            tabStop={id === tabStop}
            stacked={false}
            className="max-lg:h-11"
            icon={node.path === "" ? rootIcon : open ? FolderOpen : Folder}
          >
            <TruncatedName>{node.name}</TruncatedName>
            {isCurrent ? (
              <span aria-hidden className="shrink-0 text-muted-foreground text-xs">
                (current)
              </span>
            ) : null}
          </TreeRowView>
        );
      })}
    </div>
  );
}

/** The rows headless-tree would draw: the root, then every open folder's children, depth first. */
function visibleRows(root: FolderNode, expanded: readonly string[], lazy: boolean) {
  const out: Array<{ node: FolderNode; level: number; expanded: boolean; folder: boolean }> = [];
  const walk = (n: FolderNode, level: number) => {
    const open = expanded.includes(idOf(n.path));
    out.push({
      node: n,
      level,
      expanded: open,
      folder: n.children.length > 0 || lazy,
    });
    if (open) for (const c of n.children) walk(c, level + 1);
  };
  walk(root, 0);
  return out;
}
