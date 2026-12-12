"use client";

import { hotkeysCoreFeature, selectionFeature, syncDataLoaderFeature } from "@headless-tree/core";
import { useTree } from "@headless-tree/react";
import type { SkillFileTreeView } from "@ocw/contracts";
import { File, FileCode, FileImage, FileText, Folder, FolderOpen, type LucideIcon } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  expandOrDownHotkey,
  TreeRowView,
  TruncatedName,
  treeTabStop,
  useTreeKeyboard,
} from "@/components/common/tree-row";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

/**
 * A skill's files as a tree (07.27 D-02, D-13, F1; UI-SPEC § 2.4): SKILL.md first, then the folders and then the
 * other files, each by name, every folder open (a skill is small: ≤ 200 files). Scripts show the code glyph so a
 * reviewer finds them; a working copy's rows carry their change ("Changed", "New", "Deleted", "Conflict") in the badge
 * and in the accessible name. The 07.2 rows and keys over `@headless-tree/react`; before it mounts (first paint, a
 * static render) the rows come from the same data, as in `FolderPicker`.
 */

type Entry = SkillFileTreeView["files"][number];
type Change = Entry["change"];

export const SKILL_FILE_TREE_COPY = {
  label: (title: string) => `Files of ${title}`,
  change: { changed: "Changed", new: "New", deleted: "Deleted", conflict: "Conflict" },
} as const;

