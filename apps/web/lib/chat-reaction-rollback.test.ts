import type { Message, ReactionSummary } from "@ocw/contracts";
import { QueryClient } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "./api";
import { applyMessageDeleted, applyReactionUpdate, chatKeys, toggleReaction } from "./chat-queries";

const me = { kind: "user", id: "me" } as const;
const peer = { kind: "agent", id: "peer" } as const;
const emoji = "👀";
const mine = { emoji, count: 1, mine: true, members: [me] };
const theirs = { emoji, count: 1, mine: false, members: [peer] };
const at = { conversationId: "room", messageId: "post", threadId: null };
const page = chatKeys.messages(at.conversationId);
const root = chatKeys.thread(at.messageId);

function setup(reactions: ReactionSummary[] = []) {
  const qc = new QueryClient();
  const message: Message = {
    id: at.messageId,
    conversationId: at.conversationId,
    threadId: at.threadId,
    organizationId: "org",
    authorKind: "user",
    authorId: "other",
    body: "Hello",
    mentions: [],
    status: "sent",
    seq: 1,
    replyCount: 1,
    lastReplyAt: null,
    clientKind: null,
    createdAt: new Date().toISOString(),
    editedAt: null,
    reactions,
  };
  qc.setQueryData(page, { messages: [message] });
  qc.setQueryData(root, { root: message, replies: [] });
  const check = (next: ReactionSummary[]) => {
    expect(qc.getQueryData(page)).toMatchObject({ messages: [{ reactions: next }] });
    expect(qc.getQueryData(root)).toMatchObject({ root: { reactions: next } });
  };
  return { qc, message, check };
}

afterEach(() => vi.restoreAllMocks());

it("keeps the peer's live reaction when my optimistic add fails", async () => {
  const { qc, message, check } = setup();
  const req = Promise.withResolvers<never>();
  vi.spyOn(api, "put").mockReturnValueOnce(req.promise);
  const save = toggleReaction(qc, message, emoji, me.id);
  check([mine]);
  applyReactionUpdate(qc, { ...at, ...theirs, actor: peer, added: true }, me.id);
  req.reject(new Error("declined"));
  await expect(save).rejects.toThrow("declined");
  check([theirs]);
});

it("does not undo the viewer's acknowledged removal when the HTTP response is lost", async () => {
  const { qc, message, check } = setup([mine]);
  const req = Promise.withResolvers<never>();
  vi.spyOn(api, "del").mockReturnValueOnce(req.promise);
  const save = toggleReaction(qc, message, emoji, me.id);
  check([]);
  applyReactionUpdate(qc, { ...at, emoji, count: 0, members: [], actor: me, added: false }, me.id);
  req.reject(new Error("offline"));
  await expect(save).rejects.toThrow("offline");
  check([]);
});

it("never restores reactors to a deleted message after a late error or a replay", async () => {
  const { qc, message, check } = setup([mine]);
  const req = Promise.withResolvers<never>();
  vi.spyOn(api, "del").mockReturnValueOnce(req.promise);
  const save = toggleReaction(qc, message, emoji, me.id);
  applyMessageDeleted(qc, { ...at, deletedAt: new Date().toISOString(), replyCount: 1 });
  req.reject(new Error("declined"));
  await expect(save).rejects.toThrow("declined");
  check([]);
  applyReactionUpdate(qc, { ...at, ...theirs, actor: peer, added: true }, me.id);
  check([]);
});

it("still restores the previous chip when a denied removal saw no matching event", async () => {
  const { qc, message, check } = setup([mine]);
  vi.spyOn(api, "del").mockRejectedValueOnce(new Error("declined"));
  const save = toggleReaction(qc, message, emoji, me.id);
  check([]);
  await expect(save).rejects.toThrow("declined");
  check([mine]);
});

