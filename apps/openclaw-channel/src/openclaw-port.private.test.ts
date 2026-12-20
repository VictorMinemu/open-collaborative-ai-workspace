import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { privateSessionKey } from "./subagent-lane.js";
import { privatePort, testEvent } from "./testing-private-turn.js";

it("enters two server lanes concurrently and serializes a later event of the first", async () => {
  const port = privatePort(async () => {
    throw new Error("No inference expected");
  });
  const a = testEvent(),
    b = { ...a, eventId: randomUUID(), laneId: randomUUID() },
    c = { ...a, eventId: randomUUID() };
  const both = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const order: string[] = [];
  const enter = (e: typeof a) =>
    port.inPrivateLane!(e, new AbortController().signal, async () => {
      order.push(e.eventId);
      if (order.length === 2) both.resolve();
      if (e === a) await release.promise;
    });
  const runs = [enter(a), enter(b), enter(c)];
  await both.promise;
  expect(order).toEqual([a.eventId, b.eventId]);
  release.resolve();
  await Promise.all(runs);
  expect(order.at(-1)).toBe(c.eventId);
  expect(privateSessionKey(a)).toBe(privateSessionKey(c));
});
