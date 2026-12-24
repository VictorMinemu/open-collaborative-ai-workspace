import { BRIEF_REQUEST, type Message } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { LiveActivityRow } from "@/components/browser/bot-activity";
import { feedbackOptions } from "./message-actions";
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
  privateBrief = false,
) {
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <MessageList
        privateAgent={privateAgent}
        privateBrief={privateBrief}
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

it("aligns only the viewer's prompts to the right and keeps private answers anonymous with accessible times", () => {
  const out = render([prompt, answer, message("other", "Jo", "user", "Thanks", 3)], true);
  expect(out.match(/data-outgoing="true"/g)).toHaveLength(1);
  expect(out).toContain("ml-auto");
  expect(out).not.toContain(me.name);
  expect(out).toContain("You");
  expect(out).toContain(createdAt);
  expect(out).not.toContain("Nova");
  expect(out).toContain("Assistant, ");
  expect(out).not.toContain("/thread:pl-10");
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
  expect(out).toContain("Nova");
});

it("keeps one touch menu below a private reply without a custom avatar", () => {
  const out = render(
    [{ ...answer, author: { kind: "agent", id: "agent", displayName: "Nova", avatarUrl: "🦉" } }],
    true,
  );
  expect(out).not.toContain("🦉");
  expect(out.match(/data-testid="touch-message-actions"/g)).toHaveLength(1);
  expect(out.indexOf("touch-message-actions")).toBeGreaterThan(out.indexOf("Two orders"));
});

it("shows live activity without private bylines and keeps shared speakers explicit", () => {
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
  expect(render([prompt], true, [], [row])).not.toContain("message-author-live");
  expect(render([answer], false, [], [row])).toContain("message-author-live");
  expect(render([answer], true, [], [{ ...row, agentId: "another" }])).not.toContain("message-author-live");
});

it("reveals the actual private message time with compact actions and keeps the full date accessible", () => {
  const out = render([prompt, answer], true);
  expect(out.match(/data-testid="message-time"/g)).toHaveLength(2);
  expect(out).toContain("group-hover/message:opacity-100");
  expect(out).toContain("group-focus-within/message:opacity-100");
  expect(out).not.toMatch(/add-reaction|quick-reaction|data-emoji|sheet-reactions/);
  expect(out).not.toContain('data-testid="response-helpful"');
  expect(out).toContain('data-testid="edit-message"');
  expect(out.match(/data-testid="copy-text"/g)).toHaveLength(2);
  expect(out).toContain('data-testid="message-more"');
  const channel = render([prompt], false);
  expect(channel).not.toContain('data-testid="message-time"');
  expect(channel.match(/data-testid="quick-reaction"/g)).toHaveLength(3);
});

it("keeps acknowledgements and own feedback without an emoji bar on private messages", () => {
  const received = {
    ...prompt,
    reactions: [{ emoji: "👀", count: 1, mine: false, members: [{ kind: "agent" as const, id: "agent" }] }],
  };
  const rated = {
    ...answer,
    reactions: [{ emoji: "👍", count: 1, mine: true, members: [{ kind: "user" as const, id: me.id }] }],
  };
  const out = render([received, rated], true);
  expect(out).toContain('data-testid="agent-acknowledged"');
  const toggle = vi.fn();
  expect(feedbackOptions(answer, toggle).map((o) => o.label)).toEqual(["Helpful", "Not helpful"]);
  const feedback = feedbackOptions(rated, toggle);
  expect(feedback.map((o) => o.label)).toEqual(["Remove “Helpful” feedback"]);
  feedback[0]?.onClick();
  expect(toggle).toHaveBeenCalledWith("👍");
  expect(out).not.toMatch(/reaction-bar|reaction-chip|👀|👍/);
  expect(render([received, rated], false)).toContain('data-testid="reaction-bar"');
});
it("keeps text, cards and follow-up text in order without private bylines", () => {
  const card = {
    ...answer,
    id: "3",
    seq: 3,
    body: "Card summary",
    replyCount: 1,
    card: {
      kind: "deployment" as const,
      title: "Deployment details",
      fields: [],
      status: "running" as const,
      actions: [],
      version: 1,
      decision: null,
      updatedAt: createdAt,
      following: false,
      viewerCan: [],
    },
  };
  const followUp = message("agent", "Nova", "agent", "Next steps", 4);
  const out = render([prompt, answer, card, followUp], true);
  expect(out.indexOf("Two orders")).toBeLessThan(out.indexOf("Deployment details"));
  expect(out.indexOf("Deployment details")).toBeLessThan(out.indexOf("Next steps"));
  expect(out.match(/data-testid="message-time"/g)).toHaveLength(4);
  expect(out).not.toContain('data-testid="message-author"');
  expect(out).not.toContain("quick-reaction");
});

it("distinguishes a platform briefing from an identical sentence typed by the user", () => {
  const start = { ...prompt, body: BRIEF_REQUEST };
  expect(render([start, answer], true)).toContain('data-outgoing="true"');
  const shown = render([start, answer], true, [], [], true);
  expect(shown).not.toContain('data-outgoing="true"');
  expect(shown).toContain("data-private-brief");
  expect(shown).toContain(answer.body);
  expect(render([{ ...start, editedAt: createdAt }], true, [], [], true)).toContain('data-outgoing="true"');
});
