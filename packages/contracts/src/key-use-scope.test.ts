import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { KeyDestination, KeyUseDecision, keyUseAction } from "./key-use";

it("accepts only the canonical destination origin and an approved operation", () => {
  for (const origin of [
    "https://Example.test",
    "https://example.test/path",
    "https://example.test:443",
    "https://user@example.test",
    "https://example.test?x=1",
    "file:///etc",
    "https://example.test/",
    "https://example.test.",
  ])
    expect(KeyDestination.safeParse({ origin, operation: "GET" }).success).toBe(false);
  expect(KeyDestination.parse({ origin: "https://example.test:8443", operation: "PATCH" }).operation).toBe(
    "PATCH",
  );
  expect(KeyDestination.safeParse({ origin: "https://example.test", operation: "CONNECT" }).success).toBe(
    false,
  );
});
it("only a single exact allowance can be confirmed", async () => {
  const hash = "a".repeat(64),
    id = randomUUID();
  const once = KeyUseDecision.parse({ decision: "allow", actionHash: hash, scope: "once" });
  expect(KeyUseDecision.safeParse({ ...once, taskId: randomUUID() }).success).toBe(false);
  expect(KeyUseDecision.safeParse({ ...once, decision: "decline" }).success).toBe(false);
  expect(await keyUseAction(id, 1, hash, "once")).not.toEqual(await keyUseAction(id, 1, hash, "task"));
});
