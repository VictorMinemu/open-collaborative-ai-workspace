import type { Buffer } from "node:buffer";

/** Types for the TypeScript callers and tests of the shared ZIP reader (implementation: zip-core.mjs, D-52). */

/** One checked entry of an archive's central directory. */
export interface ZipEntry {
  /** The entry name as stored (UTF-8): relative, `/`-separated, a trailing `/` for a directory entry. */
  name: string;
  /** 0 (stored) or 8 (deflated). */
  method: number;
  /** General-purpose flags (bit 3: sizes after the data; bit 11: UTF-8 name). */
  flags: number;
  crc: number;
  compressedSize: number;
  /** The declared inflated size; inflation never goes past it. */
  size: number;
  /** The file-type bits for an entry made by Unix (0, 0o100000 regular or 0o040000 directory); null otherwise. */
  unixMode: number | null;
  /** Offset of the local header, then of the data and of its end. */
  start: number;
  dataStart: number;
  dataEnd: number;
}

/** The entry-count cap of `readZipEntries`. */
export interface ZipLimits {
  entries: number;
}

/** The declared-size caps of `checkNeededSizes`. */
export interface ZipSizeLimits {
  entryInflated: number;
  totalInflated: number;
  bombRatio: number;
  bombFloorBytes: number;
}

/** A check failed or a limit was breached; `code` is the child's answer, `detail` the cause when one code covers several. */
export class ZipRefused extends Error {
  constructor(code: string, detail?: "overrun" | null);
  readonly code: string;
  /** `"overrun"`: an entry inflated past its declared size. */
  readonly detail: "overrun" | null;
}

/** The file-type bits (`(externalAttrs >>> 16) & 0o170000`) of an entry made by Unix or OS X; null for any other host. */
export function entryUnixMode(madeBy: number, externalAttrs: number): number | null;

/** Whether a raw entry name is relative, `/`-separated, free of control characters and of empty, `.` or `..` segments. */
export function safeName(raw: Buffer, name: string): boolean;

/** Every entry, checked before anything is inflated; throws `ZipRefused` (`unsafe_archive`, `encrypted`, `too_many_entries`). */
export function readZipEntries(data: Buffer, limits: ZipLimits): ZipEntry[];

/** Refuses the entries about to be inflated as a whole by their declared sizes and ratios (`zip_bomb`). */
export function checkNeededSizes(needed: readonly ZipEntry[], limits: ZipSizeLimits): void;

/** One entry's bytes, never past its declared size, crc32 checked (`unsafe_archive`; detail `overrun` past the size). */
export function inflateEntry(data: Buffer, entry: ZipEntry): Buffer;
