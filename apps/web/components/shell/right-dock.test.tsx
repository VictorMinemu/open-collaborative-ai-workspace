import type { AgentChatSummary, OnboardingState, PersonalAgentsResponse } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentChatHeader } from "@/components/agent/agent-chat-header";
import { agentChatMenuItems, agentChatMenuTestId } from "@/components/agent/agent-chat-menu";
import type { Typer } from "@/components/chat/typing";
import { agentKeys } from "@/lib/agent-queries";
import type { FileItem } from "@/lib/file-actions";
import { filesPath } from "@/lib/file-refs";
import type { FileSourceState } from "@/lib/file-sources";
import { memoryKeys } from "@/lib/memory-queries";
import { onboardingKeys } from "@/lib/onboarding-queries";
import { DEFAULT_DOCK_PREFS, type DockItem, dockOnLoad } from "@/lib/right-dock";
import {
  applyDockSeparatorKey,
  dockActions,
  PinnedChatButton,
  RightDock,
  RightDockProvider,
} from "./right-dock";
import { mergeShellPrefs, useShellPrefs } from "./shell-context";

/**
 * 07.23-30 Task 1 (D-06, U-2; UI-SPEC § 5.1, § 7.1, § 7.3, § 7.5): Pin to the right puts a chat in the one right dock of
 * the shell, which stays while the person works elsewhere and is remembered per browser. Static markup in node: the
 * dock's frame, header and body (the chat body itself is stubbed: it has its own tests), the header's pressed state, the
 * same-chat rule and the persisted prefs.
 */

const path = vi.hoisted(() => ({ current: "/chat" }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => path.current,
  useSearchParams: () => new URLSearchParams(),
}));
// The body owns the typing state; the stub hands its header what the real body would (07.23-32).
const body = vi.hoisted(() => ({ typers: [] as Typer[] }));
vi.mock("@/components/chat/private-bot-chat-view", () => ({
  PrivateBotChatView: (p: {
    conversationId: string;
    variant?: string;
    autoFocus?: boolean;
    bot: { name: string };
    header?: ReactNode | ((ctx: { typers: readonly Typer[] }) => ReactNode);
  }) => (
    <>
      {typeof p.header === "function" ? p.header({ typers: body.typers }) : null}
      <div
        data-testid="dock-body"
        data-variant={p.variant}
        data-conversation={p.conversationId}
        data-autofocus={String(p.autoFocus)}
        data-bot={p.bot.name}
      />
    </>
  ),
}));

// 07.25-32: a pinned file's source (the hook has its own tests) and the shared viewer (its own suite) are stubbed.
const files = vi.hoisted(() => ({ state: { source: null, adapters: {}, status: "loading" } as unknown }));
vi.mock("@/lib/file-sources", () => ({ useFileSource: () => files.state }));
vi.mock("@/components/files/file-viewer", () => ({
  FileViewer: (p: { host: string; source: { item: { name: string } } }) => (
    <section data-testid="file-viewer" data-host={p.host} data-name={p.source.item.name} />
  ),
}));

const BOT = "01a11635-d6e7-7c87-9f17-0000000000b1";
const CHAT = "01a11635-d6e7-7c87-9f17-0000000000c1";
const ITEM: DockItem = { kind: "agent_chat", conversationId: CHAT, agentId: BOT };
const EVENT = "01a11635-d6e7-7c87-9f17-0000000000e1";

const AGENTS: PersonalAgentsResponse = {
  bots: [
    {
      id: BOT,
      name: "Nova",
      avatarUrl: null,
      color: "violet",
      status: "ready",
      dmId: null,
      unreadChats: 0,
    },
  ],
  max: 3,
  canCreate: true,
};

function chatRow(over: Partial<AgentChatSummary> = {}): AgentChatSummary {
  return {
    id: CHAT,
    agentId: BOT,
    title: "Morning summary",
    titleSource: "agent",
    emoji: "calendar",
    pinnedAt: null,
    archived: false,
    lastActivityAt: "2026-12-09T08:00:00.000Z",
    unread: false,
    running: false,
    openedByAgent: false,
    isFirstChat: false,
    ...over,
  };
}

