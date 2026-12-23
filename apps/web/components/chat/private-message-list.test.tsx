import type { Message } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { LiveActivityRow } from "@/components/browser/bot-activity";
import { MessageList, type PendingMessage } from "./message-list";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/agent",
  useSearchParams: () => new URLSearchParams(),
}));

const me = { id: "owner", name: "Sam Rivera" };
const createdAt = "2026-12-09T08:00:00.000Z";
function message(id: string, displayName: string, kind: "agent" | "user", body: string, seq: number) {
  return {
    id: String(seq),
    organizationId: "org",
    conversationId: "chat",
    seq,
    authorKind: kind,
    authorId: id,
    author: { kind, id, displayName, avatarUrl: null },
    body,
    mentions: [],
    status: "sent",
    threadId: null,
    replyCount: 0,
    lastReplyAt: null,
    clientKind: null,
    createdAt,
    editedAt: null,
  } satisfies Message;
}
const prompt = message(me.id, me.name, "user", "Which orders need a follow-up?", 1);
const answer = message("agent", "Nova", "agent", "Two orders are still waiting for delivery dates.", 2);
function render(
  messages: Message[],
  privateAgent: boolean,
  pending: PendingMessage[] = [],
  live: LiveActivityRow[] = [],
) {
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <MessageList
        privateAgent={privateAgent}
        messages={messages}
        pending={pending}
        live={live}
        showThreadSummary={!privateAgent}
        me={me}
        typers={[]}
        onRetry={() => {}}
      />
    </QueryClientProvider>,
  );
}

it("aligns only the viewer's prompts to the right and keeps agent identity and accessible times", () => {
  const out = render([prompt, answer, message("other", "Jo", "user", "Thanks", 3)], true);
  expect(out.match(/data-outgoing="true"/g)).toHaveLength(1);
  expect(out).toContain("ml-auto");
  expect(out).not.toContain(me.name);
  expect(out).toContain("You");
  expect(out).toContain(createdAt);
  expect(out).toContain("Nova");
  expect(out).toContain("Jo");
  expect(out).toContain("message-more");
});

it("keeps the same side for a first send and an unsuccessful retry", () => {
  const pending = { clientMessageId: "draft", body: "Check again", threadRootId: null, createdAt };
  for (const failed of [false, true]) {
    const out = render([], true, [{ ...pending, failed }]);
    expect(out).toContain('data-outgoing="true"');
    expect(out).not.toContain(me.name);
    expect(out).toContain(failed ? "Retry" : "Sending");
    if (failed) expect(out).not.toContain("Sending");
  }
});

it("retains ordinary author headers outside private agent chats", () => {
  const out = render([prompt, answer], false);
  expect(out).not.toContain("data-outgoing");
  expect(out).toContain(me.name);
  expect(out).toContain("bot-badge");
});

it("places one touch menu with the private agent author and respects a custom avatar", () => {
  const out = render(
    [{ ...answer, author: { kind: "agent", id: "agent", displayName: "Nova", avatarUrl: "🦉" } }],
    true,
  );
  expect(out).toContain("🦉");
  expect(out.match(/data-testid="touch-message-actions"/g)).toHaveLength(1);
  expect(out.indexOf("touch-message-actions")).toBeLessThan(out.indexOf("Two orders"));
});

it("groups live work with the same private agent but keeps the next speaker explicit", () => {
  const row = {
    eventId: "event",
    conversationId: "chat",
    threadRootId: null,
    requesterUserId: me.id,
    agentId: "agent",
    name: "Nova",
    avatarUrl: null,
    phrase: "using the connector list",
    step: 1,
    startedAt: Date.parse(createdAt) + 1000,
  };
  const out = render([prompt, { ...answer, replyCount: 1 }], true, [], [row]);
  expect(out).not.toContain("message-author-live");
  expect(out).toContain("Using the connector list");
  expect(out).toContain("Nova is using the connector list");
  expect(render([prompt], true, [], [row])).toContain("message-author-live");
  expect(render([answer], false, [], [row])).toContain("message-author-live");
  expect(render([answer], true, [], [{ ...row, agentId: "another" }])).toContain("message-author-live");
});
