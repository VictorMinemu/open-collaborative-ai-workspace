import type { MemoryFileMeta, MemoryScope } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentKeys } from "@/lib/agent-queries";
import type { FileActionRunner } from "@/lib/file-action-runner";
import { FILE_REASONS } from "@/lib/file-actions";
import { ROOT_FILE_NOTE } from "@/lib/memory-edit";
import type { MemoryNode } from "@/lib/memory-tree";
import {
  MemoryFileMenu,
  type MemoryPathRequest,
  MemoryRowMenu,
  memoryFileItem,
  memoryHostContext,
  pathDialogTitle,
  pathSelection,
  rowShortcut,
  useMemoryActions,
} from "./memory-file-actions";

/**
 * `/memory`'s file menus on the shared `FileActionMenu` (07.25-34; D-21, D-28, D-43; UI-SPEC R11). Rendered to static
 * markup in node: the menu surface renders its children in place and every row is recorded with its props (plan 22's
 * `file-action-menu.test.tsx` pattern), so a test runs what choosing a row runs. Memory keeps its own path and delete
 * dialogs (the `useMemoryActions` requests); real focus and the anchored dropdown are the e2e's (`memory-files.spec`).
 */

type Row = Record<string, unknown> & { testId: string; onSelect: () => void; children: ReactNode };

const h = vi.hoisted(() => ({
  rows: [] as Array<Record<string, unknown> & { testId: string; onSelect: () => void; children: ReactNode }>,
  menus: [] as Array<Record<string, unknown>>,
  push: null as unknown as (href: string) => void,
  toast: { success: (_: string) => {}, error: (_: string) => {} },
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: h.push, replace: vi.fn(), back: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => "/memory",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("sonner", () => ({
  toast: { success: (m: string) => h.toast.success(m), error: (m: string) => h.toast.error(m) },
}));
vi.mock("@/hooks/use-media-query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/use-media-query")>()),
  useMediaQuery: () => false,
}));
vi.mock("@/components/ai-chat/ai-chat-header", async () => {
  const { createElement } = await import("react");
  return {
    AiChatMenu: (p: Record<string, unknown> & { children: ReactNode; trigger?: ReactNode }) => {
      h.menus.push(p);
      return createElement("div", { "data-menu": String(p.testId) }, p.trigger, p.children);
    },
    AiChatMenuItem: (p: Row) => {
      h.rows.push(p);
      return createElement("button", { "data-testid": p.testId }, p.children);
    },
    AiChatMenuSeparator: () => createElement("hr", { "data-separator": "" }),
  };
});
// The folder and scope rows keep memory's own dropdown: rendered in place.
vi.mock("@/components/ui/dropdown-menu", async () => {
  const { createElement } = await import("react");
  const inline =
    (tag: string) =>
    ({ children, render }: { children?: ReactNode; render?: ReactNode }) =>
      createElement(tag, null, render, children);
  return {
    DropdownMenu: inline("div"),
    DropdownMenuTrigger: inline("span"),
    DropdownMenuContent: inline("div"),
    DropdownMenuItem: ({ children }: { children?: ReactNode }) =>
      createElement("button", { "data-dropdown-item": "" }, children),
    DropdownMenuSeparator: () => createElement("hr"),
  };
});
vi.mock("@/lib/file-action-runner", () => ({ useFileActionRunner: () => fakeRunner() }));

function fakeRunner(): FileActionRunner {
  return {
    run: vi.fn(),
    rename: vi.fn(async () => {}),
    move: vi.fn(async () => {}),
    remove: vi.fn(async () => {}),
    saveToMemory: vi.fn(async () => {}),
    sendTo: vi.fn(async () => {}),
    markReviewed: vi.fn(async () => {}),
    validateName: vi.fn(() => null),
    dialog: null,
    closeDialog: vi.fn(),
    memoryFolders: [],
    moveFolders: [],
    rootLabel: "Memory",
    currentFolder: "",
    expandFolder: vi.fn(),
    scopeLabel: null,
    saving: false,
  };
}

const SCOPE_ID = "01a11635-d6e7-7c87-9f17-0000000000a1";
const NOVA = "01a11635-d6e7-7c87-9f17-0000000000b1";

