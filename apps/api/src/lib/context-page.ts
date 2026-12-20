import { CONTEXT_READ_MAX_BYTES } from "@ocw/contracts";

export interface ContextItem {
  seq: number;
  text: string;
}
export interface ContextPage {
  text: string;
  items: number;
  bytes: number;
  nextBefore: number | null;
}

/** Keep complete recent items and page from the oldest one returned. A single large entry must still make progress. */
function fit(text: string, limit: number) {
  if (Buffer.byteLength(text) <= limit) return text;
  let n = limit - 3;
  const bytes = Buffer.from(text);
  while (n > 0 && ((bytes[n] ?? 0) & 0xc0) === 0x80) n--;
  return `${bytes.subarray(0, n).toString("utf8")}…`;
}
export function contextPage(
  newestFirst: readonly ContextItem[],
  max: number,
  heading?: string,
  root = false,
): ContextPage {
  const prefix = heading ? fit(heading, CONTEXT_READ_MAX_BYTES - (newestFirst.length ? 1024 : 0)) : "";
  const kept: ContextItem[] = [];
  let available = CONTEXT_READ_MAX_BYTES - Buffer.byteLength(prefix);
  for (const row of newestFirst.slice(0, max)) {
    const separator = prefix || kept.length ? 1 : 0;
    if (Buffer.byteLength(row.text) + separator > available && kept.length) break;
    const text = fit(row.text, available - separator);
    kept.push({ ...row, text });
    available -= Buffer.byteLength(text) + separator;
  }
  const nextBefore = kept.length < newestFirst.length ? (kept.at(-1)?.seq ?? null) : null;
  const text = [...(prefix ? [prefix] : []), ...kept.reverse().map((i) => i.text)].join("\n");
  return { text, bytes: Buffer.byteLength(text), items: kept.length + Number(root), nextBefore };
}
