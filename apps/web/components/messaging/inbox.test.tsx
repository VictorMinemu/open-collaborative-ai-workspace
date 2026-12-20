import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { noticeHref } from "@/lib/notice-queries";
import { InboxEmpty, requestedThread } from "./inbox";
import { canOpen } from "./private";

it("only accepts opaque notice links and never opens a stale address", () => {
  const threadId = "10000000-0000-4000-8000-000000000017";
  expect(requestedThread(threadId)).toBe(threadId);
  expect(requestedThread("external@example.test")).toBeNull();
  expect(noticeHref({ source: "system", link: { kind: "messaging_thread", threadId } })).toBe(
    `/messaging?thread=${threadId}`,
  );
  expect(noticeHref({ source: "system", link: { kind: "messaging_queue" } })).toBe("/messaging");
});
it("allows either dispatcher or reader, avoids portraying manager access as a transcript grant", () => {
  const a = { manage: true, assign: false, read: false, reply: false };
  expect(canOpen(a, "inbox")).toBe(false);
  expect(canOpen({ ...a, read: true }, "inbox")).toBe(true);
  expect(canOpen({ ...a, assign: true }, "inbox")).toBe(true);
  expect(renderToStaticMarkup(<InboxEmpty dispatcher={false} />)).toContain(
    "No conversations assigned to you",
  );
});
