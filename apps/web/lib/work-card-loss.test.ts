import { randomUUID } from "node:crypto";
import { type AgentCard, EventTypes, Message, type MessagePage } from "@ocw/contracts";
import { QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "./api";
import {
  cardKeys,
  followCard,
  launchCommand,
  onWorkCardFrame,
  resetWorkCards,
  watchWorkCardViewer,
  workCardKeys,
  workCardQuery,
  workCardSource,
} from "./card-queries";
import { applyMessage, chatKeys, loadNewer, loadOlder, useMessages, useMessagesAround } from "./chat-queries";
import { queryKeys } from "./queries";
import { onBootstrapFrame } from "./realtime";
import { workSessionScope, wzKeys } from "./workzone-queries";

const sessionId = randomUUID(),
  conversationId = randomUUID(),
  organizationId = randomUUID(),
  userId = randomUUID(),
  messageId = randomUUID(),
  generation = randomUUID();
const account = { sessionId: randomUUID(), organization: { id: organizationId }, user: { id: userId } };
const createdAt = "2026-12-17T12:00:00.000Z";
const card: AgentCard = {
  kind: "work_zone",
  title: "Restricted launch",
  platformOwned: true,
  decision: null,
  status: "running",
  fields: [{ label: "Host", value: "Private host" }],
  actions: [
    { kind: "follow", label: "Unfollow" },
    { kind: "open", label: "Open session", target: `/work-zone/${sessionId}` },
  ],
  version: 1,
  updatedAt: createdAt,
  following: true,
  viewerCan: ["follow"],
  workCard: { kind: "launch", sessionId, initiatorId: userId, generation },
};
const message = Message.parse({
  id: messageId,
  organizationId,
  conversationId,
  threadId: null,
  card,
  seq: 1,
  authorKind: "system",
  authorId: null,
  body: "Work Zone update",
  status: "sent",
  mentions: [],
  replyCount: 0,
  lastReplyAt: null,
  clientKind: null,
  createdAt,
  editedAt: null,
});
const changed = {
  op: "eph" as const,
  topic: `user:${userId}`,
  type: EventTypes.workSessionAccessChanged,
  data: { sessionId },
};
const clients: QueryClient[] = [];
afterEach(() => {
  for (const qc of clients.splice(0)) qc.clear();
  vi.restoreAllMocks();
  vi.useRealTimers();
});
function setup() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  clients.push(qc);
  qc.setQueryData(queryKeys.me, account);
  const scope = workSessionScope(qc, sessionId);
  watchWorkCardViewer(qc);
  const source = workCardSource(message)!;
  const key = workCardKeys.read(scope, source);
  const page = { messages: [message], lastSeq: 1, nextBefore: null };
  qc.setQueryData(chatKeys.messages(conversationId), page);
  qc.setQueryData(chatKeys.around(conversationId, messageId), page);
  qc.setQueryData(chatKeys.thread(messageId), { root: message, replies: [] });
  qc.setQueryData(chatKeys.pins(conversationId), { pins: [{ message }] });
  qc.setQueryData(chatKeys.saved, { pages: [{ items: [{ message }] }] });
  qc.setQueryData(chatKeys.threadList, { pages: [{ threads: [{ root: message }] }] });
  qc.setQueryData(["ai", "chat", conversationId], { chat: { id: conversationId }, messages: [message] });
  qc.setQueryData(["notices", "viewer", "one", messageId], {
    title: "Private host",
    link: { kind: "message", messageId, conversationId },
  });
  qc.setQueryData(["notices", "viewer", "all"], {
    pages: [{ items: [{ title: "Private host", link: { kind: "work_session", sessionId } }] }],
  });
  qc.setQueryData(cardKeys.card(messageId), card);
  qc.setQueryData(key, { kind: "launch", card });
  qc.setQueryData(wzKeys.session(sessionId), {
    session: { id: sessionId, title: card.title },
    following: true,
  });
  const data = () =>
    JSON.stringify(
      qc
        .getQueryCache()
        .getAll()
        .map((query) => query.state.data),
    );
  return { qc, scope, source, key, data };
}
it("drops access-controlled fields synchronously across detached, thread, saved, AI and current reader copies", () => {
  const { qc, data } = setup();
  expect(data()).toContain("Restricted launch");
  onBootstrapFrame(qc, changed);
  expect(data()).not.toMatch(/Restricted launch|Private host|Unfollow|following|workCard/);
});

