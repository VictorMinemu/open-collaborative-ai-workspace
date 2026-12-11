import type { PersonalAgentsResponse } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DockChrome, DockView } from "@/components/shell/dock-content";
import { agentKeys } from "@/lib/agent-queries";
import type { FileHostContext, FileItem } from "@/lib/file-actions";
import { filesPath } from "@/lib/file-refs";
import type { FileSourceState } from "@/lib/file-sources";
import type { DockItem } from "@/lib/right-dock";
import { FileDock } from "./file-dock";

/**
 * 07.25-32 (D-24, D-48; UI-SPEC § 3.3.2, § 3.3.3): a file pinned in the right dock and a file in its own window. Static
 * markup in node. The file's source (`useFileSource`, its own suite), the ⋯ menu and the Ask composer are recorded with
 * their props; the shared viewer renders for real (a PDF: its body is the lazily loaded viewer's skeleton).
 */

const nav = vi.hoisted(() => ({ pathname: "/chat", push: vi.fn() }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: nav.push, replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => nav.pathname,
  useSearchParams: () => new URLSearchParams(),
}));

const h = vi.hoisted(() => ({
  state: { source: null, adapters: {}, status: "loading" } as unknown,
  locators: [] as unknown[],
  menus: [] as Array<{ item: unknown; ctx: unknown }>,
  asks: [] as Array<Record<string, unknown>>,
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
  h.state = { source: null, adapters: {}, status: "loading" };
  h.locators.length = 0;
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
