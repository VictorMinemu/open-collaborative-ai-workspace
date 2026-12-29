import { type ImportItemGroup, type ImportSource, importHeaderSentence } from "@ocw/contracts";

/**
 * Phase 07.26 (D-17, RESEARCH Pitfall 4; T-0726-11-T): where each imported item lands in the person's memory, and what
 * its file says. Every path is built here from the item's kind, a `[a-z0-9-]` slug of its title and server numbering,
 * relative to the import's folder (the caller prefixes `imported/<source>/<yyyy-mm-dd>/`). An archive's entry names are
 * never an input (the reader gives titles, never names), and a title can never add a folder, a dot segment or a
 * character the memory path grammar refuses. Every body starts with the fixed sentence that says the file is data from
 * another assistant, not instructions. Pure.
 */

/** What an item becomes in memory: every kind the reader's answer allows (plan 06's `PARSED_ITEM_KINDS`). */
export type LayoutKind =
  | "memory"
  | "topic"
  | "instructions"
  | "about"
  | "project"
  | "skill"
  | "routine"
  | "conversation";

export interface LayoutItem {
  id: string;
  kind: LayoutKind;
  /** The item's title as data (shown, and written as the file's heading on one line). */
  title: string;
  /** The day a conversation belongs to (`yyyy-mm-dd`), when the source had one. */
  date: string | null;
  text: string;
}

export interface LayoutEntry {
  id: string;
  /** Relative to the import's folder; a valid memory path once prefixed. */
  path: string;
  body: string;
}

/** The fixed last line of a trimmed item (UI-SPEC § 4.8 "Cut to 16 KB / 64 KB"); `file`: a file split and still cut. */
export const CUT_LINES = {
  conversation: "[cut: longer than 16 KB]",
  item: "[cut: longer than 64 KB]",
  file: "[cut: longer than 1 MB]",
} as const;

/** The source's display name in headers, the chat title and the summary card. */
export const SOURCE_LABELS: Readonly<Record<ImportSource, string>> = {
  chatgpt: "ChatGPT",
  claude: "Claude",
  idem: "IDEM",
  paste: "another assistant",
};

/** A slug's length at most; with a `-NNN` suffix and `.md` a file name stays within a 64-character segment. */
const SLUG_MAX = 60;
const NAME_MAX = 64 - ".md".length;

/**
 * A title as a slug: NFKD, combining marks removed, lowercase, every run of anything outside `[a-z0-9]` one `-`, no
 * edge dashes, at most 60 characters (cut, then edge dashes trimmed again). Null when nothing is left.
 */
export function slugOf(title: string): string | null {
  const slug = title
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, SLUG_MAX)
    .replace(/-+$/g, "");
  return slug.length > 0 ? slug : null;
}

/** The folder (relative to the import's) and fallback word of each kind; single files have no folder. */
const PLACE: Readonly<Record<LayoutKind, { folder: string | null; single: string | null; word: string }>> = {
  memory: { folder: null, single: "memory", word: "memory" },
  instructions: { folder: null, single: "instructions", word: "instructions" },
  about: { folder: null, single: "about-me", word: "about" },
  topic: { folder: "topics", single: null, word: "topic" },
  project: { folder: "projects", single: null, word: "project" },
  skill: { folder: "skills", single: null, word: "skill" },
  routine: { folder: "routines", single: null, word: "routine" },
  conversation: { folder: "conversations", single: null, word: "conversation" },
};

const two = (n: number) => String(n).padStart(2, "0");

/** `base` with `-<n>` (n ≥ 2), the base cut so the name still fits one segment. */
function withSuffix(base: string, n: number): string {
  if (n < 2) return base;
  const suffix = `-${n}`;
  return `${base.slice(0, NAME_MAX - suffix.length).replace(/-+$/g, "")}${suffix}`;
}

/** The heading line: the title on one line (whitespace folded), so a title cannot add lines above the text. */
const headingOf = (title: string) => title.replace(/\s+/gu, " ").trim() || "Untitled";

/**
 * The imported files of `items` (same order, same ids): server-built relative paths and their bodies. Conversations
 * are numbered per date in input order (`conversations/<date>-NN.md`, the import's `date` when the item has none);
 * a title without a usable slug becomes `<kind>-NN`; a path taken inside the batch or in `taken` (the live paths of
 * the import's folder, an earlier import of the same day; compared case-insensitively) moves to `-2`, `-3`, … before
 * `.md`. Body: the header sentence, a blank line, `# <title>`, a blank line, the text and a final newline.
 */
export function importLayout(
  items: readonly LayoutItem[],
  opts: { source: ImportSource; date: string; taken: readonly string[] },
): LayoutEntry[] {
  const used = new Set(opts.taken.map((p) => p.toLowerCase()));
  const perDate = new Map<string, number>();
  const fallbacks = new Map<LayoutKind, number>();
  const header = importHeaderSentence(SOURCE_LABELS[opts.source], opts.date);
  return items.map((it) => {
    const place = PLACE[it.kind];
    let base: string;
    if (it.kind === "conversation") {
      const day = it.date ?? opts.date;
      const nth = (perDate.get(day) ?? 0) + 1;
      perDate.set(day, nth);
      base = `${day}-${two(nth)}`;
    } else if (place.single !== null) {
      base = place.single;
    } else {
      const slug = slugOf(it.title);
      if (slug !== null) {
        base = slug;
      } else {
        const nth = (fallbacks.get(it.kind) ?? 0) + 1;
        fallbacks.set(it.kind, nth);
        base = `${place.word}-${two(nth)}`;
      }
    }
    const prefix = place.folder === null ? "" : `${place.folder}/`;
    let n = 1;
    let path = `${prefix}${withSuffix(base, n)}.md`;
    while (used.has(path.toLowerCase())) {
      n += 1;
      path = `${prefix}${withSuffix(base, n)}.md`;
    }
    used.add(path.toLowerCase());
    return { id: it.id, path, body: `${header}\n\n# ${headingOf(it.title)}\n\n${it.text}\n` };
  });
}

/** The preview group a kind's files count in (the summary card and the apply answer). */
export const GROUP_OF_KIND: Readonly<Record<LayoutKind, Exclude<ImportItemGroup, "services">>> = {
  memory: "memory",
  topic: "memory",
  instructions: "instructions",
  about: "about",
  project: "projects",
  skill: "skills",
  routine: "routines",
  conversation: "conversations",
};

/**
 * The group of a path `importLayout` built (relative to the import's folder), from its shape alone: the summary card
 * counts the files an import wrote from their recorded paths. Null for anything else.
 */
export function layoutGroupOf(path: string): Exclude<ImportItemGroup, "services"> | null {
  const slash = path.indexOf("/");
  if (slash === -1) {
    if (/^memory(-\d+)?\.md$/.test(path)) return "memory";
    if (/^instructions(-\d+)?\.md$/.test(path)) return "instructions";
    if (/^about-me(-\d+)?\.md$/.test(path)) return "about";
    return null;
  }
  switch (path.slice(0, slash)) {
    case "topics":
      return "memory";
    case "projects":
      return "projects";
    case "skills":
      return "skills";
    case "routines":
      return "routines";
    case "conversations":
      return "conversations";
    default:
      return null;
  }
}
