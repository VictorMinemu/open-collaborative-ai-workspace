import { detectSensitive, GROWTH_LIMITS } from "@ocw/contracts";

export type EntryAnchor = {
  id: string;
  version: number;
  start: number;
  end: number;
  textStart: number;
  textEnd: number;
  text: string;
};
export type GrowthTarget = {
  id: string;
  fileId: string | null;
  path: string;
  scopeId: string;
  version: number;
  content: string;
  kind: "main" | "topic" | "person";
  personId?: string;
  entries: EntryAnchor[];
};

/** A single, plain bullet. Never interpret a model-provided link, heading or Markdown block as a destination. */
export function plainEntry(text: string): boolean {
  return (
    Boolean(text.replace(/[\p{C}\p{Z}]/gu, "")) &&
    text === text.trim() &&
    !/[\p{Cc}\p{Zl}\p{Zp}\u202A-\u202E\u2066-\u2069<>[\]]/u.test(text) &&
    !/^(?:#{1,6}\s|[-+*]\s|~~~|```)|(?:https?:|file:|javascript:)\/\//iu.test(text) &&
    Buffer.byteLength(text) <= GROWTH_LIMITS.entryBytes &&
    !detectSensitive(text).findings.length
  );
}

/** UTF-16 offsets into this exact version for JS slicing. Byte accounting is always UTF-8. */
export function entryAnchors(content: string, version: number, first = 1): EntryAnchor[] {
  const anchors: EntryAnchor[] = [];
  let fence: string | null = null;
  for (const match of content.matchAll(/[^\n]+(?:\n|$)|\n/gu)) {
    const start = match.index;
    const line = match[0].replace(/\r?\n$/u, "");
    const marker = /^ {0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker.startsWith(fence)) fence = null;
      continue;
    }
    if (fence) continue;
    const end = start + match[0].length;
    const bullet = /^([-*+] +)(.+)$/u.exec(line);
    if (!bullet || /^[ \t]+\S/u.test(content.slice(end, end + 256))) continue;
    const text = bullet[2]!;
    if (!plainEntry(text)) continue;
    anchors.push({
      id: `e${first + anchors.length}`,
      version,
      start,
      end,
      textStart: start + bullet[1]!.length,
      textEnd: start + line.length,
      text,
    });
    if (anchors.length === 500) break;
  }
  return anchors;
}