const topic = `conv:${conversationId}`;
const update = {
  op: "ev" as const,
  topic,
  seq: 5,
  type: EventTypes.messageUpdated,
  data: { workCard: { messageId } },
};
it.each(["tail", "permalink"])(
  "refreshes one result without losing neighboring pages in the %s",
  async (kind) => {
    vi.useFakeTimers();
    const { qc } = setup();
    const { card: _card, ...neutral } = message;
    const rows = Array.from({ length: 150 }, (_, i) => ({
      ...neutral,
      id: randomUUID() as string,
      seq: i + 51,
      body: `Row ${i + 51}`,
    }));
    rows[10] = { ...neutral, seq: 61 };
    const anchorId = kind === "permalink" ? rows[75]!.id : null;
    const key = anchorId ? chatKeys.around(conversationId, anchorId) : chatKeys.messages(conversationId);
    const initial: MessagePage = anchorId
      ? { messages: rows.slice(50, 100), anchorId, nextBefore: 101, nextAfter: 150, lastSeq: 220 }
      : { messages: rows.slice(100), nextBefore: 151, lastSeq: 220 };
    qc.setQueryData(key, initial);
    function Reader() {
      useMessages(conversationId, !anchorId);
      useMessagesAround(conversationId, anchorId);
      return null;
    }
    renderToStaticMarkup(createElement(QueryClientProvider, { client: qc }, createElement(Reader)));
    const query = qc.getQueryCache().find({ queryKey: key, exact: true })!;
    const observer = new QueryObserver(qc, { ...query.options, queryKey: key, staleTime: Infinity });
    const stop = observer.subscribe(() => {});
    let granted = true;
    const result: AgentCard = {
      ...card,
      kind: "artifact",
      actions: [],
      status: "succeeded",
      workCard: {
        kind: "result",
        sessionId,
        initiatorId: userId,
        generation,
        artifactId: randomUUID(),
        artifactVersion: 1,
      },
    };
    const inserted = { ...neutral, id: randomUUID(), seq: 224 };
    const insertedRead = Promise.withResolvers<MessagePage>();
    vi.spyOn(api, "get").mockImplementation(async (path) => {
      if (path.endsWith(`&around=${inserted.id}`)) return insertedRead.promise;
      if (path.endsWith("&before=151"))
        return { messages: rows.slice(50, 100), nextBefore: 101, lastSeq: 220 };
      if (path.endsWith("&before=101")) return { messages: rows.slice(0, 50), nextBefore: 51, lastSeq: 220 };
      if (path.endsWith("&after=150"))
        return { messages: rows.slice(100), nextAfter: 200, nextBefore: null, lastSeq: 220 };
      if (path.endsWith(`&around=${messageId}`))
        return {
          messages: [granted ? { ...rows[10], card: result } : rows[10]],
          anchorId: messageId,
          nextBefore: 61,
          nextAfter: 61,
          lastSeq: 221,
        };
      return initial;
    });
    const page = () => qc.getQueryData<MessagePage>(key)!;
    try {
      await loadOlder(qc, conversationId, anchorId);
      if (anchorId) await loadNewer(qc, conversationId, anchorId);
      else await loadOlder(qc, conversationId);
      const before = page();
      expect(before.messages).toHaveLength(150);
      for (const [i, allowed] of [true, false, true].entries()) {
        granted = allowed;
        onWorkCardFrame(qc, { ...update, seq: 221 + i });
        expect(page().messages[10]?.card).toBeUndefined();
        await vi.advanceTimersByTimeAsync(160);
        expect(page().messages).toHaveLength(150);
        expect(page().messages[75]?.id).toBe(rows[75]!.id);
        expect(page().messages[10]?.card).toEqual(allowed ? result : undefined);
        expect(page().nextBefore).toBe(before.nextBefore);
        expect(page().nextAfter).toBe(before.nextAfter);
        expect(page().anchorId).toBe(before.anchorId);
        expect(page().lastSeq).toBe(before.lastSeq);
      }
      const created = {
        ...update,
        seq: 224,
        type: EventTypes.messageCreated,
        data: { message: inserted, workCard: { messageId: inserted.id } },
      };
      expect(onWorkCardFrame(qc, created)).toBe(false);
      applyMessage(qc, inserted);
      await vi.advanceTimersByTimeAsync(160);
      const other = { ...neutral, id: randomUUID(), seq: 225, body: "New message" };
      applyMessage(qc, other);
      insertedRead.resolve({
        messages: [{ ...inserted, card }],
        anchorId: inserted.id,
        nextBefore: 224,
        lastSeq: 225,
      });
      await vi.advanceTimersByTimeAsync(40);
      expect(page().messages).toHaveLength(anchorId ? 150 : 152);
      expect(page().messages[75]?.id).toBe(rows[75]!.id);
      expect(page().messages[10]?.card).toEqual(result);
      expect(page().nextBefore).toBe(before.nextBefore);
      expect(page().nextAfter).toBe(before.nextAfter);
      expect(page().anchorId).toBe(before.anchorId);
      if (!anchorId) expect(page().messages.slice(-2)).toEqual([{ ...inserted, card }, other]);
    } finally {
      stop();
    }
  },
);

