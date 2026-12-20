import { createTree, type TreeInstance } from "@headless-tree/core";
import type { MemoryScope, SandboxFileEntry, SavedFile, UploadItem } from "@ocw/contracts";
import type { KeyboardEvent } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { expandOrDownHotkey, type TreeOpenVia } from "@/components/common/tree-row";
import { MemoryRowTrailing, MemoryTree, memoryRowLabel } from "@/components/memory/memory-tree";
import type { FileAction } from "@/lib/file-actions";
import {
  buildFilesTree,
  type FilesNode,
  type FilesTreeInput,
  type FilesTreeModel,
  filesLevel,
  type UploadsSearchAnswer,
} from "@/lib/files-tree";
import { buildMemoryTree } from "@/lib/memory-tree";
import { FilesLevelList } from "./files-level-list";
import { FilesSearch } from "./files-search";
import { FilesTree, filesTreeConfig, useFilesTreeKeys } from "./files-tree";

/**
 * The Files tree, phone levels and name search (07.25-23, D-23, UI-SPEC § 2.2, § 2.4, § 2.5, Interaction › Tree).
 * Keys run on a real headless-tree core built from the same `filesTreeConfig` the component uses; markup is rendered
 * statically in node (the web project's component tests). Live focus and pointer behaviour are the e2e's.
 */

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const NOVA = id(1);

const scope = (n: number, kind: MemoryScope["kind"], label: string): MemoryScope => ({
  id: id(n),
  kind,
  label,
  agentId: kind === "personal" || kind === "agent" ? NOVA : null,
  unitId: kind === "unit" ? id(800 + n) : null,
  unitKind: kind === "unit" ? "department" : null,
  viewerCan: ["read"],
});

const memFile = (scopeId: string, path: string, n: number) => ({
  id: id(n),
  scopeId,
  path,
  version: 1,
  bytes: 10,
  updatedAt: "2026-10-13T10:00:00.000Z",
  updatedBy: { kind: "system" as const, id: null, displayName: "Workspace", onBehalfOf: null },
});

const entry = (path: string, kind: "file" | "dir", size: number | null = null): SandboxFileEntry => ({
  path,
  name: path.split("/").at(-1) ?? path,
  kind,
  size,
  modifiedAt: "2026-12-01T10:00:00.000Z",
  hidden: false,
});

const savedFile = (n: number, folder: string, name: string): SavedFile => ({
  id: id(n),
  folder,
  name,
  size: 2048,
  contentType: "application/pdf",
  sha256: "a".repeat(64),
  version: 1,
  createdAt: "2026-12-01T10:00:00.000Z",
  updatedAt: "2026-12-01T10:00:00.000Z",
});

const upload = (n: number, filename: string, title: string | null): UploadItem => ({
  attachmentId: id(n),
  filename,
  contentType: "application/pdf",
  size: 1000,
  createdAt: "2026-12-03T09:00:00.000Z",
  conversationId: id(n + 100),
  conversationTitle: title,
  messageId: id(n + 200),
});

const PERSONAL = scope(10, "personal", "Personal");
const NOVA_SCOPE = scope(11, "agent", "Nova");
const SALES = scope(12, "unit", "Sales");

function makeInput(expanded: string[]): FilesTreeInput {
  return {
    agentId: NOVA,
    agentName: "Nova",
    memory: {
      status: "ready",
      scopes: [PERSONAL, NOVA_SCOPE, SALES],
      files: {
        [PERSONAL.id]: [memFile(PERSONAL.id, "MEMORY.md", 501)],
        [NOVA_SCOPE.id]: [memFile(NOVA_SCOPE.id, "MEMORY.md", 502)],
        [SALES.id]: [memFile(SALES.id, "MEMORY.md", 503)],
      },
    },
    sandbox: {
      state: "running",
      folders: {
        "": [entry("reports", "dir")],
        reports: [entry("reports/q3-plan.md", "file", 2048), entry("reports/sales.csv", "file", 12288)],
      },
    },
    uploads: { status: "ready", items: [upload(30, "plan-draft.pdf", "Supplier contract")], hasMore: false },
    saved: {
      status: "ready",
      files: [savedFile(40, "", "offer.pdf"), savedFile(41, "contracts/", "plan-terms.pdf")],
    },
    expanded,
    now: new Date("2026-12-11T15:00:00.000Z"),
  };
}

