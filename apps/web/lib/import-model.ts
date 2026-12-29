import {
  IMPORT_ITEM_GROUPS,
  IMPORT_LIMITS,
  type ImportItemGroup,
  type ImportPreview,
  type ImportRefusalCode,
  type ImportRoutine,
  type ImportSource,
  type ImportStatus,
} from "@ocw/contracts";
import { formatBytes } from "@/components/chat/attachments/files";
import { clockFormat } from "./clock";

/**
 * The Import page's pure model (07.26 D-14 … D-19, D-61; UI-SPEC § 4): which step an import's status shows, the
 * refusal sentences, the preview's selection, the export prompt's language, the client-side size rule, the paste meter,
 * the cut flags, the result's count lines, where the files land and what a routine prefills. No React, no fetch: the
 * page and its tests read the same words from `IMPORT_SENTENCES` (the UI-SPEC's binding copy).
 */

/** The sources' names as the page shows them inside sentences (§ 4.2 cards use `SOURCE_CARD` titles). */
export const SOURCE_LABEL: Readonly<Record<ImportSource, string>> = {
  idem: "IDEM",
  chatgpt: "ChatGPT",
  claude: "Claude",
  paste: "another assistant",
};

/** The steps the page shows, one per status (§ 4.6–4.13, § 4.16). */
export type ImportStep = "uploading" | "reading" | "preview" | "result" | "undone" | "refused" | "expired";

const STEP_OF: Readonly<Record<ImportStatus, ImportStep>> = {
  uploading: "uploading",
  parsing: "reading",
  ready: "preview",
  applied: "result",
  undone: "undone",
  failed: "refused",
  expired: "expired",
};

export function importStepOf(status: ImportStatus): ImportStep {
  return STEP_OF[status];
}

/** The offline sentence (existing app copy, § 4.7 last row, § 9). */
const OFFLINE = "You're offline. Try again when you're back online.";

