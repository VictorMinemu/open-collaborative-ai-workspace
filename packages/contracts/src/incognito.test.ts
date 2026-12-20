import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { PrivateFrame, PrivateOpen, PrivateStatus, PrivateStop, PrivateTurn } from "./incognito";

const leaseId = randomUUID(),
  requestId = randomUUID();
const t = { leaseId, requestId, dialogue: [{ role: "user", text: "bound text" }] };
it("accepts only a bounded alternating dialogue ending in a user turn", () => {
  expect(PrivateTurn.parse(t)).toEqual(t);
  for (const x of [
    { requestId: "x" },
    { messageId: requestId },
    { tools: [] },
    { memory: false },
    { dialogue: [] },
    { dialogue: [{ role: "system", text: "x" }] },
    { dialogue: [{ role: "user", text: "x", fileId: requestId }] },
    { dialogue: [{ role: "assistant", text: "x" }] },
    { dialogue: [...t.dialogue, ...t.dialogue] },
    { dialogue: [{ role: "user", text: "🪁".repeat(4097) }] },
    { dialogue: Array.from({ length: 33 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", text: "x" })) },
    {
      dialogue: Array.from({ length: 5 }, (_, i) => ({
        role: i % 2 ? "assistant" : "user",
        text: "x".repeat(16384),
      })),
    },
  ])
    expect(PrivateTurn.safeParse({ ...t, ...x }).success).toBe(false);
});
it("separates control, disclosure and ephemeral text", () => {
  expect(PrivateOpen.safeParse({ reviewId: "a".repeat(64) }).success).toBe(true);
  expect(PrivateOpen.safeParse({ reviewId: "a".repeat(64), model: "replace" }).success).toBe(false);
  expect(PrivateStop.safeParse({ leaseId }).success).toBe(false);
  expect(PrivateStop.safeParse({ leaseId, generationId: requestId }).success).toBe(true);
  expect(PrivateStatus.safeParse({ leaseId, text: "x" }).success).toBe(false);
  expect(PrivateFrame.safeParse({ type: "delta", text: "safe" }).success).toBe(true);
  expect(PrivateFrame.safeParse({ type: "error", error: "raw exception" }).success).toBe(false);
});