function render(
  node: ReactNode,
  {
    pathname = "/chat",
    agents = AGENTS,
    chat = chatRow(),
    viewport = 1440,
    onboarding = { status: null, conversationId: null, offered: false },
  }: {
    pathname?: string;
    agents?: PersonalAgentsResponse;
    chat?: AgentChatSummary | null;
    viewport?: number;
    /** Phase 35 (D-17): the agent's interview; by default it has none (no row, no gate). */
    onboarding?: OnboardingState | "pending";
  } = {},
) {
  path.current = pathname;
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(agentKeys.personal, agents);
  if (chat) qc.setQueryData(agentKeys.chat(CHAT), chat);
  if (onboarding !== "pending") qc.setQueryData(onboardingKeys.state(BOT), onboarding);
  // D-20: no personal memory scope yet, so no confirmed profile (the first interview gates).
  qc.setQueryData(memoryKeys.scopes, { scopes: [] });
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <RightDockProvider serverViewport={viewport}>{node}</RightDockProvider>
    </QueryClientProvider>,
  );
}

const pin = (over: Partial<typeof DEFAULT_DOCK_PREFS> = {}) =>
  useShellPrefs.setState({ dock: { ...DEFAULT_DOCK_PREFS, item: ITEM, ...over } });

afterEach(() => {
  useShellPrefs.setState({ dock: DEFAULT_DOCK_PREFS });
});

describe("Pin to the right in the chat header (§ 5.1)", () => {
  const agent = { id: BOT, name: "Nova", color: "violet" };

  it("is an unpressed toggle while the chat is not in the dock", () => {
    const html = render(<AgentChatHeader agent={agent} chat={chatRow()} backHref={null} />, {
      pathname: `/agent/${BOT}/c/${CHAT}`,
    });
    expect(html).toMatch(/<button[^>]*aria-pressed="false"[^>]*data-testid="agent-pin-right"/);
    expect(html).toMatch(/aria-label="Pin to the right"[^>]*data-testid="agent-pin-right"/);
  });

  it("is pressed and reads Unpin from the right while it is the dock's chat", () => {
    pin();
    const html = render(<AgentChatHeader agent={agent} chat={chatRow()} backHref={null} />, {
      pathname: `/agent/${BOT}/c/${CHAT}`,
    });
    expect(html).toMatch(/<button[^>]*aria-pressed="true"[^>]*data-testid="agent-pin-right"/);
    expect(html).toMatch(/aria-label="Unpin from the right"[^>]*data-testid="agent-pin-right"/);
  });

  it("another chat in the dock leaves this one unpressed", () => {
    pin({ item: { ...ITEM, conversationId: "01a11635-d6e7-7c87-9f17-0000000000c2" } });
    const html = render(<AgentChatHeader agent={agent} chat={chatRow()} backHref={null} />, {
      pathname: `/agent/${BOT}/c/${CHAT}`,
    });
    expect(html).toMatch(/aria-pressed="false"[^>]*data-testid="agent-pin-right"/);
  });

  it("is not offered outside the shell (no dock: the window, tests)", () => {
    path.current = `/agent/${BOT}/c/${CHAT}`;
    const qc = new QueryClient();
    const html = renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <AgentChatHeader agent={agent} chat={chatRow()} backHref={null} />
      </QueryClientProvider>,
    );
    expect(html).not.toContain("agent-pin-right");
  });
});

describe("Pin to the right as a chat menu row (below 768, § 5.2)", () => {
  const noop = () => undefined;
  const base = { togglePin: noop, rename: noop, emoji: noop, toggleUnread: noop, toggleArchive: noop };
  const row = { pinnedAt: null, unread: false, archived: false };

  it("comes after Mark as unread with Archive first", () => {
    const items = agentChatMenuItems(row, { ...base, pinRight: { pinned: false, toggle: noop } });
    expect(items.map((i) => i.id)).toEqual(["archive", "pin", "rename", "emoji", "unread", "pin-right"]);
    expect(items[5]?.label).toBe("Pin to the right");
    expect(items[5]?.separatorBefore).toBe(false);
    expect(agentChatMenuTestId("agent-chat", "pin-right")).toBe("agent-chat-pin-right");
  });

  it("reads Unpin from the right while the chat is the dock's", () => {
    const items = agentChatMenuItems(row, { ...base, pinRight: { pinned: true, toggle: noop } });
    expect(items.find((i) => i.id === "pin-right")?.label).toBe("Unpin from the right");
  });

  it("is absent where it is not offered (the row menu, the window)", () => {
    expect(agentChatMenuItems(row, base).map((i) => i.id)).not.toContain("pin-right");
  });
});