const model = (expanded: string[] = ["root:memory", "root:uploads"]) => buildFilesTree(makeInput(expanded));

/** A mounted core tree over `filesTreeConfig`, with DOM focus stubbed (node has no elements). */
function coreTree(
  m: FilesTreeModel,
  expanded: string[],
  over: Partial<Parameters<typeof filesTreeConfig>[1]> = {},
) {
  const calls = {
    opened: [] as Array<[string, TreeOpenVia]>,
    expanded: [] as string[][],
    loads: [] as string[],
  };
  const tree = createTree(
    filesTreeConfig(m, {
      expanded,
      onExpandedChange: (ids) => calls.expanded.push(ids),
      selectedId: null,
      onOpen: (node, via) => calls.opened.push([node.id, via]),
      onExpandFolder: (node) => calls.loads.push(node.id),
      ...over,
    }),
  );
  tree.setMounted(true);
  tree.rebuildTree();
  tree.updateDomFocus = () => {};
  return { tree, calls };
}

const focused = (tree: TreeInstance<FilesNode>) => tree.getState().focusedItem;

function keyEvent(key: string, extra: Partial<KeyboardEvent<HTMLDivElement>> = {}) {
  const preventDefault = vi.fn();
  const e = {
    key,
    shiftKey: false,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    target: { getAttribute: (name: string) => (name === "role" ? "treeitem" : null) },
    preventDefault,
    ...extra,
  } as unknown as KeyboardEvent<HTMLDivElement>;
  return { e, preventDefault };
}

type RowState = Pick<FileAction, "enabled" | "reason"> | null;

/** Captures `useFilesTreeKeys`' handler through a static render (the hook keeps its type-ahead buffer in a ref). */
function keysFor(
  tree: TreeInstance<FilesNode>,
  rowAction: (node: FilesNode, action: "rename" | "delete") => RowState = () => ({ enabled: true }),
) {
  const spy = {
    open: vi.fn<(node: FilesNode, via: TreeOpenVia) => void>(),
    rowAction: vi.fn<(node: FilesNode, action: "rename" | "delete") => void>(),
    announce: vi.fn<(text: string) => void>(),
    menu: vi.fn<(node: FilesNode) => void>(),
  };
  let handler: ((e: KeyboardEvent<HTMLDivElement>) => void) | null = null;
  function Harness() {
    handler = useFilesTreeKeys({
      tree,
      onOpen: spy.open,
      rowAction,
      onRowAction: spy.rowAction,
      onAnnounce: spy.announce,
      onMenu: spy.menu,
    });
    return null;
  }
  renderToStaticMarkup(<Harness />);
  const press = (key: string, extra: Partial<KeyboardEvent<HTMLDivElement>> = {}) => {
    const { e, preventDefault } = keyEvent(key, extra);
    handler?.(e);
    return preventDefault;
  };
  return { press, spy };
}

const savedTerms = `saved:${id(41)}`;

