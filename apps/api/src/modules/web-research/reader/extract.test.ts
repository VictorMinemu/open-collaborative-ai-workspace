import { WEB_LIMITS } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { makePdf } from "../../../testing-pdf";
import { extractPage } from "./extract";

const url = "https://news.example/articles/one";
const html = (body: string) =>
  Buffer.from(
    `<!doctype html><html><head><title>News</title></head><body><article><h1>News</h1><h2>Details</h2>${body}</article></body></html>`,
  );
const body = "<p>The online edition reports the results of a survey carried out on Monday.</p>".repeat(24);

describe("extractPage", () => {
  it("uses synchronous Defuddle, preserves headings and never invokes fetch, even on embed hosts", async () => {
    for (const origin of [url, "https://www.youtube.com/watch?v=demo"]) {
      const result = await extractPage(html(body), "text/html; charset=utf-8", origin);
      expect(result).toMatchObject({
        ok: true,
        extractor: origin === url ? "defuddle" : "readability",
        text: expect.stringContaining("## Details"),
      });
    }
  });
  it("falls back to Readability for short pages on a clean DOM", async () => {
    const result = await extractPage(html("<p>Short article on Tuesday.</p>"), "text/html", url);
    expect(result).toMatchObject({
      ok: true,
      extractor: "readability",
      text: expect.stringContaining("Tuesday"),
    });
  });
  it("refuses 5,000 levels without blocking other work", async () => {
    const start = performance.now();
    const result = extractPage(html("<div>".repeat(5000) + body + "</div>".repeat(5000)), "text/html", url);
    const elapsed = await new Promise<number>((resolve) =>
      setImmediate(() => resolve(performance.now() - start)),
    );
    expect(elapsed).toBeLessThan(100);
    expect(await result).toMatchObject({ ok: false, code: "too_complex" });
    expect(performance.now() - start).toBeLessThan(10_000);
  });
  it("enforces decoded input sizes before parsing and refuses unknown formats", async () => {
    for (const [size, mime] of [
      [6, "text/html"],
      [21, "application/pdf"],
    ] as const) {
      expect(await extractPage(Buffer.alloc(size * 1024 * 1024), mime, url)).toEqual({
        ok: false,
        code: "too_large",
      });
    }
    expect(await extractPage(html(body), "video/mp4", url)).toEqual({ ok: false, code: "unsupported_type" });
  });
  it("retains Markdown and cuts UTF-8 cache text on character boundaries", async () => {
    const md = "# Header\n\n  * list\n\n\x60\x60\x60\n    preformatted\n\x60\x60\x60\n";
    expect(await extractPage(Buffer.from(md), "text/markdown", url)).toMatchObject({
      ok: true,
      text: md,
      extractor: "markdown",
    });
    const clipped = await extractPage(Buffer.from(`${"é中".repeat(100_000)}a`), "text/plain", url);
    if (!clipped.ok) throw new Error(clipped.code);
    expect(Buffer.byteLength(clipped.text)).toBeLessThanOrEqual(WEB_LIMITS.pageTextMaxBytes);
    expect(clipped.text).not.toContain("�");
  });
  it("reads a real PDF through the bounded artifact parser", async () => {
    expect(await extractPage(makePdf(["Verified report"]), "application/pdf", url)).toMatchObject({
      ok: true,
      text: expect.stringContaining("Verified report"),
      extractor: "pdf",
    });
  });
  it("indicates a script-rendered shell but never executes its code", async () => {
    const page = html(
      '<div id="root"></div><script src="/app.js"></script><script>throw Error("forbidden")</script>',
    );
    const result = await extractPage(page, "text/html", url);
    expect(result).toMatchObject({ ok: true, looksDynamic: true });
    if (result.ok) expect(result.text).not.toContain("forbidden");
  });
});
