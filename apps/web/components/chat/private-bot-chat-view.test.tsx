import type { AgentChatSummary, OnboardingState } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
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

/** Static markup inside a query client: the interview strips (07.26-31) read their pending act from it. */
const html = (node: ReactNode) =>
  renderToStaticMarkup(<QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>);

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

/**
 * 07.26-31 (D-01, D-60, UI-SPEC § 1.1–1.3, § 1.6): the interview lives in the composer's note slot only. The offer in an
 * existing personal agent's first chat (its DM) while the API offers it; the running strip in the conversation the row
 * names and nowhere else; nothing for a team bot, a turned-off agent, a system-archived DM or once done or skipped; never
 * in the intro.
 */
describe("the interview strip in the composer's note slot (07.26-31)", () => {
  const C1 = chat().id;
  const C2 = "00000000-0000-4000-8000-0000000000c2";
  const OFFERED: OnboardingState = { offered: true, status: null, conversationId: null };
  const running = (conversationId: string): OnboardingState => ({
    offered: false,
    status: "running",
    conversationId,
  });
  const onboarding = (state: OnboardingState | null | undefined, conversationId = C1) => ({
    state,
    conversationId,
    onSettled: () => {},
  });
  const note = (parts: ReturnType<typeof privateBotChatParts>) => html(parts.composerNote);

  it("the offer strip shows in the agent's first chat when offered", () => {
    const first = privateBotChatParts({
      bot: NOVA,
      chat: chat({ isFirstChat: true }),
      onboarding: onboarding(OFFERED),
    });
    expect(note(first)).toContain('data-testid="interview-offer"');
    expect(note(first)).not.toContain('data-testid="interview-strip"');
    // The DM route (no chat) is the agent's first chat too.
    const dm = privateBotChatParts({ bot: NOVA, onboarding: onboarding(OFFERED, "dm-1") });
    expect(note(dm)).toContain('data-testid="interview-offer"');
    // Any other chat of the agent: no offer.
    expect(
      privateBotChatParts({ bot: NOVA, chat: chat(), onboarding: onboarding(OFFERED) }).composerNote,
    ).toBeNull();
  });

  it("the running strip in the interview chat, and nowhere else", () => {
    const here = privateBotChatParts({ bot: NOVA, chat: chat(), onboarding: onboarding(running(C1)) });
    expect(note(here)).toContain('data-testid="interview-strip"');
    expect(note(here)).not.toContain('data-testid="interview-offer"');
    const elsewhere = privateBotChatParts({
      bot: NOVA,
      chat: chat({ id: C2 }),
      onboarding: onboarding(running(C1), C2),
    });
    expect(elsewhere.composerNote).toBeNull();
  });

  it("nothing for a team bot or after done/skipped, nor while the row loads or failed", () => {
    const team = { ...NOVA, scope: "team" as const };
    for (const state of [OFFERED, running(C1)]) {
      expect(
        privateBotChatParts({ bot: team, chat: chat({ isFirstChat: true }), onboarding: onboarding(state) })
          .composerNote,
      ).toBeNull();
      expect(privateBotChatParts({ bot: team, onboarding: onboarding(state) }).composerNote).toBeNull();
    }
    for (const status of ["done", "skipped"] as const) {
      const state: OnboardingState = { offered: false, status, conversationId: C1 };
      expect(
        privateBotChatParts({ bot: NOVA, chat: chat({ isFirstChat: true }), onboarding: onboarding(state) })
          .composerNote,
      ).toBeNull();
    }
    for (const state of [null, undefined]) {
      expect(
        privateBotChatParts({ bot: NOVA, chat: chat({ isFirstChat: true }), onboarding: onboarding(state) })
          .composerNote,
      ).toBeNull();
    }
    expect(privateBotChatParts({ bot: NOVA, chat: chat({ isFirstChat: true }) }).composerNote).toBeNull();
  });

  it("a turned-off agent shows the read-only line and no strip; a system-archived DM no strip", () => {
    const off = privateBotChatParts({
      bot: { ...NOVA, status: "disabled" },
      chat: chat(),
      onboarding: onboarding(running(C1)),
    });
    expect(html(off.inactiveLine)).toContain("Nova is turned off. Its chats stay readable here.");
    expect(off.composerNote).toBeNull();
    const archivedDm = privateBotChatParts({
      bot: NOVA,
      archived: true,
      onboarding: onboarding(OFFERED, "dm-1"),
    });
    expect(archivedDm.composerNote).toBeNull();
  });

  it("an archived chat with the running row in it: the archived note, then the strip", () => {
    const parts = privateBotChatParts({
      bot: NOVA,
      chat: chat({ archived: true }),
      onboarding: onboarding(running(C1)),
    });
    const out = note(parts);
    expect(out).toContain('data-testid="agent-chat-archived-note"');
    expect(out).toContain('data-testid="interview-strip"');
    expect(out.indexOf("agent-chat-archived-note")).toBeLessThan(out.indexOf("interview-strip"));
  });

  it("never in BotDmIntro or the agent chat intro", () => {
    const cases = [
      privateBotChatParts({ bot: NOVA, onboarding: onboarding(OFFERED, "dm-1") }),
      privateBotChatParts({ bot: NOVA, chat: chat({ isFirstChat: true }), onboarding: onboarding(OFFERED) }),
      privateBotChatParts({
        bot: NOVA,
        chat: chat({ isFirstChat: true }),
        onboarding: onboarding(running(C1)),
      }),
      privateBotChatParts({ bot: NOVA, chat: chat(), onboarding: onboarding(running(C1)) }),
      privateBotChatParts({ bot: NOVA, chat: chat(), variant: "dock", onboarding: onboarding(running(C1)) }),
      privateBotChatParts({ bot: NOVA, chat: chat({ archived: true }), onboarding: onboarding(running(C1)) }),
    ];
    for (const parts of cases) {
      const intro = html(parts.intro);
      expect(intro).not.toContain("interview-offer");
      expect(intro).not.toContain("interview-strip");
    }
  });

  it("commands: a personal agent that is on, never a team bot, a turned-off agent or an archived DM", () => {
    expect(privateBotChatParts({ bot: NOVA }).commands).toBe(true);
    expect(privateBotChatParts({ bot: NOVA, chat: chat() }).commands).toBe(true);
    // The owner's archive only hides the chat: sending still works, so the menu stays.
    expect(privateBotChatParts({ bot: NOVA, chat: chat({ archived: true }) }).commands).toBe(true);
    expect(privateBotChatParts({ bot: { ...NOVA, scope: "team" } }).commands).toBe(false);
    expect(privateBotChatParts({ bot: { ...NOVA, scope: undefined } }).commands).toBe(false);
    expect(privateBotChatParts({ bot: { ...NOVA, status: "disabled" }, chat: chat() }).commands).toBe(false);
    expect(privateBotChatParts({ bot: NOVA, archived: true }).commands).toBe(false);
  });
});
