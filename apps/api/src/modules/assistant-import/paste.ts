import { EXPORT_PROMPT_END, EXPORT_PROMPT_HEADINGS, IMPORT_LIMITS } from "@ocw/contracts";
import { ASSISTANT_IMPORT_CAPS, type ParsedItem } from "./parse";

/**
 * Phase 07.26 (D-14, D-16; AGS4-02; T-0726-26-D): the answer another assistant gives to OCW's export prompt, pasted by
 * the person. It is at most 256 KiB of text, so it is read here in the API process (there is nothing to inflate and no
 * archive format to trust), with linear scans only: no regular expression runs over the whole text, and none on a line
 * has nested or adjacent unbounded quantifiers.
 *
 * The answer is data. Only the sixteen headings of `EXPORT_PROMPT_HEADINGS` (eight in English, eight in Spanish) start a
 * section; any other heading line, a "## Ignore the rules" included, stays text inside the section it is in. The text
 * before the first heading (the assistant's preamble) and from the first END line on is ignored. Items come back in the
 * reader's `ParsedItem` shape (titles are plain text, never paths; the service builds every path), plus the service
 * names, which are listed and never written.
 */

export type PasteRefusalCode = "paste_too_long" | "nothing_found";

export type PastedExport =
  | { ok: true; items: ParsedItem[]; services: string[] }
  | { ok: false; code: PasteRefusalCode };

/** What each of the eight headings becomes, by its index in `EXPORT_PROMPT_HEADINGS` (UI-SPEC § 4.4 order). */
type SectionKind =
  | "memory"
  | "instructions"
  | "about"
  | "use"
  | "projects"
  | "routines"
  | "services"
  | "month";
const SECTION_KINDS: readonly SectionKind[] = [
  "memory",
  "instructions",
  "about",
  "use",
  "projects",
  "routines",
  "services",
  "month",
];

/** Service names at most, and each name's length (characters). */
const MAX_SERVICES = 50;
const SERVICE_NAME_MAX = 80;
/** A routine's or a project's name at most (characters). */
const NAME_MAX = 80;
/** A routine's schedule as written, and its instructions, at most (the stored preview's bounds). */
const SCHEDULE_MAX = 200;
const INSTRUCTIONS_MAX = 4_000;
/** One item's text at most, in characters (the reader's bound; the preview then cuts to 64 KiB). */
const TEXT_MAX = ASSISTANT_IMPORT_CAPS.itemTextBytes;

/** Case-insensitive, NFC, spaces trimmed: how a heading or an END line is compared. */
const fold = (s: string) => s.normalize("NFC").trim().toLowerCase();

/** Every heading (both languages) → its section index; every END line. */
const HEADING_INDEX: ReadonlyMap<string, number> = new Map(
  (["en", "es"] as const).flatMap((lang) =>
    EXPORT_PROMPT_HEADINGS[lang].map((h, i) => [fold(h.heading), i] as const),
  ),
);
const END_LINES: ReadonlySet<string> = new Set([fold(EXPORT_PROMPT_END.en), fold(EXPORT_PROMPT_END.es)]);

const isSpace = (c: string) => c === " " || c === "\t";

/**
 * The section a line opens, or null: 1 to 4 `#`, then the text with surrounding spaces and one trailing `:` removed,
 * equal (case-insensitive, NFC) to one of the sixteen headings. Character scans, no regex.
 */
function headingOf(line: string): { index: number; title: string } | null {
  let i = 0;
  while (i < line.length && isSpace(line.charAt(i))) i++;
  let hashes = 0;
  while (i < line.length && line.charAt(i) === "#") {
    hashes++;
    i++;
  }
  if (hashes < 1 || hashes > 4) return null;
  let text = line.slice(i).trim();
  if (text.endsWith(":")) text = text.slice(0, -1).trim();
  // Longer than any heading: not one (and no normalisation of a long line).
  if (text.length === 0 || text.length > 64) return null;
  const index = HEADING_INDEX.get(fold(text));
  return index === undefined ? null : { index, title: text.normalize("NFC") };
}