it("keeps the checked AI projection when a remounted card replays the same session change", async () => {
  vi.useFakeTimers();
  const { qc } = setup();
  const key = ["ai", "chat", conversationId];
  const fresh = { chat: { id: conversationId }, messages: [message] };
  const read = vi.fn(async () => fresh);
  const observer = new QueryObserver(qc, { queryKey: key, queryFn: read, staleTime: Infinity });
  const stop = observer.subscribe(() => {});
  const sessionChange = { ...changed, op: "ev", topic: `ws:${sessionId}`, seq: 12 } as const;
  try {
    onWorkCardFrame(qc, sessionChange);
    expect(qc.getQueryData(key)).not.toEqual(fresh);
    await vi.advanceTimersByTimeAsync(160);
    expect(qc.getQueryData(key)).toEqual(fresh);
    // Removing the last card listener ends the subscription. Its replacement
    // receives a different object with the same durable event on resubscribe.
    onWorkCardFrame(qc, structuredClone(sessionChange));
    expect(qc.getQueryData(key)).toEqual(fresh);
    await vi.advanceTimersByTimeAsync(160);
    expect(read).toHaveBeenCalledOnce();
    onWorkCardFrame(qc, { ...sessionChange, seq: 13 });
    expect(qc.getQueryData(key)).not.toEqual(fresh);
    await vi.advanceTimersByTimeAsync(160);
    expect(qc.getQueryData(key)).toEqual(fresh);
    onWorkCardFrame(qc, { ...changed, topic: sessionChange.topic });
    expect(qc.getQueryData(key)).not.toEqual(fresh);
  } finally {
    stop();
  }
});
it("scopes a replayed access change to its login and cache and never suppresses a live denial", () => {
  const first = setup();
  const second = setup();
  const frame = { ...changed, op: "ev", topic: `ws:${sessionId}`, seq: 17 } as const;
  for (const { qc, data } of [first, second]) {
    onWorkCardFrame(qc, structuredClone(frame));
    expect(data()).not.toContain("Restricted launch");
    qc.setQueryData(queryKeys.me, { ...account, sessionId: randomUUID() });
    const page = { messages: [message], lastSeq: 1, nextBefore: null };
    qc.setQueryData(chatKeys.messages(conversationId), page);
    onWorkCardFrame(qc, structuredClone(frame));
    expect(data()).not.toContain("Restricted launch");
    qc.setQueryData(chatKeys.messages(conversationId), page);
    onWorkCardFrame(qc, { ...changed, type: EventTypes.permissionDenied });
    expect(data()).not.toContain("Restricted launch");
  }
});
it("inserts a neutral notice before reading the authorized source once across simultaneous listeners", async () => {
  vi.useFakeTimers();
  const { qc } = setup();
  const key = chatKeys.messages(conversationId);
  const empty = { messages: [] as Message[], lastSeq: 0, nextBefore: null };
  qc.setQueryData(key, empty);
  const read = vi.fn(async () => ({ ...empty, messages: [message] }));
  const observer = new QueryObserver(qc, { queryKey: key, queryFn: read, staleTime: Infinity });
  const stop = observer.subscribe(() => {});
  try {
    const { card: _listed, ...neutral } = message;
    const event = {
      ...update,
      type: EventTypes.messageCreated,
      data: { message: neutral, workCard: { messageId } },
    };
    expect(onWorkCardFrame(qc, event)).toBe(false);
    applyMessage(qc, neutral);
    expect(onWorkCardFrame(qc, event)).toBe(false);
    expect(qc.getQueryData(key)).toEqual({ ...empty, messages: [neutral] });
    expect(read).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(150);
    expect(read).toHaveBeenCalledTimes(1);
    expect(qc.getQueryData(key)).toEqual({ ...empty, messages: [message] });
  } finally {
    stop();
  }
});