describe("FilesTree keys (core tree)", () => {
  it("Right expands then enters", () => {
    const { tree, calls } = coreTree(model(), ["root:memory", "root:uploads"]);
    tree.getItemInstance("group:saved").setFocused();
    expandOrDownHotkey.handler(null, tree);
    expect(tree.getState().expandedItems).toContain("group:saved");
    expect(calls.expanded.at(-1)).toContain("group:saved");
    expandOrDownHotkey.handler(null, tree);
    expect(focused(tree)).toBe("saved:contracts/");
  });

  it("Left collapses then goes to the parent", () => {
    const expanded = ["root:uploads", "group:saved", "saved:contracts/"];
    const { tree } = coreTree(model(expanded), expanded);
    const collapseOrUp = tree.getHotkeyPresets().collapseOrUp;
    tree.getItemInstance("saved:contracts/").setFocused();
    collapseOrUp?.handler?.({} as never, tree);
    expect(tree.getState().expandedItems).not.toContain("saved:contracts/");
    tree.getItemInstance("saved:contracts/").expand();
    tree.getItemInstance(savedTerms).setFocused();
    collapseOrUp?.handler?.({} as never, tree);
    expect(focused(tree)).toBe("saved:contracts/");
  });

  it("opening a sandbox folder asks the page to load it", () => {
    const { tree, calls } = coreTree(model(), ["root:memory", "root:uploads"]);
    tree.getItemInstance("root:sandbox").expand();
    tree.getItemInstance("sandbox:reports/").expand();
    expect(calls.loads).toEqual(["root:sandbox", "sandbox:reports/"]);
  });

  it("a click on a file, Show more or a retry row opens it; a folder only toggles", () => {
    const expanded = ["root:uploads", "group:attachment"];
    const { tree, calls } = coreTree(model(expanded), expanded);
    tree.getItemInstance(`attachment:${id(30)}`).primaryAction();
    tree.getItemInstance("group:saved").primaryAction();
    expect(calls.opened).toEqual([[`attachment:${id(30)}`, "pointer"]]);
  });

  it("a click on a root heading or In chats / Saved also asks for its panel", () => {
    const headings: string[] = [];
    const { tree } = coreTree(model(), ["root:memory", "root:uploads"], {
      onHeadingOpen: (node) => headings.push(node.id),
    });
    tree.getItemInstance("root:sandbox").primaryAction();
    tree.getItemInstance("group:saved").primaryAction();
    tree.getItemInstance(`memory:${PERSONAL.id}/`).primaryAction();
    expect(headings).toEqual(["root:sandbox", "group:saved"]);
  });
});

describe("useFilesTreeKeys", () => {
  it("type-ahead moves to the next row starting with the letter", () => {
    const { tree } = coreTree(model(), ["root:memory", "root:uploads"]);
    tree.getItemInstance("root:memory").setFocused();
    const { press } = keysFor(tree);
    press("s");
    expect(focused(tree)).toBe(`memory:${SALES.id}/`);
  });

  it("Shift+F10 and the context-menu key work on files and Saved folders only", () => {
    const expanded = ["root:memory", "root:uploads", "group:saved"];
    const { tree } = coreTree(model(expanded), expanded);
    const { press, spy } = keysFor(tree);
    tree.getItemInstance(`saved:${id(40)}`).setFocused();
    press("F10", { shiftKey: true });
    press("ContextMenu");
    expect(spy.menu).toHaveBeenCalledTimes(2);
    expect(spy.menu.mock.calls.map(([n]) => n.id)).toEqual([`saved:${id(40)}`, `saved:${id(40)}`]);
    tree.getItemInstance("saved:contracts/").setFocused();
    press("F10", { shiftKey: true });
    press("ContextMenu");
    expect(spy.menu.mock.calls.slice(2).map(([n]) => n.id)).toEqual(["saved:contracts/", "saved:contracts/"]);
    tree.getItemInstance(`memory:${PERSONAL.id}/`).setFocused();
    press("F10", { shiftKey: true });
    press("ContextMenu");
    expect(spy.menu).toHaveBeenCalledTimes(4);
    tree.getItemInstance("group:saved").setFocused();
    press("ContextMenu");
    expect(spy.menu).toHaveBeenCalledTimes(4);
  });

  it("Delete calls onDelete only when allowed", () => {
    const expanded = ["root:uploads", "group:attachment", "group:saved"];
    const { tree } = coreTree(model(expanded), expanded);
    const rowAction = (node: FilesNode, action: "rename" | "delete"): RowState =>
      node.root === "attachment"
        ? { enabled: false, reason: "Part of a message." }
        : { enabled: true, reason: action };
    const { press, spy } = keysFor(tree, rowAction);

    tree.getItemInstance(`saved:${id(40)}`).setFocused();
    expect(press("Delete")).toHaveBeenCalled();
    expect(spy.rowAction).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: `saved:${id(40)}` }),
      "delete",
    );
    press("F2");
    expect(spy.rowAction).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: `saved:${id(40)}` }),
      "rename",
    );

    spy.rowAction.mockClear();
    tree.getItemInstance(`attachment:${id(30)}`).setFocused();
    press("Delete");
    press("F2");
    expect(spy.rowAction).not.toHaveBeenCalled();
    expect(spy.announce.mock.calls).toEqual([["Part of a message."], ["Part of a message."]]);
  });

  it("a hidden action leaves the key alone", () => {
    const expanded = ["root:uploads", "group:saved"];
    const { tree } = coreTree(model(expanded), expanded);
    const { press, spy } = keysFor(tree, () => null);
    tree.getItemInstance(`saved:${id(40)}`).setFocused();
    expect(press("Delete")).not.toHaveBeenCalled();
    expect(spy.rowAction).not.toHaveBeenCalled();
    expect(spy.announce).not.toHaveBeenCalled();
  });

  it("Enter opens a file and toggles a folder", () => {
    const expanded = ["root:memory", "root:uploads", "group:saved"];
    const { tree } = coreTree(model(expanded), expanded);
    const { press, spy } = keysFor(tree);
    tree.getItemInstance(`saved:${id(40)}`).setFocused();
    press("Enter");
    expect(spy.open).toHaveBeenCalledWith(expect.objectContaining({ id: `saved:${id(40)}` }), "keyboard");
    tree.getItemInstance("saved:contracts/").setFocused();
    press("Enter");
    expect(tree.getState().expandedItems).toContain("saved:contracts/");
    press(" ");
    expect(tree.getState().expandedItems).not.toContain("saved:contracts/");
    expect(spy.open).toHaveBeenCalledTimes(1);
  });

  it("`*` expands the closed sibling folders", () => {
    const { tree } = coreTree(model(), ["root:memory", "root:uploads"]);
    tree.getItemInstance(`memory:${PERSONAL.id}/`).setFocused();
    const { press } = keysFor(tree);
    press("*");
    const open = tree.getState().expandedItems;
    for (const s of [PERSONAL, NOVA_SCOPE, SALES]) expect(open).toContain(`memory:${s.id}/`);
  });
});

