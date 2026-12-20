import type { Core } from "../../core";
import { notFound } from "../../lib/errors";
import { type ArtifactReadTarget, readSessionArtifactPart } from "./artifact-bytes";

const MAX_PREVIEW_BYTES = 4096;
const escapes: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

// ADR-0095 accepts only verified text and Markdown. Do not infer a decoder
// from a filename or fall through to an original for any other media type.
export async function readSessionArtifactPreview(
  core: Core,
  target: ArtifactReadTarget,
  signal: AbortSignal,
) {
  const { contentType, sizeBytes } = target.item;
  if (contentType !== "text/plain" && contentType !== "text/markdown") throw notFound();
  const length = Math.min(MAX_PREVIEW_BYTES, sizeBytes);
  // No derivative cache. Even a retry with a cache validator authenticates
  // the complete current object before we inspect its bounded prefix.
  const sample = await readSessionArtifactPart(core, target, 0, length, signal);
  try {
    if (signal.aborted || sample.length !== length) throw notFound();
    if (sizeBytes <= 40) return Buffer.from(`Short document (${sizeBytes} bytes). Contents omitted.`);
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const text = decoder.decode(sample, { stream: length < sizeBytes });
    const symbols = Array.from(text);
    // Leave at least half of a short source undisclosed. Count UTF-8 bytes
    // after escaping, never split a scalar or a character reference.
    const limit = length === sizeBytes ? Math.floor(symbols.length / 2) : symbols.length;
    const suffix = "\n…";
    let budget = Math.min(MAX_PREVIEW_BYTES, sizeBytes - 1) - Buffer.byteLength(suffix);
    let excerpt = "";
    for (const symbol of symbols.slice(0, limit)) {
      const next = escapes[symbol] ?? (/\p{Cf}/u.test(symbol) ? " " : symbol);
      budget -= Buffer.byteLength(next);
      if (budget < 0) break;
      excerpt += next;
    }
    return Buffer.from(excerpt + suffix);
  } finally {
    sample.fill(0);
  }
}