it("still reads the authorized card when another live row reaches the cache during replay", async () => {
  vi.useFakeTimers();
  const { qc } = setup();
  const key = chatKeys.messages(conversationId);
  const empty = { messages: [] as Message[], lastSeq: 0, nextBefore: null };
  qc.setQueryData(key, empty);
  const { card: _listed, ...neutral } = message;
  const other = { ...neutral, id: randomUUID(), seq: message.seq + 1, body: "Next message" };
  const read = vi.fn(async () => ({ ...empty, messages: [message, other] }));
  const observer = new QueryObserver(qc, { queryKey: key, queryFn: read, staleTime: Infinity });
  const stop = observer.subscribe(() => {});
  try {
    const event = {
      ...update,
      type: EventTypes.messageCreated,
      data: { message: neutral, workCard: { messageId } },
    };
    expect(onWorkCardFrame(qc, event)).toBe(false);
    applyMessage(qc, neutral);
    await vi.advanceTimersByTimeAsync(5);
    applyMessage(qc, other);
    expect(qc.getQueryData(key)).toEqual({ ...empty, messages: [neutral, other] });
    await vi.advanceTimersByTimeAsync(150);
    expect(read).toHaveBeenCalledTimes(1);
    expect(qc.getQueryData(key)).toEqual({ ...empty, messages: [message, other] });
  } finally {
    stop();
  }
});

it("keeps a checked refresh after stripping a projected row and applying an unrelated message", async () => {
  vi.useFakeTimers();
  const { qc } = setup();
  const key = chatKeys.messages(conversationId);
  const { card: _listed, ...neutral } = message;
  const other = { ...neutral, id: randomUUID(), seq: message.seq + 1, body: "Another message" };
  const fresh = { ...message, card: { ...card, version: 3 } };
  const read = vi.fn(async () => ({ messages: [fresh, other] }));
  const observer = new QueryObserver(qc, { queryKey: key, queryFn: read, staleTime: Infinity });
  const stop = observer.subscribe(() => {});
  try {
    expect(onWorkCardFrame(qc, update)).toBe(true);
    await vi.advanceTimersByTimeAsync(5);
    applyMessage(qc, other);
    expect(qc.getQueryData(key)).toMatchObject({ messages: [neutral, other] });
    expect(JSON.stringify(qc.getQueryData(key))).not.toContain("Restricted launch");
    await vi.advanceTimersByTimeAsync(150);
    expect(read).toHaveBeenCalledTimes(1);
    expect(qc.getQueryData(key)).toEqual({ messages: [fresh, other] });
  } finally {
    stop();
  }
});

