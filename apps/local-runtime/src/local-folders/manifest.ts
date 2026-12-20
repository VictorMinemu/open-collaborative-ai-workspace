import { spawn } from "node:child_process";
import type { Writable } from "node:stream";
import { canonicalJson, FolderManifest, FOLDER_LIMITS as L } from "@ocw/contracts";
import { FolderFault, sha256 } from "./native.js";

declare const __OCW_ARCHIVE_WORKER__: string;
let worker: Promise<string> | undefined;
async function program() {
  if (typeof __OCW_ARCHIVE_WORKER__ !== "undefined") return __OCW_ARCHIVE_WORKER__;
  // Source checkout only. Production ships exactly these bytes in the signed bundle.
  if (!import.meta.url.endsWith(".ts")) throw new FolderFault("unsupported");
  const dev = await import(new URL("../../scripts/build-archive.mjs", import.meta.url).href);
  return (await dev.buildFolderArchive()).outputFiles[0].text as string;
}

export type ImageFile = { path: string; mode: number; bytes: Buffer };
export type FolderImage = {
  manifest: FolderManifest;
  baseline: string;
  image: Buffer;
  sha256: string;
  files: ImageFile[];
};
export async function transform(
  encode: boolean,
  input: Buffer,
  deadline: number,
  result = false,
): Promise<Buffer> {
  if (input.length > L.archive) throw new FolderFault("limit");
  worker ??= program();
  const code = await worker;
  const time = Math.min(L.scanMs, deadline - Date.now());
  if (time <= 0) throw new FolderFault("limit");
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        "--max-old-space-size=128",
        "--permission",
        "--no-addons",
        "--disallow-code-generation-from-strings",
        "--input-type=module",
        "-",
      ],
      {
        env: process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {},
        stdio: ["pipe", "pipe", "ignore", "pipe"],
        windowsHide: true,
      },
    );
    if (!child.stdin || !child.stdout || !child.stdio[3]) {
      child.kill();
      reject(new FolderFault("unsupported"));
      return;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    let failure: FolderFault | undefined;
    const stop = (code: "limit" | "invalid" = "invalid") => {
      failure ??= new FolderFault(code);
      if (!child.killed) child.kill("SIGKILL");
    };
    const timer = setTimeout(() => stop("limit"), time);
    child.once("error", () => stop());
    child.stdin.on("error", () => stop());
    child.stdout.on("error", () => stop());
    child.stdout.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > L.archive) stop("limit");
      else chunks.push(chunk);
    });
    child.once("close", (exit) => {
      clearTimeout(timer);
      if (failure || exit !== 0 || total < 5) reject(failure ?? new FolderFault("invalid"));
      else resolve(Buffer.concat(chunks));
    });
    const data = child.stdio[3] as Writable;
    data.on("error", () => stop());
    child.stdin.end(code);
    data.write(Buffer.of((result ? 2 : 0) + (encode ? 1 : 0)));
    data.end(input);
  });
}
function parsePlain(plain: Buffer, image: Buffer): FolderImage {
  const end = 4 + plain.readUInt32BE(0);
  if (end > plain.length) throw new FolderFault("invalid");
  const meta = plain.subarray(4, end);
  const manifest = FolderManifest.parse(JSON.parse(meta.toString("utf8")));
  let offset = end;
  const files = manifest.files.map(({ path, mode, bytes: n, sha256: digest }) => {
    const bytes = plain.subarray(offset, offset + n);
    if (bytes.length !== n || sha256(bytes) !== digest) throw new FolderFault("invalid");
    offset += n;
    return { path, mode, bytes };
  });
  if (offset !== plain.length) throw new FolderFault("invalid");
  return { manifest, baseline: sha256(meta), files, image, sha256: sha256(image) };
}
export async function encodeFolderImage(
  input: readonly ImageFile[],
  commit?: string,
  deadline = Date.now() + L.scanMs,
): Promise<FolderImage> {
  if (
    input.length > L.nodes ||
    input.some((f) => f.bytes.length > L.file) ||
    input.reduce((n, f) => n + f.bytes.length, 0) > L.archive
  )
    throw new FolderFault("limit");
  const files = [...input].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const parsed = FolderManifest.safeParse({
    version: 1,
    complete: true,
    ...(commit ? { commit } : {}),
    files: files.map((f) => ({ path: f.path, mode: f.mode, bytes: f.bytes.length, sha256: sha256(f.bytes) })),
  });
  if (!parsed.success) throw new FolderFault("invalid");
  const body = Buffer.from(canonicalJson(parsed.data));
  const size = Buffer.alloc(4);
  size.writeUInt32BE(body.length);
  const plain = Buffer.concat([size, body, ...files.map((f) => f.bytes)]);
  const image = await transform(true, plain, deadline);
  return parsePlain(plain, image);
}
export async function decodeFolderImage(
  image: Buffer,
  deadline = Date.now() + L.scanMs,
): Promise<FolderImage> {
  if (image.length > L.archive) throw new FolderFault("limit");
  const pinned = Buffer.from(image);
  return parsePlain(await transform(false, pinned, deadline), pinned);
}
