import { STORE_SKILL_LIMITS } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { sql } from "drizzle-orm";
import type { ObjectStorage } from "../artifact";
import { getSkillObject, SkillStorageUnavailableError } from "./objects";

/**
 * Phase 07.27-06 (D-02, D-17, D-22, D-37): a skill version's files, read in the caller's own transaction through the
 * RLS-guarded `app.skill_files` (raw SQL, no table object): a version of a personal skill the caller may not read lists
 * nothing and reads null. Text lives in the row; a binary's bytes live in object storage under an ids-and-hash key.
 */

/** One file of a version, without its content. */
export interface SkillFileEntry {
  path: string;
  kind: "text" | "binary";
  bytes: number;
  sha256: string;
}

/**
 * One read of a file: a text page (at most `STORE_SKILL_LIMITS.readBytes` UTF-8 bytes, never a split character;
 * `nextOffset` is where the next page starts, absent on the last) or a binary's bytes. `bytes` is the whole file's size.
 */
export type SkillFileRead =
  | { kind: "text"; text: string; bytes: number; nextOffset?: number }
  | { kind: "binary"; data: Uint8Array; bytes: number };

/** One file of a version with its whole content (bundles, exports). */
export interface SkillVersionFile extends SkillFileEntry {
  content: Uint8Array;
}

type FileRow = {
  path: string;
  kind: string;
  text: string | null;
  object_key: string | null;
  bytes: number | string;
  sha256: string;
};

const entryOf = (r: FileRow): SkillFileEntry => ({
  path: r.path,
  kind: r.kind === "binary" ? "binary" : "text",
  bytes: Number(r.bytes),
  sha256: r.sha256,
});

/** The version's files, sorted by path (byte order), as the caller may read them; [] when they may not. */
export async function listSkillVersionFiles(tx: Tx, versionId: string): Promise<SkillFileEntry[]> {
  const res = await tx.execute(sql`
    select path, kind, bytes, sha256 from app.skill_files
     where version_id = ${versionId}::uuid
     order by path collate "C"`);
  return (res.rows as FileRow[]).map(entryOf);
}

/** True when `b` continues a UTF-8 character (10xxxxxx). */
const continuation = (b: number | undefined) => b !== undefined && (b & 0xc0) === 0x80;

/**
 * The text page of `buf` from `offset`: whole characters only, at most `limit` bytes (agents page at `readBytes`, the
 * Files tab at `textBytes`, 07.27-11).
 */
export function textPage(buf: Buffer, offset: number, limit: number): { text: string; nextOffset?: number } {
  let start = Math.min(offset, buf.length);
  // An offset inside a character (only a caller's own arithmetic makes one) starts at the next whole character.
  while (start < buf.length && continuation(buf[start])) start++;
  let end = Math.min(start + limit, buf.length);
  // Back off to the start of the character the limit cut (a UTF-8 character is at most 4 bytes, far below the limit).
  if (end < buf.length) while (end > start && continuation(buf[end])) end--;
  const text = buf.subarray(start, end).toString("utf8");
  return end < buf.length ? { text, nextOffset: end } : { text };
}

/**
 * One file of a version (D-22: `ocw_skill_read { file, offset }`, the Files tab): a text file paged at
 * `STORE_SKILL_LIMITS.readBytes` from the byte `offset` (default 0), or a binary's bytes from object storage. Null when the
 * version holds no such path, the caller may not read it, or a binary's object is missing; a binary with no object
 * storage configured throws `SkillStorageUnavailableError` (the callers answer their closed code).
 */
export async function readSkillVersionFile(
  tx: Tx,
  storage: ObjectStorage | null,
  p: { versionId: string; path: string; offset?: number },
): Promise<SkillFileRead | null> {
  const offset = p.offset ?? 0;
  if (!Number.isSafeInteger(offset) || offset < 0)
    throw new Error("skills: offset must be a non-negative integer");
  const res = await tx.execute(sql`
    select path, kind, text, object_key, bytes, sha256 from app.skill_files
     where version_id = ${p.versionId}::uuid and path = ${p.path}`);
  const row = res.rows[0] as FileRow | undefined;
  if (!row) return null;
  if (row.kind === "binary") {
    if (!row.object_key) return null;
    if (!storage) throw new SkillStorageUnavailableError();
    const data = await getSkillObject(storage, row.object_key);
    return data ? { kind: "binary", data, bytes: data.byteLength } : null;
  }
  const buf = Buffer.from(row.text ?? "", "utf8");
  return { kind: "text", bytes: buf.length, ...textPage(buf, offset, STORE_SKILL_LIMITS.readBytes) };
}

/**
 * Phase 07.27-10 (D-54): a text file's whole text (null when the version holds no such text file or the caller may not
 * read it), for a delivered form that is not the stored row (the bot read's rewritten `SKILL.md`, paged with
 * `skillTextPage`).
 */
export async function readSkillVersionText(
  tx: Tx,
  p: { versionId: string; path: string },
): Promise<string | null> {
  const res = await tx.execute(sql`
    select text from app.skill_files
     where version_id = ${p.versionId}::uuid and path = ${p.path} and kind = 'text'`);
  const row = res.rows[0] as { text: string | null } | undefined;
  return row ? (row.text ?? "") : null;
}

/** One page of a delivered text from the byte `offset`, paged exactly as `readSkillVersionFile` pages a stored one. */
export function skillTextPage(text: string, offset: number): { text: string; nextOffset?: number } {
  if (!Number.isSafeInteger(offset) || offset < 0)
    throw new Error("skills: offset must be a non-negative integer");
  return textPage(Buffer.from(text, "utf8"), offset, STORE_SKILL_LIMITS.readBytes);
}

/**
 * Every file of a version with its whole content, sorted by path (07.27-13 bundles, 07.27-27 exports). [] when the
 * caller may not read the version. A binary needs object storage (`SkillStorageUnavailableError` without it) and its
 * object (a missing one throws: a version is delivered whole or not at all).
 */
export async function loadSkillVersionFiles(
  tx: Tx,
  storage: ObjectStorage | null,
  versionId: string,
): Promise<SkillVersionFile[]> {
  const res = await tx.execute(sql`
    select path, kind, text, object_key, bytes, sha256 from app.skill_files
     where version_id = ${versionId}::uuid
     order by path collate "C"`);
  const out: SkillVersionFile[] = [];
  for (const row of res.rows as FileRow[]) {
    if (row.kind !== "binary") {
      out.push({ ...entryOf(row), content: new Uint8Array(Buffer.from(row.text ?? "", "utf8")) });
      continue;
    }
    if (!storage) throw new SkillStorageUnavailableError();
    const data = row.object_key ? await getSkillObject(storage, row.object_key) : null;
    if (!data) throw new Error("skills: a version's binary object is missing");
    out.push({ ...entryOf(row), content: data });
  }
  return out;
}
