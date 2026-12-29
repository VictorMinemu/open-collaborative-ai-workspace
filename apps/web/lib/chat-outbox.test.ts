import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PendingMessage } from "@/components/chat/message-list";
import { ApiRequestError, bareResponseError } from "./api";
import {
  claimOutbox,
  deliverWaiting,
  discardPending,
  holdUnanswered,
  newChatAgent,
  newChatKey,
  newChatOpened,
  onNewChatOpened,
  readOutbox,
  saveOutbox,
  updatePending,
  useChatOutbox,
  waitsBehind,
} from "./chat-outbox";

const A = "chat-a";
const B = "chat-b";
const down = bareResponseError(502);
const message = (id: string, over: Partial<PendingMessage> = {}): PendingMessage => ({
  clientMessageId: id,
  body: `text ${id}`,
  threadRootId: null,
  failed: false,
  createdAt: "2026-12-28T10:00:00.000Z",
  ...over,
});
const write = (conv: string, p: PendingMessage) => updatePending(conv, (list) => [...list, p]);
const rows = (conv: string) =>
  (useChatOutbox.getState().pending[conv] ?? []).map((p) => [
    p.clientMessageId,
    p.waiting ? "waiting" : p.failed ? "failed" : "sending",
  ]);
const asMe = async () => "me";

describe("messages the server has not confirmed", () => {
  beforeEach(() => useChatOutbox.setState({ scope: "me", pending: {} }));

  it("wait when nobody answered, and stay the caller's problem when the API refused them", () => {
    const p = message("1");
    write(A, p);
    expect(holdUnanswered(A, p, new ApiRequestError(409, "queue_full", "Full"))).toBe(false);
    expect(rows(A)).toEqual([["1", "sending"]]);
    expect(holdUnanswered(A, p, down)).toBe(true);
    expect(rows(A)).toEqual([["1", "waiting"]]);
  });

  it("keep their order: a new message queues behind a waiting one of the same chat only", () => {
    write(A, message("1", { waiting: true }));
    const second = message("2");
    write(A, second);
    expect(waitsBehind(A, second)).toBe(true);
    const other = message("3");
    write(B, other);
    expect(waitsBehind(B, other)).toBe(false);
    expect(rows(A)).toEqual([
      ["1", "waiting"],
      ["2", "waiting"],
    ]);
    // Retrying the first one by hand is not "behind" the second.
    expect(waitsBehind(A, message("1"))).toBe(false);
  });

  it("go out once each, in order, with the same id, whatever two passes do at once", async () => {
    for (const id of ["1", "2"]) write(A, message(id, { waiting: true }));
    write(B, message("3", { waiting: true }));
    const sent: string[] = [];
    const send = async (_c: string, p: PendingMessage) => void sent.push(p.clientMessageId);
    const [done, busy] = await Promise.all([
      deliverWaiting("me", asMe, send, vi.fn()),
      deliverWaiting("me", asMe, send, vi.fn()),
    ]);
    expect([done, busy]).toEqual([true, false]);
    expect(sent.filter((id) => id !== "3")).toEqual(["1", "2"]);
    expect(sent).toHaveLength(3);
    expect(useChatOutbox.getState().pending).toEqual({});
  });

  it("an outage keeps them; a refusal marks that one and lets the rest go", async () => {
    write(A, message("1", { waiting: true }));
    write(A, message("2", { waiting: true }));
    write(B, message("3", { waiting: true }));
    let up = false;
    const refused = vi.fn();
    const send = vi.fn(async (conv: string, p: PendingMessage) => {
      if (!up && conv === A) throw down;
      if (p.clientMessageId === "1") throw new ApiRequestError(403, "forbidden", "Not allowed");
    });
    expect(await deliverWaiting("me", asMe, send, refused)).toBe(false);
    expect(rows(A)).toEqual([
      ["1", "waiting"],
      ["2", "waiting"],
    ]);
    expect(rows(B)).toEqual([]);
    up = true;
    expect(await deliverWaiting("me", asMe, send, refused)).toBe(true);
    expect(refused).toHaveBeenCalledExactlyOnceWith("Not allowed");
    expect(rows(A)).toEqual([["1", "failed"]]);
  });

  it("are never sent as somebody else, nor while `/me` does not answer", async () => {
    write(A, message("1", { waiting: true }));
    const send = vi.fn();
    expect(await deliverWaiting("me", async () => "other", send, vi.fn())).toBe(true);
    expect(await deliverWaiting("me", () => Promise.reject(down), send, vi.fn())).toBe(false);
    expect(send).not.toHaveBeenCalled();
    claimOutbox("other");
    expect(useChatOutbox.getState()).toEqual({ scope: "other", pending: {} });
  });

  it("each is sent only while this is still the person's session", async () => {
    for (const id of ["1", "2"]) write(A, message(id, { waiting: true }));
    let account = "me";
    const send = vi.fn(async () => {
      account = "other";
    });
    expect(await deliverWaiting("me", async () => account, send, vi.fn())).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    expect(rows(A)).toEqual([["2", "waiting"]]);
  });

  it("the first message of a new chat waits like any other, and only the screen on show opens the chat", () => {
    const key = newChatKey("bot");
    expect([newChatAgent(key), newChatAgent(A)]).toEqual(["bot", null]);
    const opened = vi.fn();
    const leave = onNewChatOpened("bot", opened);
    write(key, message("1", { waiting: true }));
    newChatOpened("bot", "chat-1", message("1"));
    expect(opened).toHaveBeenCalledExactlyOnceWith("chat-1", message("1"));
    expect(rows(key)).toEqual([]);
    leave();
    newChatOpened("bot", "chat-2", message("2"));
    expect(opened).toHaveBeenCalledTimes(1);
  });

  it("survive a reload, one still on its way too, without callbacks or secrets", () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (k: string) => values.get(k) ?? null,
      setItem: (k: string, v: string) => void values.set(k, v),
      removeItem: (k: string) => void values.delete(k),
    };
    write(A, message("1", { waiting: true, restoreQuote: () => {} }));
    write(A, message("2"));
    write(A, message("3", { waiting: true, body: `ghp_${"a1B2".repeat(9)}` }));
    write(B, message("4", { failed: true }));
    saveOutbox(storage, useChatOutbox.getState());
    expect(readOutbox(storage)).toEqual({
      scope: "me",
      pending: {
        [A]: [message("1", { waiting: true }), message("2", { waiting: true })],
        [B]: [message("4", { failed: true })],
      },
    });
    for (const id of ["1", "2", "3"]) discardPending(A, id);
    discardPending(B, "4");
    saveOutbox(storage, useChatOutbox.getState());
    expect(values.size).toBe(0);
    values.set("ocw.chat.outbox.v1", '{"scope":"me","pending":{"a":[{"body":1}]}}');
    expect(readOutbox(storage)).toEqual({ scope: "me", pending: {} });
  });
});
