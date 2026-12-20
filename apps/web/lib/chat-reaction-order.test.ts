import type { ReactionUpdatedEvent } from "@ocw/contracts";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { expect, it } from "vitest";
import { refreshQueue } from "./bot-queue-queries";
import { applyReactionUpdate, chatKeys } from "./chat-queries";

const actor = { kind: "agent", id: "bot" } as const;
const event: ReactionUpdatedEvent = {
  messageId: "post",
  conversationId: "dm",
  threadId: null,
  emoji: "👀",
  count: 1,
  members: [actor],
  actor,
  added: true,
};
const post = { id: event.messageId, conversationId: event.conversationId };
const chip = { emoji: event.emoji, count: 1, mine: false, members: event.members };

it("does not let an earlier bot queue reload erase a delivered reaction or lose the new queue position", async () => {
  const qc = new QueryClient();
  const queryKey = chatKeys.messages("dm");
  const original = { messages: [post] };
  const first = Promise.withResolvers<typeof original>();
  const latest = { messages: [{ ...post, botQueue: { position: 2 }, reactions: [chip] }] };
  let reads = 0;
  qc.setQueryData(queryKey, original);
  const observer = new QueryObserver(qc, {
    queryKey,
    queryFn: () => (++reads === 1 ? first.promise : Promise.resolve(latest)),
    staleTime: Infinity,
    retry: false,
  });
  const stop = observer.subscribe(() => {});
  try {
    refreshQueue(qc, "dm");
    expect(reads).toBe(1);
    applyReactionUpdate(qc, event, "reader");
    expect(qc.getQueryData(queryKey)).toMatchObject({ messages: [{ reactions: [chip] }] });
    first.resolve(original);
    await expect.poll(() => qc.getQueryState(queryKey)?.fetchStatus).toBe("idle");
    expect(qc.getQueryData(queryKey)).toEqual(latest);
    expect(reads).toBe(2);
  } finally {
    stop();
    qc.clear();
  }
});

it("keeps an undo on detached windows and the cached thread root when older pages resolve later", async () => {
  const qc = new QueryClient();
  const previous = { ...post, reactions: [chip] };
  const anchor = chatKeys.around("dm", "older");
  const root = chatKeys.thread(post.id);
  const other = chatKeys.messages("other");
  const pending = Promise.withResolvers<void>();
  const reads = [
    [anchor, { messages: [previous] }],
    [root, { root: previous, replies: [] }],
    [other, { messages: [] }],
  ] as const;
  const loading = reads.map(([queryKey, data]) => {
    qc.setQueryData(queryKey, data);
    return qc.fetchQuery({
      queryKey,
      queryFn: async () => {
        await pending.promise;
        return data;
      },
    });
  });
  const complete = Promise.allSettled(loading);
  applyReactionUpdate(qc, { ...event, added: false, count: 0, members: [] }, "reader");
  pending.resolve();
  await complete;
  expect(qc.getQueryData(anchor)).toMatchObject({ messages: [{ reactions: [] }] });
  expect(qc.getQueryData(root)).toMatchObject({ root: { reactions: [] } });
  expect(qc.getQueryData(other)).toEqual({ messages: [] });
  expect(qc.getQueryState(other)?.isInvalidated).toBe(false);
  qc.clear();
});

it("restarts an initial thread read on a reply reaction and leaves the idle conversation alone", async () => {
  const qc = new QueryClient();
  const threadId = "root";
  const queryKey = chatKeys.thread(threadId);
  const tail = chatKeys.messages("dm");
  qc.setQueryData(tail, { messages: [{ id: threadId }] });
  const first = Promise.withResolvers<{ replies: (typeof post)[] }>();
  const latest = { replies: [{ ...post, reactions: [chip] }] };
  let reads = 0;
  const observer = new QueryObserver(qc, {
    queryKey,
    queryFn: () => (++reads === 1 ? first.promise : Promise.resolve(latest)),
    retry: false,
  });
  const stop = observer.subscribe(() => {});
  try {
    applyReactionUpdate(qc, { ...event, threadId }, "reader");
    first.resolve({ replies: [post] });
    await expect.poll(() => qc.getQueryState(queryKey)?.fetchStatus).toBe("idle");
    expect(qc.getQueryData(queryKey)).toEqual(latest);
    expect(qc.getQueryState(tail)?.isInvalidated).toBe(false);
    applyReactionUpdate(qc, { ...event, threadId }, "reader");
    expect(reads).toBe(2);
  } finally {
    stop();
    qc.clear();
  }
});
