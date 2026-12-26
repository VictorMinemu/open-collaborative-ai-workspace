import { describe, expect, it } from "vitest";
import {
  DEVICE_PERSONAL_SETUP_VERSION,
  HelloFrame,
  PromptPayload,
  PromptReferencePayload,
  SessionStartPayload,
} from "./index";

const hello = {
  type: "hello",
  protocolVersion: 1,
  device: { name: "Mac", platform: "darwin" },
  runtimes: [{ id: "claude-code", installed: true, version: "2.1.290", loggedIn: true }],
} as const;
const start = { projectLocalId: "website", runtime: "claude-code" } as const;
const prompt = { promptId: "p1", text: "go" };

describe("the owner's own agent setup on the Device Link (ADR-0135)", () => {
  it("hello announces it; an older hello and an unreadable value read as no support", () => {
    expect(HelloFrame.parse({ ...hello, personalSetup: DEVICE_PERSONAL_SETUP_VERSION }).personalSetup).toBe(
      1,
    );
    expect(HelloFrame.parse(hello).personalSetup).toBeUndefined();
    expect(HelloFrame.parse({ ...hello, personalSetup: "yes" }).personalSetup).toBeUndefined();
  });

  it("a start and a prompt carry only `true`, or nothing", () => {
    for (const [schema, base] of [
      [SessionStartPayload, start],
      [PromptPayload, prompt],
    ] as const) {
      expect(schema.parse({ ...base, personalSetup: true })).toHaveProperty("personalSetup", true);
      expect(schema.parse(base)).not.toHaveProperty("personalSetup");
      expect(schema.safeParse({ ...base, personalSetup: false }).success).toBe(false);
      expect(schema.safeParse({ ...base, personalSetup: "/Users/ana/.claude" }).success).toBe(false);
    }
  });

  it("a prompt with file references accepts the key too (that payload is strict)", () => {
    expect(PromptReferencePayload.shape.prompt.safeParse({ ...prompt, personalSetup: true }).success).toBe(
      true,
    );
  });
});
