import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { MiniAppInvalidate } from "./mini-app-bridge";
import { miniAppLimits as limits, miniAppBytes, miniAppFits } from "./mini-app-limits";
import { MiniAppValues } from "./mini-app-schema";

it("charges canonical UTF-8 bytes, including property names and escaping, at the final byte", () => {
  const fixed = miniAppBytes(JSON.stringify({ note: "🪴\n" }));
  const note = "🪴\n" + "x".repeat(limits.rowBytes - fixed);
  expect(miniAppBytes(JSON.stringify({ note }))).toBe(32768);
  expect(MiniAppValues.safeParse({ note }).success).toBe(true);
  expect(MiniAppValues.safeParse({ note: note + "x" }).success).toBe(false);
  for (const value of [limits.manifestBytes, limits.requestBytes, limits.resultBytes, limits.initBytes]) {
    const s = "x".repeat(value - 2);
    expect(miniAppFits(s, value)).toBe(true);
    expect(miniAppFits(s + "x", value)).toBe(false);
  }
});
it("checks data descriptors before serialization and rejects sparse or accessor arrays", () => {
  let calls = 0;
  const array: string[] = [];
  Object.defineProperty(array, 0, {
    enumerable: true,
    get() {
      calls++;
      return "read";
    },
  });
  expect(miniAppFits(array, 100)).toBe(false);
  expect(calls).toBe(0);
  expect(miniAppFits(new Array(8), 100)).toBe(false);
});
it("refuses the ninth subscription and duplicate invalidation aliases", () => {
  const aliases = Array.from({ length: limits.subscriptions }, (_, i) => "key" + i);
  const event = {
    abi: 1,
    correlation: randomUUID(),
    kind: "invalidate",
    aliases,
    scope: { appId: randomUUID(), releaseId: randomUUID(), generation: 1, digest: "a".repeat(64) },
  };
  expect(MiniAppInvalidate.safeParse(event).success).toBe(true);
  for (const extra of [
    [...aliases, "more"],
    ["repeat", "repeat"],
  ])
    expect(MiniAppInvalidate.safeParse({ ...event, aliases: extra }).success).toBe(false);
});
