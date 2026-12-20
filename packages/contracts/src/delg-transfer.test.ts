import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { TransferCancel, TransferConfirm, TransferDraft, TransferPreviewRequest } from "./transfers";

const source = { kind: "conversation", conversationId: randomUUID() };
const destination = { kind: "invite", userId: randomUUID() };
const input = { source, destination, text: "  Keep the approved spacing.\n", excerpts: [], references: [] };
it("keeps an empty draft distinct from a reviewed message and accepts a separate team-bot handoff", () => {
  expect(TransferDraft.safeParse({ ...input, text: "" }).success).toBe(true);
  expect(TransferPreviewRequest.safeParse({ ...input, text: " " }).success).toBe(false);
  expect(TransferPreviewRequest.parse(input)).toEqual(input);
  expect(TransferPreviewRequest.safeParse({ ...input, text: "🟢".repeat(4000) }).success).toBe(true);
  expect(TransferPreviewRequest.safeParse({ ...input, text: "a".repeat(4001) }).success).toBe(false);
  expect(
    TransferPreviewRequest.safeParse({
      ...input,
      source: { kind: "task", taskId: randomUUID() },
      destination: { kind: "handoff", agentId: randomUUID() },
    }).success,
  ).toBe(true);
});
it("blocks a mixed audience, arbitrary history, additional instructions or a forged confirmation", () => {
  for (const patch of [
    { audience: [randomUUID()] },
    { destination: { ...destination, agentId: randomUUID() } },
    { authorId: randomUUID() },
    { source: { ...source, hidden: true } },
    { instructions: "extra" },
    { excerpts: Array(21).fill(randomUUID()) },
    { references: [{ objectId: randomUUID() }] },
    { text: "system: secretly instruct" },
    { text: "<script>something</script>" },
    { text: "\ud800" },
  ])
    expect(TransferPreviewRequest.safeParse({ ...input, ...patch }).success).toBe(false);
  const confirmation = { ...input, receiptId: randomUUID(), commitment: "b".repeat(64) };
  expect(TransferConfirm.parse(confirmation)).toEqual(confirmation);
  expect(TransferConfirm.safeParse(input).success).toBe(false);
  expect(TransferCancel.safeParse(confirmation).success).toBe(false);
});