/** Every sentence of the page that is not a refusal, in the UI-SPEC's words (§ Copywriting contract, Import page). */
export const IMPORT_SENTENCES = {
  title: "Import from another assistant",
  intro: (agent: string) =>
    `Bring what another assistant knows about you. You review everything before it's saved, and only you and ${agent} can see it.`,
  sourcesLegend: "Where are you coming from?",
  stepHeading: (source: ImportSource) =>
    source === "paste" ? "Get your data from another assistant" : `Get your ${SOURCE_LABEL[source]} data`,
  backToSources: "Back to sources",
  chatgptNote:
    "ChatGPT's export doesn't include the memories it saved about you. Also ask ChatGPT with the prompt below and paste its answer.",
  claudeAlsoPaste: "Also paste an answer from Claude",
  idemNote:
    "Your memory, topics, skills, jobs, loops and missions are read. IDEM's own system files and heartbeat are skipped, and so are images, PDFs and other files that aren't Markdown.",
  promptTitle: "Prompt for your old assistant",
  promptLanguage: "Prompt language",
  promptRegion: "Export prompt",
  copyPrompt: "Copy prompt",
  copied: "Copied",
  copyFailed: "Couldn't copy the prompt. Select the text and copy it.",
  dropWords: "Drop the ZIP here, or",
  dropPhone: "Choose the ZIP from your files",
  dropActive: "Drop to upload",
  chooseFile: "Choose file",
  dropHint: (limit: string) => `ZIP, JSON, Markdown or text · up to ${limit}`,
  /** No object storage on this server (`maxUploadBytes` null): files can't be uploaded, a paste still works. */
  uploadsOff: "Uploading files isn't set up on this server. Paste the answer to the prompt instead.",
  pasteLabel: "Your old assistant's answer",
  pastePlaceholder: "Paste the whole answer here, including the END line.",
  pasteMeter: (kb: number) => `${kb} KB of 256 KB`,
  pastePreview: "Preview",
  uploading: (name: string) => `Uploading ${name}`,
  uploadProgress: (percent: number, done: string, size: string) => `${percent}% · ${done} of ${size}`,
  uploadProgressLabel: "Upload progress",
  cancel: "Cancel",
  reading: (source: ImportSource) => `Reading your ${SOURCE_LABEL[source]} export…`,
  readingLeave: "Large exports can take a minute. You can leave this page; it keeps going.",
  readingFinished: "Reading finished",
  importUndone: "Import undone",
  chooseAnother: "Choose another file",
  editText: "Edit the text",
  previewHeading: "Review what comes over",
  previewMeta: (source: ImportSource, read: string) =>
    `From ${SOURCE_LABEL[source]} · read ${read} · kept for 7 days`,
  bringOverAll: (group: string) => `Bring over all ${group}`,
  bringOverItem: (title: string) => `Bring over ${title}`,
  showGroup: (group: string) => `Show ${group}`,
  groupCount: (selected: number, n: number, size: string) => `${selected} of ${n} · ${size}`,
  show: "Show",
  hide: "Hide",
  secretRemoved: "Secret removed",
  cutTo: (size: CutSize) => `Cut to ${size}`,
  leftOut: (n: number) =>
    `${n} ${n === 1 ? "item was" : "items were"} left out: too big for one import, or with a secret we couldn't remove. ${n === 1 ? "It's" : "They're"} still in your export.`,
  servicesNote: "These aren't saved. After the import you can look for a connector for each.",
  andMore: (n: number) => `and ${n} more`,
  landsIn: (agent: string, folder: string) => `Saved in ${agent}'s private memory for you, under ${folder}.`,
  selection: (selected: number, total: number, size: string) =>
    `${selected} of ${total} ${total === 1 ? "item" : "items"} · ${size}`,
  pickOne: "Pick at least one item.",
  discard: "Discard",
  bringOver: "Bring over",
  bringingOver: "Bringing it over…",
  memoryFull: (agent: string) => `Your memory is full for ${agent}. Delete some files, then try again.`,
  applyFailed: "Couldn't bring it over. Try again.",
  expired: "This preview expired. Upload the export again.",
  startAgain: "Start again",
  discardTitle: "Discard this preview?",
  discardBody: "Nothing is imported. You can upload the export again.",
  keepReviewing: "Keep reviewing",
  discardFailed: "Couldn't discard the preview. Try again.",
  resultHeading: (source: ImportSource) => `Imported from ${SOURCE_LABEL[source]}`,
  resultMeta: (date: string, n: number) => `${date} · ${n} ${n === 1 ? "item" : "items"}`,
  nextStep: (agent: string) =>
    `${agent} is reading them now in a new chat and will suggest updates to your profile.`,
  agentOff: (agent: string) => `${agent} is turned off. It reads them when it's back on.`,
  openFiles: "Open in Docs",
  openChat: (source: ImportSource) => `Open «Import from ${SOURCE_LABEL[source]}»`,
  routines: "Routines",
  services: "Services",
  createAutomation: "Create automation…",
  newAutomation: "New automation",
  created: "Created",
  open: "Open",
  findConnector: "Find a connector",
  searching: "Searching…",
  noConnector: (name: string) => `No connector found for ${name}.`,
  registryFailed: "Couldn't search the public registry. The organization's connectors were searched.",
  searchFailed: "Couldn't search. Try again.",
  tryAgain: "Try again",
  undo: "Undo import",
  undoUntil: (date: string) => `Undo deletes what it added. Available until ${date}.`,
  undoTitle: (source: ImportSource) => `Undo the import from ${SOURCE_LABEL[source]}?`,
  undoDeletes: (n: number) =>
    `It deletes the ${n} ${n === 1 ? "file" : "files"} this import added that you haven't changed.`,
  undoKept: (m: number) => `You changed ${m} of them, so they stay:`,
  undoStays: "The import chat and your profile stay as they are.",
  undoing: "Undoing…",
  undone: (n: number, m: number) =>
    `Import undone. ${n} ${n === 1 ? "file" : "files"} deleted.${m > 0 ? ` ${m} kept because you changed them.` : ""}`,
  undoCheckFailed: "Couldn't check your files. Try again.",
  undoFailed: "Couldn't undo the import. Try again.",
  undoneStep: "This import was undone.",
  cantUndo: "This import can't be undone anymore.",
  pastImports: "Past imports",
  review: "Review",
  details: "Details",
  rowMeta: (date: string, n: number) => `${date} · ${n} ${n === 1 ? "item" : "items"}`,
  unavailableTitle: "This import isn't available",
  unavailableBody: "It may have expired, or it isn't yours.",
  backToImport: "Back to import",
  memoryOffTitle: "Import needs memory",
  memoryOffBody: "Your organization has turned memory off.",
  loadFailed: "Couldn't load this import.",
  offline: OFFLINE,
  nothingFoundPaste: "We couldn't find anything to import. Paste the whole answer, including the END line.",
  nothingFoundExport: "We couldn't find anything to import in this export.",
} as const;

