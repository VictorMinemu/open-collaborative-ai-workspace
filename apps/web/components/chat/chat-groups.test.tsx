import type { AiChatSummary, ChannelSummary, SidebarGroup } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { aiKeys } from "@/lib/ai-chat-queries";
import { queryKeys } from "@/lib/queries";
import { sidebarKeys } from "@/lib/sidebar-state";

/**
 * The person's own groups in Team chat (ADR-0159): each chat keeps its usual row, a closed group keeps what is new in
 * sight, and a chat no list returned (its access is gone) leaves no trace.
 */

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children?: ReactNode } & Record<string, unknown>) =>
    createElement("a", { href, ...rest }, children),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  useParams: () => ({}),
  usePathname: () => "/chat",
}));

const { ChatGroups } = await import("./chat-sidebar");
const { SidebarGroupsProvider } = await import("@/components/shell/sidebar-groups");

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const ORG = id(1);
const ME = id(2);
const GROUP = id(3);
const LOST = id(4);

const channel = {
  id: id(10),
  organizationId: ORG,
  kind: "channel",
  name: "launch",
  slug: "launch",
  topic: null,
  visibility: "public",
  parentConversationId: null,
  rootMessageId: null,
  createdBy: null,
  archivedAt: null,
  createdAt: "2026-12-01T10:00:00.000Z",
  lastSeq: 0,
  isMember: true,
  memberCount: 1,
  latestMessageSeq: 0,
  lastReadSeq: 0,
  lastMessageAt: null,
  isDefault: false,
  unit: null,
} as ChannelSummary;
const aiChat = (n: number, title: string) =>
  ({
    id: id(n),
    title,
    titleSource: "user",
    archived: false,
    generating: false,
    lastActivityAt: "2026-12-01T10:00:00.000Z",
    createdAt: "2026-12-01T10:00:00.000Z",
  }) as unknown as AiChatSummary;

const page = (chats: AiChatSummary[]) => ({ pages: [{ chats, nextCursor: null }], pageParams: [null] });

function draw(over: { open?: boolean; channel?: Partial<ChannelSummary>; showAiChats?: boolean } = {}) {
  const old = aiChat(21, "Old research");
  const group: SidebarGroup = {
    id: GROUP,
    area: "chats",
    agentId: null,
    name: "Launch",
    conversationIds: [old.id, channel.id, LOST],
  };
  const qc = new QueryClient();
  qc.setQueryData(queryKeys.me, { organization: { id: ORG }, user: { id: ME } });
  qc.setQueryData(sidebarKeys.state(`${ORG}:${ME}`), {
    sections: { [`group:${GROUP}`]: over.open ?? true },
    groups: [group],
  });
  qc.setQueryData(aiKeys.list(false), page([]));
  qc.setQueryData(aiKeys.shared, page([]));
  qc.setQueryData([...aiKeys.byId, LOST, old.id], page([old]));
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <SidebarGroupsProvider area="chats">
        <ChatGroups
          channels={[{ ...channel, ...over.channel }]}
          dms={[]}
          activeId={null}
          showAiChats={over.showAiChats ?? true}
        />
      </SidebarGroupsProvider>
    </QueryClientProvider>,
  );
}
const links = (html: string) => [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);

describe("ChatGroups", () => {
  it("draws channels and AI chats side by side, in the order they were added; an older chat is read by id", () => {
    const html = draw();
    expect(links(html)).toEqual([`/chat/ai/${id(21)}`, `/chat/${channel.id}`]);
    expect(html).toContain("Launch");
    expect(html).toContain('aria-label="Move launch to a group"');
    expect(html).not.toContain(LOST);
  });

  it("closed, it hides and counts its chats, and keeps the unread one in sight", () => {
    const quiet = draw({ open: false });
    expect(links(quiet)).toEqual([]);
    expect(quiet).toContain('<span class="sr-only">, 2 hidden</span>');
    const unread = draw({ open: false, channel: { unreadCount: 3, latestMessageSeq: 3, lastSeq: 3 } });
    expect(links(unread)).toEqual([`/chat/${channel.id}`]);
    expect(unread).toContain('data-unread="true"');
  });

  it("leaves AI chats out once their module is off for the member", () => {
    expect(links(draw({ showAiChats: false }))).toEqual([`/chat/${channel.id}`]);
  });
});
