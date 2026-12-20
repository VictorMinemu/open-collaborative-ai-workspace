import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { AgentChatRow } from "./agent-chat-row";
import { AGENT_ROW_MENU_BUTTON_CLASS } from "./agent-chat-row-menu";

vi.mock("next/navigation", () => ({
  usePathname: () => "/agent",
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: vi.fn() }),
}));

it("keeps a named, keyboard-reachable target on archived and pinned rows without hover", () => {
  const agent = {
    id: "00000000-0000-4000-8000-000000000001",
    name: "Team",
    status: "ready",
    color: "rose",
  } as const;
  const title = "Schedule 🌍 ".repeat(12).trim();
  const now = Date.now(),
    date = new Date(now).toISOString();
  for (const archived of [false, true]) {
    const row = {
      id: "00000000-0000-4000-8000-000000000002",
      agentId: agent.id,
      title,
      titleSource: "user",
      emoji: "chat",
      pinnedAt: archived ? null : date,
      archived,
      lastActivityAt: date,
      unread: true,
      running: false,
      openedByAgent: false,
      isFirstChat: false,
    } as const;
    const html = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <AgentChatRow row={row} active={false} now={now} agent={agent} />
      </QueryClientProvider>,
    );
    expect(html).toContain("agent-chat-row-menu-button");
    expect(html).toContain("max-lg:min-h-11");
    expect(html).toContain("scroll-my-1");
    expect(html).toContain(title);
    expect(html).toContain("motion-reduce:transition-none");
  }
  expect(AGENT_ROW_MENU_BUTTON_CLASS).toContain("max-lg:size-11");
  expect(AGENT_ROW_MENU_BUTTON_CLASS).toContain("pointer-coarse:opacity-100");
});
