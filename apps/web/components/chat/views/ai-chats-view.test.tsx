import type { AiChatSummary, DmCounterpart, DmSummary } from "@ocw/contracts";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `/chat/ai` after the Agent section (07.23, D-01, UI-SPEC § 9.1): the Bots strip and the Bots list show team bots
 * only (a personal agent lives in the Agent section); the empty state keeps "Create your personal bot" for a member
 * who has none; the AI chat rows (and their shared long-press hook) render as before. Static markup in node with the
 * queries mocked.
 */

const state = vi.hoisted(() => ({
  dms: [] as unknown[],
  chats: [] as unknown[],
  bots: "on" as "on" | "off" | "loading",
}));

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children?: ReactNode } & Record<string, unknown>) =>
    createElement("a", { href, ...rest }, children),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/chat/ai",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/lib/chat-queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/chat-queries")>()),
  useDms: () => ({ isPending: false, isSuccess: true, isError: false, data: { dms: state.dms } }),
  useReadHold: () => null,
}));
const page = (chats: unknown[]) => ({
  isPending: false,
  isError: false,
  hasNextPage: false,
  isFetchingNextPage: false,
  data: { pages: [{ chats }] },
});
vi.mock("@/lib/ai-chat-queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai-chat-queries")>()),
  useAiChats: () => page(state.chats),
  useSharedAiChats: () => page([]),
}));
vi.mock("@/components/shell/module-gate", () => ({ useModule: () => state.bots }));
vi.mock("@/components/bots/personal-bot-button", () => ({
  PersonalBotButton: () =>
    createElement(
      "button",
      { type: "button", "data-testid": "create-personal-bot" },
      "Create your personal bot",
    ),
}));

const { AiChatsView } = await import("./ai-chats-view");

let n = 0;
const nextId = () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;
function dm(counterpart: DmCounterpart): DmSummary {
  return {
    id: nextId(),
    organizationId: "00000000-0000-4000-8000-ffffffffffff",
    kind: "dm",
    name: null,
    slug: null,
    topic: null,
    visibility: "private",
    parentConversationId: null,
    rootMessageId: null,
    createdBy: null,
    archivedAt: null,
    createdAt: "2026-12-01T10:00:00.000Z",
    lastSeq: 0,
    counterpart,
    latestMessageSeq: 1,
    lastReadSeq: 1,
    lastMessageAt: "2026-12-01T10:00:00.000Z",
  };
}
const agent = (name: string, scope: "team" | "personal"): DmCounterpart => ({
  kind: "agent",
  id: nextId(),
  name,
  username: name.toLowerCase(),
  avatarUrl: null,
  status: "ready",
  scope,
});
const chat = (title: string): AiChatSummary => ({
  id: nextId(),
  title,
  titleSource: "user",
  lastModel: null,
  lastModelLabel: null,
  archived: false,
  generating: false,
  createdAt: new Date().toISOString(),
  lastActivityAt: new Date().toISOString(),
});

const personal = dm(agent("Archie", "personal"));
const teamBot = dm(agent("Helpdesk", "team"));
const person = dm({
  kind: "user",
  id: nextId(),
  name: "Pat",
  handle: "pat",
  avatarUrl: null,
  deactivated: false,
});

const render = () => renderToStaticMarkup(createElement(AiChatsView));
const botLinks = (html: string, testId: string) =>
  [...html.matchAll(new RegExp(`<a href="/chat/dm/([^"]+)"[^>]*data-testid="${testId}"`, "g"))].map(
    (m) => m[1],
  );

beforeEach(() => {
  state.dms = [personal, teamBot, person];
  state.chats = [chat("Quarterly plan")];
  state.bots = "on";
});

describe("/chat/ai › Bots (07.23, D-01)", () => {
  it("shows team bots only in the strip and in the list, never the personal agent or a person", () => {
    const html = render();
    expect(botLinks(html, "ai-bots-strip-item")).toEqual([teamBot.id]);
    expect(botLinks(html, "ai-chat-item")).toEqual([teamBot.id]);
    expect(html).not.toContain("Archie");
  });

  it("renders the AI chat rows as before", () => {
    const html = render();
    expect(html).toContain('data-testid="ai-chat-row"');
    expect(html).toContain("Quarterly plan");
  });

  it("drops the strip and the list when the only bot is the personal agent", () => {
    state.dms = [personal, person];
    const html = render();
    expect(html).not.toContain('data-testid="ai-bots-strip"');
    expect(html).not.toContain('id="ai-bots-heading"');
  });
});

describe("/chat/ai › empty state (07.23, UI-SPEC § Entry points)", () => {
  it("keeps Create your personal bot for a member with no chats and no personal agent", () => {
    state.dms = [];
    state.chats = [];
    const html = render();
    expect(html).toContain("Start a private chat with an AI model");
    expect(html).toContain('data-testid="create-personal-bot"');
  });

  it("does not offer a second personal agent to a member who already has one", () => {
    state.dms = [personal];
    state.chats = [];
    const html = render();
    expect(html).toContain("Start a private chat with an AI model");
    expect(html).not.toContain('data-testid="create-personal-bot"');
    expect(html).not.toContain("create your own personal bot");
  });
});