const noop = () => {};

describe("FilesTree markup", () => {
  it("renders one tree named for the agent with the rows' data attributes", () => {
    const expanded = ["root:memory", "root:sandbox", "sandbox:reports/", "root:uploads", "group:saved"];
    const m = model(expanded);
    const html = renderToStaticMarkup(
      <FilesTree
        model={m}
        agentName="Nova"
        expanded={expanded}
        onExpandedChange={noop}
        selectedId="sandbox:reports/q3-plan.md"
        onOpen={noop}
        rowAction={() => null}
        onRowAction={noop}
        onAnnounce={noop}
        renderMenu={(node) => <button type="button" aria-label={`Actions for ${node.name}`} />}
        stacked={false}
      />,
    );
    expect(html).toContain('role="tree"');
    expect(html).toContain('aria-label="Files of Nova"');
    expect(html).toContain('data-testid="files-tree"');
    const rows = html.match(/<div[^>]*data-testid="files-tree-row"[^>]*>/gu) ?? [];
    expect(rows.length).toBeGreaterThan(1);
    for (const row of rows) expect(row).toContain("max-lg:min-h-11");
    expect(html).toContain('data-testid="files-tree-row" data-root="memory" data-kind="root" data-ref=""');
    expect(html).toContain(`data-root="memory" data-kind="scope" data-ref="${PERSONAL.id}/"`);
    expect(html).toContain('data-root="sandbox" data-kind="folder" data-ref="reports/"');
    expect(html).toContain('data-root="sandbox" data-kind="file" data-ref="reports/q3-plan.md"');
    expect(html).toContain('data-root="uploads" data-kind="root"');
    expect(html).toContain('data-root="saved" data-kind="group"');
    expect(html).toContain(`data-root="saved" data-kind="file" data-ref="${id(40)}"`);
    expect(html).toContain('aria-label="q3-plan.md, 2 KB"');
    expect(html).toMatch(/aria-current="page"[^>]*data-ref="reports\/q3-plan.md"/u);
    expect(html).toContain('aria-label="Actions for offer.pdf"');
    // Folder rows carry no file menu in this phase.
    expect(html).not.toContain('aria-label="Actions for reports"');
  });

  it("the asleep badge and a status row show as text", () => {
    const input = makeInput(["root:sandbox"]);
    const m = buildFilesTree({ ...input, sandbox: { state: "stopped", folders: {} } });
    const html = renderToStaticMarkup(
      <FilesTree
        model={m}
        agentName="Nova"
        expanded={["root:sandbox"]}
        onExpandedChange={noop}
        selectedId={null}
        onOpen={noop}
        rowAction={() => null}
        onRowAction={noop}
        onAnnounce={noop}
        stacked
      />,
    );
    expect(html).toContain('aria-label="Sandbox, asleep"');
    expect(html).toContain(">Asleep<");
    expect(html).toContain('data-kind="status"');
  });

  it("keeps its rows inside the pane: one shrinkable column, status sentences wrap", () => {
    // A row wider than the pane (a long status sentence, a name with its date) used to widen the grid's only track,
    // so the pane scrolled sideways when a row took focus.
    const input = makeInput(["root:sandbox"]);
    const m = buildFilesTree({ ...input, sandbox: { state: "running", folders: { "": [] } } });
    const html = renderToStaticMarkup(
      <FilesTree
        model={m}
        agentName="Nova"
        expanded={["root:sandbox"]}
        onExpandedChange={noop}
        selectedId={null}
        onOpen={noop}
        rowAction={() => null}
        onRowAction={noop}
        onAnnounce={noop}
        stacked={false}
      />,
    );
    const tree = html.match(/<div[^>]*data-testid="files-tree"[^>]*>/u)?.[0] ?? "";
    expect(tree).toMatch(/class="[^"]*\bgrid-cols-1\b/u);
    const status = html.slice(html.indexOf('data-kind="status"'));
    const sentence = status.match(/<span class="([^"]*)">[^<]+<\/span>/u)?.[1] ?? "";
    expect(sentence).toContain("min-w-0");
    expect(sentence).not.toContain("truncate");
  });
});