const ventas = (viewerCan: MemoryScope["viewerCan"] = ["read", "write"]): MemoryScope => ({
  id: SCOPE_ID,
  kind: "unit",
  label: "Ventas",
  agentId: null,
  unitId: "01a11635-d6e7-7c87-9f17-0000000000u1",
  unitKind: "team",
  viewerCan,
});

const meta = (path: string, over: Partial<MemoryFileMeta> = {}): MemoryFileMeta => ({
  id: "01a11635-d6e7-7c87-9f17-0000000000f1",
  scopeId: SCOPE_ID,
  path,
  version: 3,
  bytes: 420,
  updatedAt: "2026-10-08T09:00:00.000Z",
  updatedBy: { kind: "user", id: null, displayName: "Ana", onBehalfOf: null },
  ...over,
});

const MEETING = meta("meetings/2026-10-08.md");

function wrap(node: ReactNode, personalAgents = true) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(agentKeys.personal, {
    bots: personalAgents ? [{ id: NOVA }] : [],
    max: 1,
    canCreate: !personalAgents,
  });
  return renderToStaticMarkup(<QueryClientProvider client={qc}>{node}</QueryClientProvider>);
}

const ids = () => h.rows.map((r) => r.testId);
const row = (testId: string): Row => {
  const r = h.rows.find((x) => x.testId === testId);
  if (!r) throw new Error(`no row ${testId} (have: ${ids().join(", ")})`);
  return r;
};
const request = () => useMemoryActions.getState().request;

