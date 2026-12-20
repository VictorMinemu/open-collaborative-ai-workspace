import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import {
  canonicalJson,
  decodeFolderText,
  type FolderResultContent,
  FolderResultIndex,
  folderResultEntries,
  FOLDER_LIMITS as L,
} from "@ocw/contracts";
import { writeFolderZip } from "@ocw/contracts/folder-zip-write";
import { z } from "zod";

const sha256Hex = (v: Uint8Array | string) => createHash("sha256").update(v).digest("hex");

import type { ObjectStorage } from "../artifact";

const Offsets = z.array(z.tuple([z.int().nonnegative(), z.int().nonnegative()])).max(L.nodes);
function requireValid(condition: unknown): asserts condition {
  if (!condition) throw Error("Invalid folder result");
}

async function checkedOffsets(image: Buffer, deadline: number) {
  const script = await realpath(fileURLToPath(new URL("./result-worker.mjs", import.meta.url)));
  const core = await realpath(createRequire(import.meta.url).resolve("@ocw/contracts/folder-zip-core"));
  const { archive, file, nodes } = L;
  requireValid(deadline > Date.now());
  return new Promise<z.infer<typeof Offsets>>((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        "--max-old-space-size=128",
        "--permission",
        "--no-addons",
        "--disallow-code-generation-from-strings",
        "--allow-fs-read=" + script,
        "--allow-fs-read=" + core,
        script,
        core,
        JSON.stringify({ archive, file, nodes }),
      ],
      { env: {}, stdio: ["pipe", "pipe", "ignore"], windowsHide: true },
    );
    let bad = false,
      size = 0;
    const chunks: Buffer[] = [];
    const fail = () => {
      bad = true;
      if (!child.killed) child.kill("SIGKILL");
    };
    const timer = setTimeout(fail, Math.max(1, deadline - Date.now()));
    child.once("error", fail);
    child.stdin.on("error", fail);
    child.stdout.on("error", fail);
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 65536) return fail();
      chunks.push(chunk);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      try {
        requireValid(!bad && code === 0 && Date.now() < deadline);
        resolve(Offsets.parse(JSON.parse(Buffer.concat(chunks).toString("utf8"))));
      } catch {
        reject(Error("Invalid folder result"));
      }
    });
    child.stdin.end(image);
  });
}

/** Re-read an immutable upload, outside the lease transaction. Publication
 * subsequently checks the same claim, object identity and generation again.
 * The parser child validates the ZIP and the JSON shape under fixed limits.
 * Re-encoding the exact entries also excludes gaps and alternate headers. */
export async function verifyResultObject(
  storage: ObjectStorage,
  key: string,
  expected: FolderResultContent,
  baseline: string,
) {
  const deadline = Date.now() + L.scanMs;
  requireValid(expected.bytes <= L.archive && (await storage.head(key))?.size === expected.bytes);
  const stream = await storage.stream(key, AbortSignal.timeout(Math.max(1, deadline - Date.now())));
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const data of stream) {
    const chunk = Buffer.from(data);
    size += chunk.length;
    requireValid(size <= expected.bytes && Date.now() < deadline);
    chunks.push(chunk);
  }
  const image = Buffer.concat(chunks);
  requireValid(size === expected.bytes && sha256Hex(image) === expected.sha256);
  const offsets = await checkedOffsets(image, deadline);
  const end = 4 + image.readUInt32BE(0),
    raw = image.subarray(4, end),
    zip = image.subarray(end);
  requireValid(sha256Hex(raw) === expected.manifestSha256);
  const index = FolderResultIndex.parse(JSON.parse(raw.toString("utf8")));
  requireValid(
    canonicalJson(index) === raw.toString("utf8") &&
      index.result.baseline === baseline &&
      sha256Hex(canonicalJson(index.base)) === baseline,
  );
  const rows = folderResultEntries(index).sort((a, b) =>
    Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)),
  );
  requireValid(rows.length === offsets.length);
  const entries = rows.map((row, i) => {
    const [start, stop] = offsets[i]!;
    requireValid(stop <= zip.length && stop - start === row.bytes && Date.now() < deadline);
    const bytes = zip.subarray(start, stop);
    requireValid(sha256Hex(bytes) === row.sha256 && decodeFolderText(bytes) !== null);
    return { path: row.path, bytes };
  });
  requireValid(zip.equals(writeFolderZip(entries)) && Date.now() < deadline);
  return { empty: index.result.changes.length === 0, count: index.result.changes.length };
}
