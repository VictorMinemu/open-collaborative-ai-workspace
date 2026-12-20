import type { Message, MessagePage } from "@ocw/contracts";
import { QueryClient } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { applyMessage, applyMessageDeleted, applyMessageUpdate, chatKeys } from "@/lib/chat-queries";
import { QuotePreview, quoteFields } from "./quote-preview";

const preview = {
  state: "available" as const,
  id: "source",
  author: { kind: "user" as const, id: "sender", displayName: "First author" },
  edited: true,
  excerpt: "Current <data>",
};
it("preview escapes text and exposes only the available controls", () => {
  const html = renderToStaticMarkup(
    <QuotePreview quote={preview} href="/channel?m=source" onRemove={() => {}} />,
  );
  for (const value of ["First author", "Current &lt;data&gt;", "Remove quote", "Edited", "Jump to message"])
    expect(html).toContain(value);
  const neutral = renderToStaticMarkup(
    <QuotePreview quote={{ state: "unavailable" }} href="/channel?m=source" />,
  );
  expect(neutral).toContain("Original message unavailable");
  for (const text of ["href=", "author", "source", "Edited", "Jump"]) expect(neutral).not.toContain(text);
});
for (const kind of ["channel", "direct", "personal", "thread"]) {
  it(`${kind} wire fields use only the chosen source id and never a preview`, () => {
    expect(quoteFields("source")).toEqual({ quotedMessageId: "source" });
    expect(quoteFields(undefined)).toEqual({});
  });
}
it("reconciles a late echo and purges a stale source in every open window before any refetch", () => {
  const qc = new QueryClient();
  const key = chatKeys.messages("room");
  qc.setQueryData(key, { messages: [], lastSeq: 0, nextBefore: null });
  const reply = {
    id: "reply",
    conversationId: "room",
    hasQuote: true,
    threadId: null,
    body: "answer",
  } as Message;
  applyMessage(qc, reply);
  applyMessage(qc, { ...reply, quote: preview });
  const current = () => qc.getQueryData<MessagePage>(key)?.messages[0]?.quote;
  expect(current()).toEqual(preview);
  const older = [...key, "around", "older"];
  qc.setQueryData(older, qc.getQueryData(key));
  applyMessageUpdate(qc, { ...reply, id: "source", body: "Changed" });
  expect(JSON.stringify(qc.getQueryData(older))).not.toContain("First author");
  applyMessage(qc, { ...reply, quote: preview });
  applyMessageDeleted(qc, {
    conversationId: "room",
    threadId: null,
    messageId: "source",
    replyCount: 0,
    deletedAt: new Date().toISOString(),
  });
  expect(current()).toEqual({ state: "unavailable" });
  qc.clear();
});

import { MessageCard } from "./message-card";

it("keeps the same current authorized quote on pinned and saved cards and removes stale jumps", () => {
  const render = (quote: Message["quote"], deleted = false) =>
    renderToStaticMarkup(
      <MessageCard
        message={
          {
            id: "reply",
            body: "I will review",
            createdAt: "2026-12-01T00:00:00Z",
            authorId: "sender",
            authorKind: "user",
            status: "sent",
            quote,
            deletedAt: deleted ? "2026-12-02T00:00:00Z" : null,
          } as Message
        }
        jumpToSource={() => {}}
      />,
    );
  const available = render(preview);
  expect(available).toContain("Current &lt;data&gt;");
  expect(available).toContain("Jump to message");
  expect(available).toContain("I will review");
  const missing = render({ state: "unavailable" });
  expect(missing).toContain("Original message unavailable");
  expect(missing).not.toMatch(/First author|Current &lt;data|Jump to message/);
  expect(render(preview, true)).not.toContain("quote-preview");
});
