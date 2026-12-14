import { expect, it } from "vitest";
import { chunkText } from "./chunks";

it("keeps complete paragraphs together and starts the next chunk at a paragraph break", () => {
  const first = "a".repeat(1800);
  const second = "b".repeat(400);
  expect(chunkText(`${first}\n\n${second}\n\nshort`)).toEqual([first, `${second}\n\nshort`]);
  expect(chunkText("   \n\n ")).toEqual([]);
});
it("caps every prefixed passage at 2048 UTF-8 bytes without splitting a code point", () => {
  const text = "A".repeat(2038) + "🍓💡é".repeat(400);
  const chunks = chunkText(text);
  expect(chunks.length).toBeGreaterThan(1);
  expect(chunks.join("")).toBe(text);
  for (const chunk of chunks) {
    expect(Buffer.byteLength(`passage: ${chunk}`)).toBeLessThanOrEqual(2048);
    expect(Buffer.from(chunk).toString()).toBe(chunk);
  }
});
