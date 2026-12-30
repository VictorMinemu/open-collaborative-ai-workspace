import { describe, expect, it } from "vitest";
import { Agent, agentColorOf, UpdateAgentRequest } from "./agent";
import {
  AGENT_CHAT_EMOJI,
  AGENT_CHAT_OPEN_DAILY_CAP,
  AGENT_CHAT_PAGE_SIZE,
  AGENT_CHAT_TITLE_MAX,
  AGENT_COLOR_LABELS,
  AGENT_COLORS,
  AgentChannelChatOpen,
  AgentChannelChatOpenResponse,
  AgentChatEmojiKey,
  AgentChatListQuery,
  AgentChatListResponse,
  AgentChatOriginKind,
  AgentChatSearchQuery,
  AgentChatSearchResponse,
  AgentChatSummary,
  AgentChatUpdatedEvent,
  AgentColor,
  AgentTurnStopResponse,
  agentChatEmojiGlyph,
  CHAT_OPEN_SENTENCES,
  ChatOpenRefusal,
  CreateAgentChatRequest,
  CreateAgentChatResponse,
  defaultAgentColor,
  ORIGIN_DEFAULT_EMOJI,
  OriginsQuery,
  OriginsResponse,
  PersonalAgentsResponse,
  PersonalAgentsSummary,
  UpdateAgentChatRequest,
} from "./agent-chats";
import {
  AgentTurnStoppedEvent,
  AgentTypingEvent,
  EMPTY_MESSAGE_ISSUE,
  Message,
  MessageBody,
  MessageOrigin,
  TurnOriginKind,
} from "./chat";
import { MeResponse } from "./identity";
import { EphemeralTypes, EventTypes } from "./realtime";
import { SearchOverview } from "./search";

const A = "0f0e0d0c-0b0a-4908-8706-050403020100";
const B = "1f0e0d0c-0b0a-4908-8706-050403020101";
const C = "2f0e0d0c-0b0a-4908-8706-050403020102";
const E = "3f0e0d0c-0b0a-4908-8706-050403020103";
const NOW = "2026-12-09T10:00:00.000Z";

/** Deterministic pseudo-random v4 uuids (an LCG), so the colour spread test never flakes. */
function uuids(n: number): string[] {
  let s = 0x2545f491;
  const hex = () => {
    s = (Math.imul(s, 1_103_515_245) + 12_345) >>> 0;
    return s.toString(16).padStart(8, "0");
  };
  return Array.from({ length: n }, () => {
    const h = hex() + hex() + hex() + hex();
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
  });
}

const summary = {
  id: C,
  agentId: A,
  title: "Q1 plan",
  titleSource: "auto",
  emoji: "target",
  pinnedAt: null,
  archived: false,
  lastActivityAt: NOW,
  unread: true,
  running: false,
  openedByAgent: false,
  isFirstChat: false,
};

const message = {
  id: E,
  organizationId: B,
  conversationId: C,
  seq: 1,
  authorKind: "user",
  authorId: B,
  body: "Plan the quarter",
  mentions: [],
  status: "sent",
  threadId: null,
  replyCount: 0,
  lastReplyAt: null,
  clientKind: "web",
  createdAt: NOW,
  editedAt: null,
};

