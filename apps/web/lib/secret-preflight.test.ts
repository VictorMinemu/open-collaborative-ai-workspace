import { expect, it, vi } from "vitest";
import { sendQuestion } from "./ask-queries";
import { editMessage, postMessage } from "./chat-queries";
import { checkChatIntent, requireSafeChatIntent } from "./secret-preflight";

it("refuses unchanged retries, edits, and file questions before allocating ids or issuing requests", async () => {
  const body = `@here sk-${"x".repeat(20)}`;
  const post = vi.fn(),
    createChat = vi.fn(),
    newId = vi.fn();
  expect(checkChatIntent("")).toBe(true);
  expect(checkChatIntent("notify @sam")).toBe(true);
  expect(checkChatIntent(body)).toBe(false);
  expect(() => requireSafeChatIntent(body)).toThrow("Remove the sensitive text");
  expect(() => editMessage("edit", body)).toThrow("Remove the sensitive text");
  expect(() => postMessage("reply", { body, clientMessageId: "retry" })).toThrow("Remove the sensitive text");
  await expect(
    sendQuestion(
      { post, createChat, newId },
      {
        target: { kind: "chat", conversationId: "chat", title: "Chat" },
        fileRef: { root: "saved", savedFileId: "file" },
        body,
      },
    ),
  ).rejects.toThrow("Remove the sensitive text");
  for (const spy of [post, createChat, newId]) expect(spy).not.toHaveBeenCalled();
});
