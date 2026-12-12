// 07.27 (D-52): the one ZIP reader of the API's bounded children. Factored unchanged out of the 07.26 assistant import
// reader (`import-worker.mjs`, D-15) and loaded by two children: that reader and the skills import reader
// (`../skills/import/skills-worker.mjs`, D-29). Each child runs under the permission model with one
// `--allow-fs-read` per file it loads (its own script and this file), so this module must stay dependency-free:
// no import but the buffer and zlib built-ins, no file or network access, no dynamic code, no console output.
//
// The central directory and every local header are checked by hand before anything is inflated: no zip64, one disk,
// the directory right before the end record, a bounded entry count, no encrypted entry, stored or deflated only, safe
// and unique names, local headers agreeing with their central records, data ranges inside the archive that never
// overlap, and (new in 07.27) no entry made by Unix whose mode is anything but a regular file or a directory, so a
// symlink, a FIFO, a socket or a device is refused (`unsafe_archive`) the way the device's `extractZip` refuses it.
// Entries are inflated one at a time, never past their declared size, and checked against their crc32.
// Entry names are only compared, never joined into a path; no message carries a name or any archive content.
import { Buffer } from "node:buffer";
import { crc32, inflateRawSync } from "node:zlib";

const LOCAL = 0x04034b50;
const CENTRAL = 0x02014b50;
const END = 0x06054b50;
const ZIP64_LOCATOR = 0x07064b50;
const ZIP64_COUNT = 0xffff;
const ZIP64_SIZE = 0xffffffff;
const END_SIZE = 22;

/** "Version made by" hosts whose external attributes carry a Unix mode: 3 (Unix) and 19 (OS X). */
const UNIX_HOSTS = new Set([3, 19]);
const TYPE_BITS = 0o170000;
const REGULAR = 0o100000;
const DIRECTORY = 0o040000;

/**
 * A check failed or a limit was breached: reading stops and the child answers `code`. `detail` tells a child the
 * cause when one code covers several (`"overrun"`: an entry inflated past its declared size); null otherwise.
 */
export class ZipRefused extends Error {
  constructor(code, detail = null) {
    super(code);
    this.code = code;
    this.detail = detail;
  }
}

/** The file-type bits of an entry made by Unix (`(externalAttrs >>> 16) & 0o170000`); null for any other host. */
export function entryUnixMode(madeBy, externalAttrs) {
  if (!UNIX_HOSTS.has((madeBy >>> 8) & 0xff)) return null;
  return (externalAttrs >>> 16) & TYPE_BITS;
}

/** The end record: the last signature whose comment length ends the file exactly; none is `unsafe_archive`. */
function endRecord(data) {
  for (let i = data.length - END_SIZE; i >= Math.max(0, data.length - END_SIZE - 0xffff); i--) {
    if (data.readUInt32LE(i) === END && i + END_SIZE + data.readUInt16LE(i + 20) === data.length) return i;
  }
  throw new ZipRefused("unsafe_archive");
}

/** Whether a name is one we can compare safely: relative, `/`-separated, no empty, `.` or `..` segment. */
export function safeName(raw, name) {
  if (raw.length === 0) return false;
  for (const byte of raw) if (byte < 0x20 || byte === 0x7f) return false;
  if (name.startsWith("/") || name.includes("\\") || /^[A-Za-z]:/u.test(name)) return false;
  // A directory entry ends with one slash; every segment before it must be a real name.
  const path = name.endsWith("/") ? name.slice(0, -1) : name;
  for (const segment of path.split("/")) {
    if (segment === "" || segment === "." || segment === "..") return false;
    if (Buffer.byteLength(segment) > 255) return false;
  }
  return true;
}

/**
 * Every entry of the archive, checked: no zip64, one disk, the directory right before the end record, at most
 * `limits.entries` entries, no encrypted entry, stored or deflated only, safe and unique names, no Unix mode but a
 * regular file or a directory, each local header agreeing with its central record, and data ranges inside the archive
 * that never overlap.
 */