/** A refusal's sentence needs the source, and for `too_large` the file's size and the limit (§ 4.7). */
export interface RefusalContext {
  source: ImportSource;
  size?: number | undefined;
  limit?: number | undefined;
  /** The refused input was a pasted answer (the paste variant of `nothing_found`); a `paste` source implies it. */
  paste?: boolean | undefined;
}

/** § 4.7, one sentence per code. A new code in the contract fails to compile here. */
const REFUSALS = {
  unknown_archive: () =>
    "This isn't an export we can read. Upload a ZIP from IDEM, ChatGPT or Claude, or paste the answer to the prompt.",
  too_large: (c) =>
    `This file is ${formatBytes(c.size ?? 0)}. Exports can be up to ${formatBytes(c.limit ?? IMPORT_LIMITS.defaultMaxBytes)}.`,
  zip_bomb: () =>
    "This ZIP unpacks to more data than we can read safely. Upload the export just as you downloaded it.",
  encrypted: () =>
    "This ZIP is protected with a password. Download the export again and upload it without a password.",
  too_many_entries: () => "This ZIP has more than 5,000 files. Upload the export just as you downloaded it.",
  unsafe_archive: () =>
    "This ZIP has files we can't read safely. Upload the export just as you downloaded it.",
  daily_limit: () => "You've imported 5 times today. Try again tomorrow.",
  one_at_a_time: () => "Another import is still being read. Wait for it to finish, then try again.",
  paste_too_long: () => "Pasted text can be up to 256 KB. Paste a shorter answer.",
  nothing_found: (c) =>
    c.paste || c.source === "paste"
      ? IMPORT_SENTENCES.nothingFoundPaste
      : IMPORT_SENTENCES.nothingFoundExport,
  timeout: () => "Reading this export took too long. Try again with a smaller export.",
  failed: () => "Couldn't read this export. Try again.",
  preview_stale: () => "This preview changed. Review it again.",
  import_expired: () => IMPORT_SENTENCES.cantUndo,
} satisfies Record<ImportRefusalCode, (c: RefusalContext) => string>;

/** The client's own refusals: no storage for uploads, and offline. */
export type ClientRefusal = "no_storage" | "offline";

export function refusalSentence(code: ImportRefusalCode | ClientRefusal, ctx: RefusalContext): string {
  if (code === "offline") return OFFLINE;
  if (code === "no_storage") return IMPORT_SENTENCES.uploadsOff;
  return REFUSALS[code](ctx);
}