describe("Imported badge (07.26 D-17; UI-SPEC § 5.1)", () => {
  const flaggedInput = (expanded: string[]): FilesTreeInput => {
    const base = makeInput(expanded);
    return {
      ...base,
      memory: {
        status: "ready",
        scopes: [PERSONAL],
        files: {
          [PERSONAL.id]: [
            { ...memFile(PERSONAL.id, "notes.md", 510), outsideContent: true },
            memFile(PERSONAL.id, "plan.md", 511),
          ],
        },
      },
    };
  };
  const expanded = ["root:memory", `memory:${PERSONAL.id}/`];
  const rowOf = (html: string, ref: string) => {
    const start = html.indexOf(`data-ref="${ref}"`);
    expect(start).toBeGreaterThan(-1);
    const open = html.lastIndexOf("<div", start);
    const end = html.indexOf('data-testid="files-tree-row"', start);
    return html.slice(open, end < 0 ? undefined : end);
  };

  it("Imported badge (warning tone) on flagged files, aria-hidden, the row's label gains ', imported'", () => {
    const m = buildFilesTree(flaggedInput(expanded));
    const html = renderToStaticMarkup(
      <FilesTree
        model={m}
        agentName="Nova"
        expanded={expanded}
        onExpandedChange={noop}
        selectedId={null}
        onOpen={noop}
        rowAction={() => null}
        onRowAction={noop}
        onAnnounce={noop}
        stacked={false}
      />,
    );
    const flagged = rowOf(html, `${PERSONAL.id}/notes.md`);
    expect(flagged).toContain('aria-label="notes.md, imported"');
    expect(flagged).toMatch(
      /<span[^>]*aria-hidden="true"[^>]*data-testid="file-imported"[^>]*><svg[^>]*>.*?<\/svg><span class="truncate">Imported<\/span><\/span>/u,
    );
    expect(flagged).toContain("bg-amber-100");
    // Deep in the tree (imported/<source>/<date>/ is five levels down) the name keeps its own width and the badge gives
    // way first, down to its icon: the name is never squeezed to a letter by the badge.
    const badge = flagged.match(/<span[^>]*class="([^"]*)"[^>]*data-testid="file-imported"/u)?.[1] ?? "";
    expect(badge).toContain("shrink-[100]");
    expect(badge).toContain("min-w-6");
    expect(badge).toContain("overflow-hidden");
    expect(badge).not.toMatch(/(^| )shrink-0( |$)/u);
    // Its icon never shrinks: at its narrowest the badge is the icon, not a clipped letter.
    expect(badge.replaceAll("&amp;", "&").replaceAll("&gt;", ">")).toContain("[&>svg]:shrink-0");
    const name = flagged.match(/<span[^>]*class="([^"]*)"[^>]*>notes\.md<\/span>/u)?.[1] ?? "";
    expect(name).toContain("flex-[1_1_auto]");
    expect(name).not.toMatch(/(^| )flex-1( |$)/u);
    const plain = rowOf(html, `${PERSONAL.id}/plan.md`);
    expect(plain).toContain('aria-label="plan.md"');
    expect(plain).not.toContain("file-imported");
    expect(html.match(/data-testid="file-imported"/gu)).toHaveLength(1);
  });

  it("the phone level row of the flagged file shows the same badge (UI-SPEC § 5: desktop and phone level rows)", () => {
    const m = buildFilesTree(flaggedInput(expanded));
    const html = renderToStaticMarkup(
      <FilesLevelList level={filesLevel(m, `memory:${PERSONAL.id}/`)} onOpen={noop} onBack={noop} />,
    );
    const rows = html.split('data-testid="files-level-row"').slice(1);
    const notes = rows.find((r) => r.includes(`${PERSONAL.id}/notes.md`)) ?? "";
    const plan = rows.find((r) => r.includes(`${PERSONAL.id}/plan.md`)) ?? "";
    expect(notes).toContain('aria-label="notes.md, imported"');
    expect(notes).toMatch(
      /<span[^>]*aria-hidden="true"[^>]*data-testid="file-imported"[^>]*>Imported<\/span>/u,
    );
    expect(notes).toContain("bg-amber-100");
    expect(plan).not.toContain("file-imported");
    expect(html.match(/data-testid="file-imported"/gu)).toHaveLength(1);
  });

  it("the FilesSearch option of the flagged file shows the same badge after its folder; others none", () => {
    const m = buildFilesTree(flaggedInput([]));
    const html = renderToStaticMarkup(
      <FilesSearch model={m} onUploadsQuery={noop} onOpen={noop} onEscape={noop} defaultQuery=".md" />,
    );
    const options = html.split('data-testid="files-search-option"').slice(1);
    const notes = options.find((o) => o.includes(`${PERSONAL.id}/notes.md`)) ?? "";
    const plan = options.find((o) => o.includes(`${PERSONAL.id}/plan.md`)) ?? "";
    expect(notes).toMatch(
      /Personal<\/span><span[^>]*aria-hidden="true"[^>]*data-testid="file-imported"[^>]*>Imported</u,
    );
    expect(notes).toContain("bg-amber-100");
    expect(plan).not.toContain("file-imported");
    expect(html.match(/data-testid="file-imported"/gu)).toHaveLength(1);
  });

  it("the /memory tree shows the same badge on the flagged file row only", () => {
    // A static render never expands the memory tree (its rows rebuild in an effect), so its row pieces are rendered.
    const files = [
      { ...memFile(PERSONAL.id, "notes.md", 510), outsideContent: true },
      memFile(PERSONAL.id, "plan.md", 511),
    ];
    const [scopeNode] = buildMemoryTree([PERSONAL], new Map([[PERSONAL.id, files]]));
    const [notes, plan] = scopeNode?.children ?? [];
    if (!scopeNode || !notes || !plan) throw new Error("no memory nodes");
    expect(memoryRowLabel(notes)).toBe("notes.md, imported");
    expect(memoryRowLabel(plan)).toBe("plan.md");
    const badge = renderToStaticMarkup(<MemoryRowTrailing node={notes} />);
    expect(badge).toMatch(
      /^<span[^>]*aria-hidden="true"[^>]*data-testid="file-imported"[^>]*>Imported<\/span>$/u,
    );
    expect(badge).toContain("bg-amber-100");
    expect(renderToStaticMarkup(<MemoryRowTrailing node={plan} />)).toBe("");
    expect(renderToStaticMarkup(<MemoryRowTrailing node={scopeNode} />)).toContain(">Private<");
    // The tree itself names its rows with the same label.
    const html = renderToStaticMarkup(
      <MemoryTree
        scopes={[PERSONAL]}
        filesByScope={new Map([[PERSONAL.id, files]])}
        selected={null}
        onOpen={noop}
      />,
    );
    expect(html).toContain('aria-label="You and Personal, private memory"');
  });
});

