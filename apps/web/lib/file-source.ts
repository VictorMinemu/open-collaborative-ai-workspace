import type { FileItem, ViewerLocator } from "./file-actions";
import type { FileLocator } from "./file-refs";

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

export interface FileSource<L extends ViewerLocator = FileLocator> {
  item: FileItem<L>;
  readText(): Promise<FileText>;
  readBytes(): Promise<Blob>;
  /** A native save must repeat the owning source’s read and availability checks. */
  saveInstalled?(): Promise<void>;
  /** HTML files only: a short-lived preview URL for the isolated frame (D-14; contracts' `PreviewTokenResponse`). */
  mintPreview?(): Promise<{ url: string; expiresAt: string }>;
}
