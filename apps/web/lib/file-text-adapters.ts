import {
  extensionOf,
  FILE_SENTENCES,
  nextFreeName,
  SAVED_FILES_MAX_BYTES,
  SavedFile,
  SavedFileList,
  type SavedQuota,
} from "@ocw/contracts";
import type { QueryClient } from "@tanstack/react-query";
import { formatBytes } from "@/components/chat/attachments/files";
import { api, isApiError, type Schema } from "./api";
import { fileKeys } from "./file-query-keys";
import { fetchLinkedBytes, fetchSandboxText, fetchSavedFile, type SandboxTextContent } from "./files-queries";
import { secretFindings } from "./memory-edit";
import { sandboxKeys } from "./sandbox-queries";
import {
  DEFAULT_TEXT_WORDS,
  refKey,
  type TextEditorWords,
  type TextFileAdapter,
  type TextLanguage,
  TextSaveError,
} from "./text-file-adapter";

/**
 * The sandbox, Saved and Edit a copy roots on the shared text editor (07.25 D-07, D-09, D-10, D-26, D-27, D-39;
 * UI-SPEC § 4.1-4.6, § 12, R9, R10, R13). All three `warn` on secrets: a 422 `secret_detected` shows the lines (never
 * the samples) and Save anyway re-sends with `acknowledgeSecrets: true`. Sandbox and Saved writes carry the version the
 * edit started from (the file's sha256, the row's version); a stale write is a 409 the engine resolves through
 * `read()`, which always asks the API again. Edit a copy writes a new Saved file and so never conflicts. Every other
 * refusal becomes one plain sentence; the draft stays in the editor. The API decides every write again (T-0725-21-E).
 */

const enc = encodeURIComponent;

// ---------------------------------------------------------------- words (UI-SPEC § 4.1, § 4.2, § 4.5)

const savedToast: TextEditorWords["savedToast"] = ({ name }) => `Saved ${name}`;

/** A sandbox file's conflict words: the agent (or another manager) saved it while it was being edited. */
export const SANDBOX_WORDS = (agentName: string): Partial<TextEditorWords> => ({
  savedToast,
  conflictStrip: () => `This file changed while you were editing. ${agentName} or someone else saved it.`,
  diffBefore: () => "Current file",
  keepMineHint: () => "Saves your text over the current file.",
  useTheirsHint: () => "Discards your changes and shows the current file.",
  newerStrip: () =>
    `${agentName} changed this file while you were editing. You'll choose what to keep when you save.`,
});

/** A Saved file's conflict words: only its owner edits it, so the other save was theirs (another tab or device). */
export const SAVED_WORDS: Partial<TextEditorWords> = {
  savedToast,
  conflictStrip: () => "You saved this file somewhere else while editing it here.",
  diffBefore: () => "Saved elsewhere",
  keepMineHint: () => "Saves your text over the other save.",
  useTheirsHint: () => "Discards your changes and shows the other save.",
};

/** Edit a copy: Save reads "Save copy"; the viewer toasts "Saved a copy to Files" with Open itself (plan 20). */
export const COPY_WORDS: Partial<TextEditorWords> = {
  save: "Save copy",
  savedToast: null,
};

/** Markdown files edit as Markdown; code and plain text as plain (mono, line numbers). */
const languageOf = (name: string): TextLanguage =>
  ["md", "markdown"].includes(extensionOf(name)) ? "markdown" : "plain";

const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const parentFolder = (path: string) => {
  const i = path.lastIndexOf("/");
  return i < 0 ? "" : path.slice(0, i);
};

// ---------------------------------------------------------------- errors (outline § 3.4, UI-SPEC § 4.6, § 12)

const OFFLINE = "You're offline. Try again when you're back online.";
const DELETED_WHILE_EDITING = "This file was deleted while you were editing. Save a copy to keep your text.";

interface ErrorContext {
  name: string;
  agentName?: string;
  queryClient: QueryClient;
  /** The sentence for a 404 (Edit a copy: the attachment itself is gone). */
  deleted?: string;
}

function detailOf(details: unknown, key: string): unknown {
  return details && typeof details === "object" ? (details as Record<string, unknown>)[key] : undefined;
}

const fill = (sentence: string, agentName = "The agent") => sentence.replaceAll("{Agent}", agentName);

/** "1 GB": the error's limit, else the cached quota's, else the default (the bytes limit is overridable). */
function savedLimit(details: unknown, qc: QueryClient): string {
  const fromError = detailOf(details, "maxBytes");
  const max =
    typeof fromError === "number" && fromError > 0
      ? fromError
      : (qc.getQueryData<SavedQuota>(fileKeys.savedQuota)?.maxBytes ?? SAVED_FILES_MAX_BYTES);
  return formatBytes(max);
}

const isOffline = () => typeof navigator !== "undefined" && navigator.onLine === false;