describe("the dock (§ 7.1, § 7.3)", () => {
  it("renders nothing without an item", () => {
    expect(render(<RightDock />)).toBe("");
  });

  it("follows the person to Chat: a push dock with the chat's header and the compact chat body", () => {
    pin();
    const html = render(<RightDock />, { pathname: "/chat" });
    expect(html).toMatch(/<aside[^>]*aria-label="Pinned chat: Morning summary"/);
    expect(html).toContain('id="right-dock"');
    expect(html).toContain('data-testid="right-dock"');
    expect(html).toContain('data-kind="agent_chat"');
    expect(html).toContain('data-mode="push"');
    // Width from prefs, the agent colour on the 2 px top border.
    expect(html).toMatch(/style="[^"]*width:400px/);
    expect(html).toContain("border-t-2");
    expect(html).toContain("border-top-color:var(--agent-violet, var(--muted-foreground))");
    // Header: emoji tile, title, agent caption, Open in My Alter, Collapse, Close.
    expect(html).toContain('data-chat-icon="calendar"');
    expect(html).toContain(">Morning summary<");
    expect(html).toContain(">Nova<");
    expect(html).toMatch(
      new RegExp(
        `aria-label="Open in My Alter"[^>]*data-testid="dock-open-agent"[^>]*href="/agent/${BOT}/c/${CHAT}"`,
      ),
    );
    expect(html).toMatch(/aria-label="Collapse"[^>]*aria-expanded="true"[^>]*data-testid="dock-collapse"/);
    expect(html).toMatch(/aria-label="Close pinned chat"[^>]*data-testid="dock-close"/);
    // Body: the shared private chat body in its dock variant, never taking focus.
    expect(html).toMatch(
      new RegExp(
        `data-testid="dock-body" data-variant="dock" data-conversation="${CHAT}" data-autofocus="false"`,
      ),
    );
  });

  it("stays on Work Zone and on another agent chat", () => {
    pin();
    expect(render(<RightDock />, { pathname: "/work-zone" })).toContain('data-testid="right-dock"');
    expect(
      render(<RightDock />, { pathname: `/agent/${BOT}/c/01a11635-d6e7-7c87-9f17-0000000000c2` }),
    ).toContain('data-testid="right-dock"');
  });

  it("is not rendered while the main view shows the same chat (U-2)", () => {
    pin();
    expect(render(<RightDock />, { pathname: `/agent/${BOT}/c/${CHAT}` })).toBe("");
    expect(render(<RightDock />, { pathname: `/agent/c/${CHAT}` })).toBe("");
  });

  it("a chat that isn't available anymore says so, with Close", () => {
    pin();
    const html = render(<RightDock />, { agents: { ...AGENTS, bots: [] } });
    expect(html).toContain("This chat isn&#x27;t available anymore.");
    expect(html).toMatch(/data-testid="dock-unavailable-close"[^>]*>Close<\/button>/);
    expect(html).not.toContain('data-testid="dock-body"');
  });

  it("a chat of another agent is not shown as this one's", () => {
    pin();
    const html = render(<RightDock />, {
      chat: chatRow({ agentId: "01a11635-d6e7-7c87-9f17-0000000000b9" }),
    });
    expect(html).toContain("This chat isn&#x27;t available anymore.");
  });
});

