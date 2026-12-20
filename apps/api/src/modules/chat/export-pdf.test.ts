import { expect, it } from "vitest";
import { renderPdf } from "./export-pdf";

const line = {
  author: "Riley",
  at: "2026-12-14T10:00:00.000Z",
  edited: false,
  body: "Résumé. مرحبا.",
  files: [],
  reply: null,
  quote: null,
};
it("requires a strict bounded text envelope before starting the renderer", async () => {
  for (const x of [
    { ...line, hidden: "x" },
    { ...line, body: "x".repeat(201000) },
    { ...line, style: { url: "https://example.invalid" } },
    { ...line, files: [{ key: "x" }] },
  ]) {
    await expect(renderPdf([x] as never)).rejects.toThrow();
  }
});
it("returns deterministic bytes without document actions, links or images", async () => {
  const rows = [{ ...line, body: "![image](https://example.invalid) <script> π שלום 🌱" }];
  const bytes = await renderPdf(rows);
  expect(bytes.subarray(0, 5).toString()).toBe("%PDF-");
  expect(bytes.equals(await renderPdf(rows))).toBe(true);
  expect(bytes.toString("latin1")).not.toMatch(
    /\/(?:JavaScript|JS|URI|OpenAction|Launch|EmbeddedFile|Image)\b/u,
  );
}, 20000);
it("kills an overdue child, rejects oversize results and never returns a partial file", async () => {
  await expect(renderPdf([line], { ms: 1 })).rejects.toMatchObject({ code: "export_timeout" });
  await expect(renderPdf([line], { bytes: 400 })).rejects.toMatchObject({ statusCode: 413 });
  await expect(renderPdf(Array(250).fill(line), { pages: 1 })).rejects.toMatchObject({ statusCode: 413 });
}, 20000);
