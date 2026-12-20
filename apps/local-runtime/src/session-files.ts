// A bot's files in a Work Zone session's tree (07.17.1.1, D-02, D-03, D-04, D-09, PD-09, PD-10).
//
// The only place the absolute form of a moved file's path exists: the server names a repo-relative path, the device
// decides containment against the realpath of the ACTIVE session's cwd (its worktree when isolated) and refuses the
// shared deny list (`@ocw/contracts`) both on the requested path and on the path relative to that real root. Regular
// files only: never a symlink as the final component (`lstat` + `O_NOFOLLOW`), a FIFO, a socket, a device or a folder.
// Bytes only: nothing here decodes, sanitises or executes a file's content (P7). Errors carry a `SessionFileFailure`
// code and at most a number as detail, never a path.

import { createHash } from "node:crypto";
import { type BigIntStats, constants, type Stats } from "node:fs";
import {
  copyFile,
  type FileHandle,
  link,
  lstat,
  mkdir,
  open,
  readlink,
  realpath,
  rename,
  statfs,
  unlink,
} from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import {
  isWindowsReservedName,
  type SessionFileFailure,
  sessionFileAckError,
  WORK_RESULT_DIR,
  WorkSessionFilePath,
  workSessionFilePathRefusal,
} from "@ocw/contracts";

/** A refused or failed file command: its ack is `sessionFileAckError(code, detail)`. */
export class SessionFileError extends Error {
  constructor(
    readonly code: SessionFileFailure,
    readonly detail?: string,
  ) {
    super(sessionFileAckError(code, detail));
    this.name = "SessionFileError";
  }
}

const IS_WINDOWS = process.platform === "win32";

// Absent on Windows (no such flag there); the `lstat` check before `open` still refuses a link.
const O_NOFOLLOW = constants.O_NOFOLLOW ?? 0;
// A FIFO swapped in after the `lstat` must not block the open; no effect on a regular file.
const O_NONBLOCK = constants.O_NONBLOCK ?? 0;

function errno(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | null)?.code;
}

async function lstatOrNull(p: string): Promise<Stats | null> {
  try {
    return await lstat(p);
  } catch (err) {
    if (errno(err) === "ENOENT" || errno(err) === "ENOTDIR") return null;
    throw err;
  }
}

function inside(root: string, p: string): boolean {
  return p === root || p.startsWith(root + sep);
}

function toPosix(rel: string): string {
  return sep === "/" ? rel : rel.split(sep).join("/");
}

export interface ResolvedSessionPath {
  /** The realpath of the session's cwd. */
  root: string;
  /** The realpath of the target's folder, `root` or inside it. */
  parent: string;
  /** `parent` + the requested base name (never resolved through a link). */
  target: string;
  /** `target` relative to `root`, `/`-separated (what the deny list was decided on a second time). */
  relReal: string;
}

/**
 * Resolves `rel` inside the session's tree `root` (PD-10). `invalid_path` for anything `WorkSessionFilePath` refuses;
 * `path_not_allowed` for the deny list (on `rel` and on the real path), a parent that resolves outside the root, or a
 * folder that would have to be created under a link. With `create: true` missing folders are made one segment at a
 * time, each checked with `lstat` (never through a link); without it a missing folder is `not_found`. On Windows
 * (`windows`, default: this platform) a device name (`CON`, `NUL`, `COM1` …) as any segment is `path_not_allowed`.
 */
