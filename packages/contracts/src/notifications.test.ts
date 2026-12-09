import { describe, expect, it } from "vitest";
import { decideNotify, MENTION_KINDS, NOTIFICATION_KIND_RANK, NotificationKind } from "./notifications";

/**
 * 07.23 (D-13): the first message of a chat a personal agent opened (by `ocw_chat_open` or an automation's "a new chat
 * each run") reaches its owner at the default level, although a bot's DM replies pop only on a mention.
 */
describe("the opened-chat notification (07.23 D-13)", () => {
  const opened = {
    event: "agent_chat_opened",
    conversationKind: "dm",
    actorKind: "agent",
    level: "default",
    defaultLevel: "mentions",
    muted: false,
    dndActive: false,
  } as const;

  it("is a kind of its own, appended after the earlier kinds", () => {
    expect(NotificationKind.parse("agent_chat_opened")).toBe("agent_chat_opened");
    expect(NotificationKind.options.at(-1)).toBe("agent_chat_opened");
    expect(NotificationKind.safeParse("agent_chat_open").success).toBe(false);
  });

  it("ranks like a DM and counts toward the conversation's mention badge", () => {
    expect(NOTIFICATION_KIND_RANK.agent_chat_opened).toBe(NOTIFICATION_KIND_RANK.dm);
    expect(MENTION_KINDS).toContain("agent_chat_opened");
  });

  it("pops at the default level for a bot author: the agent reaching out, not an answer", () => {
    expect(decideNotify(opened)).toEqual({ popup: true });
    expect(decideNotify({ ...opened, defaultLevel: "nothing" })).toEqual({ popup: true });
    expect(decideNotify({ ...opened, level: "all" })).toEqual({ popup: true });
    expect(decideNotify({ ...opened, level: "mentions" })).toEqual({ popup: true });
  });

  it("never pops at nothing, muted or in do not disturb", () => {
    expect(decideNotify({ ...opened, level: "nothing" })).toEqual({ popup: false });
    expect(decideNotify({ ...opened, muted: true })).toEqual({ popup: false });
    expect(decideNotify({ ...opened, dndActive: true })).toEqual({ popup: false });
  });

  it("leaves the bot DM rule unchanged: a plain bot reply pops only at all", () => {
    const reply = { ...opened, event: "dm" } as const;
    expect(decideNotify(reply)).toEqual({ popup: false });
    expect(decideNotify({ ...reply, level: "all" })).toEqual({ popup: true });
    expect(decideNotify({ ...reply, event: "mention" })).toEqual({ popup: true });
    expect(decideNotify({ ...reply, actorKind: "user" })).toEqual({ popup: true });
  });
});