describe("pin, close and remember (§ 7.5)", () => {
  it("pin puts the chat in the dock, expanded; pinning another replaces it; unpin clears it", () => {
    useShellPrefs.setState({
      dock: { ...DEFAULT_DOCK_PREFS, collapsed: true, autoCollapsed: true, width: 512 },
    });
    dockActions.pin(ITEM);
    expect(useShellPrefs.getState().dock).toEqual({
      item: ITEM,
      width: 512,
      collapsed: false,
      autoCollapsed: false,
    });
    const other: DockItem = { ...ITEM, conversationId: "01a11635-d6e7-7c87-9f17-0000000000c2" };
    dockActions.pin(other);
    expect(useShellPrefs.getState().dock.item).toEqual(other);
    dockActions.unpin();
    expect(useShellPrefs.getState().dock.item).toBeNull();
    expect(useShellPrefs.getState().dock.width).toBe(512);
  });

  it("keeps narrow and wide navigation preferences independent", () => {
    const previous = useShellPrefs.getState();
    try {
      useShellPrefs.setState({ railCollapsed: false, narrowRailExpanded: false });
      previous.toggleRail(true);
      expect(useShellPrefs.getState()).toMatchObject({ narrowRailExpanded: true, railCollapsed: false });
      previous.toggleRail(false);
      expect(useShellPrefs.getState()).toMatchObject({ narrowRailExpanded: true, railCollapsed: true });
      expect(mergeShellPrefs({ narrowRailExpanded: true }, previous).narrowRailExpanded).toBe(true);
      expect(mergeShellPrefs({ narrowRailExpanded: "yes" }, previous).narrowRailExpanded).toBe(
        previous.narrowRailExpanded,
      );
    } finally {
      useShellPrefs.setState(previous);
    }
  });

  it("a reload restores the item and the width; corrupt values fall back", () => {
    const current = useShellPrefs.getState();
    const restored = mergeShellPrefs(
      { railCollapsed: true, dock: { item: ITEM, width: 480, collapsed: false, autoCollapsed: false } },
      current,
    );
    expect(restored.railCollapsed).toBe(true);
    expect(restored.dock).toEqual({ item: ITEM, width: 480, collapsed: false, autoCollapsed: false });
    expect(typeof restored.toggleRail).toBe("function");

    expect(mergeShellPrefs({ dock: { item: { kind: "nope" }, width: "x" } }, current).dock).toEqual(
      DEFAULT_DOCK_PREFS,
    );
    expect(mergeShellPrefs("garbage", current).dock).toEqual(DEFAULT_DOCK_PREFS);
    expect(mergeShellPrefs(undefined, current).railCollapsed).toBe(current.railCollapsed);
  });
});

// ---------------------------------------------------------------- Task 3: Open in a window

describe("Open in a window (§ 5.1, § 7.3, § 7.6)", () => {
  it("is in the chat header from 768 px, after Pin to the right", () => {
    const html = render(
      <AgentChatHeader agent={{ id: BOT, name: "Nova", color: "violet" }} chat={chatRow()} backHref={null} />,
      { pathname: `/agent/${BOT}/c/${CHAT}` },
    );
    expect(html).toMatch(/aria-label="Open in a window"[^>]*data-testid="agent-open-window"/);
    expect(html.indexOf("agent-pin-right")).toBeLessThan(html.indexOf("agent-open-window"));
    expect(html.indexOf("agent-open-window")).toBeLessThan(html.indexOf("agent-chat-menu-button"));
  });

  it("is in the dock's header, after Open in My Alter", () => {
    pin();
    const html = render(<RightDock />);
    expect(html).toMatch(/aria-label="Open in a window"[^>]*data-testid="dock-open-window"/);
    expect(html.indexOf("dock-open-agent")).toBeLessThan(html.indexOf("dock-open-window"));
    expect(html.indexOf("dock-open-window")).toBeLessThan(html.indexOf("dock-collapse"));
  });
});

// ---------------------------------------------------------------- Task 2: resize, collapse, overlay, sheet

