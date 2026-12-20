import {
  detectSensitive,
  MEMORY_LIMITS,
  PROFILE_SECTION_MAX,
  PROFILE_SECTIONS,
  parseProfileMarkdown,
} from "@ocw/contracts";

const title = `## ${PROFILE_SECTIONS.find((s) => s.key === "howToTalkToYou")!.heading}`;

/** Locate one real level-two heading. A second heading with the same name,
 * a fence, or an ambiguous heading must never cause us to erase another section. */
export function mergeReviewStyle(base: string, requested: string): string | null {
  const text = requested.trim();
  if (
    !text ||
    text.length > PROFILE_SECTION_MAX ||
    /^[ \t]*(?:#|~~~|```)|\p{Cf}/mu.test(text) ||
    text.includes("\0") ||
    detectSensitive(text).findings.length
  )
    return null;
  if (/^[ \t]*(?:~~~|```)/mu.test(base)) return null;
  const eol = base.includes("\r\n") ? "\r\n" : "\n";
  const lines = [...base.matchAll(/[^\r\n]*(?:\r\n|\n|\r|$)/gu)].filter((m) => m[0].length);
  const candidates = lines.filter((m) => m[0].trim().toLowerCase() === title.toLowerCase());
  if (candidates.length > 1) return null;
  const hit = candidates[0];
  const formatted = text.replace(/\r\n?|\n/gu, eol);
  let result: string;
  if (!hit) {
    const gap = !base || base.endsWith(eol + eol) ? "" : base.endsWith(eol) ? eol : eol + eol;
    result = base + gap + title + eol + formatted + eol;
  } else {
    if (hit[0].trim() !== title) return null;
    const start = hit.index + hit[0].length;
    const end = lines.find((m) => m.index >= start && /^\s*#{1,6}(?:\s|$)/u.test(m[0]))?.index ?? base.length;
    const gap = base.slice(start, end).match(/(?:\r\n|\n|\r)+$/u)?.[0] ?? (end < base.length ? eol : "");
    result = base.slice(0, start) + (hit[0].endsWith("\n") ? "" : eol) + formatted + gap + base.slice(end);
  }
  if (
    Buffer.byteLength(result) > MEMORY_LIMITS.profileBytes ||
    parseProfileMarkdown(result).sections.howToTalkToYou !== text.replace(/\r\n?/gu, "\n")
  )
    return null;
  return result;
}

/** The profile editor for a style card submits just the one displayed block. */
export function editedReviewStyle(base: string, content: string) {
  const normalized = content.replace(/\r\n?/gu, "\n");
  if (!normalized.startsWith(`${title}\n`)) return null;
  return mergeReviewStyle(base, normalized.slice(title.length + 1));
}