beforeEach(() => {
  h.rows.length = 0;
  h.menus.length = 0;
  h.push = vi.fn();
  h.toast = { success: vi.fn(), error: vi.fn() };
  useMemoryActions.getState().close();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("MemoryFileMenu on FileActionMenu (D-21, D-43, UI-SPEC R11)", () => {
  it("Rename… and Move… replace Rename or move…", () => {
    const out = wrap(<MemoryFileMenu scope={ventas()} file={MEETING} canWrite compact={false} />);
    expect(row("file-action-rename").children).toBe("Rename…");
    expect(row("file-action-move").children).toBe("Move…");
    expect(row("file-action-delete").children).toBe("Delete…");
    expect(row("file-action-copy-path").children).toBe("Copy path");
    // In the viewer's header: no Open; Copy path closes the share group, right before the change group.
    expect(ids()).toEqual([
      "file-action-download",
      "file-action-ask",
      "file-action-send",
      "file-action-copy-path",
      "file-action-rename",
      "file-action-move",
      "file-action-delete",
    ]);
    expect(out.lastIndexOf("data-separator")).toBeGreaterThan(out.indexOf("file-action-copy-path"));
    expect(out.lastIndexOf("data-separator")).toBeLessThan(out.indexOf("file-action-rename"));
    for (const id of [
      "file-action-rename",
      "file-action-move",
      "file-action-delete",
      "file-action-copy-path",
    ])
      expect(row(id).disabled).toBe(false);
    expect(out).not.toContain("Rename or move");
    expect(out).toContain('data-root="memory"');
    // The trigger keeps its name; the sheet is titled with the file name.
    expect(out).toContain('aria-label="File actions"');
    expect(h.menus[0]?.title).toBe("2026-10-08.md");
  });

  it("a read-only scope shows them disabled with the D-28 sentence", () => {
    const out = wrap(
      <MemoryFileMenu scope={ventas(["read"])} file={MEETING} canWrite={false} compact={false} />,
    );
    for (const id of ["file-action-rename", "file-action-move", "file-action-delete"]) {
      expect(row(id).disabled).toBe(true);
      expect(row(id).description).toBe("You can read this file but not change it.");
    }
    expect(FILE_REASONS.readOnly).toBe("You can read this file but not change it.");
    expect(row("file-action-copy-path").disabled).toBe(false);
    // Memory never offers person proposals (D-28).
    for (const r of h.rows) expect(String(r.children)).not.toMatch(/Propose/);
    expect(out).not.toContain("Propose");
  });

  it("MEMORY.md keeps rename, move and delete disabled with the root-file note", () => {
    wrap(<MemoryFileMenu scope={ventas()} file={meta("MEMORY.md")} canWrite compact={false} />);
    for (const id of ["file-action-rename", "file-action-move", "file-action-delete"]) {
      expect(row(id).disabled).toBe(true);
      expect(row(id).description).toBe(ROOT_FILE_NOTE);
    }
    expect(row("file-action-copy-path").disabled).toBe(false);
  });

  it("the handlers open memory's own dialogs in rename and move modes; F2 opens rename", () => {
    const scope = ventas();
    wrap(<MemoryFileMenu scope={scope} file={MEETING} canWrite compact={false} />);
    row("file-action-rename").onSelect();
    expect(request()).toEqual({ kind: "rename", mode: "rename", scope, file: MEETING });
    row("file-action-move").onSelect();
    expect(request()).toEqual({ kind: "rename", mode: "move", scope, file: MEETING });
    row("file-action-delete").onSelect();
    expect(request()).toEqual({ kind: "delete", scope, file: MEETING });

    useMemoryActions.getState().close();
    const node: MemoryNode = {
      id: `file:${SCOPE_ID}:meetings/2026-10-08.md`,
      kind: "file",
      name: "2026-10-08.md",
      scopeId: SCOPE_ID,
      path: MEETING.path,
      file: MEETING,
    };
    expect(rowShortcut(node, "F2", scope)).toBe(true);
    expect(request()).toEqual({ kind: "rename", mode: "rename", scope, file: MEETING });
    expect(rowShortcut(node, "Delete", scope)).toBe(true);
    expect(request()).toEqual({ kind: "delete", scope, file: MEETING });
    // Readers and MEMORY.md: no shortcut.
    useMemoryActions.getState().close();
    expect(rowShortcut(node, "F2", ventas(["read"]))).toBe(false);
    expect(rowShortcut({ ...node, path: "MEMORY.md", file: meta("MEMORY.md") }, "F2", scope)).toBe(false);
    expect(request()).toBeNull();
  });

  it("Copy path copies the memory path with today's toasts", async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    wrap(<MemoryFileMenu scope={ventas()} file={MEETING} canWrite compact={false} />);
    row("file-action-copy-path").onSelect();
    await vi.waitFor(() => expect(h.toast.success).toHaveBeenCalledWith("Path copied"));
    expect(writeText).toHaveBeenCalledWith("meetings/2026-10-08.md");

    writeText.mockRejectedValueOnce(new Error("denied"));
    row("file-action-copy-path").onSelect();
    await vi.waitFor(() => expect(h.toast.error).toHaveBeenCalledWith("Couldn't copy the path."));
  });
});

describe("the item and the host context", () => {
  it("memoryFileItem: the memory locator without an agent, permissions from write", () => {
    const item = memoryFileItem(ventas(), MEETING);
    expect(item).toMatchObject({
      locator: { root: "memory", agentId: null, ref: `${SCOPE_ID}/meetings/2026-10-08.md` },
      name: "2026-10-08.md",
      size: 420,
      contentType: "text/markdown",
      viewerKind: "markdown",
      version: 3,
      location: ["Memory", "Ventas", "meetings"],
      editable: true,
      canChange: true,
      readOnly: false,
      rootFile: false,
      agent: null,
    });
    expect(memoryFileItem(ventas(["read"]), MEETING)).toMatchObject({
      editable: false,
      canChange: false,
      readOnly: true,
    });
    // An explicit write flag wins over the scope's (the agent page's read-only pane).
    expect(memoryFileItem(ventas(), MEETING, false).canChange).toBe(false);
    expect(memoryFileItem(ventas(), meta("MEMORY.md")).rootFile).toBe(true);
    expect(memoryFileItem(ventas(), meta("MEMORY.md")).location).toEqual(["Memory", "Ventas"]);
  });

  it("memoryHostContext: host memory, no dock, no windows, memory on, no chat", () => {
    expect(memoryHostContext({ inViewer: true, hasPersonalAgent: false })).toEqual({
      host: "memory",
      inViewer: true,
      dockShowsIt: false,
      windows: false,
      messageId: null,
      memoryOn: true,
      savedFull: false,
      hasPersonalAgent: false,
      openedFrom: null,
    });
  });
});

describe("the path dialog's modes (D-43)", () => {
  const scope = ventas();
  const rename: MemoryPathRequest = { kind: "rename", mode: "rename", scope, file: MEETING };
  const move: MemoryPathRequest = { kind: "rename", mode: "move", scope, file: MEETING };

  it("pathDialogTitle names the file in rename and move; create titles as today", () => {
    expect(pathDialogTitle(rename)).toBe("Rename “2026-10-08.md”");
    expect(pathDialogTitle(move)).toBe("Move “2026-10-08.md”");
    expect(pathDialogTitle({ kind: "new-file", scope, folder: "" })).toBe("New file");
    expect(pathDialogTitle({ kind: "new-folder", scope, folder: "" })).toBe("New folder");
  });

  it("pathSelection: rename selects the stem, move the folder part, create the end", () => {
    const value = "meetings/2026-10-08.md";
    const pick = (r: MemoryPathRequest, v = value) => {
      const [start, end] = pathSelection(v, r);
      return v.slice(start, end);
    };
    expect(pick(rename)).toBe("2026-10-08");
    expect(pick(move)).toBe("meetings/");
    // A root-level file in move mode: the caret at 0.
    const rootLevel: MemoryPathRequest = { kind: "rename", mode: "move", scope, file: meta("notes.md") };
    expect(pathSelection("notes.md", rootLevel)).toEqual([0, 0]);
    expect(pick({ ...rename, file: meta("notes.md") }, "notes.md")).toBe("notes");
    expect(pathSelection("meetings/", { kind: "new-file", scope, folder: "meetings/" })).toEqual([9, 9]);
  });
});

describe("MemoryRowMenu", () => {
  const folder: MemoryNode = {
    id: `folder:${SCOPE_ID}:meetings`,
    kind: "folder",
    name: "meetings",
    scopeId: SCOPE_ID,
    path: "meetings",
  };
  const fileNode: MemoryNode = {
    id: `file:${SCOPE_ID}:meetings/2026-10-08.md`,
    kind: "file",
    name: "2026-10-08.md",
    scopeId: SCOPE_ID,
    path: MEETING.path,
    file: MEETING,
  };
  const noop = () => {};

  it("a folder row keeps New file… and New folder…; a reader gets no menu", () => {
    const out = wrap(
      <MemoryRowMenu node={folder} scope={ventas()} compact={false} open={false} onOpenChange={noop} />,
    );
    expect(out).toContain("New file…");
    expect(out).toContain("New folder…");
    expect(out).toContain('aria-label="Actions for meetings"');
    expect(h.rows).toHaveLength(0);
    expect(
      wrap(<MemoryRowMenu node={folder} scope={ventas(["read"])} compact={false} open onOpenChange={noop} />),
    ).toBe("");
    expect(
      wrap(
        <MemoryRowMenu node={fileNode} scope={ventas(["read"])} compact={false} open onOpenChange={noop} />,
      ),
    ).toBe("");
  });

  it("a file row opens the shared menu, controlled, with Open going to the file", () => {
    const onOpenChange = vi.fn();
    const out = wrap(
      <MemoryRowMenu node={fileNode} scope={ventas()} compact={false} open onOpenChange={onOpenChange} />,
    );
    expect(out).toContain('aria-label="Actions for 2026-10-08.md"');
    expect(out).toContain('tabindex="-1"');
    expect(ids()[0]).toBe("file-action-open");
    expect(ids()).toContain("file-action-rename");
    expect(ids()).toContain("file-action-move");
    expect(h.menus[0]?.open).toBe(true);
    const setOpen = h.menus[0]?.onOpenChange as ((o: boolean) => void) | undefined;
    setOpen?.(false);
    expect(onOpenChange).toHaveBeenCalledWith(false);
    row("file-action-open").onSelect();
    expect(h.push).toHaveBeenCalledWith(`/memory/${SCOPE_ID}/meetings/2026-10-08.md`);
    row("file-action-move").onSelect();
    expect(request()).toEqual({ kind: "rename", mode: "move", scope: ventas(), file: MEETING });
  });
});
