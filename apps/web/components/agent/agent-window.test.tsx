import type { AgentChatSummary, PersonalAgentsResponse } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { agentKeys } from "@/lib/agent-queries";
import { AgentWindow, agentWindowTitle } from "./agent-window";

/**
 * 07.23-30 Task 3 (D-06, UI-SPEC § 7.7): the `?window=1` surface. One chat in a bare `<main>` named by its title, with a
 * 2 px agent-colour top border and an `h-12` header: the emoji tile (Change emoji), the title (an `<h1>`, renamable), the
 * agent caption and the chat menu, never Pin to the right, Open in a window or Agent settings. The body is the shared
 * private chat body in its window variant. Static markup in node (the chat body is stubbed: it has its own tests).
 */

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/agent/c/x",
  useSearchParams: () => new URLSearchParams("window=1"),
}));
vi.mock("@/components/chat/private-bot-chat-view", () => ({
  PrivateBotChatView: (p: {
    header: ReactNode;
    variant?: string;
    conversationId: string;
    autoFocus?: boolean;
  }) => (
    <div data-testid="window-body" data-variant={p.variant} data-autofocus={String(p.autoFocus)}>
      {p.header}
    </div>
  ),
}));

const BOT = "01a11635-d6e7-7c87-9f17-0000000000b1";
const CHAT = "01a11635-d6e7-7c87-9f17-0000000000c1";

const AGENTS: PersonalAgentsResponse = {
  bots: [
    { id: BOT, name: "Nova", avatarUrl: null, color: "emerald", status: "ready", dmId: null, unreadChats: 0 },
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

function render({
  chat = chatRow(),
  agents = AGENTS,
}: {
  chat?: AgentChatSummary;
  agents?: PersonalAgentsResponse;
} = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(agentKeys.personal, agents);
  qc.setQueryData(agentKeys.chat(CHAT), chat);
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <AgentWindow conversationId={CHAT} />
    </QueryClientProvider>,
  );
}

describe("AgentWindow", () => {
  it("is a main region named by the chat, with the agent colour on top", () => {
    const html = render();
    const main = html.match(/<main[^>]*>/)?.[0] ?? "";
    expect(main).toContain('aria-label="Morning summary"');
    expect(main).toContain('data-testid="agent-window"');
    expect(main).toContain("border-t-2");
    expect(main).toContain("border-top-color:var(--agent-emerald, var(--muted-foreground))");
  });

  it("has the h-12 header: emoji tile, h1 title, the agent caption and the chat menu", () => {
    const html = render();
    expect(html).toContain('data-testid="agent-window-header"');
    expect(html).toMatch(/class="[^"]*\bh-12\b/);
    expect(html).toMatch(/aria-label="Change emoji"[^>]*data-testid="agent-chat-emoji"/);
    expect(html).toMatch(/<h1[^>]*>.*data-testid="agent-chat-title"[^>]*>Morning summary<\/button>.*<\/h1>/);
    expect(html).toContain(">Nova<");
    expect(html).toMatch(/aria-label="Chat options"[^>]*data-testid="agent-chat-menu-button"/);
  });

  it("offers neither Pin to the right, Open in a window, Memory nor Agent settings", () => {
    const html = render();
    expect(html).not.toContain("agent-pin-right");
    expect(html).not.toContain("agent-open-window");
    expect(html).not.toContain("dock-open-window");
    expect(html).not.toContain("bot-memory");
    expect(html).not.toContain("agent-chat-settings");
    expect(html).not.toContain("agent-back");
  });

  it("the body is the shared chat body in its window variant, focused for typing", () => {
    expect(render()).toMatch(/data-testid="window-body" data-variant="window" data-autofocus="true"/);
  });

  it("a chat that isn't the person's says so", () => {
    const html = render({ agents: { ...AGENTS, bots: [] } });
    expect(html).toContain('data-testid="agent-window"');
    expect(html).toContain("This chat isn&#x27;t available");
    expect(html).not.toContain("window-body");
  });

  it("the document title is {emoji} {title} — {Agent}", () => {
    expect(agentWindowTitle(chatRow(), "Nova")).toBe("📅 Morning summary — Nova");
    expect(agentWindowTitle(chatRow({ titleSource: "pending", emoji: "chat" }), "Nova")).toBe(
      "💬 New chat — Nova",
    );
  });
});
