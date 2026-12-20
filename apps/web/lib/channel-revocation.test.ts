import { QueryClient } from "@tanstack/react-query";
import { expect, it } from "vitest";
import {
  askContextBody,
  consumeAskContext,
  createDockContext,
  forgetChannelLabels,
  requestAskContext,
} from "./ask-context-store";
import { chatKeys, removeRevokedChannel } from "./chat-queries";

it("forgets the private channel before the next list refresh and ignores a late response", async () => {
  const qc = new QueryClient();
  const previous = { id: "previous", name: "Removed workspace" };
  const readable = { id: "readable", name: "Visible workspace" };
  const list = { channels: [previous, readable], userSeq: 23, orgSeq: 7 };
  qc.setQueryData(chatKeys.channels, list);
  const request = Promise.withResolvers<typeof list>();
  const stale = qc
    .fetchQuery({ queryKey: chatKeys.channels, queryFn: () => request.promise })
    .catch(() => null);
  expect(qc.getQueryState(chatKeys.channels)?.fetchStatus).toBe("fetching");
  const { id } = previous;
  const details = [
    chatKeys.channel(id),
    chatKeys.members(id),
    chatKeys.messages(id),
    chatKeys.around(id, "message"),
    chatKeys.pins(id),
    chatKeys.quote(id, "message"),
  ];
  for (const key of details) {
    qc.setQueryData(key, { messages: [], pins: [], label: previous.name });
    expect(qc.getQueryData(key)).toBeDefined();
  }
  qc.setQueryData(chatKeys.channel(readable.id), readable);
  removeRevokedChannel(qc, id);
  const remaining = { ...list, channels: [readable] };
  expect(qc.getQueryData(chatKeys.channels)).toEqual(remaining);
  for (const key of details) expect(qc.getQueryData(key)).toBeUndefined();
  expect(qc.getQueryData(chatKeys.channel(readable.id))).toEqual(readable);

  request.resolve(list);
  await stale;
  expect(qc.getQueryData(chatKeys.channels)).toEqual(remaining);
  expect(qc.getQueryState(chatKeys.channels)?.isInvalidated).toBe(true);
  qc.clear();
});

it("immediately drops channel and thread labels in another conversation even without a second send", () => {
  const qc = new QueryClient();
  const item = { kind: "channel", ordinal: 1, readable: true, href: "/chat/old", label: "#weekly" };
  const thread = {
    ...item,
    ordinal: 2,
    kind: "thread",
    href: "/chat/old?thread=one",
    label: "Thread in #weekly",
  };
  const other = { ...item, ordinal: 3, href: "/chat/older", label: "#visible" };
  const message = { conversationId: "agent", body: "My own answer", contextRefs: [item, thread, other] };
  qc.setQueryData(chatKeys.messages("agent"), { messages: [message] });
  qc.setQueryData(chatKeys.pins("agent"), { pins: [{ message }] });
  qc.setQueryData(chatKeys.saved, { pages: [{ items: [{ message }] }] });
  removeRevokedChannel(qc, "old");
  const expected = {
    ...message,
    contextRefs: [
      { ...item, readable: false, href: null, label: null },
      { ...thread, readable: false, href: null, label: null },
      other,
    ],
  };
  expect(qc.getQueryData(chatKeys.messages("agent"))).toEqual({ messages: [expected] });
  expect(qc.getQueryData(chatKeys.pins("agent"))).toEqual({ pins: [{ message: expected }] });
  expect(qc.getQueryData(chatKeys.saved)).toEqual({ pages: [{ items: [{ message: expected }] }] });
  qc.clear();
});

it("forgets a dock label and pending handoff without silently dropping an attachment from a draft", () => {
  const store = createDockContext();
  const channel = { ref: { kind: "channel" as const, conversationId: "lost" }, label: "#hidden" };
  const other = { ref: { kind: "channel" as const, conversationId: "kept" }, label: "#visible" };
  const thread = {
    ref: { kind: "thread" as const, conversationId: "lost", rootMessageId: "root" },
    label: "#hidden",
  };
  store.getState().update("agent", [channel, other, thread]);
  requestAskContext("pending", channel);
  forgetChannelLabels(store, "lost");
  const draft = store.getState().read("agent");
  expect(draft.map((item) => item.label)).toEqual([
    "unavailable context 1",
    "#visible",
    "unavailable context 3",
  ]);
  expect(askContextBody(draft)).toEqual({ contextRefs: [channel.ref, other.ref, thread.ref] });
  expect(consumeAskContext("pending")).toEqual([{ ...channel, label: "unavailable context 1" }]);
});
