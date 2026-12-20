import { expect, it } from "vitest";
import { CreatePromptRequest, EditMessageRequest, PostMessageRequest } from "./index";

const body = "Use dates.";
const invocationMessageId = crypto.randomUUID();
const chat = { kind: "typed", feedback: { kind: "correction", invocationMessageId } };
const work = { kind: "typed", feedback: { kind: "instruction", skillVersionId: invocationMessageId } };
it("narrows chat and work feedback independently, without qualifying old clients", () => {
  for (const schema of [PostMessageRequest, EditMessageRequest, CreatePromptRequest]) {
    expect(schema.parse({ body }).learningInput).toBeUndefined();
    expect(schema.parse({ body, learningInput: { kind: "excluded" } }).learningInput).toEqual({
      kind: "excluded",
    });
    const ok = schema === CreatePromptRequest ? work : chat;
    expect(schema.parse({ body, learningInput: ok }).learningInput).toEqual(ok);
    for (const invalid of [
      ok === chat ? work : chat,
      { ...ok, ownerId: invocationMessageId },
      { ...ok, kind: "excluded" },
      { ...ok, feedback: { ...ok.feedback, version: 1 } },
      { kind: "direct" },
    ])
      expect(schema.safeParse({ body, learningInput: invalid }).success).toBe(false);
  }
});