describe("FilesLevelList", () => {
  it("renders the level as a named list of row buttons with sizes", () => {
    const m = model();
    const level = filesLevel(m, "root:sandbox");
    const html = renderToStaticMarkup(
      <FilesLevelList level={level} onOpen={noop} onBack={noop} renderMenu={() => <span />} />,
    );
    expect(html).toContain('data-testid="files-level"');
    expect(html).toContain('<ul aria-label="Sandbox"');
    expect(html).toContain('data-testid="files-level-row"');
    expect(html).toContain('aria-label="Back to Files"');
    const reports = renderToStaticMarkup(
      <FilesLevelList level={filesLevel(m, "sandbox:reports/")} onOpen={noop} onBack={noop} />,
    );
    expect(reports).toContain('<ul aria-label="reports"');
    expect(reports).toContain("2 KB");
    expect(reports).toContain("12 KB");
    expect(reports).toContain('aria-label="Back to Sandbox"');
  });

  it("level 0 backs to All chats and shows each root's second line", () => {
    const html = renderToStaticMarkup(
      <FilesLevelList level={filesLevel(model(), null)} onOpen={noop} onBack={noop} />,
    );
    expect(html).toContain('aria-label="All chats"');
    expect(html).toContain("3 places");
    expect(html).toContain("In chats · Saved");
  });
});