export interface SkillTreeNode {
  /** `dir:<path>/` or `file:<path>`. */
  id: string;
  name: string;
  path: string;
  folder: boolean;
  children: SkillTreeNode[];
  entry?: Entry;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const ROOT = "__skill_files__";
const SCRIPT_EXT = /\.(?:py|sh|bash|zsh|js|mjs|cjs|ts|rb|pl|ps1|lua|php)$/i;
const IMAGE_EXT = /\.(?:png|jpe?g|gif|webp|svg|avif|ico)$/i;

/** The glyph of a file: scripts (anything under `scripts/` or with a script extension), images, other binaries, text. */
export function skillFileIcon(path: string, kind: Entry["kind"]): LucideIcon {
  if (path.startsWith("scripts/") || SCRIPT_EXT.test(path)) return FileCode;
  if (IMAGE_EXT.test(path)) return FileImage;
  return kind === "binary" ? File : FileText;
}

const order = (a: SkillTreeNode, b: SkillTreeNode) => {
  const rank = (n: SkillTreeNode) => (n.path === "SKILL.md" ? 0 : n.folder ? 1 : 2);
  return rank(a) - rank(b) || collator.compare(a.name, b.name);
};

/** The hierarchy of the files under a hidden root: folders made from the paths, siblings in review order. */
export function buildSkillTree(entries: readonly Entry[]): SkillTreeNode {
  const root: SkillTreeNode = { id: ROOT, name: "", path: "", folder: true, children: [] };
  const dirs = new Map<string, SkillTreeNode>([["", root]]);
  const dir = (path: string): SkillTreeNode => {
    const found = dirs.get(path);
    if (found) return found;
    const cut = path.lastIndexOf("/");
    const parent = dir(cut < 0 ? "" : path.slice(0, cut));
    const node: SkillTreeNode = {
      id: `dir:${path}/`,
      name: path.slice(cut + 1),
      path,
      folder: true,
      children: [],
    };
    parent.children.push(node);
    dirs.set(path, node);
    return node;
  };
  for (const entry of entries) {
    const cut = entry.path.lastIndexOf("/");
    const parent = dir(cut < 0 ? "" : entry.path.slice(0, cut));
    parent.children.push({
      id: `file:${entry.path}`,
      name: entry.path.slice(cut + 1),
      path: entry.path,
      folder: false,
      children: [],
      entry,
    });
  }
  const sort = (n: SkillTreeNode) => {
    n.children.sort(order);
    n.children.forEach(sort);
  };
  sort(root);
  return root;
}

function ChangeBadge({ change }: { change: Change }) {
  if (change === "none") return null;
  const word = SKILL_FILE_TREE_COPY.change[change];
  const variant = change === "new" ? "brand" : change === "conflict" ? "warning" : "outline";
  return (
    <Badge aria-hidden variant={variant} className="ml-auto shrink-0">
      {word}
    </Badge>
  );
}

export interface SkillFileTreeProps {
  /** The skill's title (the tree's accessible name). */
  title: string;
  entries: readonly Entry[];
  selectedPath: string | null;
  onOpen: (path: string) => void;
  className?: string;
}

export function SkillFileTree({ title, entries, selectedPath, onOpen, className }: SkillFileTreeProps) {
  const root = useMemo(() => buildSkillTree(entries), [entries]);
  const index = useMemo(() => {
    const m = new Map<string, SkillTreeNode>();
    const walk = (n: SkillTreeNode) => {
      m.set(n.id, n);
      n.children.forEach(walk);
    };
    walk(root);
    return m;
  }, [root]);
  const folderIds = useMemo(
    () => [...index.values()].filter((n) => n.folder && n.id !== ROOT).map((n) => n.id),
    [index],
  );

  // Every folder starts open; a folder that appears later (a new file in a new folder) opens too.
  const [closed, setClosed] = useState<string[]>([]);
  const expanded = useMemo(() => folderIds.filter((id) => !closed.includes(id)), [folderIds, closed]);

  const onOpenRef = useRef(onOpen);
  onOpenRef.current = onOpen;
  const selectedId = selectedPath ? `file:${selectedPath}` : null;
  const selectedItems = useMemo(() => (selectedId ? [selectedId] : []), [selectedId]);

  const tree = useTree<SkillTreeNode>({
    rootItemId: ROOT,
    getItemName: (item) => item.getItemData()?.name ?? "",
    isItemFolder: (item) => !!item.getItemData()?.folder,
    dataLoader: {
      getItem: (id) => index.get(id) ?? root,
      getChildren: (id) => (index.get(id)?.children ?? []).map((c) => c.id),
    },
    initialState: selectedId ? { focusedItem: selectedId } : {},
    state: { expandedItems: expanded, selectedItems },
    setExpandedItems: (ids) => {
      const next = typeof ids === "function" ? ids(expanded) : ids;
      setClosed(folderIds.filter((id) => !next.includes(id)));
    },
    setSelectedItems: () => {},
    hotkeys: { expandOrDown: expandOrDownHotkey },
    features: [syncDataLoaderFeature, selectionFeature, hotkeysCoreFeature],
  });

  // biome-ignore lint/correctness/useExhaustiveDependencies: rebuild when the files change
  useEffect(() => {
    tree.rebuildTree();
  }, [tree, root]);

  const onKeyDown = useTreeKeyboard<SkillTreeNode>({
    tree,
    onOpen: (item) => {
      const node = item.getItemData();
      if (!node.folder) onOpenRef.current(node.path);
    },
    expandMany: (ids) => setClosed((prev) => prev.filter((id) => !ids.includes(id))),
  });

  const label = SKILL_FILE_TREE_COPY.label(title);
  const items = tree.getItems();
  const firstId = root.children[0]?.id ?? null;
  const tabStop = items.length > 0 ? treeTabStop(tree, selectedId) : (selectedId ?? firstId);
  const rows =
    items.length > 0
      ? items.map((item) => ({
          node: item.getItemData(),
          level: item.getItemMeta().level,
          open: item.isExpanded(),
          item,
        }))
      : visibleRows(root, expanded).map((r) => ({ ...r, item: null }));

  return (
    <div
      {...tree.getContainerProps(label)}
      role="tree"
      aria-label={label}
      data-testid="skill-file-tree"
      onKeyDown={onKeyDown}
      className={cn("grid content-start gap-px p-1 outline-none", className)}
    >
      {rows.map(({ node, level, open, item }) => {
        const change = node.entry?.change ?? "none";
        const isSelected = !node.folder && node.path === selectedPath;
        const toggle = () => {
          setClosed((prev) => (open ? [...prev, node.id] : prev.filter((id) => id !== node.id)));
        };
        const itemProps = item
          ? {
              ...item.getProps(),
              onClick: () => {
                item.setFocused();
                if (node.folder) toggle();
                else onOpenRef.current(node.path);
              },
            }
          : undefined;
        const Icon = node.folder
          ? open
            ? FolderOpen
            : Folder
          : skillFileIcon(node.path, node.entry?.kind ?? "text");
        return (
          <TreeRowView
            key={node.id}
            itemProps={itemProps}
            onFocus={(e) => {
              if (item && e.target === e.currentTarget && !item.isFocused()) item.setFocused();
            }}
            dataAttributes={
              node.folder
                ? { "data-testid": "skill-file-folder", "data-folder": node.path }
                : { "data-testid": "skill-file-row", "data-path": node.path, "data-change": change }
            }
            label={
              change === "none"
                ? node.name
                : `${node.name}, ${SKILL_FILE_TREE_COPY.change[change].toLowerCase()}`
            }
            level={level}
            folder={node.folder}
            expanded={open}
            selected={isSelected}
            current={isSelected}
            tabStop={node.id === tabStop}
            stacked={false}
            className="max-lg:h-11"
            icon={Icon}
            trailing={<ChangeBadge change={change} />}
          >
            <TruncatedName className={cn(change === "deleted" && "text-muted-foreground line-through")}>
              {node.name}
            </TruncatedName>
          </TreeRowView>
        );
      })}
    </div>
  );
}

/** The rows headless-tree would draw: every open folder's children, depth first. */
function visibleRows(root: SkillTreeNode, expanded: readonly string[]) {
  const out: Array<{ node: SkillTreeNode; level: number; open: boolean }> = [];
  const walk = (n: SkillTreeNode, level: number) => {
    const open = n.folder && expanded.includes(n.id);
    out.push({ node: n, level, open });
    if (open) for (const c of n.children) walk(c, level + 1);
  };
  for (const c of root.children) walk(c, 0);
  return out;
}
