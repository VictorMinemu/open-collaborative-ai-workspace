import { expect, it } from "vitest";
import { createAiChat, sendAiMessage } from "@/lib/ai-chat-queries";
import { handOverFirstPrompt, takeFirstPromptDraft, useFirstPromptDraft } from "@/lib/first-prompt-draft";

it("stops new chats, shared submissions and queued prompts before network and draft storage", () => {
  const body = `Bearer ${"x".repeat(20)}`;
  const message = {
    body,
    clientMessageId: "fixture",
    model: { backend: "chatgpt_plan", provider: "openai", modelId: "synthetic" } as const,
  };
  expect(() => createAiChat(message)).toThrow("Remove the sensitive text");
  expect(() => sendAiMessage("abc", message, { multiplayer: true })).toThrow("Remove the sensitive text");
  handOverFirstPrompt({ sessionId: "abc", body, files: [] });
  expect(Object.keys(useFirstPromptDraft.getState().drafts)).toHaveLength(0);
  useFirstPromptDraft.setState({ drafts: { abc: { body, files: [] } } });
  expect(takeFirstPromptDraft("abc")).toBeUndefined();
  handOverFirstPrompt({ sessionId: "abc", body: "safe", files: [] });
  expect(takeFirstPromptDraft("abc")?.body).toBe("safe");
});
