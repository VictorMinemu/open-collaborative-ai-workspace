import { INTERNAL_SEARCH_LIMITS } from "@ocw/contracts";

// The TEI client adds the prefix, which counts against the byte budget but is never returned in snippets.
const MAX_BYTES = INTERNAL_SEARCH_LIMITS.chunkChars - Buffer.byteLength("passage: ");

/** Prefer whole paragraphs. Split oversized paragraphs on Unicode code points, never on UTF-16 offsets. */
export function chunkText(text: string): string[] {
  const chunks: string[] = [];
  let current = "";
  let bytes = 0;
  function flush() {
    if (current.trim()) chunks.push(current);
    current = "";
    bytes = 0;
  }
  for (const paragraph of text.split(/(?:\r?\n){2,}/u)) {
    if (!paragraph.trim()) continue;
    if (current && bytes + 2 + Buffer.byteLength(paragraph) > MAX_BYTES) flush();
    if (current) {
      current += "\n\n";
      bytes += 2;
    }
    for (const ch of paragraph) {
      const size = Buffer.byteLength(ch);
      if (bytes + size > MAX_BYTES) flush();
      current += ch;
      bytes += size;
    }
  }
  flush();
  return chunks;
}
