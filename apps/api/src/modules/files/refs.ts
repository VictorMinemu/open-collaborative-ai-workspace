import { createHash } from "node:crypto";
import type { Readable } from "node:stream";
import { extensionOf, type FileRef, Id, SANDBOX_LIMITS, viewerKindOf } from "@ocw/contracts";
import { savedFiles, type Tx } from "@ocw/db";
import { and, eq } from "drizzle-orm";
import type { Core } from "../../core";
import { HttpError } from "../../lib/errors";
import type { FileCopySource, FileDescription, FileRefResolver, FileViewer } from "../../lib/file-refs";
import { type AttachmentRow, attachmentKey, type ObjectStorage, readableAttachment } from "../artifact";
import type { ConversationAccess } from "../chat";
import type { MemoryService } from "../memory";
import type { SandboxModule } from "../sandbox";
import { resolveSharedItem } from "./shared-access";

/**
 * 07.25-14 (D-02, D-20, D-44; ADR-0061): the one `FileRef` resolver (`core.fileRefs`, types in lib/file-refs.ts).
 *
 * Every root is decided by the module that owns it, as the viewer, never by a rule written here:
 * - `attachment`: chat's attachment read rule (`readableAttachment`: ready, not purged, a conversation the resolver
 *   lets the viewer read, a live message or the viewer's own unsent upload);
 * - `saved`: the row whose owner is the viewer (owner filter; the owner-only RLS policy is the backstop);
 * - `memory`: `MemoryService.readFile` as the viewer (the memory audience rule); its 404 becomes null;
 * - `sandbox`: `SandboxModule.personFiles` (`sandbox.files` on the bot); null when sandboxd is not configured.
 *
 * Each call opens its own short tenant transaction as the viewer (there may be no request: the preview route reads as
 * a token's user), and object and sandbox reads happen after it, outside any transaction. A malformed id, a missing
 * file and a refused file all answer null (no existence oracle); infrastructure failures (store, sandboxd) still throw.
 * Nothing here audits or logs a name, a path or content.
 */

import type { AutomationScheduled } from "../automation";
import { createCardResolver } from "./card-routes";
export interface FileRefResolverDeps {
  scheduled?: AutomationScheduled;
  core: Core;
  memory: MemoryService;
  sandbox: SandboxModule;
  storage: ObjectStorage | null;
  access: ConversationAccess;
}

type SavedRow = typeof savedFiles.$inferSelect;

/** A file the viewer may read, with what each method needs to answer about it. */
type Resolved =
  | { root: "attachment"; row: AttachmentRow }
  | { root: "saved"; row: SavedRow }
  | { root: "memory"; name: string; content: string; version: number; scopeId: string; path: string }
  | { root: "sandbox"; ref: { agentId: string; path: string } };

/** The type a server-read file is described with. Advisory: viewers pick by extension alone (D-14). */
function contentTypeOf(name: string): string {
  const ext = extensionOf(name);
  if (ext === "json") return "application/json";
  if (ext === "csv") return "text/csv";
  switch (viewerKindOf(name)) {
    case "markdown":
      return "text/markdown";
    case "html":
      return "text/html";
    case "pdf":
      return "application/pdf";
    case "image":
      return `image/${ext === "jpg" ? "jpeg" : ext}`;
    case "code":
    case "text":
      return "text/plain";
    default:
      return "application/octet-stream";
  }
}

const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** The resolver's reading of "not there for you": the memory module's 404 (its refusals are 404 too). */
const isMemoryNotFound = (err: unknown) => err instanceof HttpError && err.statusCode === 404;

/** At most `maxBytes` of a stored object; null when it is larger (the stream is destroyed at once). */
export async function readObject(
  storage: ObjectStorage,
  key: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Buffer | null> {
  signal?.throwIfAborted();
  const stream: Readable = await storage.stream(key);
  const stop = () => {
    stream.destroy();
  };
  signal?.addEventListener("abort", stop, { once: true });
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    signal?.throwIfAborted();
    for await (const chunk of stream) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      total += buf.length;
      if (total > maxBytes) return null;
      chunks.push(buf);
    }
  } finally {
    signal?.removeEventListener("abort", stop);
    stream.destroy();
  }
  signal?.throwIfAborted();
  return Buffer.concat(chunks, total);
}