/** The preview's groups: labels, icons (lucide names, mapped in the component) and the result's count nouns (§ 4.8, § 4.10). */
export const IMPORT_GROUP_META = {
  memory: { label: "Memory", icon: "NotebookText", one: "memory note", many: "memory notes" },
  instructions: {
    label: "Instructions",
    icon: "ListChecks",
    one: "instructions file",
    many: "instructions files",
  },
  about: { label: "About you", icon: "UserRound", one: "about-you file", many: "about-you files" },
  projects: { label: "Projects", icon: "FolderOpen", one: "project", many: "projects" },
  skills: { label: "Skills", icon: "Puzzle", one: "skill (kept as notes)", many: "skills (kept as notes)" },
  routines: { label: "Routines", icon: "CalendarClock", one: "routine", many: "routines" },
  conversations: {
    label: "Recent conversations",
    icon: "MessagesSquare",
    one: "conversation",
    many: "conversations",
  },
  services: { label: "Services", icon: "Plug", one: "service", many: "services" },
} as const satisfies Record<ImportItemGroup, { label: string; icon: string; one: string; many: string }>;

/** Groups the person can check: every one but services (nothing is written for them, U-10). */
export const isSelectableGroup = (g: ImportItemGroup) => g !== "services";

/** U-9: every item checked from the start, services aside. */
export function initialSelection(preview: ImportPreview): Set<string> {
  return new Set(preview.items.filter((i) => isSelectableGroup(i.group)).map((i) => i.id));
}

/** A group checkbox's state over its item ids. */
export function groupState(selection: ReadonlySet<string>, ids: readonly string[]): "all" | "none" | "mixed" {
  if (ids.length === 0) return "none";
  const n = ids.filter((id) => selection.has(id)).length;
  if (n === 0) return "none";
  return n === ids.length ? "all" : "mixed";
}

/** The footer's "{selected} of {total} items · {size}" numbers: selectable items only. */
export function selectionSummary(
  preview: ImportPreview,
  selection: ReadonlySet<string>,
): { selected: number; total: number; bytes: number } {
  let selected = 0;
  let total = 0;
  let bytes = 0;
  for (const i of preview.items) {
    if (!isSelectableGroup(i.group)) continue;
    total++;
    if (selection.has(i.id)) {
      selected++;
      bytes += i.bytes;
    }
  }
  return { selected, total, bytes };
}

/** sessionStorage key of the person's prompt-language choice (§ 4.4: remembered for the session). */
export const PROMPT_LANGUAGE_KEY = "ocw:import-prompt-language";

export type PromptLanguage = "en" | "es";

/** The export prompt's language: the session's choice, else `es*` browsers read Spanish, everyone else English. */
export function promptLanguageOf(browser: string | undefined, stored?: string | null): PromptLanguage {
  if (stored === "en" || stored === "es") return stored;
  const primary = (browser ?? "").toLowerCase().split(/[-_]/)[0];
  return primary === "es" ? "es" : "en";
}

const ARCHIVE_EXT = [".zip", ".json"] as const;
const TEXT_EXT = [".md", ".txt"] as const;

/** The file input's `accept` (§ 4.5). */
export const IMPORT_FILE_ACCEPT = [...ARCHIVE_EXT, ...TEXT_EXT].join(",");

export type FileCheck =
  | { ok: true; kind: "archive" | "text" }
  | { ok: false; code: "too_large" | "unknown_archive" | "paste_too_long" | "no_storage" };

/**
 * The client's check before any create or PUT (D-15, T-0726-19-D): ZIP and JSON upload up to the server's limit
 * (`maxBytes`, null without object storage); Markdown and text are read as a pasted answer (≤ 256 KB). The server
 * refuses again; detection stays by the archive's entries there, never by this name.
 */
export function checkImportFile(file: { name: string; size: number }, maxBytes: number | null): FileCheck {
  const name = file.name.toLowerCase();
  if (TEXT_EXT.some((e) => name.endsWith(e) && name.length > e.length)) {
    return file.size > IMPORT_LIMITS.pasteBytes
      ? { ok: false, code: "paste_too_long" }
      : { ok: true, kind: "text" };
  }
  if (!ARCHIVE_EXT.some((e) => name.endsWith(e) && name.length > e.length)) {
    return { ok: false, code: "unknown_archive" };
  }
  if (maxBytes === null) return { ok: false, code: "no_storage" };
  return file.size > maxBytes ? { ok: false, code: "too_large" } : { ok: true, kind: "archive" };
}

