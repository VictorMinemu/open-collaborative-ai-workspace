import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { generatedFile } from "./generated-saved";

const source = {
  requestId: randomUUID(),
  format: "markdown" as const,
  name: "Notes.md",
  bytes: Buffer.from("# Notes"),
  text: "# Notes",
  identity: "a".repeat(64),
};
it("binds idempotency to the exact export bytes, source, name and output type", () => {
  const prepared = generatedFile(source);
  expect(prepared.contentType).toBe("text/markdown; charset=utf-8");
  expect(prepared.exportKey).toBe(source.requestId);
  for (const change of [
    { name: "Other.md" },
    { bytes: Buffer.from("new"), text: "new" },
    { identity: "b".repeat(64) },
  ])
    expect(generatedFile({ ...source, ...change }).exportIdentity).not.toBe(prepared.exportIdentity);
  expect(generatedFile({ ...source, requestId: randomUUID() }).exportIdentity).toBe(prepared.exportIdentity);
});
it("accepts only the server's content rendering, matching extension, digest and private request key", () => {
  for (const change of [
    { name: "../exposed.md" },
    { name: "Chat.pdf" },
    { bytes: Buffer.from("unexpected") },
    { identity: "error" },
    { requestId: "none" },
    { format: "pdf", name: "test.pdf" },
  ])
    expect(() => generatedFile({ ...source, ...change } as never)).toThrow();
});