it("rechecks an exact Work Zone update after a concurrent read returned only the neutral row", async () => {
  vi.useFakeTimers();
  const { qc } = setup();
  const key = chatKeys.messages(conversationId);
  const { card: _listed, ...neutral } = message;
  const fresh = { ...message, card: { ...card, version: 3 } };
  const read = vi
    .fn()
    .mockResolvedValueOnce({ messages: [neutral] })
    .mockResolvedValue({ messages: [fresh] });
  const observer = new QueryObserver(qc, { queryKey: key, queryFn: read, staleTime: Infinity });
  const stop = observer.subscribe(() => {});
  try {
    expect(onWorkCardFrame(qc, update)).toBe(true);
    await vi.advanceTimersByTimeAsync(160);
    expect(read).toHaveBeenCalledTimes(1);
    expect(qc.getQueryData(key)).toEqual({ messages: [neutral] });
    onWorkCardFrame(qc, { ...update, seq: 6, data: { workCard: { messageId: randomUUID() } } });
    onWorkCardFrame(qc, { ...update, seq: 7, data: { workCard: { messageId, title: "Untrusted" } } });
    await vi.advanceTimersByTimeAsync(160);
    expect(read).toHaveBeenCalledTimes(1);
    expect(onWorkCardFrame(qc, { ...update, seq: 8 })).toBe(true);
    expect(onWorkCardFrame(qc, { ...update, seq: 8 })).toBe(true);
    expect(qc.getQueryData(key)).toEqual({ messages: [neutral] });
    await vi.advanceTimersByTimeAsync(160);
    expect(read).toHaveBeenCalledTimes(2);
    expect(qc.getQueryData(key)).toEqual({ messages: [fresh] });
  } finally {
    stop();
  }
});
it("does not read a neutral insertion while offline and refreshes it on reconnect", async () => {
  vi.useFakeTimers();
  const { qc } = setup();
  const key = chatKeys.messages(conversationId);
  const { card: _listed, ...neutral } = message;
  const empty = { messages: [] as Message[], lastSeq: 0, nextBefore: null };
  qc.setQueryData(key, empty);
  const read = vi.fn(async () => ({ ...empty, messages: [message] }));
  const observer = new QueryObserver(qc, { queryKey: key, queryFn: read, staleTime: Infinity });
  const stop = observer.subscribe(() => {});
  try {
    const frame = {
      ...update,
      type: EventTypes.messageCreated,
      data: { message: neutral, workCard: { messageId } },
    };
    expect(onWorkCardFrame(qc, frame)).toBe(false);
    applyMessage(qc, neutral);
    await vi.advanceTimersByTimeAsync(10);
    resetWorkCards(qc, {}, "offline");
    await vi.advanceTimersByTimeAsync(180);
    expect(read).not.toHaveBeenCalled();
    expect(qc.getQueryData(key)).toEqual({ ...empty, messages: [neutral] });
    resetWorkCards(qc, {}, "reconnect");
    await vi.advanceTimersByTimeAsync(180);
    expect(read).toHaveBeenCalledTimes(1);
    expect(qc.getQueryData(key)).toEqual({ ...empty, messages: [message] });
  } finally {
    stop();
  }
});

