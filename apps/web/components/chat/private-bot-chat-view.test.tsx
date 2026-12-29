import type { AgentChatSummary, OnboardingState } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { InterviewOffer } from "@/components/agent/onboarding/interview-offer";
import { InterviewStrip } from "@/components/agent/onboarding/interview-strip";
import {
  CHAT_TOUR_DELAY_MS,
  chatTourOffer,
  chatTourToast,
  composerAutoFocus,
  DM_SCROLL_A11Y,
  type PrivateBot,
  privateBotChatParts,
} from "./private-bot-chat-view";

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

describe("the private DM route", () => {
  it("a short privacy intro and neutral input", () => {
    const parts = privateBotChatParts({ bot: NOVA });
    const intro = html(parts.intro);
    expect(intro).toContain('data-testid="dm-intro"');
    expect(intro).not.toContain("Nova");
    expect(intro).not.toContain("avatar");
    expect(intro).toContain("Nobody else can read this conversation — not other members, not admins.");
    expect(parts.placeholder).toBe("Write a message");
    expect(parts.composerNote).toBeNull();
    expect(parts.inactiveLine).toBeNull();
    expect(parts.readOnly).toBe(false);
  });

  it("a team bot has the same compact privacy line", () => {
    expect(html(privateBotChatParts({ bot: { ...NOVA, scope: "team" } }).intro)).toContain(
      "Nobody else can read",
    );
  });

  it("a turned-off bot: history stays readable, read only", () => {
    const parts = privateBotChatParts({ bot: { ...NOVA, status: "disabled" } });
    expect(html(parts.inactiveLine)).toContain(
      "This assistant is turned off. Its history stays readable here.",
    );
    expect(parts.readOnly).toBe(true);
  });

  it("an archived DM is read only", () => {
    expect(privateBotChatParts({ bot: NOVA, archived: true }).readOnly).toBe(true);
  });
});

