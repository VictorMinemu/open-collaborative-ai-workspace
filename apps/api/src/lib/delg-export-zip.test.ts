import { createHash } from "node:crypto";
import { crc32 } from "node:zlib";
import { PERSONAL_EXPORT_LIMITS as limits } from "@ocw/contracts";
import { expect, it } from "vitest";
import { prepareStoredZip, streamStoredZip, type ZipStreamEntry } from "./zip-stream";
import { writeZip } from "./zip-write";

const signal = new AbortController().signal;
const data = (path: string, body = "hello"): ZipStreamEntry => ({
  path,
  size: Buffer.byteLength(body),
  async *open() {
    yield Buffer.from(body);
  },
});
async function collect(stream: AsyncIterable<Uint8Array>) {
  const parts = [];
  for await (const bytes of stream) parts.push(bytes);
  return Buffer.concat(parts);
}
it("preserves exact stored regular-file headers and hashes a split UTF-8 stream before writing", async () => {
  const bytes = Buffer.from("Meeting notes — Monday");
  let reads = 0;
  const items: ZipStreamEntry[] = [
    data("tasks/000002.json", "{}"),
    {
      path: "skills/000001/Å.md",
      size: bytes.length,
      async *open() {
        reads++;
        for (const byte of bytes) yield Uint8Array.of(byte);
      },
    },
  ];
  const plan = await prepareStoredZip(items, signal);
  expect(reads).toBe(1);
  expect(plan.entries[0]).toMatchObject({
    path: items[1]?.path,
    size: bytes.length,
    crc: crc32(bytes),
    sha256: createHash("sha256").update(bytes).digest("hex"),
  });
  const stored = await collect(streamStoredZip(plan, signal));
  expect(stored.length).toBe(plan.size);
  expect(reads).toBe(2);
  const legacy = writeZip(
    [
      { path: "skills/000001/Å.md", bytes },
      { path: "tasks/000002.json", bytes: Buffer.from("{}") },
    ],
    { deflate: false },
  );
  expect(stored.equals(legacy)).toBe(true);
});
it("rejects ambiguous names and metadata before reading any bytes", async () => {
  let opened = 0;
  const source = (path: string) => ({
    ...data(path),
    async *open() {
      opened++;
      yield Buffer.from("hello");
    },
  });
  for (const paths of [
    [""],
    ["a/"],
    ["a/b/../c"],
    ["../../private"],
    ["/root"],
    ["C:/letter"],
    ["a\\b"],
    ["a\0b"],
    [".config"],
    [".DS_Store"],
    ["node/COM1.md"],
    ["Å", "A\u030a"],
    ["A", "a"],
    ["ss", "ß"],
    ["A", "a/b"],
    ["A", "A"],
    [Array(19).fill("x").join("/")],
    ["\ud800"],
  ]) {
    await expect(prepareStoredZip(paths.map(source), signal)).rejects.toThrow();
  }
  for (const extra of [
    { type: "symlink" },
    { mode: 0o120777 },
    { size: -1 },
    { size: Number.NaN },
    { size: limits.itemBytes + 1 },
  ]) {
    await expect(
      prepareStoredZip([{ ...source("valid"), ...extra } as ZipStreamEntry], signal),
    ).rejects.toThrow();
  }
  const major = Array.from({ length: 32 }, (_, i) => ({ ...source(String(i)), size: limits.itemBytes }));
  await expect(prepareStoredZip(major, signal)).rejects.toBeInstanceOf(RangeError);
  const wide = Array.from({ length: limits.items }, (_, i) =>
    source(`directory/${"a".repeat(215)}/${"b".repeat(210)}${i}`),
  );
  await expect(prepareStoredZip(wide, signal)).rejects.toBeInstanceOf(RangeError);
  expect(opened).toBe(0);
});
it("counts the final manifest, headers and footer, rejects corruption, and propagates cancellation through a slow sink", async () => {
  const pending = new AbortController();
  let reads = 0,
    closed = 0;
  const source: ZipStreamEntry = {
    ...data("files/000001.txt"),
    async *open(signal) {
      try {
        reads++;
        signal.throwIfAborted();
        yield Buffer.from(reads === 1 ? "hello" : "Hello");
      } finally {
        closed++;
      }
    },
  };
  const plan = await prepareStoredZip([source], pending.signal, () => Buffer.from("{}"));
  expect(plan.entries.map((e) => e.path)).toEqual(["files/000001.txt", "manifest.json"]);
  const stream = streamStoredZip(plan, pending.signal);
  await stream.next();
  expect(reads).toBe(1);
  await expect(collect(stream)).rejects.toThrow();
  expect(closed).toBe(2);
  const control = await prepareStoredZip([data("a")], signal);
  const stopped = streamStoredZip(control, pending.signal);
  await stopped.next();
  pending.abort();
  await expect(stopped.next()).rejects.toThrow();
  await expect(prepareStoredZip([data("a")], pending.signal)).rejects.toThrow();
  await expect(prepareStoredZip([{ ...data("a"), size: 40 }], signal)).rejects.toThrow();
  await expect(prepareStoredZip([{ ...data("a"), size: 1 }], signal)).rejects.toThrow();
  await expect(prepareStoredZip([], signal, () => Buffer.alloc(limits.manifestBytes + 1))).rejects.toThrow();
});
it("reads one live entry at a time and closes the active source when a consumer leaves", async () => {
  let active = 0,
    max = 0;
  const all = Array.from({ length: 200 }, (_, i) => ({
    ...data(String(i)),
    async *open() {
      active++;
      max = Math.max(max, active);
      try {
        yield Buffer.from("hello");
      } finally {
        active--;
      }
    },
  }));
  const plan = await prepareStoredZip(all, signal);
  expect(active).toBe(0);
  const out = streamStoredZip(plan, signal);
  await out.next();
  await out.next();
  expect(active).toBe(1);
  await out.return(undefined);
  expect([active, max]).toEqual([0, 1]);
});
