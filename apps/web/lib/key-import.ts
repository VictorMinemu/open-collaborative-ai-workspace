"use client";

import {
  KEY_IMPORT_LIMITS as cap,
  KEY_IMPORT_RECEIPT,
  KEY_IMPORT_SELECTION,
  KeyImportPreview,
  KeyImportResult,
  KeyImportSelection,
  keyImportAction,
  Ok,
} from "@ocw/contracts";
import { privateRequest } from "./private-actions";

const root = "/api/v1/keychain/import";
const stale = () => new Error("Choose the file again to review a new preview.");
function discard(id: string) {
  void privateRequest(`${root}/${id}`, Ok, { method: "DELETE" }).catch(() => {});
}

/** A single, short-lived chooser operation. Neither React state nor a mutation
 * cache owns the file. A consumed or aborted operation can never be retried. */
export class ActiveKeyImport {
  readonly #controller = new AbortController();
  #input: Blob | null = null;
  #preview: KeyImportPreview | null = null;
  #confirming = false;

  async preview(file: File) {
    const { signal } = this.#controller;
    if (signal.aborted || this.#input || !file.size || file.size > cap.inputBytes) throw stale();
    // Keep a nameless byte slice. The native file field is reset by its owner immediately.
    this.#input = file.slice(0, file.size, "application/octet-stream");
    try {
      const preview = await privateRequest(`${root}/preview`, KeyImportPreview, {
        file: this.#input,
        signal,
      });
      if (signal.aborted || Date.parse(preview.expiresAt) <= Date.now()) {
        discard(preview.receiptId);
        throw stale();
      }
      this.#preview = preview;
      return preview;
    } catch {
      this.cancel();
      throw stale();
    }
  }
  cancel() {
    this.#controller.abort();
    this.#input = null;
    const p = this.#preview;
    this.#preview = null;
    if (p) discard(p.receiptId);
  }
  async selection(ids: string[]) {
    const preview = this.#preview;
    const selected = KeyImportSelection.safeParse(ids);
    if (
      !preview ||
      !this.#input ||
      this.#confirming ||
      !selected.success ||
      selected.data.some((id) => !preview.rows.some((r) => "id" in r && r.id === id))
    )
      throw stale();
    const fixed = selected.data;
    const action = await keyImportAction(preview, fixed);
    if (this.#preview !== preview || Date.parse(preview.expiresAt) <= Date.now()) throw stale();
    return {
      action,
      count: fixed.length,
      expiresAt: preview.profileExpiresAt,
      apply: async (proof: string, signal: AbortSignal) => {
        if (this.#confirming || !this.#input || this.#preview !== preview) throw stale();
        this.#confirming = true;
        try {
          signal.throwIfAborted();
          if (Date.now() >= Date.parse(preview.expiresAt)) throw stale();
          const result = await privateRequest(`${root}/confirm`, KeyImportResult, {
            file: this.#input,
            proof,
            signal: AbortSignal.any([this.#controller.signal, signal]),
            headers: { [KEY_IMPORT_RECEIPT]: preview.receiptId, [KEY_IMPORT_SELECTION]: fixed.join(",") },
          });
          if (
            this.#preview !== preview ||
            signal.aborted ||
            result.created !== fixed.length ||
            result.created + result.skipped !== preview.rows.length
          )
            throw stale();
          this.#preview = null;
          return result;
        } finally {
          this.cancel();
        }
      },
    };
  }
}
