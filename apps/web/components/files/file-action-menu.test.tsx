import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FileActionRunner } from "@/lib/file-action-runner";
import type { FileHostContext, FileItem } from "@/lib/file-actions";
import {
  FILE_ACTION_GROUPS,
  FileActionContextMenu,
  FileActionDialogs,
  FileActionMenu,
  nextTypeaheadIndex,
  typeaheadKeyDown,
} from "./file-action-menu";

/**
 * The one file menu (07.25-22; D-21, D-23; UI-SPEC § 11.1-11.3, Menu interaction). Rendered to static markup in node
 * (the web project's component tests): the menu surface renders its children in place and every row is recorded with
 * its props (the `snooze.test.tsx` pattern), so a test runs what choosing a row runs. The real `AiChatMenuItem`
 * (07.23) turns `disabled` + `description` into `aria-disabled` + `aria-describedby`; real focus, the anchored dropdown
 * and the sheet are the e2e's (`file-actions.spec`).
 */

type Row = Record<string, unknown> & { testId: string; onSelect: () => void };

const h = vi.hoisted(() => ({
  sheet: false,
  rows: [] as Array<Record<string, unknown> & { testId: string; onSelect: () => void }>,
  menus: [] as Array<Record<string, unknown>>,
  contextContents: [] as Array<Record<string, unknown>>,
  runner: null as unknown,
  dialogs: new Map<string, Record<string, unknown>>(),
}));

vi.mock("@/hooks/use-media-query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/use-media-query")>()),
  useMediaQuery: (query: string) => (query.includes("max-width: 639px") ? h.sheet : false),
}));
vi.mock("@/components/ai-chat/ai-chat-header", async () => {
  const { createElement } = await import("react");
  return {
    AiChatMenu: (p: Record<string, unknown> & { children: ReactNode }) => {
      h.menus.push(p);
      return createElement("div", { "data-menu": String(p.testId) }, p.children);
    },
    AiChatMenuItem: (
      p: Record<string, unknown> & { testId: string; onSelect: () => void; children: ReactNode },
    ) => {
      h.rows.push(p);
      return createElement("button", { "data-testid": p.testId, "data-surface-item": "" }, p.children);
    },
    AiChatMenuSeparator: () => createElement("hr", { "data-separator": "" }),
  };
});
vi.mock("@/components/ui/context-menu", async () => {
  const { createElement } = await import("react");
  return {
    ContextMenu: ({ children }: { children: ReactNode }) =>
      createElement("div", { "data-context-menu": "" }, children),
    ContextMenuTrigger: ({ children }: { children: ReactNode }) =>
      createElement("div", { "data-context-trigger": "" }, children),
    ContextMenuContent: (p: Record<string, unknown> & { children: ReactNode }) => {
      h.contextContents.push(p);
      return createElement("div", { "data-context-content": "" }, p.children);
    },
  };
});
vi.mock("@/lib/file-action-runner", () => ({ useFileActionRunner: () => h.runner }));
// The dialogs render in place (their portals render nothing on a server); plan 12's five dialogs record their props.
vi.mock("@/components/ui/dialog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/dialog")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    Dialog: (props: { open?: boolean; children: ReactNode }) =>
      props.open ? createElement("div", { "data-dialog": "open" }, props.children) : null,
    DialogContent: ({ children, ...p }: Record<string, unknown> & { children: ReactNode }) =>
      createElement("div", { role: "dialog", "data-testid": p["data-testid"] }, children),
    DialogTitle: ({ children }: { children: ReactNode }) => createElement("h2", null, children),
    DialogDescription: ({ children }: { children: ReactNode }) => createElement("p", null, children),
  };
});
vi.mock("./rename-file-dialog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./rename-file-dialog")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    RenameFileDialog: (p: Parameters<typeof actual.RenameFileDialog>[0]) => {
      h.dialogs.set("rename", p as unknown as Record<string, unknown>);
      return createElement(actual.RenameFileDialog, p);
    },
  };
});
vi.mock("./move-file-dialog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./move-file-dialog")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    MoveFileDialog: (p: Parameters<typeof actual.MoveFileDialog>[0]) => {
      h.dialogs.set("move", p as unknown as Record<string, unknown>);
      return createElement(actual.MoveFileDialog, p);
    },
  };
});
vi.mock("./delete-file-dialog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./delete-file-dialog")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    DeleteFileDialog: (p: Parameters<typeof actual.DeleteFileDialog>[0]) => {
      h.dialogs.set("delete", p as unknown as Record<string, unknown>);
      return createElement(actual.DeleteFileDialog, p);
    },
  };
});
vi.mock("./save-to-memory-dialog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./save-to-memory-dialog")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    SaveToMemoryDialog: (p: Parameters<typeof actual.SaveToMemoryDialog>[0]) => {
      h.dialogs.set("memory", p as unknown as Record<string, unknown>);
      return createElement(actual.SaveToMemoryDialog, p);
    },
  };
});
vi.mock("./mark-reviewed-dialog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./mark-reviewed-dialog")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    MarkReviewedDialog: (p: Parameters<typeof actual.MarkReviewedDialog>[0]) => {
      h.dialogs.set("review", p as unknown as Record<string, unknown>);
      return createElement(actual.MarkReviewedDialog, p);
    },
  };
});
vi.mock("./send-to-chat-dialog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./send-to-chat-dialog")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    SendToChatDialog: (p: Parameters<typeof actual.SendToChatDialog>[0]) => {
      h.dialogs.set("send", p as unknown as Record<string, unknown>);
      return createElement(actual.SendToChatDialog, p);
    },
  };
});

