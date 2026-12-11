import type { FileItem } from "./file-actions";

/**
 * How a viewer reads one file (07.25 D-02, D-12…D-17). Each root's source (plan 21) describes the file as a `FileItem`
 * and reads it through the module that owns it: memory and sandbox text through the API, attachment and Saved bytes
 * through their JSON link route fetched without credentials (D-47). Viewers never know which root they read.
 */

/** A text file's content and the version a write carries back (null where the root has no versions). */
export interface FileText {
  text: string;
  version: string | number | null;
}

export interface FileSource {
  item: FileItem;
  readText(): Promise<FileText>;
  readBytes(): Promise<Blob>;
  /** HTML files only: a short-lived preview URL for the isolated frame (D-14; contracts' `PreviewTokenResponse`). */
  mintPreview?(): Promise<{ url: string; expiresAt: string }>;
}
