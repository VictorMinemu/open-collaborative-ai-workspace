import { detectSensitive } from "./sensitive-data";

// In a pasted JSON string, the n in an escaped newline can hide the next word boundary.
// Always scan the exact body first. In the second view each escape still takes two UTF-16 units.
function* chatViews(text: string) {
  yield text;
  if (/\\[nrt]/u.test(text)) yield text.replace(/\\[nrt]/gu, "  ");
}

/** Shared chat boundary. Contact information and other non-secret findings do not prevent posting. */
export function hasChatSecret(text: string): boolean {
  for (const view of chatViews(text)) {
    if (detectSensitive(view).findings.some((finding) => finding.kind === "secret")) return true;
  }
  return false;
}

/** Local editing only. Detector offsets and String.slice both use UTF-16 code units. */
export function removeChatSecrets(text: string): string {
  let cursor = 0;
  const kept: string[] = [];
  const spans = [...chatViews(text)]
    .flatMap((view) => detectSensitive(view).spans)
    .filter(({ kind }) => kind === "secret")
    .sort((a, b) => a.start - b.start);
  for (const { start, end } of spans) {
    if (start < 0 || end <= start || end > text.length) return text;
    if (start > cursor) kept.push(text.slice(cursor, start));
    cursor = Math.max(cursor, end);
  }
  return kept.join("") + text.slice(cursor);
}