describe("agent chat emoji (07.23 D-04, UI-SPEC § 6, R10)", () => {
  it("is the closed list of 25, in display order (07.26 D-52: inbox last)", () => {
    expect(AGENT_CHAT_EMOJI.map((e) => [e.key, e.glyph, e.label])).toEqual([
      ["chat", "💬", "Chat"],
      ["sparkles", "✨", "Sparkles"],
      ["calendar", "📅", "Calendar"],
      ["alarm", "⏰", "Alarm clock"],
      ["target", "🎯", "Target"],
      ["laptop", "💻", "Laptop"],
      ["bell", "🔔", "Bell"],
      ["rocket", "🚀", "Rocket"],
      ["idea", "💡", "Idea"],
      ["memo", "📝", "Memo"],
      ["books", "📚", "Books"],
      ["check", "✅", "Check"],
      ["chart", "📈", "Chart"],
      ["money", "💰", "Money"],
      ["email", "📧", "Email"],
      ["search", "🔎", "Search"],
      ["wrench", "🔧", "Wrench"],
      ["bug", "🐛", "Bug"],
      ["globe", "🌍", "Globe"],
      ["people", "👥", "People"],
      ["handshake", "🤝", "Handshake"],
      ["package", "📦", "Package"],
      ["brain", "🧠", "Brain"],
      ["art", "🎨", "Palette"],
      ["inbox", "📥", "Inbox"],
    ]);
  });

  it("has storable keys and single code point glyphs, each once", () => {
    for (const e of AGENT_CHAT_EMOJI) {
      expect(e.key).toMatch(/^[a-z_]{1,32}$/);
      expect([...e.glyph], e.key).toHaveLength(1);
      expect(e.glyph).not.toContain("️");
    }
    expect(new Set(AGENT_CHAT_EMOJI.map((e) => e.key)).size).toBe(25);
    expect(new Set(AGENT_CHAT_EMOJI.map((e) => e.glyph)).size).toBe(25);
  });

  it("stores keys, never glyphs", () => {
    expect(AgentChatEmojiKey.parse("rocket")).toBe("rocket");
    expect(AgentChatEmojiKey.safeParse("🚀").success).toBe(false);
    expect(AgentChatEmojiKey.safeParse("Rocket").success).toBe(false);
    expect(AgentChatEmojiKey.options).toHaveLength(25);
  });

  it("renders a key as its glyph, and anything else as the chat glyph", () => {
    expect(agentChatEmojiGlyph("rocket")).toBe("🚀");
    expect(agentChatEmojiGlyph("art")).toBe("🎨");
    expect(agentChatEmojiGlyph("bogus")).toBe("💬");
    expect(agentChatEmojiGlyph("__proto__")).toBe("💬");
  });

  it("defaults the emoji by origin", () => {
    expect(ORIGIN_DEFAULT_EMOJI).toEqual({
      human: "chat",
      dm: "chat",
      automation: "calendar",
      task: "target",
      work_session: "laptop",
      notice: "bell",
      chat_open: "sparkles",
      // 07.26 D-52: the import chat.
      import: "inbox",
      // ADR-0151: the standing chat about one colleague.
      person: "people",
    });
    for (const key of Object.values(ORIGIN_DEFAULT_EMOJI))
      expect(AgentChatEmojiKey.safeParse(key).success).toBe(true);
  });

  it("agent chat origin kind accepts import (07.26 D-52), whose default emoji is inbox", () => {
    expect(AgentChatOriginKind.options).toEqual([
      "human",
      "dm",
      "chat_open",
      "automation",
      "import",
      "person",
    ]);
    expect(AgentChatOriginKind.parse("import")).toBe("import");
    expect(ORIGIN_DEFAULT_EMOJI.import).toBe("inbox");
    expect(agentChatEmojiGlyph("inbox")).toBe("📥");
  });
});

