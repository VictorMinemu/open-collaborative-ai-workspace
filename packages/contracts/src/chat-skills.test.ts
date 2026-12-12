import { describe, expect, it } from "vitest";
import {
  COMPACT_COMMANDS,
  MESSAGE_INVOKED_SKILL_STATES,
  MESSAGE_SYSTEM_EVENTS,
  Message,
  MessageInvokedSkill,
  MessageSystemEvent,
} from "./index";

const ORG = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a50";
const CONV = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a51";
const MSG = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a52";
const USER = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a53";
const SKILL = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a54";
const NOW = "2026-12-12T10:00:00.000Z";

/** A 07.26 message: neither 07.27 field. */
const message = {
  id: MSG,
  organizationId: ORG,
  conversationId: CONV,
  seq: 3,
  authorKind: "user",
  authorId: USER,
  body: "/supplier-emails Reply to Acme about the late pump order.",
  mentions: [],
  status: "completed",
  threadId: null,
  replyCount: 0,
  lastReplyAt: null,
  clientKind: "web",
  createdAt: NOW,
  editedAt: null,
};

describe("invoked-skill provenance on a message (07.27 D-31, D-32)", () => {
  const invoked = { skillId: SKILL, name: "supplier-emails", state: "used" };

  it("Message.invokedSkill is {skillId|null, name, title?, version?, state used|refused|unknown, readable?}", () => {
    expect([...MESSAGE_INVOKED_SKILL_STATES]).toEqual(["used", "refused", "unknown"]);
    expect(MessageInvokedSkill.parse(invoked)).toEqual(invoked);
    const full = { ...invoked, title: "Supplier emails", version: "3", readable: true };
    expect(MessageInvokedSkill.parse(full)).toEqual(full);
    // A name the person typed that matches no skill they can use: no id, state unknown.
    const unknown = { skillId: null, name: "nope", state: "unknown" };
    expect(MessageInvokedSkill.parse(unknown)).toEqual(unknown);
    expect(MessageInvokedSkill.safeParse({ ...invoked, state: "denied" }).success).toBe(false);
    // Closed: no path, content or anything beyond the named fields.
    expect(MessageInvokedSkill.safeParse({ ...invoked, path: "SKILL.md" }).success).toBe(false);
    expect(MessageInvokedSkill.safeParse({ ...invoked, text: "# Supplier emails" }).success).toBe(false);
    expect(MessageInvokedSkill.safeParse({ ...invoked, skillId: "supplier-emails" }).success).toBe(false);
    expect(MessageInvokedSkill.safeParse({ ...invoked, name: "../x" }).success).toBe(false);
    expect(MessageInvokedSkill.safeParse({ ...invoked, title: "t".repeat(121) }).success).toBe(false);
    expect(MessageInvokedSkill.safeParse({ ...invoked, version: "v".repeat(65) }).success).toBe(false);
    const { skillId: _, ...noId } = invoked;
    expect(MessageInvokedSkill.safeParse(noId).success).toBe(false);
    expect(Message.parse({ ...message, invokedSkill: invoked }).invokedSkill).toEqual(invoked);
    expect(Message.safeParse({ ...message, invokedSkill: { ...invoked, state: "denied" } }).success).toBe(
      false,
    );
  });

  it("Message.systemEvent accepts only context_compacted", () => {
    expect([...MESSAGE_SYSTEM_EVENTS]).toEqual(["context_compacted"]);
    expect(MessageSystemEvent.parse("context_compacted")).toBe("context_compacted");
    expect(MessageSystemEvent.safeParse("context_cleared").success).toBe(false);
    const line = {
      ...message,
      authorKind: "agent",
      body: "Conversation compacted.",
      systemEvent: "context_compacted",
    };
    expect(Message.parse(line).systemEvent).toBe("context_compacted");
    expect(Message.safeParse({ ...line, systemEvent: "joined" }).success).toBe(false);
  });

  it("COMPACT_COMMANDS is ['compact'] (CD-14)", () => {
    expect([...COMPACT_COMMANDS]).toEqual(["compact"]);
    // CD-14: /clear and /new stay out.
    expect(COMPACT_COMMANDS as readonly string[]).not.toContain("clear");
    expect(COMPACT_COMMANDS as readonly string[]).not.toContain("new");
  });

  it("a 07.26 message without either field still parses", () => {
    const parsed = Message.parse(message);
    expect(parsed.invokedSkill).toBeUndefined();
    expect(parsed.systemEvent).toBeUndefined();
    expect(parsed).toEqual(message);
  });
});
