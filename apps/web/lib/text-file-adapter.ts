import { type MemoryFile, MemoryFile as MemoryFileSchema } from "@ocw/contracts";
import type { QueryClient } from "@tanstack/react-query";
import { formatBytes } from "@/components/chat/attachments/files";
import { api, isApiError } from "./api";
import { type DraftPending, type TextDraft, useFileDraft, useMemoryDraft } from "./memory-draft";
import {
  actorLabel,
  formatSize,
  isNearFull,
  SAVE_FAILED,
  saveErrorText,
  secretFindings,
} from "./memory-edit";
import { memoryKeys } from "./memory-queries";

/**
 * The contract between the shared text editor (`components/editor/text-file-editor.tsx`, 07.25 D-08) and each root
 * that holds text files (memory, sandbox, Saved, Edit a copy). An adapter reads and writes one file and says how the
 * root treats secrets; the engine owns everything else: the draft, the version conflict, the secret strip and the
 * save errors. One conflict protocol for every root (D-27): a stale write throws `TextSaveError` `conflict`, and the
 * engine calls `adapter.read()` for the current text, so it never depends on the 409 carrying text. Secrets (D-26):
 * `refuse` roots never offer Save anyway, whatever the error claims; `warn` roots re-send with `acknowledgeSecrets`.
 *
 * Pure TypeScript (no React): unit-tested in node. Memory's adapter lives here too (`memoryAdapter`); the sandbox,
 * Saved and Edit a copy adapters arrive with their roots.
 */

/** Memory counts versions; other roots hash the bytes (sha256) or use their row's version. */
export type TextVersion = number | string;

export interface TextReadResult {
  text: string;
  version: TextVersion;
  /** Who saved this version, in words ("Ana", "Scout for Sam Lee"), when the root knows. */
  by?: string;
}

export interface TextWriteResult<V = unknown> {
  text: string;
  version: TextVersion;
  /** The root's own record of the saved file (memory: the `MemoryFile`). */
  value?: V;
}

export interface TextWriteInput {
  text: string;
  baseVersion: TextVersion;
  /** Only `warn` roots honour it, and only after the person chose Save anyway. */
  acknowledgeSecrets?: boolean;
}

export type TextSaveErrorDetail =
  | { kind: "conflict"; currentVersion: TextVersion | null }
  | { kind: "secret"; findings: { lines: number[]; samples: string[] }; acknowledgeable: boolean }
  | { kind: "too_large"; message: string }
  | { kind: "invalid"; message: string }
  | { kind: "network"; message: string };

/** What an adapter throws for a failed read or write: words and numbers only, never a raw API error. */
export class TextSaveError extends Error {
  readonly detail: TextSaveErrorDetail;

  constructor(detail: TextSaveErrorDetail) {
    super(detail.kind);
    this.name = "TextSaveError";
    this.detail = detail;
  }
}

/** What the engine shows after a failed save. */
export type TextProblem =
  | { kind: "secret"; lines: number[]; samples: string[]; acknowledgeable: boolean }
  | { kind: "conflict"; theirs: TextReadResult }
  | { kind: "blocking"; text: string; retry: boolean };

export type TextLanguage = "markdown" | "plain";

/** D-26: memory refuses secrets outright; the other roots warn and let the person save anyway. */
export type TextSecretMode = "refuse" | "warn";

/** Every sentence the editor shows that a root may word differently (UI-SPEC § 4.1-4.4). */
export interface TextEditorWords {
  /** The editor's accessible name. */
  editorLabel: (name: string) => string;
  /** The footer's language ("Markdown", "JSON"); null names it from the adapter's `language`. */
  languageName: string | null;
  save: string;
  saving: string;
  /** null: no toast (the caller toasts, e.g. Edit a copy's "Saved a copy to Files" with Open). */
  savedToast: ((saved: { name: string; result: TextWriteResult }) => string) | null;
  conflictStrip: (theirs: TextReadResult) => string;
  conflictHeading: string;
  diffLabel: (theirs: TextReadResult) => string;
  diffBefore: (theirs: TextReadResult) => string;
  diffAfter: string;
  keepMineHint: (theirs: TextReadResult) => string;
  useTheirsHint: (theirs: TextReadResult) => string;
  newerStrip: (latest: TextVersion) => string;
  refuseBody: string;
  warnBody: string;
  saveAnyway: string;
  size: (bytes: number) => string;
  /** The size turns red near the root's limit. */
  nearFull: (bytes: number) => boolean;
  saveFailed: (name: string) => string;
  discardTitle: (name: string) => string;
  discardBody: string;
  keepEditing: string;
  discard: string;
}