describe("agent colours (07.23 D-08, UI-SPEC § 3.3)", () => {
  it("is the closed palette of 8, in order, with labels", () => {
    expect(AGENT_COLORS).toEqual(["indigo", "violet", "fuchsia", "rose", "amber", "emerald", "sky", "slate"]);
    expect(AgentColor.options).toEqual([...AGENT_COLORS]);
    expect(AGENT_COLOR_LABELS).toEqual({
      indigo: "Indigo",
      violet: "Violet",
      fuchsia: "Fuchsia",
      rose: "Rose",
      amber: "Amber",
      emerald: "Emerald",
      sky: "Sky",
      slate: "Slate",
    });
    expect(AgentColor.safeParse("pink").success).toBe(false);
  });

  it("derives a stable default colour from the id with the avatar tone hash", () => {
    const ids = uuids(50);
    for (const id of ids) {
      const c = defaultAgentColor(id);
      expect(AGENT_COLORS).toContain(c);
      expect(defaultAgentColor(id)).toBe(c);
    }
    expect(new Set(ids.map(defaultAgentColor)).size).toBeGreaterThanOrEqual(6);
    // The `toneFor` hash of apps/web/components/ui/avatar.tsx: h = (h * 31 + code) >>> 0, then h % 8.
    expect(defaultAgentColor("")).toBe("indigo");
    expect(defaultAgentColor("a")).toBe(AGENT_COLORS[97 % 8]);
    expect(defaultAgentColor("ab")).toBe(AGENT_COLORS[(97 * 31 + 98) % 8]);
  });
});

