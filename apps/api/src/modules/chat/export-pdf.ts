import { fileURLToPath } from "node:url";
import { EXPORT_LIMITS } from "@ocw/contracts";
import { z } from "zod";
import { boundedDependency, runBoundedChild } from "../../lib/bounded-child";
import { HttpError } from "../../lib/errors";
import { type ExportRow, ExportRows, exportTime, replyLabel, tooLarge } from "./export-markdown";

const worker = new URL("./export-pdf-worker.mjs", import.meta.url);
const fonts = new URL("../../../assets/export-fonts/", import.meta.url);
const output = z.union([
  z.strictObject({ data: z.string().max(4 * Math.ceil(EXPORT_LIMITS.bytes / 3)) }),
  z.strictObject({ error: z.enum(["font", "limit", "timeout"]) }),
]);

function layout(rows: readonly ExportRow[]) {
  let textBytes = 0;
  return ExportRows.parse(rows).map((row, i) => {
    const lines = [
      `#${i + 1} · ${row.author} · ${exportTime(row.at)}${row.edited ? " · Edited" : ""}`,
      row.reply ? replyLabel(row.reply) : null,
      row.quote ? `> ${row.quote}` : null,
      row.body,
      row.files.map((f) => `File: ${f}`).join("\n"),
    ];
    textBytes += Buffer.byteLength(lines.join("\n"));
    if (textBytes > EXPORT_LIMITS.text) throw tooLarge();
    return lines;
  });
}

const unavailable = () =>
  new HttpError(503, "export_unavailable", "PDF export is unavailable. Try Markdown.");
const timeout = () => new HttpError(503, "export_timeout", "The PDF took too long to prepare. Try Markdown.");
type LowerCaps = { ms?: number; bytes?: number; pages?: number };

/** Plain text crosses stdin once. No markup, extension, URL, file or font is chosen by a participant. */
export async function renderPdf(rows: readonly ExportRow[], caps: LowerCaps = {}): Promise<Buffer> {
  const bytes = Math.min(caps.bytes ?? EXPORT_LIMITS.bytes, EXPORT_LIMITS.bytes);
  const pages = Math.min(caps.pages ?? EXPORT_LIMITS.pages, EXPORT_LIMITS.pages);
  const input = Buffer.from(JSON.stringify({ bytes, pages, lines: layout(rows) }));
  const { url, readable } = boundedDependency("pdfkit");
  const result = await runBoundedChild(worker, input, {
    args: [url],
    allowRead: [
      ...readable,
      fileURLToPath(fonts),
      fileURLToPath(new URL("./export-fonts.mjs", import.meta.url)),
    ],
    ms: Math.min(caps.ms ?? EXPORT_LIMITS.timeoutMs, EXPORT_LIMITS.timeoutMs),
    heapMb: 160,
    rssMb: 384,
    addressSpaceMb: 2048,
    answerMaxBytes: 4 * Math.ceil(bytes / 3) + 128,
  });
  if (result.kind === "too_large") throw tooLarge();
  if (result.kind === "timeout") throw timeout();
  if (result.kind !== "answer") throw unavailable();
  const parsed = output.safeParse(result.value);
  if (!parsed.success) throw unavailable();
  const answer = parsed.data;
  if ("error" in answer) {
    if (answer.error === "font")
      throw new HttpError(
        503,
        "export_font_unavailable",
        "A required PDF font is unavailable. Try Markdown.",
      );
    if (answer.error === "timeout") throw timeout();
    throw tooLarge();
  }
  const pdf = Buffer.from(answer.data, "base64");
  if (pdf.length > bytes) throw tooLarge();
  if (!pdf.subarray(0, 5).equals(Buffer.from("%PDF-")) || pdf.subarray(-6).toString() !== "%%EOF\n")
    throw unavailable();
  return pdf;
}
