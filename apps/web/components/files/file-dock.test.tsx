import type { PersonalAgentsResponse } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import AppLayout from "@/app/(app)/layout";
import type { DockChrome, DockView } from "@/components/shell/dock-content";
import { agentKeys } from "@/lib/agent-queries";
import { type FileHostContext, type FileItem, fileActions } from "@/lib/file-actions";
import { filesPath } from "@/lib/file-refs";
import type { FileSourceState } from "@/lib/file-sources";
import { windowFileRef } from "@/lib/file-window";
import { openInOpener } from "@/lib/links-open-in-opener";
import type { DockItem } from "@/lib/right-dock";
import { FileDock } from "./file-dock";
import { FileWindow, fileWindowTitle } from "./file-window";

/**
 * 07.25-32 (D-24, D-48; UI-SPEC § 3.3.2, § 3.3.3): a file pinned in the right dock and a file in its own window. Static
 * markup in node. The file's source (`useFileSource`, its own suite), the ⋯ menu and the Ask composer are recorded with
 * their props; the shared viewer renders for real (a PDF: its body is the lazily loaded viewer's skeleton).
 */

const nav = vi.hoisted(() => ({ pathname: "/chat", search: "", push: vi.fn() }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: nav.push, replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => nav.pathname,
  useSearchParams: () => new URLSearchParams(nav.search),
}));
// The app layout's other branches: the shell and the chat window are their own suites' (recorded here).
vi.mock("@/components/shell/app-shell", () => ({
  AppShell: ({ children }: { children: ReactNode }) => <div data-testid="app-shell-stub">{children}</div>,
}));
vi.mock("@/components/agent/agent-window", () => ({
  AgentWindow: ({ conversationId }: { conversationId: string }) => (
    <main data-testid="agent-window-stub" data-chat={conversationId} />
  ),
}));
vi.mock("@/lib/queries", () => ({
  useMe: () => ({ data: { user: { id: "u1" }, organization: { id: "o1" } }, error: null, isError: false }),
  useSetupStatus: () => ({ data: undefined, isError: false }),
  signedInMe: (me: { data?: unknown }) => me.data ?? null,
}));

const h = vi.hoisted(() => ({
  state: { source: null, adapters: {}, status: "loading" } as unknown,
  locators: [] as unknown[],
  menus: [] as Array<{ item: unknown; ctx: unknown }>,
  savedLive: vi.fn(),
  asks: [] as Array<Record<string, unknown>>,
}));
vi.mock("@/lib/files-queries", async (original) => ({
  ...(await original<typeof import("@/lib/files-queries")>()),
  useSavedFilesLive: h.savedLive,
}));
vi.mock("@/lib/file-sources", () => ({
  useFileSource: (locator: unknown) => {
    h.locators.push(locator);
    return h.state;
  },
}));
vi.mock("@/components/files/file-action-menu", () => ({
  FileActionMenu: (p: { item: unknown; ctx: unknown; trigger?: ReactElement }) => {
    h.menus.push({ item: p.item, ctx: p.ctx });
    return <span data-testid="menu-stub">{p.trigger}</span>;
  },
}));
vi.mock("@/components/files/ask-about-file", () => ({
  AskAboutFile: (p: Record<string, unknown> & { target: { kind: string } | null }) => {
    h.asks.push(p);
    return p.target ? <div data-testid="ask-stub" data-target={p.target.kind} /> : null;
  },
}));
// The sheet's title needs the dialog's context; outside a sheet it is a plain heading here.
vi.mock("@/components/ui/sheet", () => ({
  SheetTitle: ({ children, className }: { children: ReactNode; className?: string }) => (
    <h2 data-sheet-title="" className={className}>
      {children}
    </h2>
  ),
}));

const BOT = "01a11635-d6e7-7c87-9f17-0000000000b1";
const SAVED = "01a11635-d6e7-7c87-9f17-0000000000f1";
const ITEM: Extract<DockItem, { kind: "file" }> = { kind: "file", root: "saved", ref: SAVED, agentId: BOT };

