import type { AgentChatSummary, DmCounterpart, DmSummary, InboxList } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DmRow } from "@/components/chat/chat-sidebar";
import { inboxKeys } from "@/lib/inbox-queries";
import { AgentChatRow } from "./agent-chat-row";
import { rowAccessibleName, rowTime } from "./model";

// The row's options menu navigates when the open chat is archived; nothing here navigates.
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  useParams: () => ({}),
  usePathname: () => "/agent",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), del: vi.fn() } };
});

/**
 * "Needs you" on the rows where an agent conversation shows (07.24 D-04; UI-SPEC § 4.1, § 4.2): an agent chat row with
 * something pending for the viewer shows the next decision instead of its time and says so in its name; a team-bot DM row in
 * the Chat sidebar shows the icon before its unread badge. The counts are the viewer's own inbox (`byConversation`),
 * seeded into the query cache; rendered to static markup as the web project's component tests do.
 */

const AGENT = "0b5f0d8e-6c1e-4d6b-9a52-0d6f1c1d2e3f";
const CHAT = "7a1e2b3c-4d5e-4f60-8a71-92b3c4d5e601";
const agent = { color: "emerald" as const };

/** Local noon on 9 December 2026, so the row's short time is stable whatever the runner's zone. */
const NOW = new Date(2026, 11, 9, 12, 0).getTime();

function chat(over: Partial<AgentChatSummary> = {}): AgentChatSummary {
  return {
    id: CHAT,
    agentId: AGENT,
    title: "Morning summary",
    titleSource: "user",
    emoji: "chat",
    pinnedAt: null,
    archived: false,
    lastActivityAt: new Date(2026, 11, 9, 9, 0).toISOString(),
    unread: false,
    running: false,
    openedByAgent: false,
    isFirstChat: false,
    ...over,
  };
}

/** A query client whose inbox says `byConversation` (none: the inbox has not loaded). */
function withInbox(
  node: ReactNode,
  byConversation?: Record<string, number>,
  items: InboxList["items"] = [],
): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  if (byConversation) {
    const total = Object.values(byConversation).reduce((a, b) => a + b, 0);
    qc.setQueryData<InboxList>(inboxKeys.all, { items, total, byConversation });
  }
  return renderToStaticMarkup(<QueryClientProvider client={qc}>{node}</QueryClientProvider>);
}

const row = (r: AgentChatSummary, byConversation?: Record<string, number>) =>
  withInbox(<AgentChatRow row={r} agent={agent} active={false} now={NOW} />, byConversation);

/** The markup of the row's link (`<a …>…</a>`): the right slot lives inside it, the options button after it. */
const linkOf = (html: string) => html.slice(html.indexOf("<a "), html.indexOf("</a>") + 4);

beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterAll(() => {
  vi.useRealTimers();
});

