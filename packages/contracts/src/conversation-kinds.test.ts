import { describe, expect, expectTypeOf, it } from "vitest";
import { ConversationKind } from "./chat";
import {
  CONVERSATION_KIND_TRAITS,
  capabilityKindOf,
  DIRECT_KINDS,
  type DirectKind,
  FLAT_KINDS,
  type FlatKind,
  hasDmKey,
  isAiChatKind,
  isDirectKind,
  isFlatKind,
  isPrivateBotChat,
  PRIVATE_BOT_CHAT_KINDS,
  type PrivateBotChatKind,
} from "./conversation-kinds";

describe("conversation kinds (07.23 D-02, D-16)", () => {
  it("knows agent_chat as a conversation kind", () => {
    expect(ConversationKind.parse("agent_chat")).toBe("agent_chat");
    expect(Object.keys(CONVERSATION_KIND_TRAITS).sort()).toEqual([...ConversationKind.options].sort());
  });

  it("distinguishes grant-backed AI chats and the two kinds with a stable DM key", () => {
    expect(ConversationKind.options.filter(isAiChatKind)).toEqual(["ai_chat"]);
    expect(ConversationKind.options.filter(hasDmKey)).toEqual(["dm", "group"]);
    expect(isAiChatKind(undefined)).toBe(false);
    expect(hasDmKey("unknown")).toBe(false);
  });

  it("answers every trait per kind", () => {
    expect(CONVERSATION_KIND_TRAITS).toEqual({
      channel: { flat: false, direct: false, privateBotChat: false, capabilityKind: "channel" },
      dm: { flat: true, direct: true, privateBotChat: true, capabilityKind: "dm" },
      group: { flat: true, direct: true, privateBotChat: false, capabilityKind: "group" },
      ai_chat: { flat: true, direct: false, privateBotChat: false, capabilityKind: "ai_chat" },
      thread: { flat: false, direct: false, privateBotChat: false, capabilityKind: "thread" },
      work_session: { flat: false, direct: false, privateBotChat: false, capabilityKind: "work_session" },
      agent_chat: { flat: true, direct: true, privateBotChat: true, capabilityKind: "dm" },
    });
  });

  it("treats an agent chat as the owner's private bot chat, seen by capability rules as a DM", () => {
    expect(isFlatKind("agent_chat")).toBe(true);
    expect(isDirectKind("agent_chat")).toBe(true);
    expect(isPrivateBotChat("agent_chat")).toBe(true);
    expect(isPrivateBotChat("dm")).toBe(true);
    expect(isPrivateBotChat("group")).toBe(false);
    expect(isPrivateBotChat("ai_chat")).toBe(false);
    expect(isPrivateBotChat("channel")).toBe(false);
    expect(capabilityKindOf("agent_chat")).toBe("dm");
    expect(capabilityKindOf("channel")).toBe("channel");
    expect(capabilityKindOf("ai_chat")).toBe("ai_chat");
    expect(isFlatKind("channel")).toBe(false);
    expect(isFlatKind("thread")).toBe(false);
    expect(isDirectKind("ai_chat")).toBe(false);
  });

  it("answers false for a raw value that is not a kind, and never throws", () => {
    for (const raw of ["bogus", "", "DM", "__proto__", "toString", "constructor", "hasOwnProperty"]) {
      expect(isFlatKind(raw), raw).toBe(false);
      expect(isDirectKind(raw), raw).toBe(false);
      expect(isPrivateBotChat(raw), raw).toBe(false);
      expect(capabilityKindOf(raw), raw).toBe(raw);
    }
  });

  it("derives the kind lists from the map, in enum order", () => {
    expect(FLAT_KINDS).toEqual(["dm", "group", "ai_chat", "agent_chat"]);
    expect(DIRECT_KINDS).toEqual(["dm", "group", "agent_chat"]);
    expect(PRIVATE_BOT_CHAT_KINDS).toEqual(["dm", "agent_chat"]);
    const order: readonly string[] = ConversationKind.options;
    for (const list of [FLAT_KINDS, DIRECT_KINDS, PRIVATE_BOT_CHAT_KINDS]) {
      const idx = list.map((k) => order.indexOf(k));
      expect(idx).toEqual([...idx].sort((a, b) => a - b));
    }
  });

  it("types each list as exactly its kinds, so a caller may pass it where only those kinds are accepted (07.23-07)", () => {
    expectTypeOf<FlatKind>().toEqualTypeOf<"dm" | "group" | "ai_chat" | "agent_chat">();
    expectTypeOf<DirectKind>().toEqualTypeOf<"dm" | "group" | "agent_chat">();
    expectTypeOf<PrivateBotChatKind>().toEqualTypeOf<"dm" | "agent_chat">();
    expectTypeOf(FLAT_KINDS).toEqualTypeOf<readonly FlatKind[]>();
    expectTypeOf(DIRECT_KINDS).toEqualTypeOf<readonly DirectKind[]>();
    expectTypeOf(PRIVATE_BOT_CHAT_KINDS).toEqualTypeOf<readonly PrivateBotChatKind[]>();
    // A reader of a channel and every direct kind, typed without a cast.
    const readable: readonly ("channel" | "dm" | "group" | "ai_chat" | "agent_chat")[] = [
      "channel",
      ...DIRECT_KINDS,
    ];
    expect(readable).toEqual(["channel", "dm", "group", "agent_chat"]);
  });
});
