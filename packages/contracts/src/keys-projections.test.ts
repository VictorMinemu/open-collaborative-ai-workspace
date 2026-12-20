import { describe, expect, it } from "vitest";
import { isSafeWorkspaceText, KeyPublicStatus } from "./keys-projections";

describe("closed task and operator projections", () => {
  it("retains fixed diagnostics and rejects extra private fields", () => {
    const allowed = { status: "unavailable" };
    expect(KeyPublicStatus.parse(allowed)).toEqual(allowed);
    for (const key of [
      "action",
      "human",
      "grant",
      "origin",
      "sealed",
      "approvalId",
      "code",
      "frame",
      "body",
      "path",
      "url",
      "request",
      "headers",
      "accessToken",
      "sessionId",
    ]) {
      expect(KeyPublicStatus.safeParse({ ...allowed, [key]: "fixture" }).success).toBe(false);
    }
  });
  it("rejects local paths, handles, inline active documents and credentials", () => {
    for (const text of [
      "/Users/fixture/private",
      "../test.txt",
      "./local/file",
      "C:\\home\\fixture",
      "file:///home/user/.secret",
      `api_key=${"q".repeat(38)}`,
      "k_abcdefghij",
      "<script>void 0</script>",
      "![doc](data:text/html,hidden)",
      `Bearer ${"x".repeat(28)}`,
    ])
      expect(isSafeWorkspaceText(text)).toBe(false);
    for (const text of [
      "A project update",
      "1/2 of these",
      "Look at https://example.test/docs",
      "Changes on 2026-09-10",
    ])
      expect(isSafeWorkspaceText(text)).toBe(true);
  });
});