export function readZipEntries(data, limits) {
  const end = endRecord(data);
  if (end >= 20 && data.readUInt32LE(end - 20) === ZIP64_LOCATOR) throw new ZipRefused("unsafe_archive");
  const disk = data.readUInt16LE(end + 4);
  const directoryDisk = data.readUInt16LE(end + 6);
  const onDisk = data.readUInt16LE(end + 8);
  const count = data.readUInt16LE(end + 10);
  const directorySize = data.readUInt32LE(end + 12);
  const directoryOffset = data.readUInt32LE(end + 16);
  if (count === ZIP64_COUNT || directorySize === ZIP64_SIZE || directoryOffset === ZIP64_SIZE) {
    throw new ZipRefused("unsafe_archive");
  }
  if (disk !== 0 || directoryDisk !== 0 || onDisk !== count) throw new ZipRefused("unsafe_archive");
  if (directoryOffset + directorySize !== end) throw new ZipRefused("unsafe_archive");
  if (count > limits.entries) throw new ZipRefused("too_many_entries");

  const entries = [];
  const names = new Set();
  let at = directoryOffset;
  for (let n = 0; n < count; n++) {
    if (at + 46 > end || data.readUInt32LE(at) !== CENTRAL) throw new ZipRefused("unsafe_archive");
    const madeBy = data.readUInt16LE(at + 4);
    const flags = data.readUInt16LE(at + 8);
    const method = data.readUInt16LE(at + 10);
    const crc = data.readUInt32LE(at + 16);
    const compressedSize = data.readUInt32LE(at + 20);
    const size = data.readUInt32LE(at + 24);
    const nameLength = data.readUInt16LE(at + 28);
    const next = at + 46 + nameLength + data.readUInt16LE(at + 30) + data.readUInt16LE(at + 32);
    const startDisk = data.readUInt16LE(at + 34);
    const externalAttrs = data.readUInt32LE(at + 38);
    const localOffset = data.readUInt32LE(at + 42);
    if (next > end) throw new ZipRefused("unsafe_archive");
    // Bit 0: traditional encryption; bit 6: strong encryption.
    if (flags & 0x41) throw new ZipRefused("encrypted");
    if (method !== 0 && method !== 8) throw new ZipRefused("unsafe_archive");
    if (compressedSize === ZIP64_SIZE || size === ZIP64_SIZE || localOffset === ZIP64_SIZE) {
      throw new ZipRefused("unsafe_archive");
    }
    if (startDisk !== 0 || (method === 0 && compressedSize !== size)) throw new ZipRefused("unsafe_archive");
    // D-52: a symlink (0o120000), FIFO, socket or device made by Unix is refused (0: no type recorded, as some
    // tools write).
    const unixMode = entryUnixMode(madeBy, externalAttrs);
    if (unixMode !== null && unixMode !== 0 && unixMode !== REGULAR && unixMode !== DIRECTORY) {
      throw new ZipRefused("unsafe_archive");
    }
    const raw = data.subarray(at + 46, at + 46 + nameLength);
    const name = raw.toString("utf8");
    if (!safeName(raw, name) || names.has(name)) throw new ZipRefused("unsafe_archive");
    names.add(name);

    // The local header must say the same thing (with bit 3, its crc and sizes are zero or the same).
    if (localOffset + 30 > directoryOffset || data.readUInt32LE(localOffset) !== LOCAL) {
      throw new ZipRefused("unsafe_archive");
    }
    const localFlags = data.readUInt16LE(localOffset + 6);
    const localNameLength = data.readUInt16LE(localOffset + 26);
    const dataStart = localOffset + 30 + localNameLength + data.readUInt16LE(localOffset + 28);
    const dataEnd = dataStart + compressedSize;
    if (
      (localFlags & 0x49) !== (flags & 0x49) ||
      data.readUInt16LE(localOffset + 8) !== method ||
      localNameLength !== nameLength ||
      dataStart > directoryOffset ||
      !data.subarray(localOffset + 30, localOffset + 30 + nameLength).equals(raw)
    ) {
      throw new ZipRefused("unsafe_archive");
    }
    const described = [crc, compressedSize, size];
    const local = [
      data.readUInt32LE(localOffset + 14),
      data.readUInt32LE(localOffset + 18),
      data.readUInt32LE(localOffset + 22),
    ];
    for (let k = 0; k < 3; k++) {
      const agrees = local[k] === described[k] || (flags & 0x08 && local[k] === 0);
      if (!agrees) throw new ZipRefused("unsafe_archive");
    }
    if (dataEnd > directoryOffset) throw new ZipRefused("unsafe_archive");
    entries.push({
      name,
      method,
      flags,
      crc,
      compressedSize,
      size,
      unixMode,
      start: localOffset,
      dataStart,
      dataEnd,
    });
    at = next;
  }
  if (at !== end) throw new ZipRefused("unsafe_archive");
  const ranges = [...entries].sort((a, b) => a.start - b.start);
  for (let k = 1; k < ranges.length; k++) {
    if (ranges[k].start < ranges[k - 1].dataEnd) throw new ZipRefused("unsafe_archive");
  }
  return entries;
}

/**
 * Refuses the needed entries as a whole before any is inflated (`zip_bomb`): each declared size within
 * `limits.entryInflated`, their sum within `limits.totalInflated`, and no deflated entry declaring at least
 * `limits.bombFloorBytes` at more than `limits.bombRatio` × its compressed size.
 */
export function checkNeededSizes(needed, limits) {
  let total = 0;
  for (const e of needed) {
    if (e.size > limits.entryInflated) throw new ZipRefused("zip_bomb");
    total += e.size;
    if (total > limits.totalInflated) throw new ZipRefused("zip_bomb");
    if (e.method === 8 && e.size >= limits.bombFloorBytes && e.size > limits.bombRatio * e.compressedSize) {
      throw new ZipRefused("zip_bomb");
    }
  }
}

/** One entry's bytes: a stored slice or a raw inflate that may not pass the declared size; crc32 checked. */
export function inflateEntry(data, e) {
  const slice = data.subarray(e.dataStart, e.dataEnd);
  let out;
  if (e.method === 0) out = slice;
  else {
    try {
      out = inflateRawSync(slice, { maxOutputLength: Math.max(1, e.size) });
    } catch (err) {
      // More than declared (the header lied: an overrun) or any zlib error (a broken stream).
      throw new ZipRefused("unsafe_archive", err?.code === "ERR_BUFFER_TOO_LARGE" ? "overrun" : null);
    }
  }
  if (out.length !== e.size || crc32(out) >>> 0 !== e.crc) throw new ZipRefused("unsafe_archive");
  return out;
}
