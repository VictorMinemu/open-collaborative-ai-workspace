import { Buffer } from "node:buffer";
import { crc32, deflateRawSync } from "node:zlib";

/**
 * Phase 07.27 (SKL-05, SKL-06; D-30, D-51): the one ZIP writer of the API, for the Work Zone skills bundle (plan 13)
 * and the skills export (plan 27). Its output is deterministic: entries sorted by the UTF-8 bytes of their path, a fixed
 * DOS time and date (1980-01-01 00:00), no extra field, no comment, no directory entry (every reader treats folders as
 * implicit). So the same set of versions always gives the same archive bytes, and so the same bundle hash (D-51: plan
 * 13's `skill_bundles` dedupe on it). Every entry is a regular file made by Unix with mode 0644 (`0x0314`,
 * `0o100644 << 16`), the only kind the device's `extractZip` accepts and the shared reader (`zip-core.mjs`) reads back.
 * Paths are checked by the reader's own rules before a byte is written; zip64 is never written (65,535 entries or more,
 * or 4 GiB, is a `RangeError`).
 */

export interface ZipWriteEntry {
  /** Relative, `/`-separated, no empty, `.` or `..` segment, no backslash or control character, ≤ 512 UTF-8 bytes. */
  path: string;
  bytes: Uint8Array;
}

export interface ZipWriteOptions {
  /** Deflate entries that get smaller by it (default true); `false` stores every entry. */
  deflate?: boolean;
}

const LOCAL = 0x04034b50;
const CENTRAL = 0x02014b50;
const END = 0x06054b50;
const LOCAL_SIZE = 30;
const CENTRAL_SIZE = 46;
const END_SIZE = 22;
/** Version needed to extract: 2.0 (deflate). */
const VERSION_NEEDED = 20;
/** Version made by: Unix (high byte 3), spec 2.0. */
const MADE_BY_UNIX = 0x0314;
/** A regular file, rw-r--r--, in the high half of the external attributes. */
const REGULAR_FILE = (0o100644 << 16) >>> 0;
/** General-purpose flag bit 11: the entry name is UTF-8. */
const UTF8_NAME = 0x0800;
/** 1980-01-01 00:00, the earliest DOS date: fixed so the bytes never depend on the clock. */
const DOS_TIME = 0;
const DOS_DATE = (0 << 9) | (1 << 5) | 1;
const MAX_PATH_BYTES = 512;
const MAX_SEGMENT_BYTES = 255;
/** 0xffff in the end record is the zip64 marker the reader refuses, so 65,534 entries at most. */
const MAX_ENTRIES = 0xffff - 1;
/** Sizes and offsets stay below 0xffffffff, the zip64 marker the reader refuses. */
const MAX_OFFSET = 0xffffffff - 1;

/** The UTF-8 bytes of a path the shared reader accepts as a file name; a `TypeError` otherwise. */
export function pathBytes(path: string): Buffer {
  const raw = Buffer.from(path, "utf8");
  const valid =
    raw.length > 0 &&
    raw.length <= MAX_PATH_BYTES &&
    raw.every((byte) => byte >= 0x20 && byte !== 0x7f) &&
    !path.startsWith("/") &&
    !path.includes("\\") &&
    !/^[A-Za-z]:/u.test(path) &&
    path
      .split("/")
      .every((s) => s !== "" && s !== "." && s !== ".." && Buffer.byteLength(s) <= MAX_SEGMENT_BYTES) &&
    // A lone surrogate would not survive the round trip through UTF-8.
    raw.toString("utf8") === path;
  if (!valid) throw new TypeError("writeZip: an entry path is not a safe relative file path");
  return raw;
}

function u16(n: number): Buffer {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(n & 0xffff);
  return b;
}

function u32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n >>> 0);
  return b;
}

// Shared by the byte-identical skills writer and the two-pass personal data writer.
// Both preflight path lengths, entry counts and absolute offsets before emitting.
export function zipHeaders(
  name: Buffer,
  method: 0 | 8,
  crc: number,
  stored: number,
  original: number,
  offset: number,
) {
  const flags = name.some((byte) => byte >= 0x80) ? UTF8_NAME : 0;
  const common = [
    u16(flags),
    u16(method),
    u16(DOS_TIME),
    u16(DOS_DATE),
    u32(crc),
    u32(stored),
    u32(original),
    u16(name.length),
    u16(0),
  ];
  const local = Buffer.concat([u32(LOCAL), u16(VERSION_NEEDED), ...common, name]);
  const directory = Buffer.concat([
    u32(CENTRAL),
    u16(MADE_BY_UNIX),
    u16(VERSION_NEEDED),
    ...common,
    u16(0), // comment length
    u16(0), // disk number
    u16(0), // internal attributes
    u32(REGULAR_FILE),
    u32(offset),
    name,
  ]);
  return { local, directory };
}
export function zipEnd(count: number, length: number, offset: number) {
  return Buffer.concat([u32(END), u16(0), u16(0), u16(count), u16(count), u32(length), u32(offset), u16(0)]);
}

