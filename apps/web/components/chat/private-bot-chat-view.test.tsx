import type { AgentChatSummary } from "@ocw/contracts";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DM_SCROLL_A11Y, type PrivateBot, privateBotChatParts } from "./private-bot-chat-view";

/**
 * 07.23-23 (UI-SPEC § 1.3, § 5.4): what a private bot chat says around its messages. The DM route (no `chat`) is exactly
 * as before; an agent chat in the Agent section gets its own intro, the archived note above the composer, the agent-off
 * line and "Message {Agent}". Static markup in node, through the parts `PrivateBotChatView` renders.
 */

const NOVA: PrivateBot = {
  id: "00000000-0000-4000-8000-0000000000a1",
  name: "Nova",
  avatarUrl: null,
  status: "active",
  scope: "personal",
};

function chat(over: Partial<AgentChatSummary> = {}): AgentChatSummary {
  return {
    id: "00000000-0000-4000-8000-0000000000c1",
    agentId: NOVA.id,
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

const html = (node: ReactNode) => renderToStaticMarkup(node);

describe("the DM route (no chat): unchanged", () => {
  it("the bot DM intro, Message {bot}, no note", () => {
    const parts = privateBotChatParts({ bot: NOVA });
    const intro = html(parts.intro);
    expect(intro).toContain('data-testid="dm-intro"');
    expect(intro).toContain("Your personal bot, Nova");
    expect(intro).toContain("Nova answers every message here, no @mention needed.");
    expect(intro).toContain("Nobody else can read this conversation — not other members, not admins.");
    expect(parts.placeholder).toBe("Message Nova");
    expect(parts.composerNote).toBeNull();
    expect(parts.inactiveLine).toBeNull();
    expect(parts.readOnly).toBe(false);
  });

  it("a team bot's private chat keeps its own heading", () => {
    expect(html(privateBotChatParts({ bot: { ...NOVA, scope: "team" } }).intro)).toContain(
      "Your private chat with Nova",
    );
  });

  it("a turned-off bot: history stays readable, read only", () => {
    const parts = privateBotChatParts({ bot: { ...NOVA, status: "disabled" } });
    expect(html(parts.inactiveLine)).toContain("Nova is turned off. Its history stays readable here.");
    expect(parts.readOnly).toBe(true);
  });

  it("an archived DM is read only", () => {
    expect(privateBotChatParts({ bot: NOVA, archived: true }).readOnly).toBe(true);
  });
});

describe("an agent chat in the Agent section (§ 5.4)", () => {
  it("the first chat (the DM) keeps the existing bot intro", () => {
    const intro = html(privateBotChatParts({ bot: NOVA, chat: chat({ isFirstChat: true }) }).intro);
    expect(intro).toContain('data-testid="dm-intro"');
    expect(intro).toContain("Your personal bot, Nova");
    expect(intro).not.toContain("agent-chat-intro");
  });

  it("another chat: emoji 32, the title as an 18/600 h2, its own context, the privacy box", () => {
    const intro = html(privateBotChatParts({ bot: NOVA, chat: chat() }).intro);
    expect(intro).toContain('data-testid="agent-chat-intro"');
    expect(intro).toMatch(/<span[^>]*aria-hidden="true"[^>]*text-\[32px\][^>]*>📅<\/span>/);
    expect(intro).toMatch(/<h2[^>]*text-\[18px\][^>]*font-semibold|<h2[^>]*font-semibold[^>]*text-\[18px\]/);
    expect(intro).toContain(">Morning summary</h2>");
    expect(intro).toContain(
      "This chat keeps its own context. Nova still remembers what you&#x27;ve told it in other chats.",
    );
    expect(intro).toContain("Only you can read this chat — not other members, not admins.");
    expect(intro).not.toContain("Nova opened this chat.");
    expect(intro).not.toContain('data-testid="dm-intro"');
  });

  it("a chat the agent opened says so before the privacy box", () => {
    const intro = html(privateBotChatParts({ bot: NOVA, chat: chat({ openedByAgent: true }) }).intro);
    expect(intro).toContain("Nova opened this chat.");
    expect(intro.indexOf("Nova opened this chat.")).toBeLessThan(
      intro.indexOf("Only you can read this chat"),
    );
  });

  it("a pending automatic title reads New chat", () => {
    const intro = html(
      privateBotChatParts({ bot: NOVA, chat: chat({ titleSource: "pending", title: "" }) }).intro,
    );
    expect(intro).toContain(">New chat</h2>");
  });

  it("the dock shows the compact intro: Only you can read this chat.", () => {
    const intro = html(privateBotChatParts({ bot: NOVA, chat: chat(), variant: "dock" }).intro);
    expect(intro).toContain('data-testid="agent-chat-intro"');
    expect(intro).toContain('data-compact="true"');
    expect(intro).toContain("Only you can read this chat.");
    expect(intro).not.toContain("not other members, not admins");
    expect(intro).not.toContain("text-[32px]");
    expect(intro).toContain(">Morning summary</h2>");
  });

  it("the composer reads Message {Agent}", () => {
    expect(privateBotChatParts({ bot: NOVA, chat: chat() }).placeholder).toBe("Message Nova");
  });

  it("an archived chat: the note above the composer, and sending still works", () => {
    const parts = privateBotChatParts({ bot: NOVA, chat: chat({ archived: true }) });
    const note = html(parts.composerNote);
    expect(note).toContain('data-testid="agent-chat-archived-note"');
    expect(note).toContain("This chat is archived. Sending a message brings it back to your list.");
    expect(parts.readOnly).toBe(false);
    expect(parts.inactiveLine).toBeNull();
    expect(parts.canAttach).toBe(true);
  });

  it("an active chat has no note", () => {
    expect(privateBotChatParts({ bot: NOVA, chat: chat() }).composerNote).toBeNull();
  });

  it("agent off: the composer is replaced by the read-only line", () => {
    const parts = privateBotChatParts({
      bot: { ...NOVA, status: "disabled" },
      chat: chat({ archived: true }),
    });
    expect(html(parts.inactiveLine)).toContain("Nova is turned off. Its chats stay readable here.");
    expect(parts.readOnly).toBe(true);
    expect(parts.canAttach).toBe(false);
  });
});

describe("the message scroll (07.24-40)", () => {
  it("is a named region keyboard users can reach, as the thread panel's (axe scrollable-region-focusable)", () => {
    // On a touch screen a chat of plain messages has nothing focusable inside the scroll (no hover toolbar).
    const out = html(<div data-testid="dm-scroll" {...DM_SCROLL_A11Y} />);
    expect(out).toContain('role="region"');
    expect(out).toContain('aria-label="Messages"');
    expect(out).toContain('tabindex="0"');
  });
});
