import { createHash } from "node:crypto";
import { crc32 } from "node:zlib";
import { PERSONAL_EXPORT_LIMITS as limits, portablePath } from "@ocw/contracts";
import { pathBytes, zipEnd, zipHeaders } from "./zip-write";

export interface ZipStreamEntry {
  readonly path: string;
  readonly size: number;
  readonly open: (signal: AbortSignal) => AsyncIterable<Uint8Array>;
}
type Fact = Readonly<{ path: string; size: number; crc: number; sha256: string }>;
type Source = Fact & Pick<ZipStreamEntry, "open">;
type Layout = Readonly<{ entries: readonly Source[]; size: number; directoryBytes: number }>;
const localSize = 30,
  directorySize = 46,
  footerSize = 22;
function refuse(): never {
  throw new TypeError("Invalid regular file in the archive");
}
function over(): never {
  throw new RangeError("Personal archive exceeds its limit");
}
function changed(): never {
  throw new Error("Personal archive input changed");
}
function pathKey(input: string) {
  if (!portablePath(input) || input.split("/").length > 16) return refuse();
  const normalized = input.normalize("NFKC").toUpperCase().toLowerCase();
  if (!portablePath(normalized) || normalized.split("/").length !== input.split("/").length) refuse();
  return normalized;
}
function inputs(sources: readonly ZipStreamEntry[], hasManifest: boolean) {
  const count = sources.length + (hasManifest ? 1 : 0);
  if (count > limits.items + 1) over();
  const files = new Set<string>(),
    folders = new Set<string>();
  let size = footerSize,
    directoryBytes = 0;
  const add = (path: string, length: number) => {
    const name = pathBytes(path);
    const key = pathKey(path);
    if (files.has(key) || folders.has(key)) refuse();
    for (let end = key.indexOf("/"); end >= 0; end = key.indexOf("/", end + 1)) {
      const folder = key.slice(0, end);
      if (files.has(folder)) refuse();
      folders.add(folder);
    }
    files.add(key);
    directoryBytes += directorySize + name.length;
    size += localSize + directorySize + 2 * name.length + length;
    if (size > limits.bytes || directoryBytes > limits.directoryBytes) over();
    return name;
  };
  if (hasManifest) add("manifest.json", 0);
  const list = sources.map((entry) => {
    if (Object.keys(entry).some((k) => k !== "open" && k !== "path" && k !== "size")) refuse();
    const { path, size, open } = entry;
    if (typeof open !== "function" || typeof path !== "string" || !Number.isSafeInteger(size) || size < 0)
      refuse();
    if (size > limits.itemBytes) over();
    return { path, size, open, name: add(path, size) };
  });
  list.sort((a, b) => Buffer.compare(a.name, b.name));
  return { list, size, directoryBytes };
}
function verifier(size: number) {
  let bytes = 0,
    crc = 0;
  const sha = createHash("sha256");
  return {
    update(chunk: Uint8Array) {
      if (!(chunk instanceof Uint8Array) || bytes + chunk.length > size) changed();
      bytes += chunk.length;
      crc = crc32(chunk, crc);
      sha.update(chunk);
    },
    finish() {
      if (bytes !== size) changed();
      return { crc, sha256: sha.digest("hex") };
    },
  };
}

/** The first pass retains only immutable metadata and reopen functions. The
 * manifest is derived from those facts, without self-reference. */
export async function prepareStoredZip(
  sources: readonly ZipStreamEntry[],
  signal: AbortSignal,
  manifest?: (rows: readonly Fact[]) => Uint8Array,
): Promise<Layout> {
  signal.throwIfAborted();
  const { list, size, directoryBytes } = inputs(sources, !!manifest);
  const entries: Source[] = [];
  for (const e of list) {
    signal.throwIfAborted();
    const sum = verifier(e.size);
    for await (const bytes of e.open(signal)) {
      signal.throwIfAborted();
      sum.update(bytes);
    }
    entries.push(Object.freeze({ path: e.path, size: e.size, open: e.open, ...sum.finish() }));
  }
  signal.throwIfAborted();
  let total = size;
  if (manifest) {
    const bytes = manifest(entries.map(({ path, size, crc, sha256 }) => ({ path, size, crc, sha256 })));
    if (!(bytes instanceof Uint8Array)) refuse();
    total += bytes.length;
    if (bytes.length > limits.manifestBytes || total > limits.bytes) over();
    const sum = verifier(bytes.length);
    sum.update(bytes);
    entries.push(
      Object.freeze({
        path: "manifest.json",
        size: bytes.length,
        ...sum.finish(),
        async *open() {
          yield bytes;
        },
      }),
    );
    entries.sort((a, b) => Buffer.compare(pathBytes(a.path), pathBytes(b.path)));
  }
  return Object.freeze({ entries: Object.freeze(entries), size: total, directoryBytes });
}
export async function* streamStoredZip(
  plan: Layout,
  signal: AbortSignal,
): AsyncGenerator<Uint8Array, void, unknown> {
  const directory: Buffer[] = [];
  let offset = 0,
    central = 0;
  for (const e of plan.entries) {
    signal.throwIfAborted();
    const name = pathBytes(e.path);
    const { local, directory: header } = zipHeaders(name, 0, e.crc, e.size, e.size, offset);
    offset += local.length + e.size;
    central += header.length;
    if (offset + central + footerSize > plan.size || central > plan.directoryBytes) changed();
    directory.push(header);
    yield local;
    signal.throwIfAborted();
    const sum = verifier(e.size);
    for await (const bytes of e.open(signal)) {
      signal.throwIfAborted();
      sum.update(bytes);
      if (bytes.length) yield bytes;
      signal.throwIfAborted();
    }
    const result = sum.finish();
    if (result.crc !== e.crc || result.sha256 !== e.sha256) changed();
  }
  if (offset + central + footerSize !== plan.size || central !== plan.directoryBytes) changed();
  for (const block of directory) {
    signal.throwIfAborted();
    yield block;
  }
  signal.throwIfAborted();
  yield zipEnd(plan.entries.length, central, offset);
}