const AGENTS: PersonalAgentsResponse = {
  bots: [
    { id: BOT, name: "Nova", avatarUrl: null, color: "violet", status: "ready", dmId: null, unreadChats: 0 },
  ],
  max: 3,
  canCreate: true,
};

function fileItem(over: Partial<FileItem> = {}): FileItem {
  return {
    locator: { root: "saved", agentId: BOT, ref: SAVED },
    name: "contract-v2.pdf",
    size: 48_000,
    contentType: "application/pdf",
    viewerKind: "pdf",
    version: 1,
    location: ["Uploads", "Saved"],
    editable: false,
    canChange: true,
    readOnly: false,
    agent: { id: BOT, name: "Nova", personal: true, enabled: true },
    ...over,
  };
}

function ready(item: FileItem = fileItem()): FileSourceState {
  return {
    status: "ready",
    adapters: {},
    source: { item, readText: async () => ({ text: "", version: 1 }), readBytes: async () => new Blob([]) },
  };
}

const noop = () => undefined;
const push = (over: Partial<DockChrome> = {}): DockChrome => ({
  mode: "push",
  onCollapse: noop,
  onClose: noop,
  onUnpin: noop,
  ...over,
});
const sheet = (over: Partial<DockChrome> = {}): DockChrome => ({
  mode: "sheet",
  onClose: noop,
  onUnpin: noop,
  ...over,
});

function client(agents: PersonalAgentsResponse | null = AGENTS) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  if (agents) qc.setQueryData(agentKeys.personal, agents);
  return qc;
}

/** Renders the dock's view for one frame: the header, then the body; `view` is what the frame received. */
function renderDock(chrome: DockChrome, agents: PersonalAgentsResponse | null = AGENTS) {
  let view: DockView | null = null;
  const html = renderToStaticMarkup(
    <QueryClientProvider client={client(agents)}>
      <FileDock item={ITEM}>
        {(v) => {
          view = v;
          return (
            <>
              {v.header(chrome)}
              {v.body(chrome)}
            </>
          );
        }}
      </FileDock>
    </QueryClientProvider>,
  );
  return { html, view: view as unknown as DockView };
}

afterEach(() => {
  nav.pathname = "/chat";
  nav.search = "";
  h.state = { source: null, adapters: {}, status: "loading" };
  h.locators.length = 0;
  h.savedLive.mockClear();
  h.menus.length = 0;
  h.asks.length = 0;
});

