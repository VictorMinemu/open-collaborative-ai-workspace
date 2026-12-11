import { createHash, randomUUID } from "node:crypto";
import {
  EventTypes,
  extensionOf,
  FILE_SENTENCES,
  parseSavedPath,
  SAVED_FILES_MAX_BYTES,
  SAVED_FILES_MAX_COUNT,
  type SavedFile,
  type SavedFileEvent,
  type SavedQuota,
} from "@ocw/contracts";
import { savedFiles, type TenantCtx, type Tx } from "@ocw/db";
import { and, count, desc, eq, sql, sum } from "drizzle-orm";
import { HttpError, notFound } from "../../lib/errors";
import { attachmentKey, ObjectNotFoundError, readableAttachment } from "../artifact";
import type { FilesRouteCtx } from "./index";

/**
 * Phase 07.25 Saved files (D-03, D-07, D-38, D-44; UI-SPEC R13, § 12): a person's private copies. A Saved file is an
 * object of its own under `org/<org>/saved/<owner>/<savedFileId>/v<version>` (ids only, never a name) plus one
 * `app.saved_files` row only its owner reads (every query filters by the owner; the RESTRICTIVE owner policy is the
 * backstop). Saving copies the bytes server-side from a chat attachment the person can read (chat's own read rule,
 * `readableAttachment`), so the copy outlives the message.
 *
 * The cap (1 GiB, `OCW_SAVED_FILES_MAX_BYTES` overrides it, and 2,000 files) is checked under the per-person advisory
 * lock `ocw:saved:<userId>` twice: before the copy (a refusal writes no object) and again before the insert (two saves
 * racing past the first check cannot both land; the loser's copy is removed). Audit and realtime carry ids and sizes
 * only (`file.saved`, `saved_file.created` on the owner's `user:` stream).
 */

type SavedRow = typeof savedFiles.$inferSelect;

/** The object key of one version of a Saved file (ids only). */
export function savedKey(
  organizationId: string,
  userId: string,
  savedFileId: string,
  version: number,
): string {
  return `org/${organizationId}/saved/${userId}/${savedFileId}/v${version}`;
}

/** The bytes limit in force: the contracts' 1 GiB unless the operator set `OCW_SAVED_FILES_MAX_BYTES`. */
export function savedMaxBytes(ctx: Pick<FilesRouteCtx, "core">): number {
  return ctx.core.env.OCW_SAVED_FILES_MAX_BYTES ?? SAVED_FILES_MAX_BYTES;
}

const iso = (v: string) => new Date(v).toISOString();

