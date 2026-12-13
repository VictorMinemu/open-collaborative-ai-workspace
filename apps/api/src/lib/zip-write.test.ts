import { Buffer } from "node:buffer";
import { describe, expect, it } from "vitest";
import { inflateEntry, readZipEntries } from "../modules/assistant-import/zip-core.mjs";
import { writeZip, type ZipWriteEntry } from "./zip-write";

/**
 * 07.27 (D-30, D-51): the deterministic ZIP writer of the Work Zone skills bundle and the skills export. Its archives
 * are read back by the shared reader (the same checks a hostile archive meets) and are byte-identical for the same
 * entries, whatever their order.
 */

const enc = (s: string) => new TextEncoder().encode(s);
const buf = (bytes: Uint8Array): Buffer => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
const LIMITS = { entries: 70_000 };

/** The fixed DOS date of every header: 1980-01-01 (time 00:00). */
const DOS_DATE = (0 << 9) | (1 << 5) | 1;

interface Header {
  kind: "local" | "central";
  madeBy?: number;
  flags: number;
  method: number;
  time: number;
  date: number;
  extra: number;
  attributes?: number;
  name: string;
}

/** Every local and central header of an archive written by `writeZip` (no comment, no extra field). */
function headersOf(archive: Uint8Array): Header[] {
  const data = buf(archive);
  const headers: Header[] = [];
  let at = 0;
  while (at + 4 <= data.length) {
    const signature = data.readUInt32LE(at);
    if (signature === 0x04034b50) {
      const nameLength = data.readUInt16LE(at + 26);
      const extra = data.readUInt16LE(at + 28);
      headers.push({
        kind: "local",
        flags: data.readUInt16LE(at + 6),
        method: data.readUInt16LE(at + 8),
        time: data.readUInt16LE(at + 10),
        date: data.readUInt16LE(at + 12),
        extra,
        name: data.toString("utf8", at + 30, at + 30 + nameLength),
      });
      at += 30 + nameLength + extra + data.readUInt32LE(at + 18);
    } else if (signature === 0x02014b50) {
      const nameLength = data.readUInt16LE(at + 28);
      const extra = data.readUInt16LE(at + 30);
      headers.push({
        kind: "central",
        madeBy: data.readUInt16LE(at + 4),
        flags: data.readUInt16LE(at + 8),
        method: data.readUInt16LE(at + 10),
        time: data.readUInt16LE(at + 12),
        date: data.readUInt16LE(at + 14),
        extra,
        attributes: data.readUInt32LE(at + 38),
        name: data.toString("utf8", at + 46, at + 46 + nameLength),
      });
      at += 46 + nameLength + extra + data.readUInt16LE(at + 32);
    } else {
      break;
    }
  }
  return headers;
}

const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0xff, 0x00]);
const sample = (): ZipWriteEntry[] => [
  { path: "skills/a/SKILL.md", bytes: enc("---\nname: a\ndescription: A.\n---\n\n# A\n".repeat(20)) },
  { path: "skills/a/img.png", bytes: png },
  { path: "skills/b/SKILL.md", bytes: enc("---\nname: b\ndescription: B.\n---\n") },
];