describe("FileDock: the dock's file item (§ 3.3.2)", () => {
  it("reads the item's own file and hands the frame a file view", () => {
    h.state = ready();
    const { view } = renderDock(push());
    expect(h.locators.at(-1)).toEqual({ root: "saved", agentId: BOT, ref: SAVED });
    expect(view.noun).toBe("file");
    expect(view.title).toBe("contract-v2.pdf");
    expect(view.unread).toBe(false);
    expect(view.accent).toBe("var(--agent-violet, var(--muted-foreground))");
    expect(renderToStaticMarkup(<div>{view.tile}</div>)).toContain('data-testid="dock-tile"');
  });

  it("the header: tile, name, the agent caption and the buttons in § 3.3.2's order", () => {
    h.state = ready();
    const { html } = renderDock(push());
    const header = /<div[^>]*data-testid="dock-header"[^>]*>[\s\S]*?(?=<section)/.exec(html)?.[0] ?? "";
    expect(header).toContain(">contract-v2.pdf<");
    expect(header).toContain('data-color="violet"');
    expect(header).toContain(">Nova · Uploads › Saved<");
    expect(header).toMatch(
      new RegExp(
        `aria-label="Open in Files"[^>]*data-testid="dock-open-files"[^>]*href="${filesPath(BOT, "saved", SAVED)}"`,
      ),
    );
    expect(header).toMatch(/aria-label="Open in window"[^>]*data-testid="dock-open-window"/);
    expect(header).toMatch(/aria-label="File actions"[^>]*data-testid="file-viewer-menu"/);
    expect(header).toMatch(/aria-label="Collapse"[^>]*aria-expanded="true"[^>]*data-testid="dock-collapse"/);
    expect(header).toMatch(/aria-label="Close pinned file"[^>]*data-testid="dock-close"/);
    const order = [
      "dock-open-files",
      "dock-open-window",
      "file-viewer-menu",
      "dock-collapse",
      "dock-close",
    ].map((id) => header.indexOf(`data-testid="${id}"`));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(order.every((i) => i >= 0)).toBe(true);
    // 44 px targets below 1024.
    expect(header.match(/max-lg:size-11/g)?.length).toBeGreaterThanOrEqual(5);
  });

  it("the caption names the folder when the file is in one", () => {
    h.state = ready(fileItem({ location: ["Uploads", "Saved", "contracts"] }));
    expect(renderDock(push()).html).toContain(">Nova · Uploads › Saved › contracts<");
  });

  it("the menu is the file's, in the dock host, inside the viewer, already in the dock", () => {
    h.state = ready();
    renderDock(push());
    const ctx = h.menus.at(-1)?.ctx as FileHostContext;
    expect(ctx).toMatchObject({
      host: "dock",
      inViewer: true,
      dockShowsIt: true,
      windows: true,
      messageId: null,
      hasPersonalAgent: true,
      openedFrom: null,
    });
  });

  it("the body: the shared viewer in the dock host, without a title row of its own, then the Ask composer", () => {
    h.state = ready();
    const { html } = renderDock(push());
    const viewer = /<section[^>]*data-testid="file-viewer"[^>]*>/.exec(html)?.[0] ?? "";
    expect(viewer).toContain('data-host="dock"');
    expect(viewer).toContain('aria-label="contract-v2.pdf"');
    expect(viewer).not.toContain("aria-labelledby");
    // The dock's header is the file's header: one name, one tile, one menu, no Close or Download of the viewer's.
    expect(html).not.toContain('data-testid="file-viewer-name"');
    expect(html).not.toContain('data-testid="file-download"');
    expect(html).not.toContain('aria-label="Close file"');
    expect(html.match(/data-testid="file-viewer-menu"/g)).toHaveLength(1);
    expect(html).toContain('data-testid="ask-stub" data-target="new"');
    expect(html.indexOf('data-testid="file-viewer"')).toBeLessThan(html.indexOf('data-testid="ask-stub"'));
    expect(h.asks.at(-1)?.target).toEqual({ kind: "new", agentId: BOT });
  });

  it("a file with modes keeps them in the viewer's own h-11 row under the dock's header", () => {
    h.state = ready(
      fileItem({ name: "notes.md", contentType: "text/markdown", viewerKind: "markdown", readOnly: true }),
    );
    const { html } = renderDock(push());
    expect(html).toMatch(
      /<div class="flex h-11[^"]*border-b[^"]*"><button[^>]*data-testid="file-mode-source"/,
    );
    expect(html).not.toContain('data-testid="file-viewer-name"');
  });

  it("the phone sheet: no Open in window, no Collapse; the name is the sheet's title; Unpin and Close", () => {
    h.state = ready();
    const { html } = renderDock(sheet());
    expect(html).toMatch(/data-sheet-title=""[^>]*>contract-v2.pdf<\/h2>/);
    expect(html).toContain('data-testid="dock-open-files"');
    expect(html).not.toContain("dock-open-window");
    expect(html).not.toContain("dock-collapse");
    expect(html).toContain('data-testid="dock-unpin"');
    expect(html).toMatch(/aria-label="Close pinned file"[^>]*data-testid="dock-close"/);
    expect(h.menus.at(-1)?.ctx).toMatchObject({ host: "dock", windows: false });
  });

  it("unavailable: one sentence and Close, which clears the item", () => {
    const onUnpin = vi.fn();
    h.state = { source: null, adapters: {}, status: "unavailable" };
    const { html, view } = renderDock(push({ onUnpin }));
    expect(view.title).toBe("");
    expect(html).toContain("This file isn&#x27;t available anymore.");
    expect(html).toMatch(/data-testid="dock-unavailable-close"[^>]*>Close<\/button>/);
    expect(html).not.toContain('data-testid="file-viewer"');
    expect(html).not.toContain("dock-open-files");
    expect(html).not.toContain("file-viewer-menu");
    expect(html).toContain('data-testid="dock-close"');
    // The Close button runs the frame's unpin (the onClick is React's; the e2e presses it).
    const body = view.body(push({ onUnpin })) as ReactElement<{ onClose: () => void }>;
    body.props.onClose();
    expect(onUnpin).toHaveBeenCalledOnce();
  });

  it("an agent that is gone makes the pinned file unavailable too", () => {
    h.state = ready();
    const { html } = renderDock(push(), { ...AGENTS, bots: [] });
    expect(html).toContain("This file isn&#x27;t available anymore.");
  });

  it("a failed read says so with Try again; loading shows a spinner", () => {
    h.state = { source: null, adapters: {}, status: "error" };
    expect(renderDock(push()).html).toContain("Couldn&#x27;t open this file.");
    h.state = { source: null, adapters: {}, status: "loading" };
    const loading = renderDock(push()).html;
    expect(loading).toContain('aria-busy="true"');
    expect(loading).toContain('data-testid="dock-open-files"');
  });
});