export const DEFAULT_TEXT_WORDS: TextEditorWords = {
  editorLabel: (name) => `Contents of ${name}`,
  languageName: null,
  save: "Save",
  saving: "Saving…",
  savedToast: ({ name }) => `Saved ${name}`,
  conflictStrip: () => "This file changed while you were editing.",
  conflictHeading: "Choose what to keep",
  diffLabel: () => "Changes from the current file to your changes",
  diffBefore: () => "Current file",
  diffAfter: "Your changes",
  keepMineHint: () => "Saves your text over the current file.",
  useTheirsHint: () => "Discards your changes and shows the current file.",
  newerStrip: () => "This file changed while you were editing. You'll choose what to keep when you save.",
  refuseBody: "Secrets can't be saved here. Remove it and save again.",
  warnBody: "Anyone who can open this file can read it. Remove it, or save anyway.",
  saveAnyway: "Save anyway",
  size: (bytes) => formatBytes(bytes),
  nearFull: () => false,
  saveFailed: (name) => `Couldn't save “${name}”. Try again.`,
  discardTitle: (name) => `Discard your changes to “${name}”?`,
  discardBody: "Your edits haven't been saved.",
  keepEditing: "Keep editing",
  discard: "Discard",
};

/** The test ids of the editor's parts; `save: null` leaves the Save button without one (memory). */
export interface TextEditorTestIds {
  root: string;
  actions: string;
  save: string | null;
  secret: string;
  saveAnyway: string;
  saveError: string;
  conflict: string;
  size: string;
  discard: string;
}

export const DEFAULT_TEXT_TEST_IDS: TextEditorTestIds = {
  root: "text-file-editor",
  actions: "file-editor-actions",
  save: "file-save",
  secret: "file-secret-notice",
  saveAnyway: "file-save-anyway",
  saveError: "file-save-error",
  conflict: "file-conflict",
  size: "file-editor-size",
  discard: "file-discard-dialog",
};

/** What the engine needs of a draft store (a `createDraftStore` store fits as is). */
export interface DraftView {
  draft: TextDraft | null;
  pending: DraftPending | null;
  update: (content: string) => void;
  clear: () => void;
  guard: (leave: () => void, stay?: () => void) => void;
  answer: (discard: boolean) => void;
}

/** A root's draft store as the engine sees it; `start` fills in whatever else the root's draft keeps. */
export interface TextDraftPort {
  getState: () => DraftView;
  subscribe: (listener: () => void) => () => void;
  start: (draft: { key: string; baseVersion: TextVersion; original: string }) => void;
}

export interface TextFileAdapter<V = unknown> {
  /** `refKey` of the file: the draft belongs to it. */
  key: string;
  secrets: TextSecretMode;
  read: () => Promise<TextReadResult>;
  write: (input: TextWriteInput) => Promise<TextWriteResult<V>>;
  words?: Partial<TextEditorWords>;
  testIds?: Partial<TextEditorTestIds>;
  /** "markdown" (default): sans, no line numbers; "plain": mono with line numbers. */
  language?: TextLanguage;
  /** Only memory: its own store, guarded by its shell. Without it the engine uses `useFileDraft` and asks itself. */
  drafts?: TextDraftPort;
  /** Masked samples in the secret strip: honoured only on `refuse` roots (memory); `warn` roots show lines only. */
  showSamples?: boolean;
}

export const wordsOf = (adapter: Pick<TextFileAdapter, "words">): TextEditorWords => ({
  ...DEFAULT_TEXT_WORDS,
  ...adapter.words,
});