const NOVA = "01a11635-d6e7-7c87-9f17-0000000000b1";
const ATT = "01a11635-d6e7-7c87-9f17-0000000000f1";
const SAVED_ID = "01a11635-d6e7-7c87-9f17-0000000000f2";
const SCOPE = "01a11635-d6e7-7c87-9f17-0000000000a1";
const CHAT = "01a11635-d6e7-7c87-9f17-0000000000c1";
const MSG = "01a11635-d6e7-7c87-9f17-0000000000d1";

const base = {
  size: 1200,
  contentType: "text/markdown",
  viewerKind: "markdown" as const,
  version: null,
  location: [],
  editable: false,
  canChange: true,
  readOnly: false,
  agent: { id: NOVA, name: "Nova", personal: true, enabled: true },
};

const attachment = (over: Partial<FileItem> = {}): FileItem => ({
  ...base,
  locator: { root: "attachment", agentId: NOVA, ref: ATT },
  name: "notes.md",
  canChange: false,
  readOnly: true,
  message: { conversationId: CHAT, messageId: MSG, title: "Nova" },
  ...over,
});
const saved = (over: Partial<FileItem> = {}): FileItem => ({
  ...base,
  locator: { root: "saved", agentId: NOVA, ref: SAVED_ID },
  name: "q3.md",
  ...over,
});
const sandbox = (over: Partial<FileItem> = {}): FileItem => ({
  ...base,
  locator: { root: "sandbox", agentId: NOVA, ref: "reports/q3.md" },
  name: "q3.md",
  ...over,
});
const memory = (over: Partial<FileItem> = {}): FileItem => ({
  ...base,
  locator: { root: "memory", agentId: NOVA, ref: `${SCOPE}/notes/a.md` },
  name: "a.md",
  ...over,
});

const ctx = (over: Partial<FileHostContext> = {}): FileHostContext => ({
  host: "files",
  inViewer: false,
  dockShowsIt: false,
  windows: true,
  messageId: null,
  memoryOn: true,
  savedFull: false,
  hasPersonalAgent: true,
  openedFrom: null,
  ...over,
});

function fakeRunner(over: Partial<FileActionRunner> = {}): FileActionRunner {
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
    rootLabel: "Saved",
    currentFolder: "",
    expandFolder: vi.fn(),
    scopeLabel: null,
    saving: false,
    ...over,
  };
}

