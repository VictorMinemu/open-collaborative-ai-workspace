import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { expect, it } from "vitest";
import { chatKeys, removeRevokedChannel } from "./chat-queries";

const context = { kind: "channel", readable: true, href: "/chat/former", label: "#former" };
const reply = { conversationId: "other", contextRefs: [context] };
const safe = { conversationId: "other", body: "Still available" };
const privatePost = { conversationId: "former", body: "Restricted" };

it("refetches a mounted page that had no context label when access was lost", async () => {
  const qc = new QueryClient();
  const key = chatKeys.messages("other");
  const before = Promise.withResolvers<{ messages: object[] }>();
  const fresh = { messages: [safe] };
  let reads = 0;
  const observer = new QueryObserver(qc, {
    queryKey: key,
    queryFn: () => (++reads === 1 ? before.promise : Promise.resolve(fresh)),
    retry: false,
  });
  const received: string[] = [];
  const stop = observer.subscribe((result) => {
    if (result.data) received.push(JSON.stringify(result.data));
  });
  try {
    expect(reads).toBe(1);
    removeRevokedChannel(qc, "former");
    before.resolve({ messages: [reply] });
    await expect.poll(() => qc.getQueryState(key)?.fetchStatus).toBe("idle");
    expect(received.join(" ")).not.toContain("#former");
    expect(reads).toBe(2);
    expect(qc.getQueryData(key)).toEqual(fresh);
  } finally {
    stop();
    qc.clear();
  }
});

it("cancels pending reads in the other viewers without discarding unrelated cached items", async () => {
  const qc = new QueryClient();
  const ongoing = [
    [chatKeys.around("other", "anchor"), { messages: [safe] }],
    [chatKeys.thread("other-root"), { root: safe, replies: [] }],
    [chatKeys.pins("other"), { pins: [{ message: safe }] }],
    [chatKeys.saved, { pages: [{ items: [{ message: safe }] }] }],
    [chatKeys.threadList, { pages: [{ threads: [{ root: safe }] }] }],
  ] as const;
  const late = Promise.withResolvers<unknown>();
  const pending = ongoing.map(([queryKey, data]) => {
    qc.setQueryData(queryKey, data);
    return qc.fetchQuery({ queryKey, queryFn: () => late.promise }).catch(() => undefined);
  });
  qc.setQueryData(chatKeys.messages("idle"), { messages: [safe] });
  removeRevokedChannel(qc, "former");
  late.resolve({ name: "#former" });
  await Promise.all(pending);
  for (const [key, previous] of ongoing) {
    expect(qc.getQueryData(key)).toEqual(previous);
    expect(qc.getQueryState(key)).toMatchObject({ status: "success", isInvalidated: true });
  }
  expect(qc.getQueryState(chatKeys.messages("idle"))?.isInvalidated).toBe(false);
  qc.clear();
});

it("drops saved and threaded projections of a removed channel and keeps other conversations", () => {
  const qc = new QueryClient();
  const item = { message: safe, conversation: { id: "other" } };
  const thread = { root: safe, conversation: { id: "other" }, unreadReplies: 1 };
  const privateRef = { id: "former", name: "#former" };
  qc.setQueryData(chatKeys.saved, {
    pages: [{ items: [item, { message: privatePost, conversation: privateRef }] }],
  });
  qc.setQueryData(chatKeys.threadList, {
    pages: [
      { threads: [thread], unreadThreads: 2 },
      { threads: [{ root: privatePost, conversation: privateRef, unreadReplies: 3 }] },
    ],
  });
  qc.setQueryData(chatKeys.thread("former-root"), { root: privatePost, replies: [] });
  qc.setQueryData(chatKeys.thread("live-root"), { root: safe, replies: [] });
  removeRevokedChannel(qc, "former");
  expect(qc.getQueryData(chatKeys.thread("former-root"))).toBeUndefined();
  expect(qc.getQueryData(chatKeys.thread("live-root"))).toEqual({ root: safe, replies: [] });
  expect(qc.getQueryData(chatKeys.saved)).toEqual({ pages: [{ items: [item] }] });
  expect(qc.getQueryData(chatKeys.threadList)).toEqual({
    pages: [{ threads: [thread], unreadThreads: 1 }, { threads: [] }],
  });
  qc.clear();
});