it.each(["login", "unmount"] as const)("does not revive a pending card read after %s", async (change) => {
  vi.useFakeTimers();
  const { qc } = setup();
  const key = chatKeys.messages(conversationId);
  const empty = { messages: [] as Message[], lastSeq: 0, nextBefore: null };
  qc.setQueryData(key, empty);
  const read = vi.fn(async () => ({ ...empty, messages: [message] }));
  const observer = new QueryObserver(qc, { queryKey: key, queryFn: read, staleTime: Infinity });
  const stop = observer.subscribe(() => {});
  try {
    const { card: _listed, ...neutral } = message;
    expect(
      onWorkCardFrame(qc, {
        ...update,
        type: EventTypes.messageCreated,
        data: { message: neutral, workCard: { messageId } },
      }),
    ).toBe(false);
    applyMessage(qc, neutral);
    await vi.advanceTimersByTimeAsync(5);
    if (change === "login") qc.setQueryData(queryKeys.me, { ...account, sessionId: randomUUID() });
    else stop();
    await vi.advanceTimersByTimeAsync(150);
    expect(read).not.toHaveBeenCalled();
    expect(qc.getQueryData(key)).toEqual({ ...empty, messages: [neutral] });
  } finally {
    stop();
  }
});

it("treats reordered updates as read requests and discards late, duplicate and malformed markers", async () => {
  vi.useFakeTimers();
  const { qc, data } = setup();
  const key = chatKeys.around(conversationId, messageId);
  const stale = Promise.withResolvers<{ messages: Message[] }>();
  const fresh = { messages: [{ ...message, card: { ...card, title: "Current", version: 3 } }] };
  const read = vi.fn().mockReturnValueOnce(stale.promise).mockResolvedValue(fresh);
  const observer = new QueryObserver(qc, { queryKey: key, queryFn: read, retry: false });
  const received: string[] = [];
  const stop = observer.subscribe((next) => {
    if (next.data) received.push(JSON.stringify(next.data));
  });
  try {
    expect(onWorkCardFrame(qc, { ...update, data: { workCard: { messageId, title: "Untrusted" } } })).toBe(
      true,
    );
    expect(data()).toContain("Restricted launch");
    expect(onWorkCardFrame(qc, update)).toBe(true);
    expect(onWorkCardFrame(qc, update)).toBe(true);
    expect(onWorkCardFrame(qc, { ...update, seq: 3 })).toBe(true);
    expect(data()).not.toContain("Restricted launch");
    received.length = 0;
    stale.resolve({ messages: [message] });
    await vi.advanceTimersByTimeAsync(160);
    expect(read).toHaveBeenCalledTimes(2);
    expect(qc.getQueryData(key)).toEqual(fresh);
    expect(received.join(" ")).not.toMatch(/Restricted launch|Untrusted/);
  } finally {
    stop();
  }
});

it("does not trust the last receipt after a lost invalidation and reconnect", async () => {
  vi.useFakeTimers();
  const { qc, data } = setup();
  const key = chatKeys.messages(conversationId);
  const read = vi.fn(async () => ({ messages: [] }));
  const observer = new QueryObserver(qc, { queryKey: key, queryFn: read, staleTime: Infinity });
  const stop = observer.subscribe(() => {});
  try {
    resetWorkCards(qc, {}, "offline");
    expect(data()).not.toMatch(/Restricted launch|Private host|Unfollow|workCard/);
    await vi.advanceTimersByTimeAsync(200);
    expect(read).not.toHaveBeenCalled();
    resetWorkCards(qc, {}, "reconnect");
    await vi.advanceTimersByTimeAsync(200);
    expect(read).toHaveBeenCalledTimes(1);
    expect(qc.getQueryData(key)).toEqual({ messages: [] });
  } finally {
    stop();
  }
});