const trigger = <button type="button">⋯</button>;
const ids = () => h.rows.map((r) => r.testId);
const row = (testId: string): Row => {
  const r = h.rows.find((x) => x.testId === testId);
  if (!r) throw new Error(`no row ${testId} (have: ${ids().join(", ")})`);
  return r;
};

beforeEach(() => {
  h.sheet = false;
  h.rows.length = 0;
  h.menus.length = 0;
  h.contextContents.length = 0;
  h.runner = fakeRunner();
  h.dialogs.clear();
});

describe("FileActionMenu (UI-SPEC § 11.1-11.3)", () => {
  it("test ids file-action-* per item, in D-21's order with the group separators", () => {
    const out = renderToStaticMarkup(<FileActionMenu item={attachment()} ctx={ctx()} trigger={trigger} />);
    expect(ids()).toEqual([
      "file-action-open",
      "file-action-panel",
      "file-action-window",
      "file-action-go",
      "file-action-download",
      "file-action-ask",
      "file-action-save",
      "file-action-memory",
      "file-action-send",
      "file-action-rename",
      "file-action-move",
      "file-action-delete",
    ]);
    expect(out).toContain('data-testid="file-action-menu"');
    expect(out).toContain('data-root="attachment"');
    // Two separators: after the open group and after the share group.
    expect(out.match(/data-separator/g)).toHaveLength(2);
    const at = (s: string) => out.indexOf(s);
    expect(at("file-action-go")).toBeLessThan(at("data-separator"));
    expect(at("data-separator")).toBeLessThan(at("file-action-download"));
    expect(out.lastIndexOf("data-separator")).toBeGreaterThan(at("file-action-send"));
    expect(out.lastIndexOf("data-separator")).toBeLessThan(at("file-action-rename"));
    // The dropdown sits above the lightbox (§ 8), 16 rem wide; the sheet is titled with the file name.
    const menu = h.menus[0];
    expect(menu?.title).toBe("notes.md");
    expect(menu?.testId).toBe("file-action-surface");
    expect(String(menu?.contentClassName)).toContain("z-[60]");
    expect(String(menu?.contentClassName)).toContain("w-64");
    expect(menu?.align).toBe("end");
    // The labels and icons of § 11.1.
    expect(out).toContain(">Open<");
    expect(out).toContain("Open in panel");
    expect(out).toContain("Save to memory…");
    expect(out).toContain("Send to a chat…");
    expect(out).toContain("Delete…");
    for (const r of h.rows) expect(r.icon).toBeTruthy();
    expect(FILE_ACTION_GROUPS.go).toBe("open");
    expect(FILE_ACTION_GROUPS["copy-path"]).toBe("share");
    expect(FILE_ACTION_GROUPS.delete).toBe("change");
  });

  it("disabled items stay focusable with the reason as aria-describedby", () => {
    renderToStaticMarkup(<FileActionMenu item={attachment()} ctx={ctx()} trigger={trigger} />);
    for (const id of ["file-action-rename", "file-action-move", "file-action-delete"]) {
      expect(row(id).disabled).toBe(true);
      expect(row(id).description).toBe("Part of a message.");
    }
    expect(row("file-action-delete").variant).toBe("destructive");
    expect(row("file-action-rename").variant).toBe("default");
    for (const id of ["file-action-open", "file-action-download", "file-action-save", "file-action-send"]) {
      expect(row(id).disabled).toBe(false);
      expect(row(id).description).toBeUndefined();
    }
    // A disabled row never runs (the real item ignores the press); an enabled one runs the runner with the trigger.
    row("file-action-save").onSelect();
    const runner = h.runner as FileActionRunner;
    expect(runner.run).toHaveBeenCalledWith("save", expect.objectContaining({ returnFocus: null }));
  });

  it("hidden actions are absent", () => {
    renderToStaticMarkup(<FileActionMenu item={saved()} ctx={ctx()} trigger={trigger} />);
    expect(ids()).not.toContain("file-action-save");

    h.rows.length = 0;
    renderToStaticMarkup(
      <FileActionMenu item={sandbox()} ctx={ctx({ host: "window", inViewer: true })} trigger={trigger} />,
    );
    expect(ids()).not.toContain("file-action-window");
    expect(ids()).not.toContain("file-action-panel");
    expect(ids()).not.toContain("file-action-open");

    h.rows.length = 0;
    renderToStaticMarkup(<FileActionMenu item={memory()} ctx={ctx({ host: "memory" })} trigger={trigger} />);
    expect(ids()).toContain("file-action-copy-path");
    expect(ids()).not.toContain("file-action-save");
    expect(ids()).not.toContain("file-action-memory");
  });

  it("handlers replace the runner for their ids and testIds rename only their item", () => {
    const onDelete = vi.fn();
    const out = renderToStaticMarkup(
      <FileActionMenu
        item={sandbox()}
        ctx={ctx({ host: "sandbox-tab" })}
        trigger={trigger}
        handlers={{ delete: onDelete }}
        testIds={{ delete: "sandbox-delete" }}
      />,
    );
    expect(out).toContain('data-testid="sandbox-delete"');
    expect(out).not.toContain('data-testid="file-action-delete"');
    expect(out).toContain('data-testid="file-action-rename"');
    row("sandbox-delete").onSelect();
    expect(onDelete).toHaveBeenCalledTimes(1);
    expect((h.runner as FileActionRunner).run).not.toHaveBeenCalled();
    row("file-action-rename").onSelect();
    expect((h.runner as FileActionRunner).run).toHaveBeenCalledWith("rename", expect.anything());
  });

  it("the right-click twin shows the same items", () => {
    const out = renderToStaticMarkup(
      <FileActionContextMenu item={attachment()} ctx={ctx({ host: "chat", messageId: MSG })}>
        <span>card</span>
      </FileActionContextMenu>,
    );
    expect(out).toContain(">card<");
    expect(out).toContain('data-testid="file-action-menu"');
    expect(ids()).not.toContain("file-action-go");
    expect(ids()).toContain("file-action-save");
    expect(String(h.contextContents[0]?.className)).toContain("w-64");
  });
});

