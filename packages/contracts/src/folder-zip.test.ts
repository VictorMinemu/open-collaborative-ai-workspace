import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { FOLDER_LIMITS } from "./folder-policy";
import { readFolderZip, writeFolderZip, writeZip } from "./folder-zip-write";

const entries = ["a/file.md", "b.txt"].map((path) => ({ path, bytes: Buffer.from("abc") }));
describe("restricted folder archive", () => {
  it("round trips canonical stored files through the standalone child", () => {
    const data = writeFolderZip([...entries].reverse());
    expect(readFolderZip(data)).toEqual(entries);
    expect(writeFolderZip(entries)).toEqual(data);
    const url = new URL("./folder-zip-core.mjs", import.meta.url);
    const child = spawnSync(
      process.execPath,
      [
        "--permission",
        "--allow-fs-read=" + fileURLToPath(url),
        "--input-type=module",
        "-e",
        "import {readZipEntries,inflateEntry} from " +
          JSON.stringify(url.href) +
          ";const bins=[];for await (const chunk of process.stdin)bins.push(chunk);const b=Buffer.concat(bins);for(const e of readZipEntries(b,{entries:2}))process.stdout.write(inflateEntry(b,e));",
      ],
      { input: data, env: {} },
    );
    expect(child.status).toBe(0);
    expect(child.stdout.toString()).toBe("abcabc");
  });
  it("refuses inconsistent names, overlapping offsets, modes, links, encryption, CRCs and declarations", () => {
    for (const what of [
      "name",
      "offset",
      "mode",
      "link",
      "flag",
      "crc",
      "size",
      "method",
      "invalid-utf8",
      "tail",
    ]) {
      const b = Buffer.from(writeFolderZip(entries));
      const c = b.readUInt32LE(b.length - 6);
      const d = c + 46 + entries[0]!.path.length;
      switch (what) {
        case "name":
          b[30] = 0x62;
          break;
        case "offset":
          b.writeUInt32LE(0, d + 42);
          break;
        case "mode":
          b.writeUInt32LE((0o100666 << 16) >>> 0, c + 38);
          break;
        case "link":
          b.writeUInt32LE((0o120777 << 16) >>> 0, c + 38);
          break;
        case "flag":
          b.writeUInt16LE(1, c + 8);
          break;
        case "crc":
          b[30 + entries[0]!.path.length] = 0;
          break;
        case "size":
          b.writeUInt32LE(0xfffffffe, c + 24);
          break;
        case "method":
          b.writeUInt16LE(8, 8);
          b.writeUInt16LE(8, c + 10);
          break;
        case "invalid-utf8":
          b[30] = 0xff;
          b[c + 46] = 0xff;
          break;
        case "tail":
          b.writeUInt16LE(1, b.length - 2);
          break;
      }
      expect(() => readFolderZip(b), what).toThrow();
    }
  });
  it("rejects ambiguous trees, traversal, directory aliases and over-limit output", () => {
    for (const paths of [
      ["../a"],
      ["a", "a/b"],
      ["A", "a"],
      ["A/a", "a/b"],
      ["a/"],
      [".env"],
      ["a".repeat(256)],
      ["a".repeat(255) + "/b/" + "c".repeat(255)],
    ]) {
      const candidates = paths.map((path) => ({ path, bytes: Buffer.of(0) }));
      expect(() => writeFolderZip(candidates)).toThrow();
      expect(() => readFolderZip(writeZip(candidates))).toThrow();
    }
    const big = [{ path: "b.txt", bytes: Buffer.alloc(FOLDER_LIMITS.file + 1) }];
    expect(() => writeFolderZip(big)).toThrow();
    expect(() => readFolderZip(writeZip(big))).toThrow();
    expect(() => readFolderZip(writeZip(big, { deflate: false }))).toThrow();
  });
});
