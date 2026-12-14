import { WEB_LIMITS } from "@ocw/contracts";
export type Passage = { section: string; text: string };

/** Bound a single paragraph even if an adversary supplies no whitespace or sentence boundaries. */
function pieces(input: string): string[] {
  const chunks: string[] = [];
  let rest = input;
  while (rest.length > 1200) {
    const start = WEB_LIMITS.passageChars - 150;
    const sentence = rest.slice(start, 1200).search(/[.!?。](?:\s|$)/u);
    const space = rest.slice(WEB_LIMITS.passageChars, 1200).search(/\s/u);
    let end = sentence >= 0 ? start + sentence + 1 : WEB_LIMITS.passageChars + Math.max(space, 0);
    if (/[\uD800-\uDBFF]/u.test(rest.charAt(end - 1))) end--;
    chunks.push(rest.slice(0, end).trim());
    rest = rest.slice(end).trimStart();
  }
  if (rest) chunks.push(rest);
  return chunks;
}
export function splitPassages(markdown: string): Passage[] {
  const result: Passage[] = [];
  let section = "",
    paragraph = "",
    pending = "";
  function flush() {
    if (pending) result.push({ section, text: pending });
    pending = "";
  }
  function append() {
    if (!paragraph) return;
    for (const piece of pieces(paragraph)) {
      if (pending && pending.length + piece.length + 2 > WEB_LIMITS.passageChars) flush();
      pending = pending ? `${pending}\n\n${piece}` : piece;
    }
    paragraph = "";
  }
  for (const raw of markdown.split(/\r?\n/u)) {
    const line = raw.trim();
    const heading = /^#{1,6}\s+(.+)$/u.exec(line);
    if (heading) {
      append();
      flush();
      section = (heading[1] ?? "").slice(0, 250);
    } else if (!line) append();
    else paragraph = paragraph ? `${paragraph}\n${line}` : line;
  }
  append();
  flush();
  return result;
}
