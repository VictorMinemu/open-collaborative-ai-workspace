import { getDocumentProxy } from "unpdf";
import { expect, it } from "vitest";
import { renderPdf } from "./export-pdf";

it("round-trips approved text, accents, Arabic, replacement labels, code and attachment names across pages", async () => {
  const rows = Array.from({ length: 55 }, (_, i) => ({
    author: "André",
    at: "2026-12-14T10:00:00.000Z",
    edited: true,
    reply: i ? 1 : null,
    files: ["Meeting.txt"],
    quote: "Original message unavailable",
    body:
      i === 0
        ? "Résumé and naïve\nمرحبا\n🌱\n```js\nconst total = 2;\n```"
        : "Discussion " + i + " continues. " + "abc".repeat(72),
  }));
  const output = await renderPdf(rows);
  const options = { isEvalSupported: false, verbosity: 0 };
  const pdf = await getDocumentProxy(new Uint8Array(output), options);
  try {
    expect(pdf.numPages).toBeGreaterThan(2);
    let all = "";
    for (let i = 1; i <= pdf.numPages; i++) {
      const page = await pdf.getPage(i);
      expect(await page.getAnnotations()).toHaveLength(0);
      const text = await page.getTextContent();
      all += text.items.map((part) => ("str" in part ? part.str : "")).join(" ");
    }
    const compact = all.replace(/\s+/gu, "");
    for (const token of [
      "André",
      "Résumé",
      "naïve",
      "Meeting.txt",
      "consttotal=2;",
      "Discussion54",
      "Edited",
      "U+1F331",
    ])
      expect(compact.includes(token), token).toBe(true);
    expect(/مرحبا/u.test(compact.normalize("NFKC"))).toBe(true);
  } finally {
    await pdf.loadingTask.destroy();
  }
}, 45000);
