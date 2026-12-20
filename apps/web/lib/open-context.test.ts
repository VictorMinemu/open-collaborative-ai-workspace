import { expect, it } from "vitest";
import {
  contextChipLabel,
  formatContextParam,
  openContextOf,
  parseContextParam,
  suggestionLabel,
} from "./open-context";

const id = "4c4dfefd-a5fe-4c77-874c-841d5556d200";
const root = "4c4dfefd-a5fe-4c77-874c-841d5556d201";
const channel = { kind: "channel" as const, conversationId: id };
const thread = { kind: "thread" as const, conversationId: id, rootMessageId: root };
const session = { kind: "work_session" as const, sessionId: id };
it("recognizes an open view, with the current thread ahead of its channel and no self reference", () => {
  expect(openContextOf(`/chat/${id}`)).toEqual(channel);
  expect(openContextOf(`/chat/dm/${id}`)).toEqual(channel);
  expect(openContextOf(`/chat/dm/${id}`, null, null, id)).toBeNull();
  expect(openContextOf(`/chat/${id}`, new URLSearchParams(`thread=${root}`))).toEqual(thread);
  expect(openContextOf(`/chat/${id}`, null, root)).toEqual(thread);
  expect(openContextOf(`/work-zone/${id}`)).toEqual(session);
  expect(openContextOf("/chat/garbage")).toBeNull();
  expect(openContextOf(`/agent/${id}`)).toBeNull();
  expect(openContextOf("/settings")).toBeNull();
});
it("round-trips only complete UUID references and keeps labels out of the URL", () => {
  for (const ref of [channel, thread, session])
    expect(parseContextParam(formatContextParam(ref))).toEqual(ref);
  for (const value of [
    "channel:bad",
    `thread:${id}`,
    `thread:${id}:../../bad`,
    `work_session:${id}:x`,
    `file:${id}`,
    null,
  ])
    expect(parseContextParam(value)).toBeNull();
  expect(suggestionLabel(channel, "#general")).toBe("Ask about #general");
  expect(suggestionLabel(channel, "Chat with Mia")).toBe("Ask about this conversation");
  expect(suggestionLabel(thread, "Thread in #general")).toBe("Ask about this thread");
  expect(suggestionLabel(session, "First")).toBe("Ask about this session");
  expect(contextChipLabel(thread, "#general")).toBe("Thread in #general");
  expect(contextChipLabel(session, "x".repeat(500))).toHaveLength(120);
});