it.each(["share", "source", "session", "account", "deleted"] as const)(
  "cancels a pending authorization on %s loss independently of another reader",
  async (reason) => {
    const { qc, scope, source, key, data } = setup();
    const other = setup();
    const waiting = Promise.withResolvers<unknown>();
    const get = vi.spyOn(api, "get").mockReturnValueOnce(waiting.promise);
    const read = qc.fetchQuery(workCardQuery(qc, scope, source)).catch(() => null);
    expect(get).toHaveBeenCalledOnce();
    if (reason === "account") {
      qc.setQueryData(queryKeys.me, { ...account, sessionId: randomUUID() });
      qc.setQueryData(queryKeys.me, account);
    } else if (reason === "source") {
      onWorkCardFrame(qc, {
        ...update,
        type: EventTypes.aiChatAccessChanged,
        data: { conversationId, access: null },
      });
    } else if (reason === "deleted") {
      onWorkCardFrame(qc, {
        ...update,
        type: EventTypes.messageDeleted,
        data: { conversationId, messageId, threadId: null, deletedAt: createdAt, replyCount: 0 },
      });
    } else if (reason === "share") {
      onWorkCardFrame(qc, {
        ...update,
        topic: `ws:${sessionId}`,
        type: EventTypes.workSessionAccessChanged,
        data: { sessionId },
      });
    } else onBootstrapFrame(qc, changed);
    expect(qc.getQueryData(key)).toBeUndefined();
    expect(get.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    waiting.resolve({ anchorId: messageId, messages: [message] });
    expect(await read).toBeNull();
    expect(data()).not.toMatch(/Restricted launch|Private host|Unfollow|workCard/);
    expect(other.data()).toContain("Restricted launch");
  },
);
it.each(["open", "unfollow"] as const)(
  "does not restore a link or follow badge after a late %s",
  async (command) => {
    const { qc, scope, source, key, data } = setup();
    const snapshot = { card, origin: { messageId, generation, version: 1, revision: "a".repeat(64) } };
    qc.removeQueries({ queryKey: key, exact: true });
    qc.setQueryData(key, snapshot);
    const navigate = vi.fn();
    const waiting = Promise.withResolvers<unknown>();
    const write = vi.spyOn(api, command === "open" ? "post" : "del").mockReturnValue(waiting.promise);
    const pending = launchCommand(
      qc,
      scope,
      source,
      snapshot,
      command,
      new AbortController().signal,
      navigate,
    );
    expect(write).toHaveBeenCalledOnce();
    onWorkCardFrame(qc, update);
    waiting.resolve(
      command === "open" ? { sessionId, target: `/work-zone/${sessionId}` } : { sessionId, following: false },
    );
    await expect(pending).rejects.toThrow();
    expect(navigate).not.toHaveBeenCalled();
    expect(data()).not.toMatch(/Restricted launch|Private host|Unfollow|following|workCard/);
  },
);

it("never routes a platform launch through bot Follow or its optimistic rollback", async () => {
  const { qc, data } = setup();
  const post = vi.spyOn(api, "post").mockResolvedValue({});
  await expect(followCard(qc, messageId, true, card)).rejects.toThrow();
  expect(post).not.toHaveBeenCalled();
  expect(data()).toContain("Restricted launch");
});
it("isolates work updates from foreign topics, independent conversations and ordinary cards", () => {
  const { qc, data } = setup();
  const otherId = randomUUID(),
    otherCard = { ...card, title: "Bot note", workCard: undefined, platformOwned: false };
  qc.setQueryData(chatKeys.messages(otherId), {
    messages: [{ ...message, conversationId: otherId, id: otherId, card: otherCard }],
  });
  qc.setQueryData(cardKeys.card(otherId), otherCard);
  onWorkCardFrame(qc, { ...changed, topic: `user:${otherId}` });
  onWorkCardFrame(qc, { ...changed, topic: `ws:${otherId}` });
  expect(data()).toContain("Restricted launch");
  onWorkCardFrame(qc, update);
  expect(data()).not.toContain("Restricted launch");
  expect(qc.getQueryData(cardKeys.card(otherId))).toEqual(otherCard);
  expect(data()).toContain("Bot note");
});