export const testIdsOf = (adapter: Pick<TextFileAdapter, "testIds">): TextEditorTestIds => ({
  ...DEFAULT_TEXT_TEST_IDS,
  ...adapter.testIds,
});

/**
 * One key per file: root, agent (sandbox) and the root's own reference, joined with ":". Structural, so any locator
 * with these fields fits.
 */
export function refKey(locator: { root: string; agentId?: string | null; ref: string }): string {
  return [locator.root, locator.agentId ?? "", locator.ref].join(":");
}

/** The port every root but memory uses. */
export const fileDrafts: TextDraftPort = {
  getState: () => useFileDraft.getState(),
  subscribe: (listener) => useFileDraft.subscribe(listener),
  start: (d) => useFileDraft.getState().start(d),
};

export function draftsOf(adapter: Pick<TextFileAdapter, "drafts">): TextDraftPort {
  return adapter.drafts ?? fileDrafts;
}

/** The text the editor opens with: the surviving draft of this file, else the loaded text. */
export function initialDraftText(key: string, text: string, drafts: TextDraftPort = fileDrafts): string {
  const draft = drafts.getState().draft;
  return draft?.key === key ? draft.content : text;
}

/** Numbers count up; hashes and other strings have no order, so any different version is newer. */
export function isNewerVersion(latest: TextVersion | null | undefined, base: TextVersion): boolean {
  if (latest === null || latest === undefined) return false;
  if (typeof latest === "number" && typeof base === "number") return latest > base;
  return latest !== base;
}

/** A failed save in the engine's terms; a conflict reads the current file through the adapter. */
export async function resolveSaveError(
  err: unknown,
  adapter: Pick<TextFileAdapter, "read" | "secrets" | "words">,
  name = "this file",
): Promise<TextProblem> {
  const words = wordsOf(adapter);
  if (!(err instanceof TextSaveError)) return { kind: "blocking", text: words.saveFailed(name), retry: true };
  const detail = err.detail;
  switch (detail.kind) {
    case "conflict":
      try {
        return { kind: "conflict", theirs: await adapter.read() };
      } catch (e) {
        const text =
          e instanceof TextSaveError && "message" in e.detail ? e.detail.message : words.saveFailed(name);
        return { kind: "blocking", text, retry: true };
      }
    case "secret":
      return {
        kind: "secret",
        lines: detail.findings.lines,
        samples: detail.findings.samples,
        // A refusing root never offers Save anyway, whatever the error claims (T-0725-08-T).
        acknowledgeable: adapter.secrets === "refuse" ? false : detail.acknowledgeable,
      };
    case "too_large":
    case "invalid":
      return { kind: "blocking", text: detail.message, retry: false };
    case "network":
      return { kind: "blocking", text: detail.message, retry: true };
  }
}

export type SaveOutcome<V> = { ok: true; result: TextWriteResult<V> } | { ok: false; problem: TextProblem };

/** Writes through the adapter; a failure comes back as the problem to show, never thrown. */
export async function saveDraft<V>(
  adapter: TextFileAdapter<V>,
  input: TextWriteInput,
  name?: string,
): Promise<SaveOutcome<V>> {
  try {
    return { ok: true, result: await adapter.write(input) };
  } catch (err) {
    return { ok: false, problem: await resolveSaveError(err, adapter, name) };
  }
}

// ---------------------------------------------------------------- memory (07.25-08, D-08, D-26)

/** Memory's own sentences on the shared editor (UI-SPEC R8, R9): exactly what its editor said before 07.25. */
const MEMORY_WORDS: Partial<TextEditorWords> = {
  editorLabel: (path) => `Markdown source of ${path}`,
  languageName: "Markdown",
  savedToast: ({ result }) => `Saved version ${result.version}`,
  conflictStrip: (t) => `${t.by ?? "Someone"} saved version ${t.version} while you were editing.`,
  diffLabel: (t) => `Changes from version ${t.version} to your changes`,
  diffBefore: (t) => `Version ${t.version} (saved)`,
  keepMineHint: (t) =>
    `Saves your text as version ${Number(t.version) + 1}. Version ${t.version} stays in History.`,
  useTheirsHint: (t) => `Discards your changes and shows version ${t.version}.`,
  newerStrip: (v) =>
    `Version ${v} was saved while you were editing. You'll choose what to keep when you save.`,
  refuseBody: "Secrets can't be stored in memory. Remove it and save again.",
  size: formatSize,
  nearFull: isNearFull,
  saveFailed: () => SAVE_FAILED,
};