describe("writeZip (D-30, D-51)", () => {
  it("writeZip output is read back by readZipEntries with identical bytes", () => {
    const entries = sample();
    const archive = buf(writeZip(entries));
    const read = readZipEntries(archive, LIMITS);
    expect(read.map((e) => e.name)).toEqual(["skills/a/SKILL.md", "skills/a/img.png", "skills/b/SKILL.md"]);
    for (const e of read) {
      const source = entries.find((s) => s.path === e.name);
      if (!source) throw new Error("unexpected entry");
      expect(Buffer.compare(inflateEntry(archive, e), Buffer.from(source.bytes))).toBe(0);
      expect(e.unixMode).toBe(0o100000);
    }
    const central = headersOf(archive).filter((h) => h.kind === "central");
    expect(central.map((h) => [h.madeBy, h.attributes])).toEqual(
      central.map(() => [0x0314, (0o100644 << 16) >>> 0]),
    );
  });

  it("the same entries give byte-identical archives (fixed mtime, sorted order)", () => {
    const entries: ZipWriteEntry[] = [
      ...sample(),
      { path: "skills/c/\u{1F600}.md", bytes: enc("emoji") },
      { path: "skills/c/｡.md", bytes: enc("halfwidth") },
    ];
    const forward = writeZip(entries);
    const backward = writeZip([...entries].reverse());
    expect(Buffer.compare(Buffer.from(forward), Buffer.from(backward))).toBe(0);
    const headers = headersOf(forward);
    // UTF-8 byte order: U+FF61 (EF BD A1) before U+1F600 (F0 9F 98 80), although UTF-16 order says the reverse.
    const names = [
      "skills/a/SKILL.md",
      "skills/a/img.png",
      "skills/b/SKILL.md",
      "skills/c/｡.md",
      "skills/c/\u{1F600}.md",
    ];
    expect(headers.filter((h) => h.kind === "local").map((h) => h.name)).toEqual(names);
    expect(headers.filter((h) => h.kind === "central").map((h) => h.name)).toEqual(names);
    expect(headers).toHaveLength(10);
    for (const h of headers) {
      expect([h.time, h.date, h.extra]).toEqual([0, DOS_DATE, 0]);
    }
  });

  it.each([
    ["a .. segment", "../x"],
    ["an absolute path", "/abs"],
    ["an empty segment", "a//b"],
    ["a backslash", "a\\b"],
    ["a . segment", "./a"],
    ["an empty path", ""],
    ["a trailing slash", "a/"],
    ["a NUL byte", "a\u0000b"],
    ["a control character", "a\u0007b"],
    ["a drive letter", "C:x"],
    ["a segment over 255 bytes", `a/${"x".repeat(256)}`],
    ["a path over 512 bytes", `${"a/".repeat(200)}${"x".repeat(113)}`],
  ])("%s is refused with a TypeError", (_label, path) => {
    expect(() => writeZip([{ path, bytes: enc("x") }])).toThrow(TypeError);
  });

  it("a duplicate path is refused with a TypeError", () => {
    expect(() =>
      writeZip([
        { path: "skills/a/SKILL.md", bytes: enc("x") },
        { path: "skills/a/SKILL.md", bytes: enc("y") },
      ]),
    ).toThrow(TypeError);
  });

  it("a path with non-ASCII characters sets the UTF-8 flag; an ASCII one does not", () => {
    const headers = headersOf(
      writeZip([
        { path: "skills/ä/SKILL.md", bytes: enc("x") },
        { path: "skills/a/SKILL.md", bytes: enc("x") },
      ]),
    );
    expect(headers.map((h) => [h.name, h.flags & 0x0800])).toEqual([
      ["skills/a/SKILL.md", 0],
      ["skills/ä/SKILL.md", 0x0800],
      ["skills/a/SKILL.md", 0],
      ["skills/ä/SKILL.md", 0x0800],
    ]);
  });

  it("store when deflate does not help", () => {
    const text = enc("the same line again\n".repeat((64 * 1024) / 20));
    const methods = (opts?: { deflate?: boolean }) =>
      headersOf(
        writeZip(
          [
            { path: "one", bytes: enc("x") },
            { path: "text.md", bytes: text },
          ],
          opts,
        ),
      )
        .filter((h) => h.kind === "central")
        .map((h) => [h.name, h.method]);
    expect(methods()).toEqual([
      ["one", 0],
      ["text.md", 8],
    ]);
    expect(methods({ deflate: false })).toEqual([
      ["one", 0],
      ["text.md", 0],
    ]);
    const archive = buf(writeZip([{ path: "text.md", bytes: text }]));
    const [entry] = readZipEntries(archive, LIMITS);
    if (!entry) throw new Error("expected an entry");
    expect(Buffer.compare(inflateEntry(archive, entry), Buffer.from(text))).toBe(0);
  });

  it("zip64 is never written", () => {
    const many = Array.from(
      { length: 65_536 },
      (_, i): ZipWriteEntry => ({ path: `f${i}`, bytes: new Uint8Array(0) }),
    );
    expect(() => writeZip(many)).toThrow(RangeError);
    // 0xffff in the end record is itself the zip64 marker the reader refuses: 65,534 entries is the most.
    expect(() => writeZip(many.slice(0, 65_535))).toThrow(RangeError);
    expect(readZipEntries(buf(writeZip(many.slice(0, 65_534))), LIMITS)).toHaveLength(65_534);
    // Two lazily zero-filled 2 GiB views: refused by their sizes before a byte of them is read.
    const half = new Uint8Array(2 ** 31 + 1);
    expect(() =>
      writeZip([
        { path: "a", bytes: half },
        { path: "b", bytes: half },
      ]),
    ).toThrow(RangeError);
  });
});
