import type { AgentChatSummary, OnboardingState, PersonalAgentsResponse } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Typer } from "@/components/chat/typing";
import { agentKeys } from "@/lib/agent-queries";
import { memoryKeys } from "@/lib/memory-queries";
import { onboardingKeys } from "@/lib/onboarding-queries";
import { AgentWindow, agentWindowTitle } from "./agent-window";

/**
 * 07.23-30 Task 3 (D-06, UI-SPEC § 7.7): the `?window=1` surface. One chat in a bare `<main>` named by its title, with a
 * 2 px agent-colour top border and an `h-12` header: the emoji tile (Change icon), the title (an `<h1>`, renamable), the
 * agent caption and the chat menu, never Pin to the right, Open in a window or Agent settings. The body is the shared
 * private chat body in its window variant. Static markup in node (the chat body is stubbed: it has its own tests).
 */

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/agent/c/x",
  useSearchParams: () => new URLSearchParams("window=1"),
}));
// The body owns the typing state; the stub hands its header what the real body would (07.23-32).
const body = vi.hoisted(() => ({ typers: [] as Typer[] }));
vi.mock("@/components/chat/private-bot-chat-view", () => ({
  PrivateBotChatView: (p: {
    header: ReactNode | ((ctx: { typers: readonly Typer[] }) => ReactNode);
    variant?: string;
    conversationId: string;
    autoFocus?: boolean;
  }) => (
    <div data-testid="window-body" data-variant={p.variant} data-autofocus={String(p.autoFocus)}>
      {typeof p.header === "function" ? p.header({ typers: body.typers }) : p.header}
    </div>
  ),
}));

const BOT = "01a11635-d6e7-7c87-9f17-0000000000b1";
const CHAT = "01a11635-d6e7-7c87-9f17-0000000000c1";
const EVENT = "01a11635-d6e7-7c87-9f17-0000000000e1";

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

/** Phase 35 (D-17): the window reads the agent's interview; by default the agent has none (no row, no gate). */
const NO_INTERVIEW: OnboardingState = { status: null, conversationId: null, offered: false };

function render({
  chat = chatRow(),
  agents = AGENTS,
  onboarding = NO_INTERVIEW,
}: {
  chat?: AgentChatSummary;
  agents?: PersonalAgentsResponse;
  onboarding?: OnboardingState | "pending";
} = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(agentKeys.personal, agents);
  qc.setQueryData(agentKeys.chat(CHAT), chat);
  if (onboarding !== "pending") qc.setQueryData(onboardingKeys.state(BOT), onboarding);
  // D-20: no personal memory scope yet, so no confirmed profile (the first interview gates).
  qc.setQueryData(memoryKeys.scopes, { scopes: [] });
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
    expect(html).toMatch(/aria-label="Change icon"[^>]*data-testid="agent-chat-emoji"/);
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

  it("the document title is {title} — {Agent}", () => {
    expect(agentWindowTitle(chatRow(), "Nova")).toBe("Morning summary — Nova");
    expect(agentWindowTitle(chatRow({ titleSource: "pending", emoji: "chat" }), "Nova")).toBe(
      "New chat — Nova",
    );
  });
});

describe("the window's activity (07.23-32, § 7.7)", () => {
  afterEach(() => {
    body.typers = [];
  });

  it("while Nova works the caption reads ● Nova · Working… · Stop, Stop at 24 px with a 44 px touch box", () => {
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
    const html = render();
    const caption = /<p[^>]*>[\s\S]*?<\/p>/.exec(html.slice(html.indexOf(">Nova<") - 400))?.[0] ?? "";
    expect(caption).toContain(">Nova<");
    expect(caption).toMatch(/data-testid="agent-activity"[^>]*data-variant="inline"/);
    expect(caption).toContain("Working…");
    const stop = /<button\b[^>]*data-testid="turn-stop"[^>]*>/.exec(html)?.[0] ?? "";
    expect(stop).toContain('aria-label="Stop Nova"');
    expect(stop).toContain("max-lg:after:-inset-y-2.5");
    // One Stop per surface: the window's chat body never repeats it.
    expect(html.match(/data-testid="turn-stop"/g)).toHaveLength(1);
  });

  it("idle: just the agent's name", () => {
    expect(render()).not.toContain("agent-activity");
  });
});

describe("AgentWindow while the agent's interview runs (35-19, D-17)", () => {
  const DM = "01a11635-d6e7-7c87-9f17-0000000000c9";

  it("shows the gate notice instead of another chat, with the window's own action", () => {
    const html = render({ onboarding: { status: "running", conversationId: DM, offered: false } });
    expect(html).toContain('data-testid="interview-gate-notice"');
    expect(html).toContain("is still getting to know you");
    expect(html).toMatch(/<button[^>]*data-testid="interview-gate-continue"[^>]*>Continue the interview</);
    expect(html).not.toContain("window-body");
  });

  it("opens the interview conversation itself normally", () => {
    const html = render({ onboarding: { status: "running", conversationId: CHAT, offered: false } });
    expect(html).toContain('data-testid="window-body"');
    expect(html).not.toContain("interview-gate-notice");
  });

  it("waits on a pending read with the window's spinner, and opens for an ended interview", () => {
    const pending = render({ onboarding: "pending" });
    expect(pending).toContain("aria-busy");
    expect(pending).not.toContain("window-body");
    for (const status of ["done", "skipped"] as const)
      expect(render({ onboarding: { status, conversationId: DM, offered: false } })).toContain(
        'data-testid="window-body"',
      );
  });
});
