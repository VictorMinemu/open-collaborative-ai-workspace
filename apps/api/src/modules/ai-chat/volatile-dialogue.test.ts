import { randomUUID } from "node:crypto";
import { PrivateTurn } from "@ocw/contracts";
import { expect, it } from "vitest";
import { buildVolatileMessages } from "./build-model-messages";

it("uses only validated roles and server instructions, and enforces the actual context budget", () => {
  const { dialogue } = PrivateTurn.parse({
    requestId: randomUUID(),
    leaseId: randomUUID(),
    dialogue: [
      { role: "user", text: "hello" },
      { role: "assistant", text: "yes" },
      { role: "user", text: "again" },
    ],
  });
  const prompt = buildVolatileMessages(dialogue, 4096);
  expect(prompt.messages).toEqual([
    { role: "user", content: "hello" },
    { role: "assistant", content: "yes" },
    { role: "user", content: "again" },
  ]);
  expect(prompt.maxOutputTokens).toBeLessThan(4096);
  expect(() => buildVolatileMessages(dialogue, 2)).toThrow();
});