it("keeps my confirmed membership outside the 20 displayed names when a peer reacts during removal", async () => {
  const members = Array.from({ length: 20 }, (_, i) => ({ kind: "user" as const, id: String(i) }));
  const { qc, message, check } = setup([{ ...mine, members, count: 21 }]);
  const req = Promise.withResolvers<never>();
  vi.spyOn(api, "del").mockReturnValueOnce(req.promise);
  const save = toggleReaction(qc, message, emoji, me.id);
  applyReactionUpdate(qc, { ...at, emoji, count: 22, members, actor: peer, added: true }, me.id);
  req.reject(new Error("declined"));
  await expect(save).rejects.toThrow("declined");
  check([{ ...mine, members, count: 22 }]);
});

it("returns to the confirmed count after two quick opposite requests both fail", async () => {
  const { qc, message, check } = setup([theirs]);
  const add = Promise.withResolvers<never>();
  const remove = Promise.withResolvers<never>();
  vi.spyOn(api, "put").mockReturnValueOnce(add.promise);
  vi.spyOn(api, "del").mockReturnValueOnce(remove.promise);
  const first = toggleReaction(qc, message, emoji, me.id);
  const optimistic = { ...mine, count: 2, members: [peer, me] };
  check([optimistic]);
  const second = toggleReaction(qc, { ...message, reactions: [optimistic] }, emoji, me.id);
  check([theirs]);
  add.reject(new Error("offline"));
  await expect(first).rejects.toThrow("offline");
  check([theirs]);
  remove.reject(new Error("offline"));
  await expect(second).rejects.toThrow("offline");
  check([theirs]);
});

it("does not replace a fresher server snapshot with an older count on rollback", async () => {
  const { qc, message } = setup([mine]);
  const req = Promise.withResolvers<never>();
  vi.spyOn(api, "del").mockReturnValueOnce(req.promise);
  const save = toggleReaction(qc, message, emoji, me.id);
  const refreshed = { messages: [{ ...message, reactions: [{ ...mine, count: 2, members: [me, peer] }] }] };
  qc.setQueryData(page, refreshed);
  req.reject(new Error("declined"));
  await expect(save).rejects.toThrow("declined");
  expect(qc.getQueryData(page)).toEqual(refreshed);
  expect(qc.getQueryData(root)).toMatchObject({ root: { reactions: [mine] } });
});

it.each(["add", "remove"])(
  "keeps the successful add when the %s response arrives first and the undo fails",
  async (first) => {
    const { qc, message, check } = setup();
    const add = Promise.withResolvers<{ ok: true }>();
    const remove = Promise.withResolvers<never>();
    vi.spyOn(api, "put").mockReturnValueOnce(add.promise);
    vi.spyOn(api, "del").mockReturnValueOnce(remove.promise);
    const save = toggleReaction(qc, message, emoji, me.id);
    const undo = toggleReaction(qc, { ...message, reactions: [mine] }, emoji, me.id);
    check([]);
    if (first === "add") {
      add.resolve({ ok: true });
      await save;
      check([]);
    }
    remove.reject(new Error("declined"));
    await expect(undo).rejects.toThrow("declined");
    check([mine]);
    add.resolve({ ok: true });
    await save;
    check([mine]);
  },
);

it("isolates other emoji and other clients while waiting for the same message", async () => {
  const left = setup();
  const right = setup();
  const a = Promise.withResolvers<never>();
  const b = Promise.withResolvers<never>();
  vi.spyOn(api, "put").mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
  const one = toggleReaction(left.qc, left.message, emoji, me.id);
  const two = toggleReaction(right.qc, right.message, emoji, me.id);
  const other = { ...theirs, emoji: "👍" };
  applyReactionUpdate(left.qc, { ...at, ...other, actor: peer, added: true }, me.id);
  applyReactionUpdate(right.qc, { ...at, ...theirs, actor: peer, added: true }, me.id);
  a.reject(new Error("denied"));
  await expect(one).rejects.toThrow("denied");
  b.reject(new Error("denied"));
  await expect(two).rejects.toThrow("denied");
  left.check([other]);
  right.check([theirs]);
});
