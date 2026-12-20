import { EventTypes } from "@ocw/contracts";
import type { TopicFrame } from "@ocw/realtime-client";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { expect, it } from "vitest";
import { createDockContext } from "./ask-context-store";
import { boardKeys } from "./board-queries";
import { onChannelMembership } from "./channel-membership";
import { chatKeys } from "./chat-queries";

const user = "1b18bbe5-ed89-47cc-93a1-74c4837c0280";
const id = "68a12994-1679-4445-a213-f5befd7fae18";
const ref = { kind: "channel" as const, conversationId: id };
const channel = { id, name: "private-briefing", visibility: "private" };
const frame = {
  op: "ev",
  seq: 1,
  topic: `user:${user}`,
  type: EventTypes.conversationMemberRemoved,
  data: { conversationId: id },
} as TopicFrame;

function fixture() {
  const qc = new QueryClient();
  const dock = createDockContext();
  dock.getState().update("agent", [{ ref, label: channel.name }]);
  qc.setQueryData(chatKeys.channels, { channels: [channel] });
  qc.setQueryData(chatKeys.messages(id), { messages: [{ conversationId: id }] });
  return { dock, qc };
}

it("forgets a previous private channel when its pane has unmounted but the dock is still pinned", () => {
  const { qc, dock } = fixture();
  onChannelMembership(qc, dock, user, frame);
  expect(dock.getState().read("agent")).toEqual([{ ref, label: "unavailable context 1" }]);
  expect(qc.getQueryData(chatKeys.messages(id))).toBeUndefined();
  expect(qc.getQueryData(chatKeys.channels)).toEqual({ channels: [] });
  qc.clear();
});

it("cancels the first page when membership ends before a pane can subscribe to the channel", async () => {
  const { qc, dock } = fixture();
  const key = chatKeys.messages(id);
  qc.removeQueries({ queryKey: key });
  const channelQuery = new QueryObserver(qc, { queryKey: chatKeys.channel(id), enabled: false });
  const stop = channelQuery.subscribe(() => {});
  const pending = Promise.withResolvers<{ messages: { body: string }[] }>();
  const opening = qc.fetchQuery({ queryKey: key, queryFn: () => pending.promise }).catch(() => undefined);
  try {
    expect(qc.getQueryState(key)?.fetchStatus).toBe("fetching");
    onChannelMembership(qc, dock, user, frame);
    pending.resolve({ messages: [{ body: "former channel" }] });
    await opening;
    expect(qc.getQueryData(key)).toBeUndefined();
    expect(qc.getQueryData(chatKeys.channels)).toEqual({ channels: [] });
    expect(dock.getState().read("agent")).toEqual([{ ref, label: "unavailable context 1" }]);
  } finally {
    stop();
    qc.clear();
  }
});

it("forgets the board and older column pages while the first board snapshot is pending", async () => {
  const { qc, dock } = fixture();
  qc.setQueryData(chatKeys.channels, { channels: [{ ...channel, layout: "board" }] });
  const snapshot = boardKeys.board(id);
  const column = boardKeys.columnPage(id, "todo");
  const other = boardKeys.board("other");
  qc.setQueryData(column, { cards: [{ title: "former board" }] });
  qc.setQueryData(other, { title: "another board" });
  const channelQuery = new QueryObserver(qc, { queryKey: chatKeys.channel(id), enabled: false });
  const stop = channelQuery.subscribe(() => {});
  const pending = Promise.withResolvers<{ title: string }>();
  const opening = qc
    .fetchQuery({ queryKey: snapshot, queryFn: () => pending.promise })
    .catch(() => undefined);
  try {
    expect(qc.getQueryState(snapshot)?.fetchStatus).toBe("fetching");
    onChannelMembership(qc, dock, user, frame);
    pending.resolve({ title: "former board" });
    await opening;
    expect(qc.getQueryData(snapshot)).toBeUndefined();
    expect(qc.getQueryData(column)).toBeUndefined();
    expect(qc.getQueryData(other)).toEqual({ title: "another board" });
    expect(qc.getQueryData(chatKeys.messages(id))).toBeUndefined();
    expect(qc.getQueryData(chatKeys.channels)).toEqual({ channels: [] });
  } finally {
    stop();
    qc.clear();
  }
});

it("clears the draft without detaching the open pane before its live revocation", () => {
  const { qc, dock } = fixture();
  const observer = new QueryObserver(qc, { queryKey: chatKeys.channel(id), enabled: false });
  const stop = observer.subscribe(() => {});
  try {
    onChannelMembership(qc, dock, user, frame);
    expect(dock.getState().read("agent")).toEqual([{ ref, label: "unavailable context 1" }]);
    expect(qc.getQueryState(chatKeys.messages(id))).toBeDefined();
  } finally {
    stop();
    qc.clear();
  }
});

it("ignores other users, membership additions, malformed events and a still-public channel", () => {
  const { qc, dock } = fixture();
  onChannelMembership(qc, dock, id, frame);
  onChannelMembership(qc, dock, user, { ...frame, type: EventTypes.conversationMemberAdded });
  onChannelMembership(qc, dock, user, { ...frame, data: null });
  qc.setQueryData(chatKeys.channels, { channels: [{ ...channel, visibility: "public" }] });
  onChannelMembership(qc, dock, user, frame);
  expect(dock.getState().read("agent")).toEqual([{ ref, label: channel.name }]);
  expect(qc.getQueryData(chatKeys.messages(id))).toBeDefined();
  qc.clear();
});