/** One API failure in the engine's terms: conflict, secret, too large, a plain refusal or a retryable failure. */
export function toSaveError(err: unknown, ctx: ErrorContext): TextSaveError {
  if (err instanceof TextSaveError) return err;
  const couldNot = DEFAULT_TEXT_WORDS.saveFailed(ctx.name);
  if (!isApiError(err)) return new TextSaveError({ kind: "network", message: couldNot });

  if (
    err.status === 409 &&
    (err.code === "sandbox_version_conflict" || err.code === "saved_version_conflict")
  ) {
    const current = detailOf(err.details, "currentVersion");
    return new TextSaveError({
      kind: "conflict",
      currentVersion: typeof current === "string" || typeof current === "number" ? current : null,
    });
  }
  const secret = secretFindings(err);
  if (secret) {
    return new TextSaveError({
      kind: "secret",
      // Warn roots show lines only: the masked samples are dropped here, never kept (D-26, T-0725-08-I).
      findings: { lines: secret.lines, samples: [] },
      acknowledgeable: detailOf(err.details, "acknowledgeable") === true,
    });
  }
  switch (err.code) {
    case "text_too_large":
      return new TextSaveError({ kind: "too_large", message: FILE_SENTENCES.text_too_large });
    case "saved_files_full_bytes":
      return new TextSaveError({
        kind: "invalid",
        message: FILE_SENTENCES.saved_files_full_bytes.replace(
          "{limit}",
          savedLimit(err.details, ctx.queryClient),
        ),
      });
    case "saved_files_full_count":
      return new TextSaveError({ kind: "invalid", message: FILE_SENTENCES.saved_files_full_count });
    case "saved_name_taken":
      return new TextSaveError({ kind: "invalid", message: FILE_SENTENCES.saved_name_taken });
    case "disk_full":
      return new TextSaveError({
        kind: "invalid",
        message: `${ctx.agentName ?? "The agent"}'s sandbox is full. Delete files to make room.`,
      });
    case "sandbox_update_pending":
      return new TextSaveError({
        kind: "network",
        message: fill(FILE_SENTENCES.sandbox_update_pending, ctx.agentName),
      });
  }
  if (err.status === 404)
    return new TextSaveError({ kind: "invalid", message: ctx.deleted ?? DELETED_WHILE_EDITING });
  if (err.isNetwork && isOffline()) return new TextSaveError({ kind: "network", message: OFFLINE });
  return new TextSaveError({ kind: "network", message: couldNot });
}

/** UTF-8 text of a file's bytes (a leading BOM is dropped, invalid sequences become U+FFFD). */
export async function decodeText(blob: Blob): Promise<string> {
  return new TextDecoder("utf-8").decode(await blob.arrayBuffer());
}

// ---------------------------------------------------------------- sandbox (D-09, R10)

/** `PUT …/sandbox/files/content`'s answer (plan 15's `SandboxTextWriteResponse`, same wave, so local here). */
export interface SandboxTextWritten {
  version: string;
  size: number;
}

const SHA256 = /^[0-9a-f]{64}$/;
const SandboxTextWritten: Schema<SandboxTextWritten> = {
  parse(data: unknown): SandboxTextWritten {
    const version = detailOf(data, "version");
    const size = detailOf(data, "size");
    if (typeof version !== "string" || !SHA256.test(version)) throw new Error("version: not a sha256");
    if (typeof size !== "number" || !Number.isInteger(size) || size < 0)
      throw new Error("size: not a byte count");
    return { version, size };
  },
};

function textOf(content: SandboxTextContent, name: string): { text: string; version: string } {
  if (content.kind === "text") return { text: content.text, version: content.version };
  if (content.kind === "too_large")
    throw new TextSaveError({ kind: "too_large", message: FILE_SENTENCES.text_too_large });
  throw new TextSaveError({ kind: "invalid", message: DEFAULT_TEXT_WORDS.saveFailed(name) });
}

/** A sandbox text file, edited by the people who may manage the sandbox (the API's `sandbox.files` decides). */
export function sandboxAdapter({
  agentId,
  path,
  agentName,
  queryClient,
}: {
  agentId: string;
  path: string;
  agentName: string;
  queryClient: QueryClient;
}): TextFileAdapter<SandboxTextWritten> {
  const name = baseName(path);
  const ctx: ErrorContext = { name, agentName, queryClient };
  return {
    key: refKey({ root: "sandbox", agentId, ref: path }),
    secrets: "warn",
    language: languageOf(name),
    words: SANDBOX_WORDS(agentName),
    async read() {
      try {
        return textOf(await fetchSandboxText(queryClient, agentId, path), name);
      } catch (err) {
        throw toSaveError(err, ctx);
      }
    },
    async write({ text, baseVersion, acknowledgeSecrets }) {
      let written: SandboxTextWritten;
      try {
        written = await api.put(`/api/v1/agents/${enc(agentId)}/sandbox/files/content`, {
          body: {
            path,
            content: text,
            expectedVersion: String(baseVersion),
            ...(acknowledgeSecrets ? { acknowledgeSecrets: true } : {}),
          },
          schema: SandboxTextWritten,
        });
      } catch (err) {
        throw toSaveError(err, ctx);
      }
      queryClient.setQueryData<SandboxTextContent>(fileKeys.sandboxText(agentId, path), (prev) =>
        prev
          ? {
              kind: "text",
              text,
              version: written.version,
              size: written.size,
              modifiedAt: new Date().toISOString(),
            }
          : prev,
      );
      void queryClient.invalidateQueries({ queryKey: fileKeys.sandboxText(agentId, path) });
      void queryClient.invalidateQueries({ queryKey: sandboxKeys.content(agentId, path) });
      void queryClient.invalidateQueries({ queryKey: sandboxKeys.list(agentId, parentFolder(path)) });
      return { text, version: written.version, value: written };
    },
  };
}

