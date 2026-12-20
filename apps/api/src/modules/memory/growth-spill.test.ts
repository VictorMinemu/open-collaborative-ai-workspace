import { expect, it } from "vitest";
import { planRootSpill } from "./growth-spill";

it("keeps a top-level bullet out of the head when the fallback cut would turn a fragment into a fact", () => {
  for (const marker of ["- ", "+\t", "* "]) {
    for (const prefix of ["", "Private notes\r\n- A complete fact\n"]) {
      const line = marker + "a".repeat(7935 - prefix.length) + "🧭".repeat(120);
      const result = planRootSpill("MEMORY.md", prefix + line);
      expect(result?.head).toBe(prefix);
      expect(result?.spill.content).toBe(line);
    }
  }
});

it("keeps fitting files and nested names whole", () => {
  for (const [path, content] of [
    ["MEMORY.md", "é".repeat(4096)],
    ["a/MEMORY.md", "b".repeat(8300)],
    ["profile.md", "c".repeat(8200)],
  ] as const) {
    expect(planRootSpill(path, content)).toBeNull();
  }
});

it("splits after the last whole paragraph with the original CRLF bytes and binds the requested path", () => {
  const head = "First\r\n\r\nSecond\r\n\r\n";
  const path = "topics/main-5ff12de5-d226-4cfe-bcd6-5859ae5c6f09.md";
  const content = `${"🧭".repeat(3000)} \r\n`;
  expect(planRootSpill("memory.MD", head + content, path)).toEqual({ head, spill: { path, content } });
  expect(() => planRootSpill("MEMORY.md", head + content, "other.md")).toThrow();
});

it("preserves bytes at every multibyte boundary and keeps the reference within 256 bytes", () => {
  for (const text of ["🍇", "é", "株", "e\u0301", "\r\n"])
    for (const offset of [0, 1, 2, 3, 4]) {
      const content = `${"x".repeat(7936 - offset) + text.repeat(310)} End `;
      const result = planRootSpill("MEMORY.md", content);
      expect(result).toBeTruthy();
      if (!result) continue;
      expect(Buffer.byteLength(result.head)).toBeLessThanOrEqual(8192 - 256);
      expect(
        Buffer.concat([Buffer.from(result.head), Buffer.from(result.spill.content)]).equals(
          Buffer.from(content),
        ),
      ).toBe(true);
      expect(Buffer.byteLength(result.spill.path)).toBeLessThanOrEqual(256);
      expect(result.spill.path).toMatch(/^topics\/main-[a-f0-9-]{36}\.md$/u);
    }
});
