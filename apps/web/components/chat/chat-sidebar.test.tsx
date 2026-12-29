import type { DmCounterpart, DmSummary } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The Chat sidebar's Direct messages (07.23, D-01, UI-SPEC § 9.1): a personal agent's DM moved to the Agent section,
 * so it leaves this list and so does the "Create your personal bot" row; team bots, people and groups stay as they
 * were. Static markup in node, with the list and the module decision mocked.
 */

const state = vi.hoisted(() => ({
  dms: [] as unknown[],
  bots: "on" as "on" | "off" | "loading",
  closed: [] as string[],
}));

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children?: ReactNode } & Record<string, unknown>) =>
    createElement("a", { href, ...rest }, children),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  useParams: () => ({}),
  usePathname: () => "/chat",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/lib/chat-queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/chat-queries")>()),
  useDms: () => ({ isPending: false, isSuccess: true, isError: false, data: { dms: state.dms } }),
  useReadHold: () => null,
}));
vi.mock("@/lib/sidebar-state", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/sidebar-state")>()),
  useSidebarSections: () => ({
    ready: true,
    isOpen: (key: string) => !state.closed.includes(key),
    toggle: () => {},
  }),
}));
vi.mock("@/components/shell/module-gate", () => ({ useModule: () => state.bots }));
// The create row renders only when the resolver grants it; pinned visible here so its absence is the sidebar's doing.
vi.mock("@/components/bots/personal-bot-button", () => ({
  PersonalBotButton: () =>
    createElement("button", { type: "button", "data-testid": "create-personal-bot" }, "Create"),
}));

const { DirectMessagesSection } = await import("./chat-sidebar");

let n = 0;
function dm(counterpart: DmCounterpart): DmSummary {
  n += 1;
  return {
    id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    organizationId: "00000000-0000-4000-8000-ffffffffffff",
    kind: counterpart.kind === "group" ? "group" : "dm",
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
    latestMessageSeq: 0,
    lastReadSeq: 0,
    lastMessageAt: null,
  };
}
const agent = (name: string, scope: "team" | "personal"): DmCounterpart => ({
  kind: "agent",
  id: `00000000-0000-4000-8000-0000000a${String(++n).padStart(4, "0")}`,
  name,
  username: name.toLowerCase(),
  avatarUrl: null,
  status: "ready",
  scope,
});

const personal = dm(agent("Archie", "personal"));
const teamBot = dm(agent("Helpdesk", "team"));
const person = dm({
  kind: "user",
  id: "00000000-0000-4000-8000-0000000000c1",
  name: "Pat",
  handle: "pat",
  avatarUrl: null,
  deactivated: false,
});
const group = dm({
  kind: "group",
  name: "Pat, Quinn",
  members: [
    { kind: "user", id: "00000000-0000-4000-8000-0000000000c1", name: "Pat", avatarUrl: null },
    { kind: "user", id: "00000000-0000-4000-8000-0000000000c2", name: "Quinn", avatarUrl: null },
  ],
});

// A team bot's row reads the viewer's inbox (07.24 D-04), so the section renders inside a query client (empty inbox).
const render = (grouped?: ReadonlySet<string>, activeId: string | null = null) =>
  renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: new QueryClient() },
      createElement(DirectMessagesSection, { activeId, onNew: () => {}, ...(grouped ? { grouped } : {}) }),
    ),
  );
const dmLinks = (html: string) => [...html.matchAll(/href="\/chat\/dm\/([^"]+)"/g)].map((m) => m[1]);

beforeEach(() => {
  state.dms = [personal, teamBot, person, group];
  state.bots = "on";
  state.closed = [];
});

describe("Chat sidebar › Direct messages (07.23, D-01)", () => {
  it("lists team bots, people and groups in order, never the personal agent", () => {
    expect(dmLinks(render())).toEqual([teamBot.id, person.id, group.id]);
  });

  it("no longer offers the personal-bot create row, with or without a personal agent", () => {
    expect(render()).not.toContain('data-testid="create-personal-bot"');
    state.dms = [teamBot, person];
    expect(render()).not.toContain('data-testid="create-personal-bot"');
    expect(render()).toContain('data-testid="new-dm-row"');
  });

  it("keeps hiding every bot DM once Bots is off for the member", () => {
    state.bots = "off";
    expect(dmLinks(render())).toEqual([person.id, group.id]);
  });

  it("leaves out a chat that is in one of the person's groups (ADR-0159)", () => {
    expect(dmLinks(render(new Set([person.id])))).toEqual([teamBot.id, group.id]);
  });

  it("closed, keeps the open chat and the unread ones and counts the rest", () => {
    state.closed = ["chat:dms"];
    state.dms = [teamBot, { ...person, unreadCount: 2, latestMessageSeq: 2, lastSeq: 2 }, group];
    const html = render(undefined, group.id);
    expect(dmLinks(html)).toEqual([person.id, group.id]);
    expect(html).toContain('<span class="sr-only">, 1 hidden</span>');
    expect(html).not.toContain('data-testid="new-dm-row"');
  });
});
