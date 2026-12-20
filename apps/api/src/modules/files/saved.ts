import { createHash, randomUUID } from "node:crypto";
import {
  type AttachmentLink,
  type CreateSavedFileRequest,
  detectSensitive,
  EventTypes,
  FILE_LIMITS,
  FILE_SENTENCES,
  isTextFile,
  nextFreeName,
  parseSavedPath,
  SAVED_FILES_MAX_BYTES,
  SAVED_FILES_MAX_COUNT,
  type SavedFile,
  type SavedFileEvent,
  SavedPathError,
  type SavedQuota,
  type SavedRestoreRequest,
  type UpdateSavedFileRequest,
} from "@ocw/contracts";
import { savedFiles, type TenantCtx, type Tx } from "@ocw/db";
import { and, count, desc, eq, inArray, ne, sql, sum } from "drizzle-orm";
import { badRequest, HttpError, notFound } from "../../lib/errors";
import {
  attachmentKey,
  contentDisposition,
  GET_TTL_SECONDS,
  ObjectNotFoundError,
  readableAttachment,
} from "../artifact";
import { type GeneratedFileInput, generatedFile } from "./generated-saved";
import type { FilesRouteCtx } from "./index";
import { readObject } from "./refs";
import { recordSavedVersion } from "./saved-provenance";
import {
  countRevisionChanges,
  findSavedRevision,
  keepSavedRevision,
  revisionBytes,
  revisionKeys,
  trimRevisions,
} from "./saved-revisions";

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

type SavedWriter = Pick<FilesRouteCtx, "core" | "storage">;
type SavedRow = typeof savedFiles.$inferSelect;

/** The person acting on their own Saved files, with the request's session and client for the audit rows (ORG-05). */
export type SavedViewer = { organizationId: string; userId: string } & Pick<
  TenantCtx,
  "sessionId" | "clientKind"
>;