export function toSavedFile(row: SavedRow): SavedFile {
  return {
    id: row.id,
    folder: row.folder,
    name: row.name,
    size: row.sizeBytes,
    contentType: row.contentType,
    sha256: row.sha256,
    version: row.version,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}

/** `userId`'s Saved files, most recently changed first (`saved_files_owner_updated_idx`). */
export async function listSaved(tx: Tx, userId: string): Promise<SavedFile[]> {
  const rows = await tx
    .select()
    .from(savedFiles)
    .where(eq(savedFiles.ownerUserId, userId))
    .orderBy(desc(savedFiles.updatedAt), desc(savedFiles.id));
  return rows.map(toSavedFile);
}

/** What `userId` uses against the limits (`maxBytes` from `savedMaxBytes`). */
export async function savedQuota(tx: Tx, userId: string, maxBytes: number): Promise<SavedQuota> {
  const [row] = await tx
    .select({ bytes: sum(savedFiles.sizeBytes), n: count() })
    .from(savedFiles)
    .where(eq(savedFiles.ownerUserId, userId));
  return {
    usedBytes: Number(row?.bytes ?? 0),
    maxBytes,
    usedCount: Number(row?.n ?? 0),
    maxCount: SAVED_FILES_MAX_COUNT,
  };
}

/** Serialises every quota-changing write of one person until the transaction ends. */
async function lockSaved(tx: Tx, userId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`ocw:saved:${userId}`}))`);
}

/** 1 GiB → "1 GB" (binary units, at most one decimal, like the web's `formatBytes`). */
function formatLimit(bytes: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  const text = unit === 0 ? String(Math.round(value)) : value.toFixed(1).replace(/\.0$/, "");
  return `${text} ${units[unit]}`;
}

/** 409 when one more file of `size` bytes does not fit; checked under the lock. */
async function assertRoom(tx: Tx, userId: string, size: number, maxBytes: number): Promise<void> {
  const q = await savedQuota(tx, userId, maxBytes);
  if (q.usedBytes + size > q.maxBytes) {
    throw new HttpError(
      409,
      "saved_files_full_bytes",
      FILE_SENTENCES.saved_files_full_bytes.replace("{limit}", formatLimit(q.maxBytes)),
      { maxBytes: q.maxBytes },
    );
  }
  if (q.usedCount >= q.maxCount) {
    throw new HttpError(409, "saved_files_full_count", FILE_SENTENCES.saved_files_full_count, {
      maxCount: q.maxCount,
    });
  }
}

export const fileNotFound = () => notFound(FILE_SENTENCES.file_not_found, "file_not_found");
const saveFailed = () => new HttpError(503, "save_failed", FILE_SENTENCES.save_failed);

/**
 * `name`, else `stem (2).ext`, `stem (3).ext` … : the first name not in `taken`, never longer than a Saved name may be
 * (the stem is shortened, the extension kept).
 */
export function nextFreeName(name: string, taken: ReadonlySet<string>): string {
  if (!taken.has(name)) return name;
  const ext = extensionOf(name);
  const cut = ext && name.length > ext.length + 1 ? name.length - ext.length - 1 : name.length;
  const stem = name.slice(0, cut);
  const tail = name.slice(cut);
  for (let n = 2; ; n++) {
    const suffix = ` (${n})${tail}`;
    const candidate = `${stem.slice(0, Math.max(1, 255 - suffix.length)).trimEnd()}${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/**
 * The top folder and the attachment's stored name, through the one Saved parser. Every stored attachment name parses
 * (`sanitizeFilename` output, plan 01); a name that still does not is saved as `file`, never repaired by guesswork.
 */
function savedPlaceOf(filename: string): { folder: string; name: string } {
  try {
    return parseSavedPath("", filename);
  } catch {
    return { folder: "", name: "file" };
  }
}

/** The names already used in one of `userId`'s folders (at most `SAVED_FILES_MAX_COUNT`). */
async function namesIn(tx: Tx, userId: string, folder: string): Promise<Set<string>> {
  const rows = await tx
    .select({ name: savedFiles.name })
    .from(savedFiles)
    .where(and(eq(savedFiles.ownerUserId, userId), eq(savedFiles.folder, folder)));
  return new Set(rows.map((r) => r.name));
}

/** The sha256 of a stored object, streamed (for an attachment row that has none), at most `sizeBytes` bytes read. */
async function hashObject(ctx: FilesRouteCtx, key: string, sizeBytes: number): Promise<string> {
  const storage = ctx.storage;
  if (!storage) throw saveFailed();
  const stream = await storage.stream(key);
  const hash = createHash("sha256");
  let total = 0;
  try {
    for await (const chunk of stream) {
      const buf = chunk as Uint8Array;
      total += buf.length;
      if (total > sizeBytes) throw saveFailed();
      hash.update(buf);
    }
  } finally {
    stream.destroy();
  }
  return hash.digest("hex");
}

/**
 * Save to Files (D-03, D-07): copies an attachment `viewer` can read into their Saved files, at the top folder, under
 * the attachment's name (or the next free `name (n).ext`). 404 `file_not_found` when the attachment is missing or not
 * readable (the same answer), 409 over the cap (nothing copied), 503 `save_failed` when the store fails (nothing kept).
 */
export async function createSavedFromAttachment(
  ctx: FilesRouteCtx,
  viewer: { organizationId: string; userId: string } & Pick<TenantCtx, "sessionId" | "clientKind">,
  input: { attachmentId: string },
): Promise<SavedFile> {
  const { core, storage } = ctx;
  // The request's session and client ride along so the audit row carries them (ORG-05).
  const tenantCtx: TenantCtx = {
    organizationId: viewer.organizationId,
    userId: viewer.userId,
    sessionId: viewer.sessionId ?? null,
    clientKind: viewer.clientKind ?? null,
  };
  const maxBytes = savedMaxBytes(ctx);

  // (1) The read decision and the first quota check, as the viewer, under the person's lock.
  const source = await core.db.withTenant(tenantCtx, async (tx) => {
    const row = await readableAttachment(
      tx,
      { conversations: ctx.access, userId: viewer.userId },
      input.attachmentId,
    );
    if (!row) throw fileNotFound();
    await lockSaved(tx, viewer.userId);
    await assertRoom(tx, viewer.userId, row.sizeBytes, maxBytes);
    return row;
  });
  if (!storage) throw saveFailed();

  // (2) The server-side copy, outside any transaction (ids-only keys).
  const savedFileId = randomUUID();
  const key = savedKey(viewer.organizationId, viewer.userId, savedFileId, 1);
  const contentType = source.contentType ?? source.declaredType;
  try {
    await storage.copy(
      attachmentKey(source.organizationId, source.conversationId, source.id, "original"),
      key,
      contentType,
    );
  } catch (err) {
    // The attachment's bytes are gone (purged in between): the file isn't available anymore. Anything else: retry.
    if (err instanceof ObjectNotFoundError) throw fileNotFound();
    core.log.warn({ err: { name: (err as Error)?.name } }, "saved file copy failed");
    throw saveFailed();
  }

  // (3) The row, re-checked under the same lock; on any failure the copied object is removed.
  try {
    const digest = source.sha256 ?? (await hashObject(ctx, key, source.sizeBytes));
    return await core.db.withTenant(tenantCtx, async (tx) => {
      await lockSaved(tx, viewer.userId);
      await assertRoom(tx, viewer.userId, source.sizeBytes, maxBytes);
      const place = savedPlaceOf(source.filename);
      const name = nextFreeName(place.name, await namesIn(tx, viewer.userId, place.folder));
      const [row] = await tx
        .insert(savedFiles)
        .values({
          id: savedFileId,
          organizationId: viewer.organizationId,
          ownerUserId: viewer.userId,
          folder: place.folder,
          name,
          objectKey: key,
          sizeBytes: source.sizeBytes,
          contentType,
          sha256: digest,
          version: 1,
        })
        .returning();
      if (!row) throw new Error("saved file insert returned no row");
      await core.audit.record(tx, {
        action: "file.saved",
        actorKind: "user",
        actorId: viewer.userId,
        userId: viewer.userId,
        resourceType: "saved_file",
        resourceId: row.id,
        metadata: { savedFileId: row.id, size: row.sizeBytes, version: row.version },
      });
      const ev: SavedFileEvent = { savedFileId: row.id };
      await core.realtime.appendEvent(tx, `user:${viewer.userId}`, EventTypes.savedFileCreated, ev);
      return toSavedFile(row);
    });
  } catch (err) {
    await storage.remove([key]).catch((e: Error) => {
      core.log.warn({ err: { name: e?.name } }, "could not remove an unrecorded saved file copy");
    });
    throw err;
  }
}