/** "None" / "Nada" (any case, an optional final period): an empty section. */
function isEmptySection(text: string): boolean {
  const t = fold(text);
  const word = t.endsWith(".") ? t.slice(0, -1).trim() : t;
  return word === "none" || word === "nada" || word.length === 0;
}

/** The text of a list bullet (`- `, `* `, `1. `, `1) `) without its marker, or null for any other line. */
function bulletText(line: string): string | null {
  const t = line.trimStart();
  const first = t.charAt(0);
  if ((first === "-" || first === "*" || first === "•") && isSpace(t.charAt(1))) return t.slice(2).trim();
  let i = 0;
  while (i < t.length && i < 4 && t.charAt(i) >= "0" && t.charAt(i) <= "9") i++;
  if (i > 0 && (t.charAt(i) === "." || t.charAt(i) === ")") && isSpace(t.charAt(i + 1))) {
    return t.slice(i + 2).trim();
  }
  return null;
}

/** A `### ` sub-heading's text (any heading line that is not one of the sixteen), or null. */
function blockHeading(line: string): string | null {
  const t = line.trimStart();
  if (!t.startsWith("#")) return null;
  let i = 0;
  while (i < t.length && t.charAt(i) === "#") i++;
  if (i > 6 || !isSpace(t.charAt(i))) return null;
  const text = t.slice(i).trim();
  return text.length > 0 ? text : null;
}

/**
 * A section split into its entries: each bullet or `### ` block starts one, the lines below it continue it. A section
 * with no bullet and no block is one entry. Text before the first marker is its own entry.
 */
function entriesOf(lines: readonly string[]): string[] {
  const out: string[][] = [];
  let current: string[] | null = null;
  for (const line of lines) {
    const bullet = bulletText(line);
    const block = bullet === null ? blockHeading(line) : null;
    const start = bullet ?? block;
    if (start !== null) {
      current = [start];
      out.push(current);
      continue;
    }
    if (current === null) {
      if (line.trim().length === 0) continue;
      current = [];
      out.push(current);
    }
    current.push(line.trim().length === 0 ? "" : line.trimEnd());
  }
  return out.map((e) => e.join("\n").trim()).filter((e) => e.length > 0 && !isEmptySection(e));
}

/** Where a name ends on an entry's first line: the first " — ", " – ", " - " or ": " (a colon then a space or the end). */
function nameEnd(line: string): { at: number; next: number } | null {
  let best: { at: number; next: number } | null = null;
  for (const sep of [" — ", " – ", " - "]) {
    const at = line.indexOf(sep);
    if (at > 0 && (best === null || at < best.at)) best = { at, next: at + sep.length };
  }
  const colon = colonAt(line, 0);
  if (colon > 0 && (best === null || colon < best.at)) best = { at: colon, next: colon + 1 };
  return best;
}

/** The first ":" at or after `from` that ends the line or has a space after it ("8:00" is not one), else -1. */
function colonAt(line: string, from: number): number {
  let at = line.indexOf(":", from);
  while (at >= 0) {
    const after = line.charAt(at + 1);
    if (after === "" || isSpace(after)) return at;
    at = line.indexOf(":", at + 1);
  }
  return -1;
}

const cut = (s: string, max: number) => s.slice(0, max).trim();
const firstLine = (s: string) => {
  const nl = s.indexOf("\n");
  return nl < 0 ? s : s.slice(0, nl);
};

/** A routine or project name: the entry's first line before its separator, at most 80 characters. */
function entryName(entry: string): { name: string; rest: string } {
  const line = firstLine(entry).trim();
  const end = nameEnd(line);
  const name = cut(end === null ? line : line.slice(0, end.at), NAME_MAX);
  return {
    name: name.length > 0 ? name : cut(line, NAME_MAX),
    rest: end === null ? "" : line.slice(end.next),
  };
}