export async function resolveSessionPath(
  root: string,
  rel: string,
  opts: { create: boolean; windows?: boolean; assertCurrent?: () => Promise<void> },
): Promise<ResolvedSessionPath> {
  const parsed = WorkSessionFilePath.safeParse(rel);
  if (!parsed.success) throw new SessionFileError("invalid_path");
  if (workSessionFilePathRefusal(parsed.data) !== null) throw new SessionFileError("path_not_allowed");
  if ((opts.windows ?? IS_WINDOWS) && parsed.data.split("/").some(isWindowsReservedName)) {
    throw new SessionFileError("path_not_allowed");
  }
  let realRoot: string;
  try {
    realRoot = await realpath(root);
  } catch {
    throw new SessionFileError("not_found");
  }
  const segments = parsed.data.split("/");
  const name = segments.pop() as string;
  let cur = realRoot;
  let throughLink = false;
  for (const seg of segments) {
    const next = join(cur, seg);
    const st = await lstatOrNull(next);
    if (st === null) {
      if (!opts.create) throw new SessionFileError("not_found");
      // Never create a folder below a link: its real place was not decided segment by segment.
      if (throughLink) throw new SessionFileError("path_not_allowed");
      await opts.assertCurrent?.();
      try {
        await mkdir(next);
      } catch (err) {
        if (errno(err) !== "EEXIST") throw new SessionFileError("transfer_failed");
      }
      const made = await lstat(next);
      if (made.isSymbolicLink() || !made.isDirectory()) throw new SessionFileError("path_not_allowed");
      cur = next;
      continue;
    }
    if (st.isSymbolicLink()) {
      // A result directory cannot redirect delivery to a different project folder.
      if (segments[0] === WORK_RESULT_DIR) throw new SessionFileError("path_not_allowed");
      let real: string;
      try {
        real = await realpath(next);
      } catch {
        throw new SessionFileError("path_not_allowed");
      }
      if (!inside(realRoot, real)) throw new SessionFileError("path_not_allowed");
      const target = await lstat(real);
      if (!target.isDirectory()) throw new SessionFileError(opts.create ? "not_a_file" : "not_found");
      throughLink = true;
      cur = real;
      continue;
    }
    if (!st.isDirectory()) throw new SessionFileError(opts.create ? "not_a_file" : "not_found");
    cur = next;
  }
  let parent: string;
  try {
    parent = await realpath(cur);
  } catch {
    throw new SessionFileError("not_found");
  }
  if (!inside(realRoot, parent)) throw new SessionFileError("path_not_allowed");
  let target = join(parent, name);
  const existing = await lstatOrNull(target);
  if (existing && !existing.isSymbolicLink()) {
    // Review CR-01: a case-insensitive volume opens a file under other spellings of its name, and `join` keeps the
    // requested one. The native realpath names the file as stored, so the second check decides on the real name.
    let stored: string;
    try {
      stored = await realpath(target);
    } catch {
      throw new SessionFileError("not_found");
    }
    if (!inside(parent, stored) || stored === parent) throw new SessionFileError("path_not_allowed");
    target = stored;
  }
  const relReal = toPosix(relative(realRoot, target));
  // Review IN-05: only `..` itself or a `../` prefix leaves the root; `..notes.md` is an ordinary name.
  if (relReal === ".." || relReal.startsWith("../") || workSessionFilePathRefusal(relReal) !== null) {
    throw new SessionFileError("path_not_allowed");
  }
  return { root: realRoot, parent, target, relReal };
}

/**
 * Review CR-02: the file at `target`, named as the volume stores it (the native realpath; on Windows the long name
 * `GetFinalPathNameByHandle` reports, never an 8.3 alias), must still be inside `root` and off the deny list.
 */
async function recheckStoredName(root: string, target: string): Promise<void> {
  let stored: string;
  try {
    stored = await realpath(target);
  } catch {
    throw new SessionFileError("not_found");
  }
  if (!inside(root, stored) || stored === root) throw new SessionFileError("path_not_allowed");
  if (workSessionFilePathRefusal(toPosix(relative(root, stored))) !== null) {
    throw new SessionFileError("path_not_allowed");
  }
}

/**
 * Opens one regular file of the tree for reading (D-03, PD-10): `not_found`, `not_a_file` (a folder, a link as the
 * final component, a FIFO, a socket or a device), or `too_large` with the size as detail when it is over `maxBytes`,
 * before any byte moves. The caller closes the handle.
 *
 * Review WR-03: downloads run while the session's runtime may write the tree, so the opened file is decided on its
 * handle: a file with a second hard link is `path_not_allowed` (`ln ~/.aws/config notes.txt` would pass every name
 * check), the folder must still resolve to the real folder decided before the open (no swap for a link), the name
 * must still name the very file opened (same `dev`/`ino`), and on Linux the descriptor's own path must be inside the
 * root (`/proc/self/fd`).
 */
