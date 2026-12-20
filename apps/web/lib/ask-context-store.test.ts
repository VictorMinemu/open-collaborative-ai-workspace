import { expect, it } from "vitest";
import { appendContext, consumeAskContext, createDockContext, requestAskContext } from "./ask-context-store";

const channel = { ref: { kind: "channel" as const, conversationId: "1" }, label: "#news" };
it("a request only reaches its chosen chat, once, with three distinct references at most", () => {
  for (let n = 1; n < 6; n++)
    requestAskContext("a", { ...channel, ref: { ...channel.ref, conversationId: String(n) } });
  requestAskContext("b", channel);
  expect(consumeAskContext("other")).toEqual([]);
  const refs = consumeAskContext("a");
  expect(refs).toHaveLength(3);
  expect(appendContext(refs, [channel])).toEqual(refs);
  expect(appendContext([channel], [channel])).toEqual([channel]);
  expect(consumeAskContext("a")).toEqual([]);
  expect(consumeAskContext("b")).toEqual([channel]);
});

it("a dock draft survives collapsing its panel, belongs to one authenticated shell and clears when unpinned", () => {
  const mine = createDockContext(),
    another = createDockContext();
  mine.getState().update("chat", [channel]);
  expect(mine.getState().read("chat")).toEqual([channel]);
  expect(another.getState().read("chat")).toEqual([]);
  expect(mine.getState().read("other")).toEqual([]);
  mine.getState().retain("other");
  expect(mine.getState().read("chat")).toEqual([]);
});
