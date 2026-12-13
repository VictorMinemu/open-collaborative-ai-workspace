import { Buffer } from "node:buffer";
import { describe, expect, it } from "vitest";
import { ASSISTANT_IMPORT_CAPS, importParsesInFlight, parseExport } from "./parse";
import { checkNeededSizes, entryUnixMode, inflateEntry, readZipEntries, ZipRefused } from "./zip-core.mjs";
import {
  type FixtureEntry,
  lyingBombZip,
  manyEntriesZip,
  specialEntry,
  symlinkEntry,
  zerosEntry,
  zipOf,
} from "./zip-fixtures.test-util";

/**
 * 07.27 (D-52): the one ZIP core both bounded children load. The 07.26 reader's checks answer the same codes as before
 * (`assistant-import/parse.test.ts` and `parse.int.test.ts` are the unchanged regression net), and entries made by Unix
 * whose mode is anything but a regular file or a directory (symlinks, FIFOs, devices, sockets) are refused before any
 * entry is inflated.
 */

const MIB = 1024 * 1024;
const LIMITS = { entries: ASSISTANT_IMPORT_CAPS.entries };
const SIZES = {
  entryInflated: ASSISTANT_IMPORT_CAPS.entryInflated,
  totalInflated: ASSISTANT_IMPORT_CAPS.totalInflated,
  bombRatio: ASSISTANT_IMPORT_CAPS.bombRatio,
  bombFloorBytes: ASSISTANT_IMPORT_CAPS.bombFloorBytes,
};

const buf = (bytes: Uint8Array): Buffer => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

/** The refusal code `fn` throws (a `ZipRefused`), or a failure when it throws anything else or nothing. */
function refusal(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    if (err instanceof ZipRefused) return err.code;
    throw err;
  }
  throw new Error("expected a ZipRefused");
}

describe("Unix modes (D-52)", () => {
  it("an entry whose Unix mode is a symlink is refused unsafe_archive", async () => {
    const archive = zipOf([
      symlinkEntry("skill/link", "../../etc/passwd"),
      { name: "skill/SKILL.md", data: "x" },
    ]);
    expect(refusal(() => readZipEntries(buf(archive), LIMITS))).toBe("unsafe_archive");
    // The assistant import's child refuses it too, before reading any entry.
    expect(await parseExport(archive)).toEqual({ ok: false, code: "unsafe_archive" });
    expect(importParsesInFlight()).toBe(0);
  });

  it.each([
    ["a FIFO", "a/fifo", 0o010000],
    ["a character device", "a/chr", 0o020000],
    ["a block device", "a/blk", 0o060000],
    ["a socket", "a/sock", 0o140000],
  ])("%s is refused unsafe_archive", (_label, name, typeBits) => {
    const archive = zipOf([{ name: "a/SKILL.md", data: "x" }, specialEntry(name, typeBits)]);
    expect(refusal(() => readZipEntries(buf(archive), LIMITS))).toBe("unsafe_archive");
  });

  it("a Unix regular file, a Unix directory entry and a DOS-made entry are accepted", () => {
    const entries: FixtureEntry[] = [
      { name: "a/", unixMode: 0o040755 },
      { name: "a/run.sh", data: "echo hi\n", unixMode: 0o100755 },
      { name: "a/SKILL.md", data: "x", unixMode: 0o100644 },
      { name: "a/notes.txt", data: "dos", externalAttributes: 0x20 },
    ];
    const read = readZipEntries(buf(zipOf(entries)), LIMITS);
    expect(read.map((e) => [e.name, e.unixMode])).toEqual([
      ["a/", 0o040000],
      ["a/run.sh", 0o100000],
      ["a/SKILL.md", 0o100000],
      ["a/notes.txt", null],
    ]);
  });

  it("entryUnixMode reads the type bits only for Unix-made entries", () => {
    expect(entryUnixMode(0x0314, (0o120777 << 16) >>> 0)).toBe(0o120000);
    expect(entryUnixMode(0x0314, (0o100644 << 16) >>> 0)).toBe(0o100000);
    expect(entryUnixMode(0x0314, 0)).toBe(0);
    expect(entryUnixMode(0x0014, (0o120777 << 16) >>> 0)).toBeNull();
  });
});

describe("the 07.26 checks answer the same codes (D-52)", () => {
  it("honest headers over the inflation caps are zip_bomb before inflating", () => {
    const archive = buf(zipOf([zerosEntry("conversations.json", 8 * MIB)]));
    const entries = readZipEntries(archive, LIMITS);
    expect(refusal(() => checkNeededSizes(entries, SIZES))).toBe("zip_bomb");
    expect(refusal(() => checkNeededSizes(entries, { ...SIZES, entryInflated: MIB }))).toBe("zip_bomb");
  });

  it("headers that lie about the inflated size are unsafe_archive at inflation (an overrun)", async () => {
    const archive = buf(await lyingBombZip("conversations.json", 8 * MIB));
    const entries = readZipEntries(archive, LIMITS);
    // The declared 1 KiB passes the size checks; only inflating shows the truth, capped at the declared size.
    expect(() => checkNeededSizes(entries, SIZES)).not.toThrow();
    const [lying] = entries;
    if (!lying) throw new Error("expected an entry");
    try {
      inflateEntry(archive, lying);
      throw new Error("expected a ZipRefused");
    } catch (err) {
      expect(err).toBeInstanceOf(ZipRefused);
      expect(err).toMatchObject({ code: "unsafe_archive", detail: "overrun" });
    }
  });

  it("more entries than the limit are too_many_entries", () => {
    const archive = buf(manyEntriesZip(LIMITS.entries + 1));
    expect(refusal(() => readZipEntries(archive, LIMITS))).toBe("too_many_entries");
    expect(readZipEntries(buf(manyEntriesZip(LIMITS.entries)), LIMITS)).toHaveLength(LIMITS.entries);
  });

  it("a zip64 locator is unsafe_archive and flag bit 0 is encrypted", () => {
    const entries: FixtureEntry[] = [{ name: "a/SKILL.md", data: "x" }];
    expect(refusal(() => readZipEntries(buf(zipOf(entries, { zip64Locator: true })), LIMITS))).toBe(
      "unsafe_archive",
    );
    expect(
      refusal(() => readZipEntries(buf(zipOf([{ name: "a/SKILL.md", data: "x", flags: 0x801 }])), LIMITS)),
    ).toBe("encrypted");
  });

  it("a stored entry whose crc32 lies is unsafe_archive at inflation; an honest one reads back exactly", () => {
    const archive = buf(zipOf([{ name: "a/SKILL.md", data: "hello", crc: 0x12345678 }]));
    const [entry] = readZipEntries(archive, LIMITS);
    if (!entry) throw new Error("expected an entry");
    expect(refusal(() => inflateEntry(archive, entry))).toBe("unsafe_archive");

    const honest = buf(zipOf([{ name: "a/SKILL.md", data: "hello ".repeat(100), deflate: true }]));
    const [deflated] = readZipEntries(honest, LIMITS);
    if (!deflated) throw new Error("expected an entry");
    expect(deflated.method).toBe(8);
    expect(inflateEntry(honest, deflated).toString("utf8")).toBe("hello ".repeat(100));
  });

  it("a buffer that is not a ZIP is unsafe_archive", () => {
    expect(refusal(() => readZipEntries(Buffer.from("plain text, not an archive"), LIMITS))).toBe(
      "unsafe_archive",
    );
    expect(refusal(() => readZipEntries(Buffer.alloc(0), LIMITS))).toBe("unsafe_archive");
  });
});