export async function openSessionFileForRead(
  root: string,
  rel: string,
  maxBytes: number,
  /** Tests only: runs between the path checks and the open (to swap a folder in that window). */
  hooks: { afterResolve?: () => void | Promise<void> } = {},
): Promise<{ handle: FileHandle; size: number }> {
  const { root: realRoot, parent, target } = await resolveSessionPath(root, rel, { create: false });
  await hooks.afterResolve?.();
  const st = await lstatOrNull(target);
  if (st === null) throw new SessionFileError("not_found");
  if (st.isSymbolicLink() || !st.isFile()) throw new SessionFileError("not_a_file");
  let handle: FileHandle;
  try {
    handle = await open(target, constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch (err) {
    if (errno(err) === "ENOENT") throw new SessionFileError("not_found");
    if (errno(err) === "ELOOP") throw new SessionFileError("not_a_file");
    throw new SessionFileError("transfer_failed");
  }
  try {
    const opened = await handle.stat();
    if (!opened.isFile()) throw new SessionFileError("not_a_file");
    // Review WR-03: a second name may live outside the tree (or be a secret's), and nothing tells which.
    if (opened.nlink > 1) throw new SessionFileError("path_not_allowed");
    // Review CR-02: the opened file, named as stored (Windows: its long name), is decided once more.
    await recheckStoredName(realRoot, target);
    // Review WR-03: the folder was not swapped since it was decided, and the name still names the opened file.
    const parentNow = await realpath(dirname(target)).catch(() => null);
    if (parentNow !== parent) throw new SessionFileError("path_not_allowed");
    const named = await lstatOrNull(target);
    if (!named || named.dev !== opened.dev || named.ino !== opened.ino) {
      throw new SessionFileError("path_not_allowed");
    }
    if (process.platform === "linux") {
      const fdPath = await readlink(`/proc/self/fd/${handle.fd}`).catch(() => null);
      if (fdPath === null || !inside(realRoot, fdPath)) throw new SessionFileError("path_not_allowed");
    }
    if (opened.size > maxBytes) throw new SessionFileError("too_large", String(opened.size));
    return { handle, size: opened.size };
  } catch (err) {
    await handle.close().catch(() => undefined);
    throw err instanceof SessionFileError ? err : new SessionFileError("transfer_failed");
  }
}

/** Recheck the named file and the held descriptor against one pre-existing selection.
 * The caller's proof includes nanosecond timestamps, device, inode and size. */
export async function assertOpenSessionFile(
  root: string,
  rel: string,
  handle: FileHandle,
  matches: (info: BigIntStats) => boolean,
): Promise<void> {
  const resolved = await resolveSessionPath(root, rel, { create: false, windows: true });
  if (
    resolved.root !== root ||
    resolved.relReal !== rel ||
    !matches(await lstat(resolved.target, { bigint: true })) ||
    !matches(await handle.stat({ bigint: true }))
  )
    throw new SessionFileError("mismatch");
}

/**
 * ADR-0045: removes a file this daemon just landed for a prompt whose next file failed, so a retry does not leave a
 * `spec-1.pdf` beside the first copy. Contained like every other move (`resolveSessionPath`, no folder created); only
 * a regular file is removed, never a link or a folder.
 */
export async function removeLandedSessionFile(
  root: string,
  rel: string,
  assertCurrent?: () => Promise<void>,
): Promise<void> {
  const { target } = await resolveSessionPath(root, rel, { create: false });
  const st = await lstatOrNull(target);
  if (st?.isFile()) {
    await assertCurrent?.();
    await unlink(target);
  }
}

/** The command id as it appears in the temp file's name; anything else is never written. */
const TRANSFER_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** Hard links are not on every file system (exFAT, some network shares): an exclusive copy then. */
const NO_HARD_LINK = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EXDEV"]);

export interface WriteSessionFileParams {
  /** Device-only authority, checked again after asynchronous preparation and before publication. */
  assertCurrent?: () => Promise<void>;
  /** The command id (= the transfer id); names the temp file `.ocw-upload-<id>.part`. */
  transferId: string;
  sizeBytes: number;
  /** When set, the bytes' sha256 must equal it. */
  sha256: string | null;
  overwrite: boolean;
  /** The bytes, read only after every check passed (the daemon's GET starts on the first read). */
  body: AsyncIterable<Uint8Array>;
  /**
   * Review WR-01: the moment (epoch ms) after which the file must not land, known once the body started (the server
   * names it on the GET). Null or absent: no bound (an older server). Past it, nothing lands and the write is `expired`.
   */
  landBy?: () => number | null;
  /** Tests only: the free-space probe (default `fs.promises.statfs`). */
  statfs?: (path: string) => Promise<{ bavail: number | bigint; bsize: number | bigint }>;
}

async function writeAll(
  handle: FileHandle,
  chunk: Uint8Array,
  assertPart: () => Promise<void>,
): Promise<void> {
  let off = 0;
  while (off < chunk.byteLength) {
    await assertPart();
    const { bytesWritten } = await handle.write(chunk, off, chunk.byteLength - off);
    if (!bytesWritten) throw new SessionFileError("transfer_failed");
    off += bytesWritten;
  }
}

/**
 * Writes one file into the session's tree (D-02, D-13, PD-10). Checks, in order and before any byte is read: the path
 * (`resolveSessionPath` with `create: true`), the target (`not_a_file` for a folder, a link or anything but a regular
 * file; `exists` without `overwrite`) and the free space (`no_space`). Then the bytes go to a temp file in the
 * target's folder (`wx`, 0o644), counted and hashed (`mismatch` past or short of `sizeBytes`, or another sha256), and
 * land with `link` (no overwrite: an existing file is `exists`, atomically) or `rename` (overwrite). The temp file is
 * gone after every outcome. A body failure is `transfer_failed`, or the `SessionFileError` it threw.
 */
export async function writeSessionFile(root: string, rel: string, p: WriteSessionFileParams): Promise<void> {
  if (!TRANSFER_ID.test(p.transferId)) throw new SessionFileError("transfer_failed");
  const {
    root: realRoot,
    parent,
    target,
  } = await resolveSessionPath(root, rel, {
    create: true,
    ...(p.assertCurrent ? { assertCurrent: p.assertCurrent } : {}),
  });
  const existing = await lstatOrNull(target);
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isFile()) throw new SessionFileError("not_a_file");
    if (!p.overwrite) throw new SessionFileError("exists");
  }
  const free = await (p.statfs ?? statfs)(parent).catch(() => null);
  if (free && Number(free.bavail) * Number(free.bsize) < p.sizeBytes) throw new SessionFileError("no_space");

  const tmp = join(parent, `.ocw-upload-${p.transferId}.part`);
  const current = async () => {
    if ((await realpath(parent)) !== parent) throw new SessionFileError("path_not_allowed");
    await p.assertCurrent?.();
  };
  await current();
  let handle: FileHandle;
  try {
    handle = await open(tmp, "wx", 0o644);
  } catch {
    throw new SessionFileError("transfer_failed");
  }
  let handleOpen = true;
  let tmpLeft = true;
  let original: { dev: bigint; ino: bigint } | undefined;
  try {
    const part = await handle.stat({ bigint: true });
    original = part;
    const assertPart = async () => {
      await current();
      const named = await lstat(tmp, { bigint: true });
      if (named.dev !== part.dev || named.ino !== part.ino || named.nlink !== 1n || !named.isFile())
        throw new SessionFileError("path_not_allowed");
    };
    const publish = async () => {
      await assertPart();
      const landBy = p.landBy?.() ?? null;
      if (landBy !== null && Date.now() >= landBy) throw new SessionFileError("expired");
    };
    const hash = createHash("sha256");
    let n = 0;
    try {
      for await (const chunk of p.body) {
        n += chunk.byteLength;
        if (n > p.sizeBytes) throw new SessionFileError("mismatch");
        hash.update(chunk);
        await writeAll(handle, chunk, assertPart);
      }
    } catch (err) {
      if (err instanceof SessionFileError) throw err;
      if (errno(err) === "ENOSPC") throw new SessionFileError("no_space");
      throw new SessionFileError("transfer_failed");
    }
    if (n !== p.sizeBytes) throw new SessionFileError("mismatch");
    if (p.sha256 !== null && hash.digest("hex") !== p.sha256) throw new SessionFileError("mismatch");
    await assertPart();
    await handle.chmod(0o644);
    await handle.close();
    handleOpen = false;
    // Review WR-01: the server has given up (or is about to): the bot was told the move timed out, so nothing lands.
    if (!p.overwrite) {
      await publish();
      try {
        await link(tmp, target);
      } catch (err) {
        if (errno(err) === "EEXIST") throw new SessionFileError("exists");
        if (!NO_HARD_LINK.has(errno(err) ?? "")) throw err;
        await publish();
        try {
          await copyFile(tmp, target, constants.COPYFILE_EXCL);
        } catch (copyErr) {
          if (errno(copyErr) === "EEXIST") throw new SessionFileError("exists");
          throw copyErr;
        }
      }
    } else {
      const now = await lstatOrNull(target);
      if (now && (now.isSymbolicLink() || !now.isFile())) throw new SessionFileError("not_a_file");
      // Review CR-02: the file being replaced, named as stored, is decided once more.
      if (now) await recheckStoredName(realRoot, target);
      await publish();
      await rename(tmp, target);
      tmpLeft = false;
    }
  } catch (err) {
    if (err instanceof SessionFileError) throw err;
    throw new SessionFileError(errno(err) === "ENOSPC" ? "no_space" : "transfer_failed");
  } finally {
    if (handleOpen) await handle.close().catch(() => undefined);
    if (tmpLeft && original) {
      // Remove only the part we opened. A new occupant of the same pathname
      // belongs to neither this transfer nor this lease.
      const named = await lstat(tmp, { bigint: true }).catch(() => null);
      if (named?.isFile() && named.dev === original.dev && named.ino === original.ino)
        await unlink(tmp).catch(() => undefined);
    }
  }
}