describe("agent chat DTOs (07.23 R3, R15, R16)", () => {
  it("has the phase constants", () => {
    expect(AGENT_CHAT_TITLE_MAX).toBe(80);
    expect(AGENT_CHAT_PAGE_SIZE).toBe(50);
    expect(AGENT_CHAT_OPEN_DAILY_CAP).toBe(20);
  });

  it("parses a chat summary and the list response", () => {
    expect(AgentChatSummary.parse(summary)).toEqual(summary);
    expect(AgentChatSummary.safeParse({ ...summary, emoji: "🎯" }).success).toBe(false);
    expect(AgentChatSummary.safeParse({ ...summary, titleSource: "titler" }).success).toBe(false);
    const pinned = { ...summary, id: E, pinnedAt: NOW };
    expect(AgentChatListResponse.parse({ pinned: [pinned], chats: [summary], nextCursor: null })).toEqual({
      pinned: [pinned],
      chats: [summary],
      nextCursor: null,
    });
  });

  it("reads the list query from a query string", () => {
    expect(AgentChatListQuery.parse({})).toEqual({ archived: false });
    expect(AgentChatListQuery.parse({ archived: "true", cursor: "abc" })).toEqual({
      archived: true,
      cursor: "abc",
    });
    expect(AgentChatListQuery.safeParse({ archived: "yes" }).success).toBe(false);
    expect(AgentChatListQuery.safeParse({ cursor: "x".repeat(201) }).success).toBe(false);
  });

  it("creates a chat with its first message, never in a thread", () => {
    expect(CreateAgentChatRequest.parse({ body: " Plan the quarter " })).toMatchObject({
      body: "Plan the quarter",
      mentions: [],
    });
    expect(CreateAgentChatRequest.parse({ body: "", attachmentIds: [E] }).attachmentIds).toEqual([E]);
    expect(CreateAgentChatRequest.safeParse({ body: "   " }).success).toBe(false);
    expect(CreateAgentChatRequest.safeParse({ body: "hi", threadRootId: E }).success).toBe(false);
    expect(CreateAgentChatResponse.parse({ chat: summary, message }).chat.id).toBe(C);
  });

  it("updates title, emoji, pin or archive, at least one, nothing else", () => {
    expect(UpdateAgentChatRequest.parse({ pinned: true })).toEqual({ pinned: true });
    expect(UpdateAgentChatRequest.parse({ archived: false })).toEqual({ archived: false });
    expect(UpdateAgentChatRequest.parse({ title: "  Q1 plan ", emoji: "target" })).toEqual({
      title: "Q1 plan",
      emoji: "target",
    });
    expect(UpdateAgentChatRequest.parse({ title: "t".repeat(80) }).title).toHaveLength(80);
    for (const bad of [
      {},
      { pinned: true, color: "rose" },
      { title: "t".repeat(81) },
      { title: "   " },
      { emoji: "🎯" },
      { emoji: "unicorn" },
      { pinned: "yes" },
    ]) {
      expect(UpdateAgentChatRequest.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it("searches titles and content with plain-text snippets and match ranges", () => {
    expect(AgentChatSearchQuery.parse({ q: "  budget " })).toEqual({ q: "budget", archived: false });
    expect(AgentChatSearchQuery.parse({ q: "budget", archived: "true" }).archived).toBe(true);
    expect(AgentChatSearchQuery.safeParse({ q: "   " }).success).toBe(false);
    expect(AgentChatSearchQuery.safeParse({ q: "q".repeat(201) }).success).toBe(false);
    const hit = { chatId: C, messageId: E, snippet: "the budget for Q1", ranges: [[4, 10]], createdAt: NOW };
    expect(AgentChatSearchResponse.parse({ chats: [summary], messages: [hit] }).messages[0]?.ranges).toEqual([
      [4, 10],
    ]);
    for (const ranges of [[[10, 4]], [[4, 18]], [[-1, 2]], [[2, 2]]]) {
      expect(AgentChatSearchResponse.safeParse({ chats: [], messages: [{ ...hit, ranges }] }).success).toBe(
        false,
      );
    }
  });

  it("lists personal agents with colours, cap and unread chats", () => {
    const bot = {
      id: A,
      name: "Ada",
      avatarUrl: null,
      color: "rose",
      status: "ready",
      dmId: C,
      unreadChats: 2,
    };
    expect(PersonalAgentsResponse.parse({ bots: [bot], max: 3, canCreate: true })).toEqual({
      bots: [bot],
      max: 3,
      canCreate: true,
    });
    expect(
      PersonalAgentsResponse.safeParse({ bots: [{ ...bot, color: "pink" }], max: 3, canCreate: true })
        .success,
    ).toBe(false);
    expect(
      PersonalAgentsResponse.parse({ bots: [{ ...bot, dmId: null }], max: 0, canCreate: false }).bots[0]
        ?.dmId,
    ).toBe(null);
    expect(PersonalAgentsSummary.parse({ count: 1, max: 3, canCreate: true, unreadChats: 0 })).toEqual({
      count: 1,
      max: 3,
      canCreate: true,
      unreadChats: 0,
    });
  });

  it("looks up origin names for at most 50 messages, null when the viewer can't read the source", () => {
    expect(OriginsQuery.parse({ ids: [A, B] }).ids).toEqual([A, B]);
    expect(OriginsQuery.parse({ ids: `${A},${B}` }).ids).toEqual([A, B]);
    expect(OriginsQuery.parse({ ids: `${A},${A}` }).ids).toEqual([A]);
    expect(OriginsQuery.safeParse({ ids: [] }).success).toBe(false);
    expect(OriginsQuery.safeParse({ ids: "" }).success).toBe(false);
    expect(OriginsQuery.safeParse({ ids: ["nope"] }).success).toBe(false);
    expect(OriginsQuery.safeParse({ ids: uuids(51) }).success).toBe(false);
    expect(OriginsQuery.parse({ ids: uuids(50) }).ids).toHaveLength(50);
    expect(
      OriginsResponse.parse({ origins: { [A]: { name: "Morning summary" }, [B]: { name: null } } }),
    ).toEqual({
      origins: { [A]: { name: "Morning summary" }, [B]: { name: null } },
    });
  });

  it("07.23-33: an origin lookup carries an automation's kind-level trigger, so a live chip says how it ran", () => {
    expect(
      OriginsResponse.parse({
        origins: {
          [A]: { name: "Morning summary", trigger: "schedule" },
          [B]: { name: null, trigger: "mail" },
        },
      }),
    ).toEqual({
      origins: {
        [A]: { name: "Morning summary", trigger: "schedule" },
        [B]: { name: null, trigger: "mail" },
      },
    });
    expect(OriginsResponse.safeParse({ origins: { [A]: { name: null, trigger: "cron" } } }).success).toBe(
      false,
    );
  });

  it("answers a stop", () => {
    expect(AgentTurnStopResponse.parse({ stopped: true, alreadyStopped: false })).toEqual({
      stopped: true,
      alreadyStopped: false,
    });
    expect(AgentTurnStopResponse.safeParse({ stopped: false, alreadyStopped: false }).success).toBe(false);
  });

  it("sends ids only when a chat changes", () => {
    expect(AgentChatUpdatedEvent.parse({ conversationId: C, agentId: A, title: "secret" })).toEqual({
      conversationId: C,
      agentId: A,
    });
  });
});

describe("ocw_chat_open (07.23 D-03, D-12)", () => {
  const open = { eventId: E, agentId: A, key: "q1-plan_2", title: " Q1 plan ", message: "Here is the plan." };

  it("takes the event, the agent, a key, a title, an optional emoji key and the first message", () => {
    expect(AgentChannelChatOpen.parse(open)).toEqual({ ...open, title: "Q1 plan" });
    expect(AgentChannelChatOpen.parse({ ...open, emoji: "rocket" }).emoji).toBe("rocket");
    expect(AgentChannelChatOpen.parse({ ...open, key: "k".repeat(64) }).key).toHaveLength(64);
    expect(AgentChannelChatOpen.parse({ ...open, message: "m".repeat(20_000) }).message).toHaveLength(20_000);
  });

  it("refuses anything else", () => {
    const { eventId: _e, ...noEvent } = open;
    const { agentId: _a, ...noAgent } = open;
    const { key: _k, ...noKey } = open;
    const { title: _t, ...noTitle } = open;
    const { message: _m, ...noMessage } = open;
    for (const bad of [
      noEvent,
      noAgent,
      noKey,
      noTitle,
      noMessage,
      { ...open, extra: 1 },
      { ...open, conversationId: E },
      { ...open, key: "" },
      { ...open, key: "k".repeat(65) },
      { ...open, key: "has space" },
      { ...open, key: "dot.key" },
      { ...open, title: "   " },
      { ...open, title: "t".repeat(81) },
      { ...open, emoji: "🚀" },
      { ...open, emoji: "unicorn" },
      { ...open, message: "  " },
      { ...open, message: "m".repeat(20_001) },
      { ...open, eventId: "nope" },
    ]) {
      expect(AgentChannelChatOpen.safeParse(bad).success, JSON.stringify(bad).slice(0, 80)).toBe(false);
    }
    expect(MessageBody.safeParse("m".repeat(20_001)).success).toBe(false);
  });

  it("answers the new chat, or one fixed sentence per refusal", () => {
    expect(AgentChannelChatOpenResponse.parse({ ok: true, conversationId: C, created: false })).toEqual({
      ok: true,
      conversationId: C,
      created: false,
    });
    expect(ChatOpenRefusal.options).toEqual([
      "not_personal",
      "not_owner_turn",
      "not_in_turn",
      "cap_reached",
      "agent_off",
    ]);
    for (const code of ChatOpenRefusal.options) {
      const sentence = CHAT_OPEN_SENTENCES[code];
      expect(sentence.length, code).toBeGreaterThan(10);
      expect(sentence).not.toMatch(/[{}]/);
      expect(AgentChannelChatOpenResponse.parse({ ok: false, code, sentence })).toEqual({
        ok: false,
        code,
        sentence,
      });
    }
    expect(CHAT_OPEN_SENTENCES.cap_reached).toBe(
      "You already opened 20 chats today. Continue in this chat instead.",
    );
    expect(AgentChannelChatOpenResponse.safeParse({ ok: false, code: "nope", sentence: "x" }).success).toBe(
      false,
    );
  });
});

describe("additive fields on existing contracts (07.23 R1, R7, R8, R11, R15)", () => {
  it("records why a bot turn ran, as a message origin", () => {
    expect(TurnOriginKind.options).toEqual([
      "mention",
      "reply_mode",
      "automation",
      "automation_item",
      "consult",
      "work_session",
      "workspace_mcp",
      "task",
      "chat_open",
      // 07.24 D-12: a person's answer to a question card, and the turn it starts.
      "question_answer",
      // 07.26 D-37: the onboarding interview's turns ("Interview") and the import turn ("Import").
      "onboarding",
      "import",
      // ADR-0151: a colleague's request, and its answer.
      "person_request",
      // ADR-0198: a wake of Pulse; no message carries it.
      "pulse",
    ]);
    expect(MessageOrigin.parse({ kind: "onboarding", refId: A }).kind).toBe("onboarding");
    expect(MessageOrigin.parse({ kind: "import", refId: A }).kind).toBe("import");
    expect(MessageOrigin.parse({ kind: "question_answer", refId: A }).kind).toBe("question_answer");
    expect(MessageOrigin.parse({ kind: "automation", refId: A, trigger: "schedule" })).toEqual({
      kind: "automation",
      refId: A,
      trigger: "schedule",
    });
    expect(MessageOrigin.parse({ kind: "task", refId: A, name: "Draft the plan" }).name).toBe(
      "Draft the plan",
    );
    expect(MessageOrigin.parse({ kind: "mention", refId: null })).toEqual({ kind: "mention", refId: null });
    // 07.23-20: REST says "resolved, not readable by this viewer" with an explicit null.
    expect(MessageOrigin.parse({ kind: "work_session", refId: A, name: null }).name).toBeNull();
    expect(MessageOrigin.safeParse({ kind: "automation", refId: A, trigger: "cron" }).success).toBe(false);
    expect(MessageOrigin.safeParse({ kind: "webhook", refId: A }).success).toBe(false);
    expect(MessageOrigin.safeParse({ kind: "task", refId: "nope" }).success).toBe(false);
  });

  it("parses a message with and without an origin", () => {
    expect(Message.parse(message).origin).toBeUndefined();
    expect(Message.parse({ ...message, origin: null }).origin).toBeNull();
    expect(
      Message.parse({ ...message, authorKind: "agent", origin: { kind: "work_session", refId: C } }).origin,
    ).toEqual({ kind: "work_session", refId: C });
  });

  it("carries the turn ids on agent typing, and announces a stopped turn by ids only", () => {
    const typing = { agentId: A, displayName: "Ada", avatarUrl: null, threadRootId: null };
    expect(AgentTypingEvent.parse(typing)).toEqual(typing);
    expect(AgentTypingEvent.parse({ ...typing, eventId: E, requesterUserId: B })).toEqual({
      ...typing,
      eventId: E,
      requesterUserId: B,
    });
    expect(AgentTypingEvent.safeParse({ ...typing, eventId: "nope" }).success).toBe(false);
    const stopped = { eventId: E, agentId: A, conversationId: C, threadRootId: null };
    expect(AgentTurnStoppedEvent.parse(stopped)).toEqual(stopped);
    expect(AgentTurnStoppedEvent.parse({ ...stopped, body: "secret" })).toEqual(stopped);
    expect(AgentTurnStoppedEvent.safeParse({ eventId: E, agentId: A, conversationId: C }).success).toBe(
      false,
    );
  });

  it("gives every agent a colour, stored or derived", () => {
    const agent = {
      id: A,
      organizationId: B,
      name: "Ada",
      username: "ada",
      avatarUrl: null,
      description: null,
      instructions: "Help.",
      modelProvider: "mock",
      modelId: "mock-1",
      runtime: "openclaw",
      status: "ready",
      statusMessage: null,
      createdBy: B,
      createdAt: NOW,
      updatedAt: NOW,
      scope: "personal",
      ownerUserId: B,
    };
    expect(Agent.parse(agent).color).toBeUndefined();
    expect(Agent.parse({ ...agent, color: "rose" }).color).toBe("rose");
    expect(Agent.safeParse({ ...agent, color: "pink" }).success).toBe(false);
    expect(agentColorOf({ id: A, color: null })).toBe(defaultAgentColor(A));
    expect(agentColorOf({ id: A })).toBe(defaultAgentColor(A));
    expect(agentColorOf({ id: A, color: "rose" })).toBe("rose");
    expect(UpdateAgentRequest.parse({ color: "rose" })).toEqual({ color: "rose" });
    expect(UpdateAgentRequest.safeParse({ color: "pink" }).success).toBe(false);
  });

  it("parses old and new me payloads", () => {
    const old = {
      user: { id: B, name: "Sam", email: "sam@example.com", image: null },
      organization: { id: C, name: "Acme", slug: "acme", role: "developer" },
      sessionId: "s1",
    };
    const parsedOld = MeResponse.parse(old);
    expect(parsedOld.personalAgents).toBeUndefined();
    const personalAgents = { count: 1, max: 3, canCreate: true, unreadChats: 2 };
    expect(MeResponse.parse({ ...old, personalAgents }).personalAgents).toEqual(personalAgents);
    expect(MeResponse.safeParse({ ...old, personalAgents: { count: 1 } }).success).toBe(false);
  });

  it("parses a search overview with agent chats, and one from an older server without them", () => {
    const base = { messages: [], people: [], channels: [] };
    expect(SearchOverview.parse(base).agentChats).toBeUndefined();
    expect(SearchOverview.parse({ ...base, agentChats: [] }).agentChats).toEqual([]);
    const hit = { chat: summary, agentName: "Ada" };
    expect(SearchOverview.parse({ ...base, agentChats: [hit] }).agentChats).toEqual([hit]);
    expect(SearchOverview.safeParse({ ...base, agentChats: [{ chat: summary }] }).success).toBe(false);
  });

  it("names the realtime events", () => {
    expect(EventTypes.agentChatUpdated).toBe("agent_chat.updated");
    expect(EventTypes.agentTurnStopped).toBe("agent.turn_stopped");
    expect(EphemeralTypes.agentTurnStopped).toBe("agent.turn_stopped");
  });
});

describe("a question carries a file reference (07.25 D-19, D-30)", () => {
  const fileRef = { root: "saved", savedFileId: A } as const;

  it("a create request with a fileRef still needs the question text", () => {
    const alone = CreateAgentChatRequest.safeParse({ fileRef });
    expect(alone.success).toBe(false);
    // EMPTY_MESSAGE_ISSUE's own `message` is consumed by zod when the refine is built (it becomes `error`), so the
    // sentence and path are asserted as written in chat.ts.
    expect(EMPTY_MESSAGE_ISSUE.path).toEqual(["body"]);
    expect(alone.error?.issues).toContainEqual(
      expect.objectContaining({ message: "Write a message or attach a file", path: ["body"] }),
    );
    expect(CreateAgentChatRequest.parse({ body: "What does clause 4 say?", fileRef })).toMatchObject({
      body: "What does clause 4 say?",
      fileRef,
    });
    expect(
      CreateAgentChatRequest.safeParse({ body: "What is this?", fileRef: { root: "saved", fileId: A } })
        .success,
    ).toBe(false);
    expect(
      CreateAgentChatRequest.safeParse({
        body: "What is this?",
        fileRef: { root: "sandbox", agentId: A, path: "../etc/passwd" },
      }).success,
    ).toBe(false);
  });

  it("the message DTO carries the per-viewer file view, or nothing", () => {
    expect(Message.parse(message).fileRef).toBeUndefined();
    expect(Message.parse({ ...message, fileRef: { readable: false } }).fileRef).toEqual({ readable: false });
    const view = {
      readable: true,
      root: "attachment",
      name: "offer.pdf",
      ref: { root: "attachment", attachmentId: E },
      agentId: null,
    } as const;
    expect(Message.parse({ ...message, fileRef: view }).fileRef).toEqual(view);
    expect(Message.safeParse({ ...message, fileRef: { readable: false, name: "offer.pdf" } }).success).toBe(
      false,
    );
  });
});