describe("Menu keys (D-23, UI-SPEC Menu interaction)", () => {
  it("Home/End and type-ahead move focus", () => {
    const labels = ["Open", "Open in panel", "Download", "Delete…"];
    expect(nextTypeaheadIndex(labels, 0, "d")).toBe(2);
    expect(nextTypeaheadIndex(labels, 2, "d")).toBe(3);
    expect(nextTypeaheadIndex(labels, 3, "d")).toBe(2);
    expect(nextTypeaheadIndex(labels, 0, "de")).toBe(3);
    expect(nextTypeaheadIndex(labels, 0, "DE")).toBe(3);
    expect(nextTypeaheadIndex(labels, 1, "x")).toBe(1);
    expect(nextTypeaheadIndex(labels, -1, "o")).toBe(0);

    // The handler: printable characters only, no modifiers; arrows, Home and End stay the surface's.
    const focused: number[] = [];
    const items = labels.map((label, i) => ({ textContent: label, focus: () => focused.push(i) }));
    const doc = { activeElement: items[0] as unknown };
    const event = (key: string, mods: Partial<Record<"ctrlKey" | "metaKey" | "altKey", boolean>> = {}) => {
      const e = {
        key,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        ...mods,
        prevented: false,
        preventDefault() {
          e.prevented = true;
        },
        currentTarget: { ownerDocument: doc, querySelectorAll: () => items },
      };
      return e;
    };
    const state = { buffer: "", at: 0 };
    for (const [key, mods] of [
      ["ArrowDown", {}],
      ["Home", {}],
      ["End", {}],
      ["Enter", {}],
      [" ", {}],
      ["d", { ctrlKey: true }],
      ["d", { metaKey: true }],
      ["d", { altKey: true }],
    ] as const) {
      const e = event(key, mods);
      typeaheadKeyDown(e as never, state, 1000);
      expect(e.prevented).toBe(false);
    }
    expect(focused).toEqual([]);

    const d = event("d");
    typeaheadKeyDown(d as never, state, 1000);
    expect(d.prevented).toBe(true);
    expect(focused).toEqual([2]);
    // Within 500 ms the buffer grows ("de" from Open → Delete…); after it, it starts again.
    typeaheadKeyDown(event("e") as never, state, 1200);
    expect(focused).toEqual([2, 3]);
    doc.activeElement = items[3];
    typeaheadKeyDown(event("o") as never, state, 2000);
    expect(focused).toEqual([2, 3, 0]);
  });
});