describe("an agent chat in the Agent section (§ 5.4)", () => {
  it("keeps the audience visible without repeating the header or promising memory", () => {
    for (const isFirstChat of [true, false]) {
      const intro = html(privateBotChatParts({ bot: NOVA, chat: chat({ isFirstChat }) }).intro);
      expect(intro).toContain(isFirstChat ? 'data-testid="dm-intro"' : 'data-testid="agent-chat-intro"');
      expect(intro).toContain("Only you can read this chat.");
      expect(intro).not.toContain("Morning summary");
      expect(intro).not.toContain("remembers");
      expect(intro).not.toContain("Your assistant opened this chat.");
    }
  });

  it("keeps the agent-initiated origin on every surface, even before a title arrives", () => {
    for (const variant of ["page", "window", "dock"] as const) {
      const intro = html(
        privateBotChatParts({
          bot: NOVA,
          variant,
          chat: chat({ openedByAgent: true, title: "", titleSource: "pending" }),
        }).intro,
      );
      expect(intro).toContain("Your assistant opened this chat.");
      expect(intro).toContain("Only you can read this chat.");
      expect(intro).not.toContain("New chat");
    }
  });

  it("keeps the composer free of repeated names", () => {
    expect(privateBotChatParts({ bot: NOVA, chat: chat() }).placeholder).toBe("Write a message");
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
    expect(html(parts.inactiveLine)).toContain("This assistant is turned off. Its chats stay readable here.");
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
    expect(html(off.inactiveLine)).toContain("This assistant is turned off. Its chats stay readable here.");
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

  /** Phase 35 (D-16, D-18): the offer keeps settling the composer's focus; the strip has nothing to settle. */
  it("the offer gets onSettled; the running strip gets none", () => {
    const settled = () => {};
    const find = (node: ReactNode, type: unknown): ReactElement<Record<string, unknown>>[] => {
      if (Array.isArray(node)) return node.flatMap((child) => find(child, type));
      if (!isValidElement<{ children?: ReactNode }>(node)) return [];
      const here = node.type === type ? [node as ReactElement<Record<string, unknown>>] : [];
      return [...here, ...find(node.props.children, type)];
    };
    const offer = privateBotChatParts({
      bot: NOVA,
      chat: chat({ isFirstChat: true }),
      onboarding: { state: OFFERED, conversationId: C1, onSettled: settled },
    });
    const offers = find(offer.composerNote, InterviewOffer);
    expect(offers).toHaveLength(1);
    expect(offers[0]?.props.onSettled).toBe(settled);
    for (const archived of [false, true]) {
      const strip = privateBotChatParts({
        bot: NOVA,
        chat: chat({ archived }),
        onboarding: { state: running(C1), conversationId: C1, onSettled: settled },
      });
      const strips = find(strip.composerNote, InterviewStrip);
      expect(strips).toHaveLength(1);
      expect(strips[0]?.props).toEqual({ agentId: NOVA.id });
    }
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

  /** Phase 33 D-01 (UI-SPEC § 3): the subtle fog behind the tray only while this chat's interview runs. */
  it("trayFog: only while the interview runs in this conversation", () => {
    const fog = (args: Parameters<typeof privateBotChatParts>[0]) => privateBotChatParts(args).trayFog;
    const team = { ...NOVA, scope: "team" as const };
    const runningDm = onboarding(running("dm-1"), "dm-1");

    expect(fog({ bot: NOVA, chat: chat(), onboarding: onboarding(running(C1)) })).toBe(true);
    expect(fog({ bot: NOVA, chat: chat({ archived: true }), onboarding: onboarding(running(C1)) })).toBe(
      true,
    );
    expect(fog({ bot: NOVA, onboarding: runningDm })).toBe(true);

    // The offer, another chat of the agent, after the interview, while the row loads or failed, or with no onboarding.
    expect(fog({ bot: NOVA, chat: chat({ isFirstChat: true }), onboarding: onboarding(OFFERED) })).toBe(
      false,
    );
    expect(fog({ bot: NOVA, onboarding: onboarding(OFFERED, "dm-1") })).toBe(false);
    expect(fog({ bot: NOVA, chat: chat({ id: C2 }), onboarding: onboarding(running(C1), C2) })).toBe(false);
    for (const status of ["done", "skipped"] as const) {
      const state: OnboardingState = { offered: false, status, conversationId: C1 };
      expect(fog({ bot: NOVA, chat: chat(), onboarding: onboarding(state) })).toBe(false);
    }
    for (const state of [null, undefined]) {
      expect(fog({ bot: NOVA, chat: chat(), onboarding: onboarding(state) })).toBe(false);
    }
    expect(fog({ bot: NOVA, chat: chat() })).toBe(false);
    expect(fog({ bot: NOVA })).toBe(false);

    // A team bot, a turned-off agent and a system-archived DM never show it, even with a running row.
    expect(fog({ bot: team, chat: chat(), onboarding: onboarding(running(C1)) })).toBe(false);
    expect(fog({ bot: team, onboarding: runningDm })).toBe(false);
    expect(
      fog({ bot: { ...NOVA, status: "disabled" }, chat: chat(), onboarding: onboarding(running(C1)) }),
    ).toBe(false);
    expect(fog({ bot: NOVA, archived: true, onboarding: runningDm })).toBe(false);
  });

  /** Phase 35 (D-05, D-07, UI-SPEC § 3.2): the resume link rides on the same running strip as the tray fog. */
  it("the resume link to the stage shows exactly where the tray fog does", () => {
    const link = `href="/agent/${NOVA.id}/welcome"`;
    const here = privateBotChatParts({ bot: NOVA, chat: chat(), onboarding: onboarding(running(C1)) });
    expect(here.trayFog).toBe(true);
    expect(note(here)).toContain('data-testid="interview-resume"');
    expect(note(here)).toContain(link);
    const dm = privateBotChatParts({ bot: NOVA, onboarding: onboarding(running("dm-1"), "dm-1") });
    expect(dm.trayFog).toBe(true);
    expect(note(dm)).toContain('data-testid="interview-resume"');

    const elsewhere = privateBotChatParts({
      bot: NOVA,
      chat: chat({ id: C2 }),
      onboarding: onboarding(running(C1), C2),
    });
    expect(elsewhere.trayFog).toBe(false);
    expect(note(elsewhere)).not.toContain("interview-resume");
    for (const status of ["done", "skipped"] as const) {
      const ended = privateBotChatParts({
        bot: NOVA,
        chat: chat(),
        onboarding: onboarding({ offered: false, status, conversationId: C1 }),
      });
      expect(ended.trayFog).toBe(false);
      expect(note(ended)).not.toContain("interview-resume");
    }
  });
});

describe("the composer's focus after the strip's act (07.26-31, UI-SPEC § 1.2)", () => {
  it("a settled act focuses the composer on mount, also where the chat does not autofocus (phones)", () => {
    // Once the offer leaves, the Agent section's work dialogue wraps the chat and mounts a new composer: focusing the
    // old one is not enough, so the new one must take the focus on mount.
    expect(composerAutoFocus(false, true)).toBe(true);
    expect(composerAutoFocus(undefined, true)).toBe(true);
    expect(composerAutoFocus(true, true)).toBe(true);
  });

  it("before any act the chat's own choice stands", () => {
    expect(composerAutoFocus(false, false)).toBe(false);
    expect(composerAutoFocus(true, false)).toBe(true);
    expect(composerAutoFocus(undefined, false)).toBeUndefined();
  });
});

/**
 * Phase 35 (D-06, D-11, UI-SPEC § 3.4, § 4.1): a profile saved in the chat offers the tour by toast only, once per
 * conversation; the stage's hand-over starts it 600 ms after the chat's first paint.
 */
describe("the tour after the interview, from the chat", () => {
  const C1 = "00000000-0000-4000-8000-0000000000c1";
  const offer = (over: Partial<Parameters<typeof chatTourOffer>[0]> = {}) =>
    chatTourOffer({
      before: "running",
      after: "done",
      tour: null,
      rowConversationId: C1,
      conversationId: C1,
      ...over,
    });

  it("offers it when this chat saw running → done and the person has no stored tour", () => {
    expect(offer()).toBe(true);
  });

  it("never for another conversation, a stored or unknown tour, or any other change", () => {
    expect(offer({ rowConversationId: "00000000-0000-4000-8000-0000000000c2" })).toBe(false);
    expect(offer({ rowConversationId: null })).toBe(false);
    expect(offer({ tour: { state: "done" } })).toBe(false);
    expect(offer({ tour: { state: "skipped" } })).toBe(false);
    expect(offer({ tour: undefined })).toBe(false);
    // A chat that mounts on a done row (first read), a skip or a system end, a done row read again.
    expect(offer({ before: undefined })).toBe(false);
    expect(offer({ before: null })).toBe(false);
    expect(offer({ after: "skipped" })).toBe(false);
    expect(offer({ before: "done" })).toBe(false);
  });

  it("the toast: one per conversation, 10 s, the chat-finish words and Take the tour", () => {
    expect(chatTourToast(C1, "en")).toEqual({
      id: `tour-offer:${C1}`,
      duration: 10_000,
      message: "Profile saved. Want a quick look around?",
      action: "Take the tour",
    });
    expect(chatTourToast(C1, "es")).toMatchObject({
      message: "Perfil guardado. ¿Te enseño dónde está cada cosa?",
      action: "Ver tutorial",
    });
  });

  it("the hand-over starts the tour 600 ms after the chat's first paint", () => {
    expect(CHAT_TOUR_DELAY_MS).toBe(600);
  });
});
