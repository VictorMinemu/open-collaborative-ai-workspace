"use client";
import type { SharedFile, SharedFileRef } from "@ocw/contracts";
import { isApiError } from "@/lib/api";
import type { SharedFileLocator } from "@/lib/file-refs";
import { sharedFilePath } from "@/lib/file-refs";
import { mintShared, saveInstalledShare, sharedBytes, writeShared } from "@/lib/file-sharing-queries";
import type { FileSource } from "@/lib/file-source";
import { createDraftStore, type TextDraft } from "@/lib/memory-draft";
import { TextSaveError } from "@/lib/text-file-adapter";
import type { FileViewerAdapters } from "./file-viewer";

type Context = {
  scope: string;
  signal: AbortSignal;
  lost: () => void;
  conflict: () => void;
  saved: (ref: SharedFileRef) => void;
};
const invalid = () => new TextSaveError({ kind: "invalid", message: "This file is unavailable." });

/** No raw Saved locator, Edit a copy adapter or root draft store. Every operation
 * belongs to this viewer, this exact projection and this one open instance. */
export function buildSharedSource(
  file: SharedFile,
  ctx: Context,
): {
  source: FileSource<SharedFileLocator>;
  adapters: FileViewerAdapters;
} {
  const { signal, scope } = ctx,
    { ref } = file;
  const locator: SharedFileLocator = {
    root: "shared",
    agentId: null,
    ref: sharedFilePath(ref),
    sharedRef: ref,
    scope,
  };
  let stale = false;
  const drafts = createDraftStore<TextDraft>();
  const discard = () => {
    stale = true;
    drafts.getState().clear();
  };
  if (!signal.aborted) signal.addEventListener("abort", discard, { once: true });
  const live = () => {
    signal.throwIfAborted();
    if (stale) throw invalid();
  };
  async function checked<T>(read: () => Promise<T>): Promise<T> {
    live();
    try {
      const result = await read();
      live();
      return result;
    } catch (error) {
      if (!signal.aborted && (isApiError(error, 401) || isApiError(error, 403) || isApiError(error, 404))) {
        discard();
        ctx.lost();
      }
      throw error;
    }
  }
  const readBytes = () => checked(() => sharedBytes(file, signal));
  const readText = async () => {
    const body = await (await readBytes()).arrayBuffer();
    live();
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(body), version: ref.version };
  };
  const editable = file.role === "editor" && file.canEdit;
  const item = {
    locator,
    name: file.name,
    size: file.bytes,
    contentType: file.type,
    viewerKind: file.viewer,
    version: ref.version,
    location: ["Shared with me", ...(file.relativeFolder ?? "").split("/").filter(Boolean)],
    editable,
    canChange: false,
    readOnly: !editable,
    agent: null,
  };
  const source: FileSource<SharedFileLocator> = {
    item,
    readBytes,
    readText,
    saveInstalled: () => checked(() => saveInstalledShare(file, signal)),
    ...(file.viewer === "html" ? { mintPreview: () => checked(() => mintShared(ref, signal)) } : {}),
  };
  const adapters: FileViewerAdapters = {};
  if (editable) {
    adapters.edit = {
      key: JSON.stringify([scope, locator.ref]),
      secrets: "refuse",
      language: file.viewer === "markdown" ? "markdown" : "plain",
      drafts: {
        getState: () => drafts.getState(),
        subscribe: (listener) => drafts.subscribe(listener),
        start: (d) => {
          if (!stale && !signal.aborted) drafts.getState().start(d);
        },
      },
      read: readText,
      async write({ text, baseVersion }) {
        if (baseVersion !== ref.version || signal.aborted || stale) throw invalid();
        try {
          const next = await checked(() =>
            writeShared({ ref, expectedVersion: ref.version, content: text }, signal),
          );
          if (
            next.ref.itemId !== ref.itemId ||
            next.ref.version !== baseVersion + 1 ||
            next.ref.generation <= ref.generation
          )
            throw invalid();
          discard();
          ctx.saved(next.ref);
          return { text, version: next.ref.version };
        } catch (error) {
          if (!signal.aborted && isApiError(error, 409)) {
            discard();
            ctx.conflict();
            // Do not enter the generic editor's "keep mine" conflict flow.
            throw new TextSaveError({ kind: "invalid", message: "A newer version was saved." });
          }
          if (stale || signal.aborted) throw invalid();
          throw new TextSaveError({
            kind: "invalid",
            message: isApiError(error, 422)
              ? "Remove sensitive information before sharing changes."
              : "Could not save this version. Check current access.",
          });
        }
      },
    };
  }
  return { source, adapters };
}
