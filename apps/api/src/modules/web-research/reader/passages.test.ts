import { expect, it } from "vitest";
import { splitPassages } from "./passages";

it("retains headings, separates sections and breaks long paragraphs near 800 characters", () => {
  const passages = splitPassages(
    `# Coast\n\n${"The first paragraph. ".repeat(30)}\n\n## Water\n\n${"Scientific results. ".repeat(150)}`,
  );
  expect(passages[0]?.section).toBe("Coast");
  expect(passages[1]?.section).toBe("Water");
  expect(passages.every((p) => p.text.length <= 1200)).toBe(true);
  expect(passages.length).toBeGreaterThan(3);
  expect(
    passages
      .map((p) => p.text)
      .join(" ")
      .match(/Scientific/gu),
  ).toHaveLength(150);
});
it("hard-cuts unbroken data, avoids orphan surrogate pairs and discards empty lines", () => {
  expect(splitPassages("   \n\n")).toEqual([]);
  const text = "🚅".repeat(2900);
  const passages = splitPassages(text);
  expect(passages.map((p) => p.text).join("")).toBe(text);
  expect(passages.every((p) => p.text.isWellFormed())).toBe(true);
});