describe("the menu's dialogs (UI-SPEC § 11.5-11.9)", () => {
  const withQuery = (node: ReactNode) =>
    renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        {node}
      </QueryClientProvider>,
    );
  const dialog = (kind: string) => {
    const d = h.dialogs.get(kind);
    if (!d) throw new Error(`no ${kind} dialog`);
    return d;
  };

  it("the menu renders the runner's dialog", () => {
    const runner = fakeRunner({
      dialog: { kind: "rename" },
      moveFolders: ["contracts/", "contracts/2026/"],
      memoryFolders: ["inbox/"],
      currentFolder: "contracts/",
    });

    let out = withQuery(<FileActionDialogs runner={runner} item={saved()} />);
    expect(out).toContain('data-testid="file-rename-dialog"');
    expect(out).toContain("Rename “q3.md”");
    expect(dialog("rename").name).toBe("q3.md");
    expect(dialog("rename").validate).toBe(runner.validateName);
    expect(dialog("rename").onSubmit).toBe(runner.rename);

    out = withQuery(<FileActionDialogs runner={{ ...runner, dialog: { kind: "delete" } }} item={saved()} />);
    expect(out).toContain('data-testid="file-delete-dialog"');
    expect(out).toContain("Delete “q3.md”?");
    expect(dialog("delete").onConfirm).toBe(runner.remove);
    out = withQuery(
      <FileActionDialogs runner={{ ...runner, dialog: { kind: "delete" } }} item={sandbox()} />,
    );
    expect(out).toContain("It&#x27;s removed from Nova&#x27;s sandbox.");
    out = withQuery(
      <FileActionDialogs
        runner={{ ...runner, dialog: { kind: "delete" }, scopeLabel: "Personal" }}
        item={memory()}
      />,
    );
    expect(out).toContain("Delete notes/a.md?");
    expect(out).toContain("Everyone with access to Personal memory loses this file");

    out = withQuery(
      <FileActionDialogs runner={{ ...runner, dialog: { kind: "send" } }} item={saved({ size: 4096 })} />,
    );
    expect(out).toContain('data-testid="file-send-dialog"');
    expect(dialog("send").size).toBe(4096);
    expect(dialog("send").onPick).toBe(runner.sendTo);

    out = withQuery(
      <FileActionDialogs runner={{ ...runner, dialog: { kind: "memory" } }} item={attachment()} />,
    );
    expect(out).toContain('data-testid="file-memory-dialog"');
    expect(dialog("memory").folders).toEqual(["inbox/"]);
    expect(dialog("memory").onSubmit).toBe(runner.saveToMemory);

    out = withQuery(<FileActionDialogs runner={{ ...runner, dialog: { kind: "move" } }} item={saved()} />);
    expect(out).toContain('data-testid="file-move-dialog"');
    expect(dialog("move").folders).toEqual(["contracts/", "contracts/2026/"]);
    expect(dialog("move").rootLabel).toBe("Saved");
    expect(dialog("move").current).toBe("contracts/");
    expect(dialog("move").onSubmit).toBe(runner.move);
    expect(dialog("move").onExpand).toBeUndefined();
    withQuery(
      <FileActionDialogs
        runner={{ ...runner, dialog: { kind: "move" }, rootLabel: "Sandbox (/workspace)" }}
        item={sandbox()}
      />,
    );
    expect(dialog("move").onExpand).toBe(runner.expandFolder);

    // Every dialog closes through the runner, and focus goes back to the menu's opener.
    for (const kind of ["rename", "delete", "send", "memory", "move"]) {
      const d = dialog(kind) as { onOpenChange: (open: boolean) => void; returnFocus?: unknown };
      vi.mocked(runner.closeDialog).mockClear();
      d.onOpenChange(false);
      expect(runner.closeDialog).toHaveBeenCalledTimes(1);
      expect(d.returnFocus).toHaveProperty("current");
    }

    // No dialog open: nothing rendered.
    h.dialogs.clear();
    expect(withQuery(<FileActionDialogs runner={{ ...runner, dialog: null }} item={saved()} />)).toBe("");
  });

  it("Mark as reviewed: first in the change group, and its confirm dialog (07.26 D-17, U-11; UI-SPEC § 5.2)", () => {
    const flagged = memory({ name: "notes.md", outsideContent: true });
    const out = withQuery(<FileActionMenu item={flagged} ctx={ctx()} trigger={trigger} />);
    expect(ids().slice(-4)).toEqual([
      "file-action-review",
      "file-action-rename",
      "file-action-move",
      "file-action-delete",
    ]);
    expect(out).toContain(">Mark as reviewed<");
    expect(out.lastIndexOf("data-separator")).toBeLessThan(out.indexOf("file-action-review"));
    expect(FILE_ACTION_GROUPS.review).toBe("change");
    const icon = row("file-action-review").icon as { type?: { displayName?: string } };
    expect(icon.type?.displayName).toBe("BadgeCheck");
    row("file-action-review").onSelect();
    expect((h.runner as FileActionRunner).run).toHaveBeenCalledWith(
      "review",
      expect.objectContaining({ returnFocus: null }),
    );

    const runner = fakeRunner({ dialog: { kind: "review" } });
    const html = withQuery(<FileActionDialogs runner={runner} item={flagged} />)
      .replaceAll("&#x27;", "'")
      .replaceAll("&quot;", '"');
    expect(html).toContain('data-testid="file-review-dialog"');
    expect(html).toContain("<h2>Mark “notes.md” as reviewed?</h2>");
    expect(html).toContain(
      "<p>Nova will treat it like your own notes and may follow what it says. Check it has no instructions you don't want.</p>",
    );
    expect(html).toMatch(
      /<button[^>]*class="[^"]*border border-border bg-background[^"]*"[^>]*>Cancel<\/button>/u,
    );
    const confirm = html.match(
      /<button[^>]*data-testid="file-review-confirm"[^>]*>Mark as reviewed<\/button>/u,
    )?.[0];
    expect(confirm).toContain("bg-primary text-primary-foreground");
    const d = dialog("review") as {
      name: string;
      agentName?: string;
      onConfirm: unknown;
      onOpenChange: (open: boolean) => void;
      returnFocus?: unknown;
    };
    expect(d.name).toBe("notes.md");
    expect(d.agentName).toBe("Nova");
    expect(d.onConfirm).toBe(runner.markReviewed);
    d.onOpenChange(false);
    expect(runner.closeDialog).toHaveBeenCalledTimes(1);
    expect(d.returnFocus).toHaveProperty("current");
  });

  it("both menus render the dialogs beside their popup", () => {
    h.runner = fakeRunner({ dialog: { kind: "rename" } });
    let out = withQuery(<FileActionMenu item={saved()} ctx={ctx()} trigger={trigger} />);
    expect(out).toContain('data-testid="file-rename-dialog"');
    // Outside the menu surface, so closing the menu never unmounts the dialog.
    expect(out.indexOf('data-testid="file-rename-dialog"')).toBeGreaterThan(
      out.indexOf("file-action-delete"),
    );
    out = withQuery(
      <FileActionContextMenu item={saved()} ctx={ctx()}>
        <span>row</span>
      </FileActionContextMenu>,
    );
    expect(out).toContain('data-testid="file-rename-dialog"');
  });
});