// ---------------------------------------------------------------- Task 2: the file window (§ 3.3.3)

function renderWindow(agents: PersonalAgentsResponse | null = AGENTS) {
  return renderToStaticMarkup(
    <QueryClientProvider client={client(agents)}>
      <FileWindow locator={{ root: "saved", agentId: BOT, ref: SAVED }} />
    </QueryClientProvider>,
  );
}

describe("FileWindow: a file in its own window (§ 3.3.3, D-24, D-48)", () => {
  it("is titled by the file and its agent", () => {
    expect(fileWindowTitle("contract-v2.pdf", "Nova")).toBe("contract-v2.pdf — Nova files");
  });

  it("keeps an open Saved file live without the Files page", () => {
    h.state = ready();
    renderWindow();
    expect(h.savedLive).toHaveBeenCalledExactlyOnceWith({ enabled: true });
    renderToStaticMarkup(
      <QueryClientProvider client={client()}>
        <FileWindow locator={{ root: "sandbox", agentId: BOT, ref: "report.pdf" }} />
      </QueryClientProvider>,
    );
    expect(h.savedLive).toHaveBeenLastCalledWith({ enabled: false });
  });

  it("drops the file and agent names from the title on loss", () => {
    expect(fileWindowTitle(null, "Nova")).toBe("File");
    expect(fileWindowTitle("Review.html", null)).toBe("File");
  });

  it("a bare <main> named by the <h1> file name, with the agent colour on its 2 px top border", () => {
    h.state = ready();
    const html = renderWindow();
    const main = /<main[^>]*>/.exec(html)?.[0] ?? "";
    expect(main).toContain('data-testid="file-window"');
    expect(main).toContain("border-t-2");
    expect(main).toContain("h-dvh");
    expect(main).toContain("border-top-color:var(--agent-violet, var(--muted-foreground))");
    const labelledBy = /aria-labelledby="([^"]+)"/.exec(main)?.[1];
    expect(labelledBy).toBeTruthy();
    expect(html).toMatch(new RegExp(`<h1[^>]*id="${labelledBy}"[^>]*>contract-v2.pdf</h1>`));
    expect(html).toMatch(/<section[^>]*data-testid="file-viewer"[^>]*data-host="window"/);
    // The viewer's caption and its actions: no Close in the window.
    expect(html).toContain(">Uploads<");
    expect(html).toContain('data-testid="file-viewer-menu"');
    expect(html).not.toContain('aria-label="Close file"');
    // Nothing of the shell: no dock, rail or pinned button.
    for (const id of ["right-dock", "app-rail", "pinned-chat-button", "dock-header"]) {
      expect(html).not.toContain(`data-testid="${id}"`);
    }
    expect(html).toContain('data-testid="ask-stub" data-target="new"');
  });

  it("its menu offers neither Open in window nor Open in panel", () => {
    h.state = ready();
    renderWindow();
    const ctx = h.menus.at(-1)?.ctx as FileHostContext;
    expect(ctx).toMatchObject({ host: "window", inViewer: true, windows: false, openedFrom: null });
    const ids = fileActions(fileItem(), ctx).map((a) => a.id);
    expect(ids).not.toContain("window");
    expect(ids).not.toContain("panel");
    expect(ids).not.toContain("open");
    expect(ids).toContain("download");
  });

  it("Ask's Open chat opens in the opener", () => {
    h.state = ready();
    renderWindow();
    expect(typeof h.asks.at(-1)?.onOpenChat).toBe("function");
  });

  it("a file that is gone or unreadable shows the unavailable state, without Back to Files", () => {
    h.state = { source: null, adapters: {}, status: "unavailable" };
    const html = renderWindow();
    expect(html).toContain('data-testid="file-window"');
    expect(html).toContain('data-testid="files-unavailable"');
    expect(html).toContain("This file isn&#x27;t available");
    expect(html).toContain("It may have been deleted or moved, or you can&#x27;t open it.");
    expect(html).not.toContain("Back to Files");
    expect(html).not.toContain('data-testid="file-viewer"');
  });

  it("windowFileRef gives the file of a ?window=1 Files URL, never a folder or a plain page", () => {
    const page = filesPath(BOT, "saved", SAVED);
    expect(windowFileRef(page, "1")).toEqual({ root: "saved", agentId: BOT, ref: SAVED });
    expect(windowFileRef(page, null)).toBeNull();
    expect(windowFileRef(filesPath(BOT, "saved", "contracts/"), "1")).toBeNull();
    expect(windowFileRef(`/agent/c/${SAVED}`, "1")).toBeNull();
  });

  it("the app layout renders the file window for a file's ?window=1 route, the chat window for a chat's", () => {
    h.state = ready();
    const qc = client();
    const layout = () =>
      renderToStaticMarkup(
        <QueryClientProvider client={qc}>
          <AppLayout>
            <p>page</p>
          </AppLayout>
        </QueryClientProvider>,
      );
    nav.pathname = filesPath(BOT, "saved", SAVED);
    nav.search = "window=1";
    const file = layout();
    expect(file).toContain('data-testid="file-window"');
    expect(file).not.toContain("app-shell-stub");
    expect(file).not.toContain("agent-window-stub");

    const chat = "01a11635-d6e7-7c87-9f17-0000000000c1";
    nav.pathname = `/agent/c/${chat}`;
    const chatWindow = layout();
    expect(chatWindow).toContain(`data-testid="agent-window-stub" data-chat="${chat}"`);
    expect(chatWindow).not.toContain("file-window");

    nav.pathname = filesPath(BOT, "saved", SAVED);
    nav.search = "";
    expect(layout()).toContain('data-testid="app-shell-stub"');
  });
});

describe("links open in the opener (07.23 behaviour, shared)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("a link of this app navigates and focuses the window that opened this one", () => {
    const assign = vi.fn();
    const focus = vi.fn();
    const open = vi.fn();
    vi.stubGlobal("window", { opener: { closed: false, location: { assign }, focus }, open });
    openInOpener("https://ocw.test/agent/x/c/y");
    expect(assign).toHaveBeenCalledWith("https://ocw.test/agent/x/c/y");
    expect(focus).toHaveBeenCalledOnce();
    expect(open).not.toHaveBeenCalled();
  });

  it("without a reachable opener it opens a new tab, never this window", () => {
    const open = vi.fn();
    vi.stubGlobal("window", { opener: null, open });
    openInOpener("https://ocw.test/agent/x/c/y");
    expect(open).toHaveBeenCalledWith("https://ocw.test/agent/x/c/y", "_blank", "noopener");
  });
});
