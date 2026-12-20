import { randomUUID } from "node:crypto";
import { Id } from "@ocw/contracts";
import { expect, it } from "vitest";
import { helperEventId } from "./subagent-queue";

it("derives one UUIDv8 of 128 bits per slot and ordinal, including replay", () => {
  const id = randomUUID();
  const events = Array.from({ length: 5 }, (_, i) => helperEventId(id, i + 1));
  for (const event of events) expect(Id.safeParse(event).success).toBe(true);
  expect(new Set(events).size).toBe(5);
  expect(helperEventId(id, 1)).toBe(events[0]);
  expect(events).not.toContain(helperEventId(randomUUID(), 1));
  expect(() => helperEventId(id, 6)).toThrow();
});
