import { WEB_LIMITS } from "@ocw/contracts";
import { z } from "zod";
import { EXTRACT_LIMITS, pdfText } from "../../artifact";
import { parseDom } from "./dom";
import { cleanText } from "./sanitize";

const HtmlAnswer = z.strictObject({
  title: z.string().max(1024),
  text: z.string().max(WEB_LIMITS.pageTextMaxBytes),
  extractor: z.enum(["defuddle", "readability"]),
  looksDynamic: z.boolean(),
});
type Extracted = Omit<z.infer<typeof HtmlAnswer>, "extractor"> & {
  extractor: z.infer<typeof HtmlAnswer>["extractor"] | "pdf" | "markdown" | "text";
};
export type PageExtraction =
  | ({ ok: true } & Extracted)
  | {
      ok: false;
      code: "timeout" | "too_complex" | "too_large" | "unsupported_type" | "failed";
    };

export function boundedText(input: string): string {
  const bytes = Buffer.from(cleanText(input));
  let end = WEB_LIMITS.pageTextMaxBytes as number;
  while (((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
  return bytes.toString("utf8", 0, end);
}

/** Content type is the final server response's. All DOM and PDF parsing takes place in bounded children. */
export async function extractPage(
  bytes: Uint8Array,
  contentType: string,
  url: string,
): Promise<PageExtraction> {
  const mime = contentType.split(";", 1)[0]?.trim().toLowerCase();
  if (bytes.length > (mime === "application/pdf" ? WEB_LIMITS.pdfMaxBytes : WEB_LIMITS.bodyMaxBytes))
    return { ok: false, code: "too_large" };
  if (mime === "application/pdf") {
    const pdf = await pdfText(bytes, {
      pages: 50,
      chars: WEB_LIMITS.pageTextMaxBytes,
      ms: EXTRACT_LIMITS.pdfMs,
      heapMb: EXTRACT_LIMITS.pdfHeapMb,
    });
    if (!pdf.ok)
      return { ok: false, code: pdf.code === "too_large" || pdf.code === "timeout" ? pdf.code : "failed" };
    return { ok: true, title: "", text: boundedText(pdf.text), extractor: "pdf", looksDynamic: false };
  }
  if (mime === "text/markdown" || mime === "text/plain") {
    return {
      ok: true,
      title: "",
      text: boundedText(new TextDecoder().decode(bytes)),
      extractor: mime === "text/plain" ? "text" : "markdown",
      looksDynamic: false,
    };
  }
  if (mime !== "text/html" && mime !== "application/xhtml+xml")
    return { ok: false, code: "unsupported_type" };
  const result = await parseDom("extract", bytes, url);
  if (result.kind !== "answer") return { ok: false, code: result.kind };
  if (result.value === "too_complex") return { ok: false, code: "too_complex" };
  const parsed = HtmlAnswer.safeParse(result.value);
  if (!parsed.success) return { ok: false, code: "failed" };
  return {
    ok: true,
    ...parsed.data,
    text: boundedText(parsed.data.text),
    title: cleanText(parsed.data.title).trim(),
  };
}