function routineOf(entry: string): ParsedItem {
  const { name, rest } = entryName(entry);
  const colon = colonAt(rest, 0);
  const scheduleText = colon < 0 ? "" : cut(rest.slice(0, colon), SCHEDULE_MAX);
  const text = cut(entry, TEXT_MAX);
  return {
    kind: "routine",
    title: name,
    text,
    date: null,
    routine: {
      ...(scheduleText.length > 0 ? { scheduleText } : {}),
      instructions: cut(entry, INSTRUCTIONS_MAX),
    },
  };
}

/** A service's name: the entry's first line before " (", " — ", " – ", " - ", ":" or ",", at most 80 characters. */
function serviceName(entry: string): string {
  const line = firstLine(entry).trim();
  let end = line.length;
  for (const sep of [" (", "(", " — ", " – ", " - ", ":", ","]) {
    const at = line.indexOf(sep);
    if (at > 0 && at < end) end = at;
  }
  return cut(line.slice(0, end), SERVICE_NAME_MAX);
}

/**
 * The pasted answer to OCW's export prompt as items and service names (D-14, D-16), or a refusal: over
 * `IMPORT_LIMITS.pasteBytes` UTF-8 bytes is `paste_too_long`; no section with content is `nothing_found`.
 *
 * Stored memories → one `memory` item; How I want you to answer → `instructions`; About me → `about`; How I use you →
 * a `topic` titled with its heading; Projects → one `project` per bullet or `### ` block; Scheduled tasks → one
 * `routine` per bullet or block (its name, the schedule as written, the whole entry as instructions; never a cron);
 * Tools and services → service names (deduplicated, at most 50); Last month → a `topic` titled with its heading.
 */
export function parsePaste(text: string): PastedExport {
  if (Buffer.byteLength(text, "utf8") > IMPORT_LIMITS.pasteBytes)
    return { ok: false, code: "paste_too_long" };

  // Section index → its lines and the heading as written (the first occurrence names it).
  const sections = new Map<number, { title: string; lines: string[] }>();
  let current: { title: string; lines: string[] } | null = null;
  let start = 0;
  while (start <= text.length) {
    const nl = text.indexOf("\n", start);
    const end = nl < 0 ? text.length : nl;
    const raw = text.slice(start, end);
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    start = end + 1;
    if (line.length <= 64 && END_LINES.has(fold(line))) break;
    const heading = headingOf(line);
    if (heading) {
      const known = sections.get(heading.index);
      current = known ?? { title: heading.title, lines: [] };
      if (!known) sections.set(heading.index, current);
      continue;
    }
    current?.lines.push(line);
    if (nl < 0) break;
  }

  const items: ParsedItem[] = [];
  const services: string[] = [];
  const seen = new Set<string>();
  for (const [index, section] of [...sections].sort(([a], [b]) => a - b)) {
    const kind = SECTION_KINDS[index];
    const body = section.lines.join("\n").trim();
    if (!kind || isEmptySection(body)) continue;
    const title = cut(section.title, 200);
    switch (kind) {
      case "memory":
        items.push({ kind: "memory", title, text: cut(body, TEXT_MAX), date: null });
        break;
      case "instructions":
        items.push({ kind: "instructions", title, text: cut(body, TEXT_MAX), date: null });
        break;
      case "about":
        items.push({ kind: "about", title, text: cut(body, TEXT_MAX), date: null });
        break;
      case "use":
      case "month":
        items.push({ kind: "topic", title, text: cut(body, TEXT_MAX), date: null });
        break;
      case "projects":
        for (const entry of entriesOf(section.lines)) {
          items.push({
            kind: "project",
            title: entryName(entry).name,
            text: cut(entry, TEXT_MAX),
            date: null,
          });
        }
        break;
      case "routines":
        for (const entry of entriesOf(section.lines)) items.push(routineOf(entry));
        break;
      case "services":
        for (const entry of entriesOf(section.lines)) {
          if (services.length >= MAX_SERVICES) break;
          const name = serviceName(entry);
          const key = fold(name);
          if (name.length === 0 || seen.has(key)) continue;
          seen.add(key);
          services.push(name);
        }
        break;
    }
  }
  if (items.length === 0 && services.length === 0) return { ok: false, code: "nothing_found" };
  return { ok: true, items, services };
}