function tenantOf(viewer: SavedViewer): TenantCtx {
  return {
    organizationId: viewer.organizationId,
    userId: viewer.userId,
    sessionId: viewer.sessionId ?? null,
    clientKind: viewer.clientKind ?? null,
  };
}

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
async function liveQuota(tx: Tx, userId: string, maxBytes: number): Promise<SavedQuota> {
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

export async function savedQuota(tx: Tx, userId: string, maxBytes: number): Promise<SavedQuota> {
  const quota = await liveQuota(tx, userId, maxBytes);
  return { ...quota, usedBytes: quota.usedBytes + (await revisionBytes(tx, userId)) };
}

async function makeRoomForHistory(
  tx: Tx,
  ctx: SavedWriter,
  userId: string,
  maxBytes: number,
  afterCommit: (f: () => Promise<void>) => void,
  additionalBytes = 0,
) {
  const quota = await liveQuota(tx, userId, maxBytes);
  const keys = await trimRevisions(
    tx,
    userId,
    Math.max(0, quota.maxBytes - quota.usedBytes - additionalBytes),
  );
  if (keys.length) afterCommit(() => removeObjects(ctx, keys, null));
}

/** Serialises every quota-changing write of one person until the transaction ends. */
export async function lockSaved(tx: Tx, userId: string): Promise<void> {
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

export const fullBytes = (maxBytes: number) =>
  new HttpError(
    409,
    "saved_files_full_bytes",
    FILE_SENTENCES.saved_files_full_bytes.replace("{limit}", formatLimit(maxBytes)),
    { maxBytes },
  );

/** 409 when one more file of `size` bytes does not fit; checked under the lock. */
async function assertRoom(tx: Tx, userId: string, size: number, maxBytes: number): Promise<void> {
  const q = await liveQuota(tx, userId, maxBytes);
  if (q.usedBytes + size > q.maxBytes) throw fullBytes(q.maxBytes);
  if (q.usedCount >= q.maxCount) {
    throw new HttpError(409, "saved_files_full_count", FILE_SENTENCES.saved_files_full_count, {
      maxCount: q.maxCount,
    });
  }
}

export const fileNotFound = () => notFound(FILE_SENTENCES.file_not_found, "file_not_found");
export const saveFailed = () => new HttpError(503, "save_failed", FILE_SENTENCES.save_failed);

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
  viewer: SavedViewer,
  input: { attachmentId: string },
): Promise<SavedFile> {
  const { core, storage } = ctx;
  // The request's session and client ride along so the audit row carries them (ORG-05).
  const tenantCtx = tenantOf(viewer);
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
    return await core.db.withTenant(tenantCtx, async (tx, afterCommit) => {
      await lockSaved(tx, viewer.userId);
      await recheckAttachment(ctx, tx, viewer.userId, source);
      await assertRoom(tx, viewer.userId, source.sizeBytes, maxBytes);
      await makeRoomForHistory(tx, ctx, viewer.userId, maxBytes, afterCommit, source.sizeBytes);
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
      await recordSavedVersion(tx, row, { kind: "attachment", source });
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

// ---------------------------------------------------------------- one Saved file's actions (07.25-26)

const nameTaken = () => new HttpError(409, "saved_name_taken", FILE_SENTENCES.saved_name_taken);

/** A copy may have spent time waiting on storage. Re-read the same live source before the insert. */
async function recheckAttachment(
  ctx: FilesRouteCtx,
  tx: Tx,
  userId: string,
  source: NonNullable<Awaited<ReturnType<typeof readableAttachment>>>,
) {
  const live = await readableAttachment(tx, { conversations: ctx.access, userId }, source.id);
  if (
    !live ||
    live.sha256 !== source.sha256 ||
    live.messageId !== source.messageId ||
    live.sizeBytes !== source.sizeBytes ||
    live.conversationId !== source.conversationId ||
    live.uploaderId !== source.uploaderId ||
    live.copiedFromKind !== source.copiedFromKind ||
    live.eventId !== source.eventId
  )
    throw fileNotFound();
}

/** True for the (owner, folder, name) index's unique violation, direct or wrapped by Drizzle. */
function nameIndexViolation(err: unknown): boolean {
  const e = err as { code?: string; constraint?: string; cause?: { code?: string; constraint?: string } };
  const code = e?.code ?? e?.cause?.code;
  const constraint = e?.constraint ?? e?.cause?.constraint;
  return code === "23505" && constraint === "saved_files_owner_folder_name_uq";
}

/**
 * `userId`'s Saved file `id`, else 404 `file_not_found` (the same answer for someone else's file, another
 * organization's and an unknown id): the owner filter here, the owner-only policy as the backstop.
 */
async function ownRow(tx: Tx, userId: string, id: string): Promise<SavedRow> {
  const [row] = await tx
    .select()
    .from(savedFiles)
    .where(and(eq(savedFiles.id, id), eq(savedFiles.ownerUserId, userId)))
    .limit(1);
  if (!row) throw fileNotFound();
  return row;
}

/** One of `userId`'s Saved files (D-07). Owner reads are not audited (D-37). */
export async function getSaved(tx: Tx, userId: string, id: string): Promise<SavedFile> {
  return toSavedFile(await ownRow(tx, userId, id));
}

/**
 * D-47: a short-lived presigned GET of the file's current object, the attachment link's shape and lifetime, so a viewer
 * `fetch`es the bytes itself (`credentials: "omit"`); the file's name is the download name. Not audited (D-37).
 */
export async function savedLink(
  ctx: Pick<FilesRouteCtx, "storage">,
  tx: Tx,
  userId: string,
  id: string,
): Promise<AttachmentLink> {
  const row = await ownRow(tx, userId, id);
  if (!ctx.storage) throw fileNotFound();
  const url = await ctx.storage.presignGet(row.objectKey, {
    ttlSeconds: GET_TTL_SECONDS,
    contentType: row.contentType,
    disposition: contentDisposition(row.name, "attachment"),
  });
  return { url, expiresAt: new Date(Date.now() + GET_TTL_SECONDS * 1000).toISOString() };
}

/** Best effort after commit: a left-over object is unreachable (no row names it), so a failure is only logged. */
async function removeObjects(ctx: SavedWriter, keys: string[], savedFileId: string | null): Promise<void> {
  if (!ctx.storage || keys.length === 0) return;
  for (let start = 0; start < keys.length; start += PURGE_BATCH) {
    await ctx.storage.remove(keys.slice(start, start + PURGE_BATCH)).catch((e: Error) => {
      ctx.core.log.warn({ err: { name: e?.name }, savedFileId }, "could not remove a saved file object");
    });
  }
}

/** The parsed place, or 400 with the parser's fixed code (the body schema already refuses most bad input). */
function placeOf(folder: string, name: string): { folder: string; name: string } {
  try {
    return parseSavedPath(folder, name);
  } catch (err) {
    if (err instanceof SavedPathError) {
      throw badRequest(
        err.code === "invalid_folder" ? "This is not a valid folder" : "This is not a valid file name",
        err.code,
      );
    }
    throw err;
  }
}

/** 409 when another of `userId`'s files already has this place (checked under the person's lock). */
async function assertPlaceFree(
  tx: Tx,
  userId: string,
  place: { folder: string; name: string },
  exceptId: string,
): Promise<void> {
  const [hit] = await tx
    .select({ id: savedFiles.id })
    .from(savedFiles)
    .where(
      and(
        eq(savedFiles.ownerUserId, userId),
        eq(savedFiles.folder, place.folder),
        eq(savedFiles.name, place.name),
        ne(savedFiles.id, exceptId),
      ),
    )
    .limit(1);
  if (hit) throw nameTaken();
}

/** `file.renamed` and/or `file.moved` (ids only), for a change of name and/or folder. */
async function auditPlaceChange(
  ctx: FilesRouteCtx,
  tx: Tx,
  userId: string,
  savedFileId: string,
  change: { renamed: boolean; moved: boolean },
): Promise<void> {
  for (const action of [
    ...(change.renamed ? ["file.renamed" as const] : []),
    ...(change.moved ? ["file.moved" as const] : []),
  ]) {
    await ctx.core.audit.record(tx, {
      action,
      actorKind: "user",
      actorId: userId,
      userId,
      resourceType: "saved_file",
      resourceId: savedFileId,
      metadata: { savedFileId },
    });
  }
}

export async function announce(
  ctx: SavedWriter,
  tx: Tx,
  userId: string,
  type:
    | typeof EventTypes.savedFileUpdated
    | typeof EventTypes.savedFileDeleted
    | typeof EventTypes.savedFileCreated,
  savedFileId: string,
): Promise<void> {
  const ev: SavedFileEvent = { savedFileId };
  await ctx.core.realtime.appendEvent(tx, `user:${userId}`, type, ev);
}

/**
 * Rename, move and/or edit one of the viewer's Saved files (D-07, D-09, D-38). A place change runs under the person's
 * lock and never lands on a place another of their files holds (409 `saved_name_taken`), audited `file.renamed` /
 * `file.moved` (ids only); the same place again changes and records nothing. New content goes through
 * `updateSavedText`. Every change is announced as `saved_file.updated` on the owner's stream.
 */
export async function updateSaved(
  ctx: FilesRouteCtx,
  viewer: SavedViewer,
  id: string,
  input: UpdateSavedFileRequest,
): Promise<SavedFile> {
  if (input.content !== undefined) {
    // The request schema guarantees it; a caller without one must not reach a write.
    if (input.expectedVersion === undefined) throw badRequest("content needs expectedVersion");
    return updateSavedText(ctx, viewer, id, {
      ...input,
      content: input.content,
      expectedVersion: input.expectedVersion,
    });
  }
  return ctx.core.db.withTenant(tenantOf(viewer), async (tx) => {
    await lockSaved(tx, viewer.userId);
    const row = await ownRow(tx, viewer.userId, id);
    const place = placeOf(input.folder ?? row.folder, input.name ?? row.name);
    const change = { renamed: place.name !== row.name, moved: place.folder !== row.folder };
    if (!change.renamed && !change.moved) return toSavedFile(row);
    await assertPlaceFree(tx, viewer.userId, place, row.id);
    const updated = await guardName(() =>
      tx
        .update(savedFiles)
        .set({ folder: place.folder, name: place.name, updatedAt: sql`now()` })
        .where(and(eq(savedFiles.id, row.id), eq(savedFiles.ownerUserId, viewer.userId)))
        .returning(),
    );
    if (!updated) throw fileNotFound();
    await auditPlaceChange(ctx, tx, viewer.userId, row.id, change);
    await announce(ctx, tx, viewer.userId, EventTypes.savedFileUpdated, row.id);
    return toSavedFile(updated);
  });
}

/** Runs a write whose only expected failure is the place index (the backstop of `assertPlaceFree`). */
async function guardName<T>(write: () => Promise<T[]>): Promise<T | undefined> {
  try {
    return (await write())[0];
  } catch (err) {
    // Drizzle's own message would list the parameters (a name): never let it reach a log or an answer.
    if (nameIndexViolation(err)) throw nameTaken();
    throw err;
  }
}

// ---------------------------------------------------------------- Saved text (07.25-26 Task 2; D-09, D-10, D-26, D-27)

/** 413 `text_too_large`: a person's text over `FILE_LIMITS.textEditMaxBytes` UTF-8 bytes (D-09). */
export const textTooLarge = () => new HttpError(413, "text_too_large", FILE_SENTENCES.text_too_large);
const notTextFile = () => badRequest("Only text files can be edited here", "not_text_file");
export const versionConflict = (currentVersion: number) =>
  new HttpError(409, "saved_version_conflict", FILE_SENTENCES.saved_version_conflict, { currentVersion });

/** The UTF-8 bytes of a person's text, at most `FILE_LIMITS.textEditMaxBytes` (413 `text_too_large`). */
export function savedTextBytes(content: string): Buffer {
  if (Buffer.byteLength(content, "utf8") > FILE_LIMITS.textEditMaxBytes) throw textTooLarge();
  return Buffer.from(content, "utf8");
}

/** True when the request body's `content` is over the Saved text limit (the routes' check before the schema). */
export function savedTextTooLarge(body: unknown): boolean {
  const content = (body as { content?: unknown } | null | undefined)?.content;
  return typeof content === "string" && Buffer.byteLength(content, "utf8") > FILE_LIMITS.textEditMaxBytes;
}

/**
 * D-10, D-26 (warn mode): the block findings of the one detector (`detectSensitive`, the function memory's
 * `assertNoSecret` calls). Without the acknowledgement: 422 `secret_detected { findings, acknowledgeable: true }`
 * (kinds, 1-based lines, masked samples, never a value). Returns whether a finding was acknowledged.
 */
export function secretsAcknowledged(content: string, acknowledged: boolean | undefined): boolean {
  const findings = detectSensitive(content).findings.filter((f) => f.severity === "block");
  if (findings.length === 0) return false;
  if (acknowledged !== true) {
    throw new HttpError(422, "secret_detected", FILE_SENTENCES.secret_detected, {
      findings,
      acknowledgeable: true,
    });
  }
  return true;
}

/** 409 when growing one file by `delta` bytes would pass the bytes limit (shrinking is always allowed). */
async function assertGrowth(tx: Tx, userId: string, delta: number, maxBytes: number): Promise<void> {
  if (delta <= 0) return;
  const q = await liveQuota(tx, userId, maxBytes);
  if (q.usedBytes + delta > q.maxBytes) throw fullBytes(q.maxBytes);
}

/**
 * The object key of an edit: the version plus a write id, so two writers racing for the same version never write the
 * same object (the loser removes only its own).
 */
function savedEditKey(organizationId: string, userId: string, savedFileId: string, version: number): string {
  return `${savedKey(organizationId, userId, savedFileId, version)}-${randomUUID()}`;
}

/** A text object, outside any transaction; a store failure is 503 `save_failed` (nothing recorded). */
export async function putText(
  ctx: SavedWriter,
  key: string,
  bytes: Uint8Array,
  contentType: string,
): Promise<void> {
  if (!ctx.storage) throw saveFailed();
  try {
    await ctx.storage.put(key, bytes, contentType);
  } catch (err) {
    ctx.core.log.warn({ err: { name: (err as Error)?.name } }, "saved text write failed");
    throw saveFailed();
  }
}

const sha256Hex = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** The content type a text copy is stored with (advisory only: viewers pick by extension, D-14). */
const textContentType = (contentType: string | null | undefined) =>
  contentType?.startsWith("text/") ? contentType : "text/plain";

/**
 * New text for one of the viewer's Saved text files, only over the version they read (D-09, D-27):
 * (A) under the person's lock: the file is the viewer's (404), a text file before and after (400 `not_text_file`), at
 * `expectedVersion` (else 409 `saved_version_conflict { currentVersion }`), the place free, room for the growth; then
 * the secret warning (422 unless acknowledged); (B) the bytes under a key of their own, outside any transaction; (C)
 * under the same lock, the conditional update `where version = expectedVersion` (a writer that raced past (A) gets the
 * 409 and its object is removed), audited `file.saved { savedFileId, size, version, secretsAcknowledged? }` (plus
 * `file.renamed` / `file.moved` when the place changed too); the previous object becomes an owner-only revision.
 */
async function updateSavedText(
  ctx: FilesRouteCtx,
  viewer: SavedViewer,
  id: string,
  input: UpdateSavedFileRequest & { content: string; expectedVersion: number },
  restoredFrom?: number,
): Promise<SavedFile> {
  const bytes = savedTextBytes(input.content);
  const maxBytes = savedMaxBytes(ctx);
  const tenantCtx = tenantOf(viewer);

  const prep = await ctx.core.db.withTenant(tenantCtx, async (tx) => {
    await lockSaved(tx, viewer.userId);
    const row = await ownRow(tx, viewer.userId, id);
    const place = placeOf(input.folder ?? row.folder, input.name ?? row.name);
    if (!isTextFile(row.name) || !isTextFile(place.name)) throw notTextFile();
    if (row.version !== input.expectedVersion) throw versionConflict(row.version);
    const change = { renamed: place.name !== row.name, moved: place.folder !== row.folder };
    if (change.renamed || change.moved) await assertPlaceFree(tx, viewer.userId, place, row.id);
    await assertGrowth(tx, viewer.userId, bytes.length - row.sizeBytes, maxBytes);
    return { row, place, change };
  });
  const acknowledged = secretsAcknowledged(input.content, input.acknowledgeSecrets);

  const { row, place, change } = prep;
  const changes = await countRevisionChanges(ctx, row, input.content);
  const key = savedEditKey(viewer.organizationId, viewer.userId, row.id, input.expectedVersion + 1);
  await putText(ctx, key, bytes, row.contentType);

  try {
    return await ctx.core.db.withTenant(tenantCtx, async (tx, afterCommit) => {
      await lockSaved(tx, viewer.userId);
      await assertGrowth(tx, viewer.userId, bytes.length - row.sizeBytes, maxBytes);
      if (change.renamed || change.moved) await assertPlaceFree(tx, viewer.userId, place, row.id);
      const updated = await guardName(() =>
        tx
          .update(savedFiles)
          .set({
            folder: place.folder,
            name: place.name,
            objectKey: key,
            sizeBytes: bytes.length,
            sha256: sha256Hex(bytes),
            version: sql`${savedFiles.version} + 1`,
            updatedAt: sql`now()`,
          })
          .where(
            and(
              eq(savedFiles.id, row.id),
              eq(savedFiles.ownerUserId, viewer.userId),
              eq(savedFiles.version, input.expectedVersion),
            ),
          )
          .returning(),
      );
      if (!updated) {
        const [current] = await tx
          .select({ version: savedFiles.version })
          .from(savedFiles)
          .where(and(eq(savedFiles.id, row.id), eq(savedFiles.ownerUserId, viewer.userId)));
        if (!current) throw fileNotFound();
        throw versionConflict(current.version);
      }
      await ctx.core.audit.record(tx, {
        action: "file.saved",
        actorKind: "user",
        actorId: viewer.userId,
        userId: viewer.userId,
        resourceType: "saved_file",
        resourceId: row.id,
        metadata: {
          savedFileId: row.id,
          size: updated.sizeBytes,
          version: updated.version,
          ...(acknowledged ? { secretsAcknowledged: true } : {}),
        },
      });
      await recordSavedVersion(tx, updated, {
        kind: "change",
        before: row,
        blocked: acknowledged,
        restoredFrom,
      });
      await auditPlaceChange(ctx, tx, viewer.userId, row.id, change);
      await announce(ctx, tx, viewer.userId, EventTypes.savedFileUpdated, row.id);
      await keepSavedRevision(tx, row, changes);
      await makeRoomForHistory(tx, ctx, viewer.userId, maxBytes, afterCommit);
      if (restoredFrom !== undefined)
        await ctx.core.audit.record(tx, {
          action: "file.restored",
          actorKind: "user",
          actorId: viewer.userId,
          userId: viewer.userId,
          resourceType: "saved_file",
          resourceId: row.id,
          metadata: { savedFileId: row.id, fromVersion: restoredFrom, version: updated.version },
        });
      return toSavedFile(updated);
    });
  } catch (err) {
    await removeObjects(ctx, [key], row.id);
    throw err;
  }
}

/**
 * Edit a copy (D-09, D-26; UI-SPEC § 11.6): edited text of a chat text attachment the viewer can read becomes a new
 * Saved file (`folder` or the top, `name` as given). 404 `file_not_found` when the attachment is missing or not
 * readable (the same answer, decided first), 400 `not_text_file` for a non-text source or name, 409 `saved_name_taken`
 * or over the cap, 422 for an unacknowledged secret. Audited `file.saved` (with `secretsAcknowledged` when one was
 * acknowledged) and announced `saved_file.created`; the copy is written before the insert and removed if it fails.
 */
export async function createSavedFromText(
  ctx: FilesRouteCtx,
  viewer: SavedViewer,
  input: Exclude<CreateSavedFileRequest, { attachmentId: string }>,
): Promise<SavedFile> {
  const { core } = ctx;
  const bytes = savedTextBytes(input.content);
  const maxBytes = savedMaxBytes(ctx);
  const tenantCtx = tenantOf(viewer);
  const savedFileId = randomUUID();

  // (A) The read decision first (the same 404 for missing and unreadable), then the place and the room, under the lock.
  const { source, place } = await core.db.withTenant(tenantCtx, async (tx) => {
    const row =
      "fromAttachmentId" in input
        ? await readableAttachment(
            tx,
            { conversations: ctx.access, userId: viewer.userId },
            input.fromAttachmentId,
          )
        : null;
    if ("fromAttachmentId" in input && !row) throw fileNotFound();
    const target = placeOf(input.folder ?? "", input.name);
    if ((row && !isTextFile(row.filename)) || !isTextFile(target.name)) throw notTextFile();
    await lockSaved(tx, viewer.userId);
    await assertPlaceFree(tx, viewer.userId, target, savedFileId);
    await assertRoom(tx, viewer.userId, bytes.length, maxBytes);
    return { source: row, place: target };
  });
  const acknowledged = secretsAcknowledged(input.content, input.acknowledgeSecrets);

  const contentType = textContentType(source ? (source.contentType ?? source.declaredType) : "text/plain");
  return writeSavedBytes(ctx, viewer, {
    savedFileId,
    bytes,
    contentType,
    place,
    acknowledged,
    copy: source ? { source, ctx } : undefined,
  });
}

type ExportFence = { exportKey: string; exportIdentity: string; authorize: (tx: Tx) => Promise<void> };

/** Read only under the same owner lock as the actual insert. No other owner's key can be resolved. */
async function repeatedSave(tx: Tx, userId: string, fence: ExportFence) {
  const [row] = await tx
    .select()
    .from(savedFiles)
    .where(and(eq(savedFiles.ownerUserId, userId), eq(savedFiles.exportKey, fence.exportKey)))
    .limit(1);
  if (!row) return null;
  if (row.exportIdentity !== fence.exportIdentity)
    throw new HttpError(409, "export_changed", "This conversation changed. Review it and try again.");
  return toSavedFile(row);
}

/** Internal to the server. The only source authority is Chat's live callback, including on replay. */
export async function createGeneratedSavedFile(
  ctx: SavedWriter,
  viewer: SavedViewer,
  input: GeneratedFileInput,
): Promise<SavedFile> {
  const { contentType, exportKey, exportIdentity } = generatedFile(input);
  const fence = { exportKey, exportIdentity, authorize: input.authorize };
  const place = placeOf("", input.name);
  const bytes = input.bytes;
  const acknowledged = secretsAcknowledged(input.text, input.acknowledgeSecrets);
  const savedFileId = randomUUID();
  const existing = await ctx.core.db.withTenant(tenantOf(viewer), async (tx) => {
    await lockSaved(tx, viewer.userId);
    const file = await repeatedSave(tx, viewer.userId, fence);
    if (file) {
      await fence.authorize(tx);
      return file;
    }
    await assertPlaceFree(tx, viewer.userId, place, savedFileId);
    await assertRoom(tx, viewer.userId, bytes.length, savedMaxBytes(ctx));
    return null;
  });
  if (existing) return existing;
  return writeSavedBytes(ctx, viewer, { savedFileId, bytes, contentType, place, acknowledged, fence });
}

/** Stage under a fresh owner-only object key, then commit the authorized copy, quota, audit and event together. */
async function writeSavedBytes(
  ctx: SavedWriter,
  viewer: SavedViewer,
  {
    savedFileId,
    bytes,
    contentType,
    place,
    acknowledged,
    fence,
    copy,
  }: {
    savedFileId: string;
    bytes: Uint8Array;
    contentType: string;
    place: ReturnType<typeof placeOf>;
    acknowledged: boolean;
    fence?: ExportFence;
    copy?:
      | { source: NonNullable<Awaited<ReturnType<typeof readableAttachment>>>; ctx: FilesRouteCtx }
      | undefined;
  },
): Promise<SavedFile> {
  const { core } = ctx;
  const tenantCtx = tenantOf(viewer);
  const maxBytes = savedMaxBytes(ctx);
  const key = savedKey(viewer.organizationId, viewer.userId, savedFileId, 1);
  await putText(ctx, key, bytes, contentType);
  try {
    const committed = await core.db.withTenant(tenantCtx, async (tx, afterCommit) => {
      await lockSaved(tx, viewer.userId);
      if (fence) {
        await fence.authorize(tx);
        const prior = await repeatedSave(tx, viewer.userId, fence);
        if (prior) return prior;
      }
      if (copy) await recheckAttachment(copy.ctx, tx, viewer.userId, copy.source);
      await assertPlaceFree(tx, viewer.userId, place, savedFileId);
      await assertRoom(tx, viewer.userId, bytes.length, maxBytes);
      await makeRoomForHistory(tx, ctx, viewer.userId, maxBytes, afterCommit, bytes.length);
      const row = await guardName(() =>
        tx
          .insert(savedFiles)
          .values({
            id: savedFileId,
            organizationId: viewer.organizationId,
            ownerUserId: viewer.userId,
            folder: place.folder,
            name: place.name,
            objectKey: key,
            sizeBytes: bytes.length,
            contentType,
            sha256: sha256Hex(bytes),
            version: 1,
            ...(fence ? { exportKey: fence.exportKey, exportIdentity: fence.exportIdentity } : {}),
          })
          .returning(),
      );
      if (!row) throw new Error("saved file insert returned no row");
      await recordSavedVersion(
        tx,
        row,
        fence
          ? { kind: "generated" }
          : copy
            ? { kind: "copy", source: copy.source }
            : { kind: "authored", blocked: acknowledged },
      );
      await core.audit.record(tx, {
        action: "file.saved",
        actorKind: "user",
        actorId: viewer.userId,
        userId: viewer.userId,
        resourceType: "saved_file",
        resourceId: row.id,
        metadata: {
          savedFileId: row.id,
          size: row.sizeBytes,
          version: row.version,
          ...(acknowledged ? { secretsAcknowledged: true } : {}),
        },
      });
      await announce(ctx, tx, viewer.userId, EventTypes.savedFileCreated, row.id);
      return toSavedFile(row);
    });
    // A racing replay may have supplied the committed row under a different key.
    if (committed.id !== savedFileId) await removeObjects(ctx, [key], savedFileId);
    return committed;
  } catch (err) {
    await removeObjects(ctx, [key], savedFileId);
    throw err;
  }
}

/**
 * Delete one of the viewer's Saved files (D-07): the row goes in the transaction (audited `file.deleted { savedFileId,
 * size }`, `saved_file.deleted` on the owner's stream), then its object after commit.
 */
export async function readSavedRevision(
  ctx: FilesRouteCtx,
  viewer: SavedViewer,
  id: string,
  version: number,
) {
  const row = await ctx.core.db.withTenant(tenantOf(viewer), async (tx) => {
    await ownRow(tx, viewer.userId, id);
    return findSavedRevision(tx, viewer.userId, id, version);
  });
  if (!row) throw fileNotFound();
  if (!ctx.storage) throw saveFailed();
  if (row.bytes > FILE_LIMITS.textEditMaxBytes) throw textTooLarge();
  const bytes = await readObject(ctx.storage, row.objectKey, FILE_LIMITS.textEditMaxBytes).catch(() => null);
  if (!bytes || sha256Hex(bytes) !== row.sha256) throw fileNotFound();
  return { version, content: bytes.toString("utf8") };
}

export async function restoreSavedRevision(
  ctx: FilesRouteCtx,
  viewer: SavedViewer,
  id: string,
  input: SavedRestoreRequest,
) {
  const { content } = await readSavedRevision(ctx, viewer, id, input.version);
  return updateSavedText(
    ctx,
    viewer,
    id,
    {
      content,
      expectedVersion: input.ifVersion,
      ...(input.acknowledgeSecrets ? { acknowledgeSecrets: true } : {}),
    },
    input.version,
  );
}

export async function deleteSaved(ctx: FilesRouteCtx, viewer: SavedViewer, id: string): Promise<void> {
  await ctx.core.db.withTenant(tenantOf(viewer), async (tx, afterCommit) => {
    await lockSaved(tx, viewer.userId);
    const historyKeys = await revisionKeys(tx, viewer.userId, id);
    const [gone] = await tx
      .delete(savedFiles)
      .where(and(eq(savedFiles.id, id), eq(savedFiles.ownerUserId, viewer.userId)))
      .returning({ objectKey: savedFiles.objectKey, sizeBytes: savedFiles.sizeBytes });
    if (!gone) throw fileNotFound();
    await ctx.core.audit.record(tx, {
      action: "file.deleted",
      actorKind: "user",
      actorId: viewer.userId,
      userId: viewer.userId,
      resourceType: "saved_file",
      resourceId: id,
      metadata: { savedFileId: id, size: gone.sizeBytes },
    });
    await announce(ctx, tx, viewer.userId, EventTypes.savedFileDeleted, id);
    afterCommit(() => removeObjects(ctx, [gone.objectKey, ...historyKeys], id));
  });
}

// ---------------------------------------------------------------- a departed member (07.25-26 Task 3; D-07, D-38)

/** Objects removed per `storage.remove` call when a member's Saved files go (one failing batch never stops the rest). */
const PURGE_BATCH = 100;

/** What a deactivation removed: counts for the audit, and the objects to remove once the transaction committed. */
export interface SavedPurge {
  count: number;
  bytes: number;
  removeObjects(): Promise<void>;
}

/**
 * The member-deactivation flow's call, in its own transaction once the member is marked deactivated: deletes every
 * Saved row of `targetUserId` in the caller's organization through plan 02's SECURITY DEFINER purge function (the
 * admin deactivating reads none of them; it raises for an active member and deletes nothing), audits the purge with
 * `{ targetUserId, count, bytes }` when there was anything (counts only, never a name), and returns the objects'
 * removal for after the commit (best effort, ids only in the log).
 */
export async function purgeSavedFilesOf(
  tx: Tx,
  ctx: Pick<FilesRouteCtx, "core" | "storage">,
  targetUserId: string,
): Promise<SavedPurge> {
  const history = await tx.execute(
    sql`select object_key,size_bytes from app.purge_saved_file_revisions_of(${targetUserId}::uuid)`,
  );
  const res = await tx.execute(
    sql`select id, object_key, size_bytes from app.purge_saved_files_of(${targetUserId}::uuid)`,
  );
  const rows = res.rows as Array<{ id: string; object_key: string; size_bytes: string | number }>;
  const count = rows.length;
  const bytes = [...rows, ...history.rows].reduce((n, r) => n + Number(r.size_bytes), 0);
  if (count > 0) {
    await ctx.core.audit.record(tx, {
      action: "file.purged",
      resourceType: "user",
      resourceId: targetUserId,
      metadata: { targetUserId, count, bytes },
    });
  }
  const keys = [...rows, ...history.rows].map((r) => String(r.object_key));
  return {
    count,
    bytes,
    async removeObjects() {
      if (!ctx.storage) return;
      for (let i = 0; i < keys.length; i += PURGE_BATCH) {
        await ctx.storage.remove(keys.slice(i, i + PURGE_BATCH)).catch((e: Error) => {
          ctx.core.log.warn(
            { err: { name: e?.name }, targetUserId },
            "could not remove a departed member's saved file objects",
          );
        });
      }
    },
  };
}

// ---------------------------------------------------------------- test-only (07.25-26, UI-SPEC § 11.9)

/** The tiny real object behind a fill row. */
const FILL_BYTES = Buffer.from("ocw test fill\n", "utf8");

/**
 * TEST-ONLY (`POST /test/saved-files/fill`, mounted only on test stacks): one Saved row of the viewer
 * that counts `bytes` against their quota, backed by a tiny real object, named `fill.bin` (or the next free name) at
 * the top, under the person's lock and never refused on the quota, so e2e reaches "Almost full" and the refusal without
 * uploading a gigabyte. Announced like any new Saved file; not audited.
 */
export async function fillSavedForTest(
  ctx: FilesRouteCtx,
  viewer: SavedViewer,
  bytes: number,
): Promise<SavedFile> {
  const savedFileId = randomUUID();
  const key = savedKey(viewer.organizationId, viewer.userId, savedFileId, 1);
  const contentType = "application/octet-stream";
  await putText(ctx, key, FILL_BYTES, contentType);
  try {
    return await ctx.core.db.withTenant(tenantOf(viewer), async (tx, afterCommit) => {
      await lockSaved(tx, viewer.userId);
      await makeRoomForHistory(tx, ctx, viewer.userId, savedMaxBytes(ctx), afterCommit, bytes);
      const name = nextFreeName("fill.bin", await namesIn(tx, viewer.userId, ""));
      const [row] = await tx
        .insert(savedFiles)
        .values({
          id: savedFileId,
          organizationId: viewer.organizationId,
          ownerUserId: viewer.userId,
          folder: "",
          name,
          objectKey: key,
          sizeBytes: bytes,
          contentType,
          sha256: sha256Hex(FILL_BYTES),
          version: 1,
        })
        .returning();
      if (!row) throw new Error("saved file insert returned no row");
      await announce(ctx, tx, viewer.userId, EventTypes.savedFileCreated, row.id);
      return toSavedFile(row);
    });
  } catch (err) {
    await removeObjects(ctx, [key], savedFileId);
    throw err;
  }
}

/** Only this member's selected copies. Omit object keys and names from the candidate set. */
export function selectedSaved(
  tx: Tx,
  userId: string,
  allowed: string[] | null,
  limit: number,
  offset: number,
) {
  return tx
    .select({ id: savedFiles.id, hash: savedFiles.sha256 })
    .from(savedFiles)
    .where(and(eq(savedFiles.ownerUserId, userId), allowed ? inArray(savedFiles.id, allowed) : undefined))
    .orderBy(desc(savedFiles.updatedAt), savedFiles.id)
    .limit(limit)
    .offset(offset);
}
