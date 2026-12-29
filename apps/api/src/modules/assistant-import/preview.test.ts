import { IMPORT_LIMITS, ImportPreview } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import type { ParsedItem } from "./parse";
import { mergePreviews, previewOf } from "./service";

/** An IDEM file longer than one memory file is split, never cut, and what does not fit is counted. */

const item = (over: Partial<ParsedItem>): ParsedItem => ({
  kind: "memory",
  title: "What I know",
  text: "Hello.",
  date: null,
  ...over,
});
const idem = (items: ParsedItem[], leftOut?: number) =>
  previewOf(items, { source: "idem", ...(leftOut === undefined ? {} : { leftOut }) }).stored;
const bytes = (s: string) => Buffer.byteLength(s);
const section = (n: number, lines: number) =>
  `## Section ${n}\n\n${"A line about the bakery, día a día.\n".repeat(lines)}\n`;

describe("previewOf: long IDEM files", () => {
  it("a memory over 64 KiB becomes several files with every byte, split where a section starts", () => {
    const text = Array.from({ length: 12 }, (_, i) => section(i, 400)).join("");
    const { view, meta } = idem([item({ text })]);
    expect(view.items.length).toBeGreaterThan(2);
    expect(view.items.map((i) => i.text).join("")).toBe(text);
    for (const [n, part] of view.items.entries()) {
      expect(bytes(part.text)).toBeLessThanOrEqual(IMPORT_LIMITS.itemBytes);
      expect(part.bytes).toBe(bytes(part.text));
      expect(part.text.startsWith("## Section")).toBe(true);
      expect(part.title).toBe(`What I know (${n + 1} of ${view.items.length})`);
      expect(meta[part.id]?.kind).toBe("memory");
    }
    expect(view.leftOut).toBeUndefined();
  });

  it("text with no line to split at is split between characters", () => {
    const text = "€".repeat(60_000);
    const { view } = idem([item({ text })]);
    expect(view.items.map((i) => i.text).join("")).toBe(text);
    expect(view.items.every((i) => i.text.isWellFormed())).toBe(true);
  });

  it("a long title is never cut through an emoji (jsonb refuses half of one)", () => {
    const { view } = idem([item({ title: `${"x".repeat(190)}🥐`, text: "€".repeat(60_000) })]);
    expect(view.items.length).toBeGreaterThan(1);
    expect(view.items.every((i) => i.title.isWellFormed() && i.title.length <= 200)).toBe(true);
  });

  it("a secret where the text is split is still removed, and only its part is flagged", () => {
    const secret = `sk-proj-${"a1B2c3D4".repeat(8)}`;
    const text = `${"x".repeat(IMPORT_LIMITS.itemBytes - 30)} ${secret}\n${"Fine.\n".repeat(20_000)}`;
    const { view } = idem([item({ text })]);
    const all = view.items.map((i) => i.text).join("");
    expect(all).not.toContain("a1B2c3D4");
    expect(all).toContain("[removed: looked like a secret]");
    expect(view.items.filter((i) => i.flag === "secret_removed").length).toBeLessThan(view.items.length);
  });

  it("a long routine is offered once", () => {
    const { view, meta } = idem([
      item({ kind: "routine", text: "Do it.\n".repeat(15_000), routine: { instructions: "Do it." } }),
    ]);
    expect(view.items.length).toBeGreaterThan(1);
    expect(view.items.map((i) => meta[i.id]?.routine !== null)).toEqual(view.items.map((_, n) => n === 0));
  });

  it("a file the reader cut says so at its end", () => {
    const { view } = idem([item({ text: "Line.\n".repeat(20_000).trim(), cut: true })]);
    expect(view.items.at(-1)?.text.endsWith("\n[cut: longer than 1 MB]")).toBe(true);
  });

  it.each([
    ["a URL's password", "postgres://bakery:Tr0ub4dor-and-3-horses@db.example/shop"],
    ["a Google key", `AIza${"Sy7dK2mQ".repeat(5).slice(0, 35)}`],
    ["a project key", `sk-proj-${"a1B2c3D4".repeat(8)}`],
  ])("%s the reader cut in half never reaches the preview, wherever the cut falls", (_, secret) => {
    for (let kept = 4; kept < secret.length; kept += 3) {
      const text = `${"Line.\n".repeat(20_000)}${secret.slice(0, kept)}`;
      const { view } = idem([item({ text, cut: true })]);
      const last = view.items.at(-1)?.text ?? "";
      expect(last.endsWith("Line.\n[cut: longer than 1 MB]"), `kept ${kept}`).toBe(true);
    }
  });

  it("a routine's instructions are cleaned before they are cut", () => {
    const secret = `sk-proj-${"a1B2c3D4".repeat(8)}`;
    const text = `${"x".repeat(3_980)} ${secret} and more`;
    const { meta } = idem([item({ kind: "routine", text, routine: { instructions: text.slice(0, 4_000) } })]);
    expect(Object.values(meta)[0]?.routine?.instructions).not.toContain("sk-proj");
  });

  it("a file goes in whole or not at all, and the ones left out are counted with the reader's", () => {
    const small = Array.from({ length: IMPORT_LIMITS.items - 1 }, (_, i) =>
      item({ kind: "topic", title: `T${i}` }),
    );
    const { view } = idem([...small, item({ kind: "project", text: "Line.\n".repeat(20_000) })], 2);
    expect(view.items).toHaveLength(IMPORT_LIMITS.items - 1);
    expect(view.leftOut).toBe(3);
  });

  it("other sources keep the cut, and joining two previews keeps the counts", () => {
    const claude = previewOf([item({ text: "Line.\n".repeat(20_000) })], {
      source: "claude",
      leftOut: 1,
    }).stored;
    expect(claude.view.items).toHaveLength(1);
    expect(claude.view.items[0]?.text.endsWith("[cut: longer than 64 KB]")).toBe(true);
    const joined = mergePreviews(claude, previewOf([item({})], { source: "paste" }).stored, "claude").stored;
    expect(joined.view.leftOut).toBe(1);
    expect(ImportPreview.shape.leftOut.parse(joined.view.leftOut)).toBe(1);
  });
});
