// The only input is one bounded return object. The parent supplies a fixed
// real path to the shared ZIP core and allows the child to read only these
// two modules. Output contains integer offsets, never names or file data.
import { pathToFileURL } from "node:url";

function check(ok) {
  if (!ok) throw Error();
}
async function parse() {
  check(process.permission && !process.permission.has("fs.write") && !process.permission.has("child"));
  const { readZipEntries, checkNeededSizes, inflateEntry } = await import(
    pathToFileURL(process.argv[2]).href
  );
  const { archive, file, nodes } = JSON.parse(process.argv[3]);
  let length = 0;
  const chunks = [];
  for await (const chunk of process.stdin) {
    length += chunk.length;
    check(length <= archive);
    chunks.push(chunk);
  }
  const image = Buffer.concat(chunks),
    end = 4 + image.readUInt32BE(0);
  check(end > 4 && end < 8 * 1024 * 1024 && end < image.length);
  const raw = image.subarray(4, end);
  const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
  let count = 0;
  function shape(value, depth) {
    check(depth <= 8 && ++count <= nodes * 40 + 128);
    if (value === null || typeof value === "boolean" || Number.isSafeInteger(value)) return;
    if (typeof value === "string") {
      check(value.length <= 1024);
      return;
    }
    if (Array.isArray(value)) {
      check(value.length <= nodes * 2);
      for (const v of value) shape(v, depth + 1);
      return;
    }
    check(typeof value === "object");
    const keys = Object.keys(value);
    check(keys.length <= 12);
    for (const key of keys) {
      check(/^[a-zA-Z][a-zA-Z0-9]{0,24}$/.test(key));
      shape(value[key], depth + 1);
    }
  }
  shape(parsed, 0);
  check(raw.equals(Buffer.from(JSON.stringify(parsed))));
  const zip = image.subarray(end);
  const entries = readZipEntries(zip, { entries: nodes });
  checkNeededSizes(entries, {
    entryInflated: file,
    totalInflated: archive - end,
    bombFloorBytes: 0,
    bombRatio: 1,
  });
  const ranges = [];
  for (const entry of entries) {
    // The canonical writer marks UTF-8 only for names containing a non-ASCII byte.
    const flags = Buffer.byteLength(entry.name) === entry.name.length ? 0 : 0x0800;
    check(
      entry.method === 0 &&
        entry.unixMode === 0o100000 &&
        entry.size === entry.compressedSize &&
        entry.flags === flags,
    );
    // Inflate validates CRC also for stored (uncompressed) entries.
    check(inflateEntry(zip, entry).length === entry.size);
    ranges.push([entry.dataStart, entry.dataEnd]);
  }
  process.stdout.write(JSON.stringify(ranges));
}
parse().catch(() => {
  process.exitCode = 1;
});
