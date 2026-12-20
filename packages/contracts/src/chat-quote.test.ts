import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { CreateAgentChatRequest } from "./agent-chats";
import { PostMessageRequest, QuotePreview } from "./chat";

it("accepts one structural id on a normal, possibly threaded, post and rejects manufactured previews", () => {
  const input = {
    body: "Reply",
    quotedMessageId: randomUUID(),
    threadRootId: randomUUID(),
    clientMessageId: randomUUID(),
  };
  expect(PostMessageRequest.parse(input)).toMatchObject(input);
  expect(PostMessageRequest.parse({ body: "legacy" })).toEqual({ body: "legacy", mentions: [] });
  for (const extra of [
    { quote: { state: "unavailable" } },
    { author: "other" },
    { quotedMessageId: {} },
    { body: "" },
  ])
    expect(PostMessageRequest.safeParse({ ...input, ...extra }).success).toBe(false);
  expect(
    CreateAgentChatRequest.safeParse({ body: "first", quotedMessageId: input.quotedMessageId }).success,
  ).toBe(false);
});
it("an unavailable quote carries no pointer, author, timestamp or body", () => {
  const preview = {
    state: "available",
    id: randomUUID(),
    author: { kind: "user", id: randomUUID(), displayName: "Reader" },
    excerpt: "One",
    edited: false,
  };
  expect(QuotePreview.parse(preview)).toEqual(preview);
  expect(QuotePreview.parse({ state: "unavailable" })).toEqual({ state: "unavailable" });
  for (const invalid of [
    { ...preview, state: "unavailable" },
    { ...preview, quote: preview },
    { ...preview, excerpt: "a".repeat(1000) },
    { ...preview, author: { ...preview.author, body: "hidden" } },
  ])
    expect(QuotePreview.safeParse(invalid).success).toBe(false);
});
