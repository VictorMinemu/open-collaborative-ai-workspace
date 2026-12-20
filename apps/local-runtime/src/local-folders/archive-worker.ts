// This is a standalone child. No caller-selected program, path or module is
// loaded here. The input descriptor is separate from the executable source.
import { createHash } from "node:crypto";
import { Socket } from "node:net";
import {
  canonicalJson,
  decodeFolderText,
  FolderManifest,
  FolderResultIndex,
  folderResultEntries,
  FOLDER_LIMITS as L,
} from "@ocw/contracts";
import { readFolderZip, writeFolderZip } from "@ocw/contracts/folder-zip-write";

function checked(ok: unknown): asserts ok {
  if (!ok) throw Error();
}
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

async function run() {
  checked(
    process.permission &&
      !process.permission.has("fs.read") &&
      !process.permission.has("fs.write") &&
      !process.permission.has("child"),
  );
  const socket = new Socket({ fd: 3, readable: true, writable: false });
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const data of socket) {
    const chunk = Buffer.from(data);
    bytes += chunk.length;
    checked(bytes <= L.archive + 1);
    chunks.push(chunk);
  }
  const input = Buffer.concat(chunks);
  checked(input.length >= 6 && input[0] !== undefined && input[0] <= 3);
  const encode = input[0] === 1 || input[0] === 3;
  const result = input[0] >= 2;
  const offset = 5 + input.readUInt32BE(1);
  checked(offset <= input.length && offset < (result ? 8 : 2) * 1024 * 1024);
  const raw = input.subarray(5, offset);
  const meta = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
  const manifest = result ? FolderResultIndex.parse(meta) : FolderManifest.parse(meta);
  checked(raw.equals(Buffer.from(canonicalJson(manifest))));
  if ("base" in manifest)
    checked(hash(Buffer.from(canonicalJson(manifest.base))) === manifest.result.baseline);
  const declared = "base" in manifest ? folderResultEntries(manifest) : manifest.files;
  const body = input.subarray(offset);
  const entries = encode
    ? null
    : readFolderZip(body).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  checked(!entries || entries.length === declared.length);
  let length = 0;
  const files = declared.map((f, i) => {
    const entry = entries?.[i];
    checked(!entry || entry.path === f.path);
    const bytes = entry?.bytes ?? body.subarray(length, length + f.bytes);
    length += f.bytes;
    checked(bytes.length === f.bytes && hash(bytes) === f.sha256 && decodeFolderText(bytes) !== null);
    return { path: f.path, bytes };
  });
  checked(length + offset - 1 <= L.archive);
  if (encode) checked(length === body.length);
  const out = encode ? [writeFolderZip(files)] : files.map((f) => f.bytes);
  const header = input.subarray(1, offset);
  checked(out.reduce((n, x) => n + x.length, header.length) <= L.archive);
  process.stdout.write(Buffer.concat([header, ...out]));
}
run().catch(() => {
  process.exitCode = 1;
});