describe("FilesSearch", () => {
  const chatHits = { status: "ready" as const, items: [upload(30, "plan-draft.pdf", "Supplier contract")] };
  const search = (q: string, uploads: UploadsSearchAnswer = chatHits) =>
    renderToStaticMarkup(
      <FilesSearch
        model={model()}
        uploads={uploads}
        onUploadsQuery={noop}
        onOpen={noop}
        onEscape={noop}
        defaultQuery={q}
      />,
    );

  it("is a combobox that controls the results", () => {
    const html = search("");
    expect(html).toContain('data-testid="files-search"');
    expect(html).toContain('role="combobox"');
    expect(html).toContain('aria-controls="files-search-results"');
    expect(html).toContain('aria-label="Search file names"');
    expect(html).toContain('placeholder="Search file names"');
  });

  it("lists grouped results with the match marked", () => {
    const html = search("plan");
    expect(html).toContain('data-testid="files-search-results"');
    expect(html).toContain('id="files-search-results"');
    expect(html).toContain('role="listbox"');
    expect(html).toContain('role="group" aria-label="Sandbox"');
    expect(html).toContain('role="group" aria-label="Uploads"');
    expect(html).toContain('data-testid="files-search-option"');
    expect(html).toContain("<mark");
    expect(html).toMatch(/q3-<mark[^>]*>plan<\/mark>\.md/u);
    expect(html).toContain("Only folders you&#x27;ve opened are searched.");
    expect(html).toContain("in «Supplier contract»");
  });

  it("an empty result says no names match", () => {
    expect(search("zzz", { status: "ready", items: [] })).toContain("No file names match “zzz”.");
  });

  it("names stay text", () => {
    const m = buildFilesTree({
      ...makeInput([]),
      saved: { status: "ready", files: [savedFile(43, "", "<b>plan</b>.txt")] },
    });
    const html = renderToStaticMarkup(
      <FilesSearch model={m} onUploadsQuery={noop} onOpen={noop} onEscape={noop} defaultQuery="plan" />,
    );
    expect(html).not.toContain("<b>plan");
    expect(html).toContain("&lt;b&gt;");
  });
});