describe("the separator (§ 7.4, WAI-ARIA window splitter)", () => {
  it("is a focusable vertical separator valued by the dock's width", () => {
    pin();
    const html = render(<RightDock />);
    const sep = html.match(/<div[^>]*role="separator"[^>]*>/)?.[0] ?? "";
    expect(sep).toContain('aria-orientation="vertical"');
    expect(sep).toContain('aria-controls="right-dock"');
    expect(sep).toContain('aria-label="Resize pinned chat"');
    expect(sep).toContain('aria-valuenow="400"');
    expect(sep).toContain('aria-valuemin="320"');
    expect(sep).toContain('aria-valuemax="720"');
    expect(sep).toContain('aria-valuetext="400 pixels wide"');
    expect(sep).toContain('tabindex="0"');
    expect(sep).toContain('data-testid="dock-separator"');
    const landmark = html.match(/<aside[^>]*aria-label="Pinned chat:[^"]*"[^>]*>[\s\S]*?<\/aside>/)?.[0];
    expect(landmark).toMatch(/^<aside\b[^>]*data-testid="right-dock"[^>]*>/u);
    expect(landmark).toContain('data-testid="dock-separator"');
    expect(landmark).toContain(' id="right-dock"');
    expect(sep).toContain("cursor-col-resize");
    // The separator comes before the panel it controls (moving it left widens the dock).
    expect(html.indexOf('role="separator"')).toBeLessThan(html.indexOf(' id="right-dock"'));
  });

  it("ArrowLeft three times widens to 448 and saves; End is the maximum; Home the minimum", () => {
    pin();
    const key = (k: string, shift = false) => {
      const { width, collapsed } = useShellPrefs.getState().dock;
      return applyDockSeparatorKey(k, shift, { width, collapsed, viewport: 1440 });
    };
    expect(key("ArrowLeft")).toBe(true);
    key("ArrowLeft");
    key("ArrowLeft");
    expect(useShellPrefs.getState().dock.width).toBe(448);
    expect(render(<RightDock />)).toContain('aria-valuetext="448 pixels wide"');
    key("End");
    expect(useShellPrefs.getState().dock.width).toBe(720);
    key("ArrowRight", true);
    expect(useShellPrefs.getState().dock.width).toBe(656);
    key("Home");
    expect(useShellPrefs.getState().dock.width).toBe(320);
  });

  it("Enter collapses the dock to its strip; other keys are left to the page", () => {
    pin();
    expect(applyDockSeparatorKey("Enter", false, { width: 400, collapsed: false, viewport: 1440 })).toBe(
      true,
    );
    expect(useShellPrefs.getState().dock.collapsed).toBe(true);
    expect(useShellPrefs.getState().dock.autoCollapsed).toBe(false);
    expect(applyDockSeparatorKey("Tab", false, { width: 400, collapsed: true, viewport: 1440 })).toBe(false);
    expect(applyDockSeparatorKey("ArrowUp", false, { width: 400, collapsed: true, viewport: 1440 })).toBe(
      false,
    );
  });
});

describe("the collapsed strip (§ 7.4)", () => {
  it("shows the chat's tile to expand it and Close, without the region", () => {
    pin({ collapsed: true });
    const html = render(<RightDock />);
    expect(html).toContain('data-testid="dock-collapsed"');
    expect(html).toMatch(
      /aria-label="Show pinned chat: Morning summary"[^>]*aria-expanded="false"[^>]*data-testid="dock-expand"/,
    );
    expect(html).toMatch(/aria-label="Close pinned chat"[^>]*data-testid="dock-close"/);
    expect(html).toContain('data-chat-icon="calendar"');
    expect(html).not.toContain('data-testid="right-dock"');
    expect(html).not.toContain('role="separator"');
    expect(html).not.toContain("dock-unread");
  });

  it("an 8 px agent-colour dot tells of new messages while collapsed", () => {
    pin({ collapsed: true });
    const html = render(<RightDock />, { chat: chatRow({ unread: true }) });
    expect(html).toMatch(/aria-label="Show pinned chat: Morning summary \(new messages\)"/);
    expect(html).toMatch(/data-testid="dock-unread"[^>]*style="background-color:var\(--agent-violet/);
  });

  it("an automatic collapse (thread panel) shows the same strip", () => {
    pin({ collapsed: true, autoCollapsed: true });
    expect(render(<RightDock />)).toContain('data-testid="dock-collapsed"');
  });
});

describe("768-1279: an overlay of the page's right edge (§ 7.2, U-3)", () => {
  it("overlays without reflowing the page", () => {
    pin();
    const html = render(<RightDock />, { viewport: 1024 });
    expect(html).toContain('data-mode="overlay"');
    expect(html).toMatch(/class="absolute inset-y-0 right-0 z-30 flex shadow-xl"/);
    expect(html).toContain('aria-valuemax="512"');
  });

  it("its strip overlays the right edge too", () => {
    pin({ collapsed: true });
    expect(render(<RightDock />, { viewport: 1024 })).toMatch(
      /data-testid="dock-collapsed"[^>]*class="[^"]*absolute/,
    );
  });

  it("starts collapsed on load; push and the sheet keep their state", () => {
    const open = { ...DEFAULT_DOCK_PREFS, item: ITEM };
    expect(dockOnLoad(open, "overlay")).toEqual({ ...open, collapsed: true });
    expect(dockOnLoad(open, "push")).toBe(open);
    expect(dockOnLoad(open, "sheet")).toBe(open);
    expect(dockOnLoad(DEFAULT_DOCK_PREFS, "overlay")).toBe(DEFAULT_DOCK_PREFS);
  });
});