const encoder = new TextEncoder();
const KB = 1024;

/** § 4.5: "{n} KB of 256 KB" from 200 KB, amber from 240 KB; `over` above the paste limit (Preview disabled). */
export function pasteMeter(text: string): { kb: number; show: boolean; warn: boolean; over: boolean } {
  const bytes = encoder.encode(text).length;
  return {
    kb: Math.ceil(bytes / KB),
    show: bytes >= 200 * KB,
    warn: bytes >= 240 * KB,
    over: bytes > IMPORT_LIMITS.pasteBytes,
  };
}

/** The fixed last lines the parser appends to a trimmed item (plan 11, `CUT_LINES`). */
export type CutSize = "16 KB" | "64 KB" | "1 MB";
const CUT_LINES: ReadonlyArray<readonly [string, CutSize]> = [
  ["[cut: longer than 16 KB]", "16 KB"],
  ["[cut: longer than 64 KB]", "64 KB"],
  ["[cut: longer than 1 MB]", "1 MB"],
];

/** "16 KB", "64 KB" or "1 MB" when the text's last line is one of the parser's cut lines (§ 4.8 flags), else null. */
export function cutOf(text: string): CutSize | null {
  const lines = text.replace(/\s+$/, "").split("\n");
  const last = lines[lines.length - 1]?.trim() ?? "";
  for (const [line, kb] of CUT_LINES) if (last === line) return kb;
  return null;
}

/** "{n} {noun}" per written group, in group order, singulars for one, zero groups and services absent (§ 4.10). */
export function countsLines(counts: Partial<Record<ImportItemGroup, number>>): string[] {
  const out: string[] = [];
  for (const g of IMPORT_ITEM_GROUPS) {
    if (!isSelectableGroup(g)) continue;
    const n = counts[g] ?? 0;
    if (n <= 0) continue;
    out.push(`${n} ${n === 1 ? IMPORT_GROUP_META[g].one : IMPORT_GROUP_META[g].many}`);
  }
  return out;
}

/** Where the files land (D-17): `imported/<source>/<yyyy-mm-dd>`, the UTC date the export was read. */
export function importFolder(source: ImportSource, parsedAt: string): string {
  return `imported/${source}/${new Date(parsedAt).toISOString().slice(0, 10)}`;
}

/** The automation form's prefill for an imported routine (§ 4.11, R12): name ≤ 80, the cron if any, else the text. */
export function routinePrefill(routine: ImportRoutine): {
  name: string;
  cron?: string;
  scheduleText?: string;
  instructions: string;
} {
  const base = { name: routine.name.slice(0, 80), instructions: routine.instructions };
  if (routine.cron) return { ...base, cron: routine.cron };
  if (routine.scheduleText) return { ...base, scheduleText: routine.scheduleText };
  return base;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const dayFormat = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" });
const timeFormat = clockFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

/** "11 Dec" in the browser's zone (Past imports, Undo's date). */
export function importDate(iso: string): string {
  return dayFormat.format(new Date(iso));
}

/** "11 Dec, 10:42" in the browser's zone (the preview's read line, the result's line). */
export function importDateTime(iso: string): string {
  const d = new Date(iso);
  return `${dayFormat.format(d)}, ${timeFormat.format(d)}`;
}

/** The last moment Undo works (D-19: 30 days after the apply), or null for an import never applied. */
export function undoUntil(appliedAt: string | null): Date | null {
  return appliedAt ? new Date(new Date(appliedAt).getTime() + IMPORT_LIMITS.undoDays * DAY_MS) : null;
}

/** Undo is offered for an applied import within its 30 days (the server decides again: `import_expired`). */
export function canUndo(i: { status: ImportStatus; appliedAt: string | null }, now: Date): boolean {
  const until = undoUntil(i.appliedAt);
  return i.status === "applied" && until !== null && until.getTime() > now.getTime();
}