/**
 * A deterministic ZIP archive of `entries` (any order in, sorted out). Throws a `TypeError` for an unsafe or duplicate
 * path and a `RangeError` when the archive would need zip64; both before any entry is read.
 */
export function writeZip(entries: readonly ZipWriteEntry[], opts: ZipWriteOptions = {}): Uint8Array {
  if (entries.length > MAX_ENTRIES) throw new RangeError("writeZip: 65,535 entries or more need zip64");
  const named = entries.map((e) => ({ name: pathBytes(e.path), bytes: e.bytes }));
  named.sort((a, b) => Buffer.compare(a.name, b.name));
  let previous: Buffer | undefined;
  for (const { name } of named) {
    if (previous?.equals(name)) throw new TypeError("writeZip: a path appears twice");
    previous = name;
  }
  // The largest the archive can be (every entry stored): refused before a byte of data is read.
  let worst = END_SIZE;
  for (const e of named) worst += LOCAL_SIZE + CENTRAL_SIZE + 2 * e.name.length + e.bytes.byteLength;
  if (worst > MAX_OFFSET) throw new RangeError("writeZip: an archive over 4 GiB needs zip64");

  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const { name, bytes } of named) {
    const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const crc = crc32(data) >>> 0;
    const deflated = opts.deflate === false || data.length === 0 ? null : deflateRawSync(data);
    const smaller = deflated !== null && deflated.length < data.length;
    const method = smaller ? 8 : 0;
    const body = smaller ? deflated : data;
    const { local, directory } = zipHeaders(name, method, crc, body.length, data.length, offset);
    central.push(directory);
    parts.push(local, body);
    offset += local.length + body.length;
  }
  const directory = Buffer.concat(central);
  const end = zipEnd(named.length, directory.length, offset);
  // A copy of its own (a small Buffer may sit in Node's shared allocation pool).
  return new Uint8Array(Buffer.concat([...parts, directory, end]));
}

import { folderTreeAllowed, FOLDER_LIMITS as limits } from "./folder-policy";
import { checkNeededSizes, inflateEntry, readZipEntries, ZipRefused } from "./folder-zip-core.mjs";

// Folder ZIP is a single wire encoding. File modes are authenticated separately
// in the manifest. The transport contains only regular stored entries (0644).
export function writeFolderZip(entries: readonly ZipWriteEntry[]): Buffer {
  if (!folderTreeAllowed(entries.map((e) => e.path))) throw new ZipRefused("unsafe_archive");
  let bytes = END_SIZE;
  for (const e of entries) {
    bytes += LOCAL_SIZE + CENTRAL_SIZE + 2 * Buffer.byteLength(e.path) + e.bytes.length;
    if (e.bytes.length > limits.file || bytes > limits.archive) throw new ZipRefused("zip_bomb");
  }
  return Buffer.from(writeZip(entries, { deflate: false }));
}

export function readFolderZip(data: Uint8Array): { path: string; bytes: Buffer }[] {
  if (data.byteLength > limits.archive) throw new ZipRefused("zip_bomb");
  const zip = Buffer.from(data);
  const entries = readZipEntries(zip, { entries: limits.nodes });
  if (
    entries.some((e) => e.method !== 0 || e.unixMode !== 0o100000) ||
    !folderTreeAllowed(entries.map((e) => e.name))
  )
    throw new ZipRefused("unsafe_archive");
  checkNeededSizes(entries, {
    entryInflated: limits.file,
    totalInflated: limits.archive,
    bombFloorBytes: 0,
    bombRatio: 1,
  });
  const files = entries.map((e) => ({ path: e.name, bytes: inflateEntry(zip, e) }));
  // Reject all noncanonical local and central metadata, invalid UTF-8,
  // descriptors, gaps, extra fields, comments, flags and hidden prefixes.
  if (!zip.equals(writeFolderZip(files))) throw new ZipRefused("unsafe_archive");
  return files;
}