describe("below 768: the pinned chat button and the sheet (§ 7.8)", () => {
  it("the top bar's button opens the pinned chat, with the agent-colour dot", () => {
    pin();
    const html = render(<PinnedChatButton />, { viewport: 390 });
    expect(html).toMatch(
      /aria-label="Open pinned chat: Morning summary"[^>]*data-testid="pinned-chat-button"/,
    );
    expect(html).toMatch(/data-testid="pinned-chat-button"[^>]*class="[^"]*\bsize-11\b/u);
    expect(html).toContain("background-color:var(--agent-violet");
  });

  it("is absent without a pinned chat and while the Agent section shows that chat", () => {
    expect(render(<PinnedChatButton />, { viewport: 390 })).toBe("");
    pin();
    expect(render(<PinnedChatButton />, { viewport: 390, pathname: `/agent/${BOT}/c/${CHAT}` })).toBe("");
  });

  it("the dock itself is the closed sheet (nothing beside the page)", () => {
    pin();
    const html = render(<RightDock />, { viewport: 390 });
    expect(html).not.toContain('data-testid="dock-separator"');
    expect(html).not.toContain('data-testid="dock-collapsed"');
  });
});

describe("the dock's activity strip (07.23-32, § 7.3)", () => {
  afterEach(() => {
    body.typers = [];
  });

  it("while Nova works: a strip under the dock header with Stop at its end", () => {
    pin();
    body.typers = [
      {
        kind: "agent",
        id: BOT,
        name: "Nova",
        threadRootId: null,
        eventId: EVENT,
        requesterUserId: null,
        expiresAt: Date.now() + 12_000,
      },
    ];
    const html = render(<RightDock />, { pathname: "/chat" });
    const strip = /<div[^>]*data-testid="agent-activity"[^>]*>/.exec(html)?.[0] ?? "";
    expect(strip).toContain('data-variant="strip"');
    expect(strip).toMatch(/class="[^"]*\bh-9\b[^"]*\bmax-lg:h-11\b/);
    expect(html.indexOf('data-testid="dock-close"')).toBeLessThan(
      html.indexOf('data-testid="agent-activity"'),
    );
    expect(html).toMatch(/data-testid="turn-stop"[^>]*aria-label="Stop Nova"/);
    expect(html.match(/data-testid="turn-stop"/g)).toHaveLength(1);
  });

  it("idle: no strip", () => {
    pin();
    expect(render(<RightDock />, { pathname: "/chat" })).not.toContain("agent-activity");
  });
});

// ---------------------------------------------------------------- 07.25-32: a pinned file (D-24, UI-SPEC § 3.3.2)

describe("a pinned file: the frame's labels per § 3.3.2, the chat's unchanged", () => {
  const SAVED = "01a11635-d6e7-7c87-9f17-0000000000f1";
  const FILE_ITEM: DockItem = { kind: "file", root: "saved", ref: SAVED, agentId: BOT };
  const fileItem: FileItem = {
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
  };
  const ready: FileSourceState = {
    status: "ready",
    adapters: {},
    source: {
      item: fileItem,
      readText: async () => ({ text: "", version: 1 }),
      readBytes: async () => new Blob([]),
    },
  };
  const pinFile = (over: Partial<typeof DEFAULT_DOCK_PREFS> = {}) =>
    useShellPrefs.setState({ dock: { ...DEFAULT_DOCK_PREFS, item: FILE_ITEM, ...over } });

  afterEach(() => {
    files.state = { source: null, adapters: {}, status: "loading" };
  });

  it("chat labels unchanged: region, separator, strip, close and the phone button still read chat", () => {
    pin();
    const open = render(<RightDock />);
    expect(open).toMatch(/<aside[^>]*aria-label="Pinned chat: Morning summary"/);
    expect(open).toContain('aria-label="Resize pinned chat"');
    expect(open).toMatch(/aria-label="Close pinned chat"[^>]*data-testid="dock-close"/);
    pin({ collapsed: true });
    const strip = render(<RightDock />);
    expect(strip).toMatch(/aria-label="Show pinned chat: Morning summary"/);
    expect(strip).toMatch(/aria-label="Close pinned chat"[^>]*data-testid="dock-close"/);
    pin();
    expect(render(<PinnedChatButton />, { viewport: 390 })).toMatch(
      /aria-label="Open pinned chat: Morning summary"/,
    );
  });

  it("file labels per § 3.3.2: the push dock, its separator and its header", () => {
    files.state = ready;
    pinFile();
    const html = render(<RightDock />, { pathname: "/chat" });
    expect(html).toMatch(/<aside[^>]*aria-label="Pinned file: contract-v2.pdf"/);
    expect(html).toContain('data-kind="file"');
    expect(html).toContain("border-top-color:var(--agent-violet, var(--muted-foreground))");
    expect(html).toContain('aria-label="Resize pinned file"');
    expect(html).toMatch(/aria-label="Close pinned file"[^>]*data-testid="dock-close"/);
    expect(html).toMatch(/data-testid="file-viewer" data-host="dock" data-name="contract-v2.pdf"/);
    expect(html).not.toContain("Pinned chat");
  });

  it("the collapsed strip shows the type tile, its own name and no unread dot", () => {
    files.state = ready;
    pinFile({ collapsed: true });
    const html = render(<RightDock />);
    expect(html).toMatch(
      /aria-label="Show pinned file: contract-v2.pdf"[^>]*aria-expanded="false"[^>]*data-testid="dock-expand"/,
    );
    expect(html).toMatch(/data-testid="dock-expand"[^>]*class="[^"]*\bbg-muted\b/);
    expect(html).toContain('data-testid="dock-tile"');
    expect(html).not.toContain("dock-unread");
    expect(html).not.toContain("📄");
    expect(html).toMatch(/aria-label="Close pinned file"[^>]*data-testid="dock-close"/);
  });

  it("the phone top bar button opens the pinned file", () => {
    files.state = ready;
    pinFile();
    expect(render(<PinnedChatButton />, { viewport: 390 })).toMatch(
      /aria-label="Open pinned file: contract-v2.pdf"[^>]*data-testid="pinned-chat-button"/,
    );
  });

  it("same item: the dock and the phone button hide while the Files page shows that file (R4)", () => {
    files.state = ready;
    pinFile();
    const page = filesPath(BOT, "saved", SAVED);
    expect(render(<RightDock />, { pathname: page })).toBe("");
    expect(render(<PinnedChatButton />, { viewport: 390, pathname: page })).toBe("");
    expect(render(<RightDock />, { pathname: filesPath(BOT, "saved") })).toContain('data-kind="file"');
  });

  it("a pinned file that is gone or no longer readable says so, with Close", () => {
    files.state = { source: null, adapters: {}, status: "unavailable" };
    pinFile();
    const html = render(<RightDock />);
    expect(html).toMatch(/<aside[^>]*aria-label="Pinned file"/);
    expect(html).toContain("This file isn&#x27;t available anymore.");
    expect(html).toMatch(/data-testid="dock-unavailable-close"[^>]*>Close<\/button>/);
    expect(html).not.toContain('data-testid="file-viewer"');
  });
});