const MEMORY_TEST_IDS: Partial<TextEditorTestIds> = {
  root: "memory-editor",
  actions: "memory-editor-actions",
  save: null,
  secret: "memory-secret-notice",
  saveError: "memory-save-error",
  conflict: "memory-conflict",
  size: "memory-editor-size",
};

/** Memory's API errors in the engine's terms, worded by memory's own `saveErrorText` (the words on screen stay). */
function memorySaveError(err: unknown): TextSaveError {
  if (isApiError(err, 409) && err.code === "memory_version_conflict") {
    const current =
      err.details && typeof err.details === "object"
        ? (err.details as Record<string, unknown>).currentVersion
        : undefined;
    return new TextSaveError({
      kind: "conflict",
      currentVersion: typeof current === "number" ? current : null,
    });
  }
  const secret = secretFindings(err);
  // Memory refuses secrets (ADR-0023): never acknowledgeable, whatever the body says.
  if (secret) return new TextSaveError({ kind: "secret", findings: secret, acknowledgeable: false });
  if (!isApiError(err)) return new TextSaveError({ kind: "network", message: SAVE_FAILED });
  if (err.isNetwork || err.status >= 500)
    return new TextSaveError({ kind: "network", message: saveErrorText(err) });
  if (err.code === "memory_file_too_large")
    return new TextSaveError({ kind: "too_large", message: saveErrorText(err) });
  return new TextSaveError({ kind: "invalid", message: saveErrorText(err) });
}

/** Memory's draft store as an engine port: a new draft carries the file's scope, path and id for memory's shell. */
function memoryDrafts(file: Pick<MemoryFile, "id" | "scopeId" | "path">): TextDraftPort {
  return {
    getState: () => useMemoryDraft.getState(),
    subscribe: (listener) => useMemoryDraft.subscribe(listener),
    start: (d) =>
      useMemoryDraft.getState().start({
        key: d.key,
        scopeId: file.scopeId,
        path: file.path,
        fileId: file.id,
        baseVersion: Number(d.baseVersion),
        original: d.original,
      }),
  };
}

/**
 * One memory file on the shared editor. `update` is `useUpdateMemoryFile().mutateAsync`, so memory's cache refresh
 * after a write keeps running; `read()` fetches the current file for the conflict diff and caches it.
 */
export function memoryAdapter({
  file,
  update,
  queryClient,
}: {
  file: Pick<MemoryFile, "id" | "scopeId" | "path">;
  update: (v: { fileId: string; content: string; expectedVersion: number }) => Promise<MemoryFile>;
  queryClient: QueryClient;
}): TextFileAdapter<MemoryFile> {
  return {
    key: refKey({ root: "memory", ref: file.id }),
    secrets: "refuse",
    language: "markdown",
    showSamples: true,
    drafts: memoryDrafts(file),
    words: MEMORY_WORDS,
    testIds: MEMORY_TEST_IDS,
    async read() {
      try {
        const current = await api.get(`/api/v1/memory/files/${encodeURIComponent(file.id)}`, {
          schema: MemoryFileSchema,
        });
        queryClient.setQueryData(memoryKeys.file(current.scopeId, current.path), current);
        return { text: current.content, version: current.version, by: actorLabel(current.updatedBy) };
      } catch (err) {
        throw memorySaveError(err);
      }
    },
    async write({ text, baseVersion }) {
      try {
        const saved = await update({ fileId: file.id, content: text, expectedVersion: Number(baseVersion) });
        return { text: saved.content, version: saved.version, value: saved };
      } catch (err) {
        throw memorySaveError(err);
      }
    },
  };
}