describe("AgentChatRow › Needs you (D-04, UI-SPEC § 4.2)", () => {
  it("uses the second line for the decision count when no item is in the loaded page", () => {
    const out = row(chat(), { [CHAT]: 2 });
    expect(out).toContain('data-needs-you="true"');
    expect(out.match(/data-testid="needs-you-marker"/g)).toHaveLength(1);
    expect(out).toContain('data-variant="label"');
    expect(linkOf(out)).toContain("2 pending");
    expect(linkOf(out)).not.toContain("<time");
    expect(linkOf(out)).toContain(`href="/agent/${AGENT}/c/${CHAT}"`);
  });

  it("shows the time and no marker at 0, absent or before the inbox loads", () => {
    for (const out of [row(chat(), { [CHAT]: 0 }), row(chat(), {}), row(chat())]) {
      expect(out).not.toContain("data-needs-you");
      expect(out).not.toContain("needs-you-marker");
      expect(linkOf(out)).toContain("<time");
    }
  });

  it("opens the exact readable question in this chat and keeps other questions out", () => {
    const messageId = "7a1e2b3c-4d5e-4f60-8a71-92b3c4d5e603";
    const item = {
      type: "question",
      question: { id: messageId, question: "Which day?" },
      pointer: {
        conversationId: CHAT,
        cardMessageId: messageId,
        route: `/agent/c/${CHAT}?m=${messageId}`,
        where: { kind: "agent_chat", name: null },
      },
    } as InboxList["items"][number];
    const link = (items: InboxList["items"]) =>
      linkOf(
        withInbox(<AgentChatRow row={chat()} agent={agent} active={false} now={NOW} />, { [CHAT]: 1 }, items),
      );
    expect(link([item])).toContain(`href="/agent/${AGENT}/c/${CHAT}?m=${messageId}"`);
    expect(link([item])).toContain("Answer question");
    expect(link([{ ...item, pointer: null }])).not.toContain(messageId);
    expect(link([{ ...item, pointer: { ...item.pointer!, conversationId: messageId } }])).not.toContain(
      messageId,
    );
  });

  it("names recognized email reviews without exposing tool arguments or inferring from the provider", () => {
    const labelFor = (title: string) => {
      const item = {
        type: "approval",
        approval: { kind: "tool.call", headline: { title } },
        pointer: { conversationId: CHAT, cardMessageId: AGENT },
      } as InboxList["items"][number];
      return linkOf(
        withInbox(<AgentChatRow row={chat()} agent={agent} active={false} now={NOW} />, { [CHAT]: 1 }, [
          item,
        ]),
      );
    };
    expect(labelFor("Run send_email on Outlook")).toContain("Review email");
    expect(labelFor("Run create_draft on Gmail")).toContain("Review email");
    expect(labelFor("Run delete_message on Outlook")).toContain("Review action");
    expect(labelFor("Run send_email on Outlook")).not.toContain("send_email");
  });

  it("counts only its own conversation", () => {
    const out = row(chat(), { "7a1e2b3c-4d5e-4f60-8a71-92b3c4d5e602": 3 });
    expect(out).not.toContain("needs-you-marker");
  });

  it("retains the full time in the accessible name", () => {
    const r = chat({ unread: true, pinnedAt: "2026-12-01T10:00:00.000Z" });
    const full = rowTime(r.lastActivityAt, NOW).full;
    const out = row(r, { [CHAT]: 1 });
    const name = `Morning summary, Review request, unread, pinned, ${full}`;
    expect(rowAccessibleName(r, full).replace("Morning summary", "Morning summary, Review request")).toBe(
      name,
    );
    expect(out).toContain(`aria-label="${name}"`);
  });

  it("keeps the unread or working dot before the marker", () => {
    const link = linkOf(row(chat({ running: true }), { [CHAT]: 1 }));
    const dot = link.indexOf('data-dot="working"');
    expect(dot).toBeGreaterThan(-1);
    expect(dot).toBeLessThan(link.indexOf('data-testid="needs-you-marker"'));
  });
});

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
    lastSeq: 3,
    counterpart,
    latestMessageSeq: 3,
    lastReadSeq: 1,
    lastMessageAt: null,
    unreadCount: 2,
  };
}

const teamBot = dm({
  kind: "agent",
  id: "00000000-0000-4000-8000-0000000a0001",
  name: "Helpdesk",
  username: "helpdesk",
  avatarUrl: null,
  status: "ready",
  scope: "team",
});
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

const dmRow = (d: DmSummary, byConversation?: Record<string, number>) =>
  withInbox(<DmRow d={d} active={false} />, byConversation);

describe("DmRow › Needs you (D-04, UI-SPEC § 4.2)", () => {
  it("marks a team-bot DM with pending items with the icon, before its unread badge", () => {
    const out = dmRow(teamBot, { [teamBot.id]: 1 });
    expect(out).toContain('data-dm-kind="agent"');
    expect(out.match(/data-testid="needs-you-marker"/g)).toHaveLength(1);
    expect(out).toContain('data-variant="icon"');
    expect(out).toContain('<span class="sr-only">needs you</span>');
    expect(out).not.toContain("Needs you");
    const marker = out.indexOf('data-testid="needs-you-marker"');
    const badge = out.indexOf('data-testid="unread-badge"');
    expect(marker).toBeGreaterThan(-1);
    expect(badge).toBeGreaterThan(marker);
  });

  it("shows nothing on the same DM with nothing pending", () => {
    expect(dmRow(teamBot, { [teamBot.id]: 0 })).not.toContain("needs-you-marker");
    expect(dmRow(teamBot)).not.toContain("needs-you-marker");
  });

  it("never marks a person's DM or a group DM, even with a count", () => {
    expect(dmRow(person, { [person.id]: 2 })).not.toContain("needs-you-marker");
    expect(dmRow(group, { [group.id]: 2 })).not.toContain("needs-you-marker");
  });
});