// ---------------------------------------------------------------- Saved (D-07, D-09, R13)

/**
 * The current text of a Saved file with its version. The row is read first, then its bytes: bytes newer than the
 * version only cost a conflict on save, never a silent overwrite of a version nobody saw.
 */
export async function readSavedText(queryClient: QueryClient, savedFileId: string) {
  const row = await fetchSavedFile(queryClient, savedFileId);
  const text = await decodeText(await fetchLinkedBytes(`/api/v1/me/saved-files/${enc(savedFileId)}/link`));
  return { text, version: row.version };
}

/** A Saved text file, edited in place by its owner (the API's owner policy decides). */
export function savedAdapter({
  savedFileId,
  name,
  queryClient,
}: {
  savedFileId: string;
  name: string;
  queryClient: QueryClient;
}): TextFileAdapter<SavedFile> {
  const ctx: ErrorContext = { name, queryClient };
  return {
    key: refKey({ root: "saved", ref: savedFileId }),
    secrets: "warn",
    language: languageOf(name),
    words: SAVED_WORDS,
    async read() {
      try {
        return await readSavedText(queryClient, savedFileId);
      } catch (err) {
        throw toSaveError(err, ctx);
      }
    },
    async write({ text, baseVersion, acknowledgeSecrets }) {
      let saved: SavedFile;
      try {
        saved = await api.patch(`/api/v1/me/saved-files/${enc(savedFileId)}`, {
          body: {
            content: text,
            expectedVersion: Number(baseVersion),
            ...(acknowledgeSecrets ? { acknowledgeSecrets: true } : {}),
          },
          schema: SavedFile,
        });
      } catch (err) {
        throw toSaveError(err, ctx);
      }
      queryClient.setQueryData(fileKeys.savedFile(saved.id), saved);
      void queryClient.invalidateQueries({ queryKey: fileKeys.saved });
      return { text, version: saved.version, value: saved };
    },
  };
}

// ---------------------------------------------------------------- Edit a copy (D-09, UI-SPEC § 4.5)

/**
 * A chat attachment's text saved as a new Saved file (a message is a record: never edited in place). The copy lands at
 * the top of Saved under the attachment's name, "{name} (2).{ext}" when taken (UI-SPEC § 4.5); quota refusals keep the
 * draft.
 */
export function attachmentCopyAdapter({
  attachmentId,
  name,
  queryClient,
}: {
  attachmentId: string;
  name: string;
  queryClient: QueryClient;
}): TextFileAdapter<SavedFile> {
  const ctx: ErrorContext = { name, queryClient, deleted: FILE_SENTENCES.file_not_found };
  return {
    key: refKey({ root: "attachment", ref: attachmentId }),
    secrets: "warn",
    language: languageOf(name),
    words: COPY_WORDS,
    async read() {
      try {
        const blob = await fetchLinkedBytes(`/api/v1/attachments/${enc(attachmentId)}/link`);
        return { text: await decodeText(blob), version: attachmentId };
      } catch (err) {
        throw toSaveError(err, ctx);
      }
    },
    async write({ text, acknowledgeSecrets }) {
      const post = (as: string) =>
        api.post("/api/v1/me/saved-files", {
          body: {
            fromAttachmentId: attachmentId,
            content: text,
            name: as,
            ...(acknowledgeSecrets ? { acknowledgeSecrets: true } : {}),
          },
          schema: SavedFile,
        });
      let saved: SavedFile;
      try {
        try {
          saved = await post(name);
        } catch (err) {
          if (!isApiError(err, 409) || err.code !== "saved_name_taken") throw err;
          // Taken at the top of Saved: one retry as "{name} (2).{ext}" (the next free name), else the sentence.
          const { items } = await api.get("/api/v1/me/saved-files", { schema: SavedFileList });
          saved = await post(
            nextFreeName(name, new Set(items.filter((f) => f.folder === "").map((f) => f.name))),
          );
        }
      } catch (err) {
        throw toSaveError(err, ctx);
      }
      queryClient.setQueryData(fileKeys.savedFile(saved.id), saved);
      void queryClient.invalidateQueries({ queryKey: fileKeys.saved });
      return { text, version: saved.version, value: saved };
    },
  };
}