export function createFileRefResolver(deps: FileRefResolverDeps): FileRefResolver {
  const { core, memory, sandbox, access } = deps;

  const inTenant = <T>(viewer: FileViewer, fn: (tx: Tx) => Promise<T>) =>
    core.db.withTenant({ organizationId: viewer.organizationId, userId: viewer.userId }, fn);

  /** The decided file, or null (malformed, missing or refused: the same null). */
  async function resolve(viewer: FileViewer, ref: FileRef): Promise<Resolved | null> {
    switch (ref.root) {
      case "attachment": {
        if (!Id.safeParse(ref.attachmentId).success) return null;
        const row = await inTenant(viewer, (tx) =>
          readableAttachment(tx, { conversations: access, userId: viewer.userId }, ref.attachmentId),
        );
        return row ? { root: "attachment", row } : null;
      }
      case "saved": {
        if (!Id.safeParse(ref.savedFileId).success) return null;
        const [row] = await inTenant(viewer, (tx) =>
          tx
            .select()
            .from(savedFiles)
            .where(and(eq(savedFiles.id, ref.savedFileId), eq(savedFiles.ownerUserId, viewer.userId)))
            .limit(1),
        );
        return row ? { root: "saved", row } : null;
      }
      case "memory": {
        if (!Id.safeParse(ref.fileId).success) return null;
        try {
          const file = await inTenant(viewer, (tx) =>
            memory.readFile(tx, { kind: "user", userId: viewer.userId }, { fileId: ref.fileId }),
          );
          return {
            root: "memory",
            name: baseName(file.path),
            content: file.content,
            version: file.version,
            scopeId: file.scopeId,
            path: file.path,
          };
        } catch (err) {
          if (isMemoryNotFound(err)) return null;
          throw err;
        }
      }
      case "sandbox":
        // `personFiles` decides (and validates the id and the path) on every call; nothing to resolve up front.
        return sandbox.personFiles
          ? { root: "sandbox", ref: { agentId: ref.agentId, path: ref.path } }
          : null;
    }
  }

  /** An attachment's sha256: the row's, else hashed from its stored object (rows from before hashing). */
  async function attachmentDigest(row: AttachmentRow): Promise<string> {
    if (row.sha256) return row.sha256;
    if (!deps.storage) throw new Error("object storage is not configured");
    const key = attachmentKey(row.organizationId, row.conversationId, row.id, "original");
    const bytes = await readObject(deps.storage, key, row.sizeBytes);
    if (!bytes) throw new Error("attachment object larger than its row says");
    return createHash("sha256").update(bytes).digest("hex");
  }

  function storageOrThrow(): ObjectStorage {
    if (!deps.storage) throw new Error("object storage is not configured");
    return deps.storage;
  }

  async function describeResolved(
    viewer: FileViewer,
    r: Resolved,
    opts: { version?: boolean } = {},
  ): Promise<FileDescription | null> {
    switch (r.root) {
      case "attachment": {
        const digest = await attachmentDigest(r.row);
        return {
          root: "attachment",
          name: r.row.filename,
          size: r.row.sizeBytes,
          contentType: r.row.contentType ?? r.row.declaredType,
          version: digest,
          sha256: digest,
          agentId: null,
          locator: { root: "attachment", conversationId: r.row.conversationId, messageId: r.row.messageId },
        };
      }
      case "saved":
        return {
          root: "saved",
          name: r.row.name,
          size: r.row.sizeBytes,
          contentType: r.row.contentType,
          version: String(r.row.version),
          sha256: r.row.sha256,
          agentId: null,
        };
      case "memory":
        return {
          root: "memory",
          name: r.name,
          size: Buffer.byteLength(r.content, "utf8"),
          contentType: contentTypeOf(r.name),
          version: String(r.version),
          sha256: createHash("sha256").update(r.content).digest("hex"),
          agentId: null,
          locator: { root: "memory", scopeId: r.scopeId, path: r.path },
        };
      case "sandbox": {
        // No version wanted: a stat decides and names the file, and nothing is downloaded.
        if (opts.version === false) {
          const stat = await sandbox.personFiles?.stat(viewer, r.ref);
          if (!stat) return null;
          return {
            root: "sandbox",
            name: stat.name,
            size: stat.size,
            contentType: contentTypeOf(stat.name),
            version: null,
            agentId: r.ref.agentId,
          };
        }
        // The version is the sha256 of the bytes, so they are read (up to the sandbox download limit; a larger
        // file is described without a version and never fetched).
        const read = await sandbox.personFiles?.read(viewer, r.ref, {
          maxBytes: SANDBOX_LIMITS.uploadMaxBytes,
        });
        if (!read) return null;
        const name = read.kind === "file" ? read.name : baseName(r.ref.path);
        return {
          root: "sandbox",
          name,
          size: read.size,
          contentType: contentTypeOf(name),
          version: read.kind === "file" ? read.version : null,
          ...(read.kind === "file" ? { sha256: read.version } : {}),
          agentId: r.ref.agentId,
        };
      }
    }
  }

  return {
    ...(deps.scheduled ? { cards: createCardResolver(deps.core, deps.scheduled, deps.access) } : {}),
    async resolveSharedItem(viewer, ref, tx) {
      const decide = (current: Tx) => resolveSharedItem(deps, current, viewer, ref);
      return tx ? decide(tx) : inTenant(viewer, decide);
    },
    async describeForBot(viewer, agentId, ref) {
      if (ref.root !== "memory" || !Id.safeParse(ref.fileId).success || !Id.safeParse(agentId).success)
        return null;
      try {
        const file = await inTenant(viewer, (tx) =>
          memory.readFile(
            tx,
            { kind: "agent", agentId, onBehalfOfUserId: viewer.userId },
            { fileId: ref.fileId },
          ),
        );
        return describeResolved(viewer, {
          root: "memory",
          name: baseName(file.path),
          content: file.content,
          version: file.version,
          scopeId: file.scopeId,
          path: file.path,
        });
      } catch (err) {
        if (isMemoryNotFound(err)) return null;
        throw err;
      }
    },
    async describe(viewer, ref, opts) {
      const r = await resolve(viewer, ref);
      return r ? describeResolved(viewer, r, opts) : null;
    },

    async readBytes(viewer, ref, opts) {
      const r = await resolve(viewer, ref);
      if (!r) return null;
      if (r.root === "sandbox") {
        const read = await sandbox.personFiles?.read(viewer, r.ref, { maxBytes: opts.maxBytes });
        if (!read) return null;
        if (read.kind === "too_large") return "too_large";
        return {
          bytes: read.bytes,
          description: {
            root: "sandbox",
            name: read.name,
            size: read.size,
            contentType: contentTypeOf(read.name),
            version: read.version,
            sha256: read.version,
            agentId: r.ref.agentId,
          },
        };
      }
      if (r.root === "memory") {
        const bytes = Buffer.from(r.content, "utf8");
        if (bytes.length > opts.maxBytes) return "too_large";
        const description = await describeResolved(viewer, r);
        return description ? { bytes, description } : null;
      }
      // Attachment and Saved: the size on the row is checked before any byte is read, and again on the bytes.
      const size = r.row.sizeBytes;
      if (size > opts.maxBytes) return "too_large";
      const key =
        r.root === "attachment"
          ? attachmentKey(r.row.organizationId, r.row.conversationId, r.row.id, "original")
          : r.row.objectKey;
      const bytes = await readObject(storageOrThrow(), key, opts.maxBytes, opts.signal);
      if (!bytes) return "too_large";
      const description = await describeResolved(viewer, r);
      return description ? { bytes, description } : null;
    },

    async copySource(viewer, ref): Promise<FileCopySource | null> {
      // D-44: memory and sandbox files are never server-copied here (Save to memory or download instead).
      if (ref.root === "memory" || ref.root === "sandbox") return null;
      const r = await resolve(viewer, ref);
      if (r?.root === "attachment") {
        return {
          objectKey: attachmentKey(r.row.organizationId, r.row.conversationId, r.row.id, "original"),
          filename: r.row.filename,
          contentType: r.row.contentType ?? r.row.declaredType,
          sizeBytes: r.row.sizeBytes,
          sha256: await attachmentDigest(r.row),
          copiedFromKind: "attachment",
        };
      }
      if (r?.root === "saved") {
        return {
          objectKey: r.row.objectKey,
          filename: r.row.name,
          contentType: r.row.contentType,
          sizeBytes: r.row.sizeBytes,
          sha256: r.row.sha256,
          copiedFromKind: "saved",
        };
      }
      return null;
    },
  };
}
