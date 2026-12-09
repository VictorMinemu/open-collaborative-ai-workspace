import type { AgentChatSummary, PersonalAgentsResponse } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentChatHeader } from "@/components/agent/agent-chat-header";
import { agentKeys } from "@/lib/agent-queries";
import { DEFAULT_DOCK_PREFS, type DockItem } from "@/lib/right-dock";
import { dockActions, RightDock, RightDockProvider } from "./right-dock";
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
vi.mock("@/components/chat/private-bot-chat-view", () => ({
  PrivateBotChatView: (p: { conversationId: string; variant?: string; autoFocus?: boolean; bot: { name: string } }) => (
    <div
      data-testid="dock-body"
      data-variant={p.variant}
      data-conversation={p.conversationId}
      data-autofocus={String(p.autoFocus)}
      data-bot={p.bot.name}
    />
  ),
}));

const BOT = "01a11635-d6e7-7c87-9f17-0000000000b1";
const CHAT = "01a11635-d6e7-7c87-9f17-0000000000c1";
const ITEM: DockItem = { kind: "agent_chat", conversationId: CHAT, agentId: BOT };

const AGENTS: PersonalAgentsResponse = {
  bots: [
    {
      id: BOT,
      name: "Nova",
      avatarUrl: null,
      color: "violet",
      status: "active",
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
  }: { pathname?: string; agents?: PersonalAgentsResponse; chat?: AgentChatSummary | null } = {},
) {
  path.current = pathname;
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(agentKeys.personal, agents);
  if (chat) qc.setQueryData(agentKeys.chat(CHAT), chat);
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <RightDockProvider>{node}</RightDockProvider>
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
    // Header: emoji tile, title, agent caption, Open in Agent, Collapse, Close.
    expect(html).toContain("📅");
    expect(html).toContain(">Morning summary<");
    expect(html).toContain(">Nova<");
    expect(html).toMatch(
      new RegExp(`href="/agent/${BOT}/c/${CHAT}"[^>]*aria-label="Open in Agent"[^>]*data-testid="dock-open-agent"`),
    );
    expect(html).toMatch(/aria-label="Collapse"[^>]*aria-expanded="true"[^>]*data-testid="dock-collapse"/);
    expect(html).toMatch(/aria-label="Close pinned chat"[^>]*data-testid="dock-close"/);
    // Body: the shared private chat body in its dock variant, never taking focus.
    expect(html).toMatch(
      new RegExp(`data-testid="dock-body" data-variant="dock" data-conversation="${CHAT}" data-autofocus="false"`),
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
    const html = render(<RightDock />, { chat: chatRow({ agentId: "01a11635-d6e7-7c87-9f17-0000000000b9" }) });
    expect(html).toContain("This chat isn&#x27;t available anymore.");
  });
});

describe("pin, close and remember (§ 7.5)", () => {
  it("pin puts the chat in the dock, expanded; pinning another replaces it; unpin clears it", () => {
    useShellPrefs.setState({ dock: { ...DEFAULT_DOCK_PREFS, collapsed: true, autoCollapsed: true, width: 512 } });
    dockActions.pin(ITEM);
    expect(useShellPrefs.getState().dock).toEqual({ item: ITEM, width: 512, collapsed: false, autoCollapsed: false });
    const other: DockItem = { ...ITEM, conversationId: "01a11635-d6e7-7c87-9f17-0000000000c2" };
    dockActions.pin(other);
    expect(useShellPrefs.getState().dock.item).toEqual(other);
    dockActions.unpin();
    expect(useShellPrefs.getState().dock.item).toBeNull();
    expect(useShellPrefs.getState().dock.width).toBe(512);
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