describe("the dock while the agent's interview runs (35-19, D-17)", () => {
  const DM = "01a11635-d6e7-7c87-9f17-0000000000c9";

  it("shows the gate notice instead of another chat, its action a link to the stage", () => {
    pin();
    const html = render(<RightDock />, {
      onboarding: { status: "running", conversationId: DM, offered: false },
    });
    expect(html).toContain('data-testid="interview-gate-notice"');
    expect(html).toContain("Finish the interview to use its other chats.");
    const action = html.match(/<a[^>]*data-testid="interview-gate-continue"[^>]*>/)?.[0] ?? "";
    expect(action).toContain(`href="/agent/${BOT}/welcome"`);
    expect(html).not.toContain('data-testid="dock-body"');
  });

  it("opens the interview conversation itself normally", () => {
    pin();
    const html = render(<RightDock />, {
      onboarding: { status: "running", conversationId: CHAT, offered: false },
    });
    expect(html).toContain('data-testid="dock-body"');
    expect(html).not.toContain("interview-gate-notice");
  });

  it("waits on a pending read with the dock's spinner, and opens for an ended interview", () => {
    pin();
    const pending = render(<RightDock />, { onboarding: "pending" });
    expect(pending).not.toContain('data-testid="dock-body"');
    expect(pending).toContain("aria-busy");
    for (const status of ["done", "skipped"] as const)
      expect(render(<RightDock />, { onboarding: { status, conversationId: DM, offered: false } })).toContain(
        'data-testid="dock-body"',
      );
  });
});
