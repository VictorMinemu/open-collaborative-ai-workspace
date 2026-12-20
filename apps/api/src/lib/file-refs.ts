import type {
  CardFile,
  CardFileRef,
  CardListEntry,
  CardRoot,
  FileRef,
  FileRoot,
  SharedFile,
  SharedFileRef,
} from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import type { FastifyRequest } from "fastify";

/**
 * Phase 07.25 (D-02, D-20, D-44; ADR-0061): the seam every Files reader goes through to name and read one file, like
 * lib/chat-agent-bridge.ts. Types only: the implementation is the files module's `createFileRefResolver`, set on
 * `core.fileRefs` in app.ts, so chat (Ask), the preview route and Send to a chat read a `FileRef` without importing the
 * modules that own each root.
 *
 * Each root is decided by its owner module as the viewer, never by a second rule here: attachments by chat's read rule
 * (`readableAttachment`), Saved files by their owner, memory files by the memory audience rule
 * (`MemoryService.readFile`), sandbox files by `sandbox.files` (`SandboxModule.personFiles`). A file that does not exist
 * and a file the viewer may not read answer the same `null`, in every method (no existence oracle). No method writes an
 * audit row or logs a name, path or content; callers audit what they do with the answer.
 */

/** Who reads: an organization member, from an authenticated request or a verified token (there may be no request). */
export interface FileViewer {
  organizationId: string;
  userId: string;
}

/** What a viewer may know about a file they can read. `name` is display text (untrusted). */
export interface FileDescription {
  root: FileRoot;
  name: string;
  size: number;
  contentType: string;
  /**
   * What changes when the content changes, as a string: the memory revision number, the Saved row's version, the
   * attachment's sha256 (it never changes) or the sandbox file's sha256. Null only for a sandbox file larger than the
   * sandbox download limit, whose bytes are never fetched to hash them, or one described with `{ version: false }`.
   */
  version: string | null;
  /** Content digest when the owner could resolve it without reading beyond a requested bound. */
  sha256?: string;
  /** The bot whose sandbox holds the file (`sandbox` root); null for the other roots. */
  agentId: string | null;
  /**
   * 07.25-29 (D-20, D-30): where the file sits, ids and root-relative paths only, for the reference a question records
   * and for deciding whether it needs a copy: an attachment's conversation and message (null while unsent), a memory
   * file's scope and scope-relative path. Absent for the other roots (a sandbox ref already names its bot and path).
   */
  locator?: FileLocator;
}

/** See `FileDescription.locator`. */
export type FileLocator =
  | { root: "attachment"; conversationId: string; messageId: string | null }
  | { root: "memory"; scopeId: string; path: string };

/**
 * The object a server-side copy starts from (D-03): attachments and Saved files only. Memory and sandbox files are
 * never server-copied here (D-44: Save to memory or download), so `copySource` answers null for them.
 */
export interface FileCopySource {
  objectKey: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  sha256: string;
  copiedFromKind: "attachment" | "saved";
}

export interface FileCardResolver {
  list: (req: FastifyRequest, agentId: string, root: CardRoot) => Promise<CardListEntry[]>;
  card: (req: FastifyRequest, ref: CardFileRef) => Promise<CardFile>;
  text: (req: FastifyRequest, ref: CardFileRef) => Promise<string>;
}

/** Server-only coordinates for an approved projection. Serialize only the file field. */
export type SharedItem = {
  file: SharedFile;
  issuerId: string;
  grantId: string;
  digest: string;
  sourceId: string;
  bytes: { kind: "object"; key: string } | { kind: "text"; content: string };
  root: "saved" | "attachment" | "memory";
};
export interface FileRefResolver {
  /** Opaque member projection only. The optional transaction must already be this viewer's transaction. */
  resolveSharedItem?(viewer: FileViewer, ref: SharedFileRef, tx?: Tx): Promise<SharedItem | null>;
  cards?: FileCardResolver;
  /** An explicit hand-off can keep a shared memory link only if the selected agent and its requester can both read it. */
  describeForBot?(viewer: FileViewer, agentId: string, ref: FileRef): Promise<FileDescription | null>;
  /**
   * The file's facts as `viewer`, or null when it is missing or unreadable (the same null). `{ version: false }`: the
   * caller needs no version (07.25-29: a message list deciding who may open a question's file), so a sandbox file is
   * only stat'ed, never downloaded to hash it, and is described with `version: null`.
   */
  describe(viewer: FileViewer, ref: FileRef, opts?: { version?: boolean }): Promise<FileDescription | null>;
  /**
   * The file's bytes as `viewer`: `"too_large"` when it is larger than `maxBytes` (checked before reading, and again
   * on the bytes read), null exactly where `describe` is null.
   */
  readBytes(
    viewer: FileViewer,
    ref: FileRef,
    opts: { maxBytes: number; signal?: AbortSignal },
  ): Promise<{ bytes: Buffer; description: FileDescription } | "too_large" | null>;
  /** Where a server-side copy of the file starts, or null (missing, unreadable, or a memory or sandbox ref). */
  copySource(viewer: FileViewer, ref: FileRef): Promise<FileCopySource | null>;
}
