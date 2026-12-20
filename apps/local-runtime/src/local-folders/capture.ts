import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import {
  canonicalJson,
  decodeFolderText,
  FolderMode,
  FolderPath,
  FolderSha256,
  FolderSource,
  folderPathRefusal,
  FOLDER_LIMITS as L,
} from "@ocw/contracts";
import { z } from "zod";
import { sanitizeString } from "../sanitize.js";
import { selectGitBaseline } from "./git-source.js";
import { inventory } from "./inventory.js";
import { reserveSpace } from "./journal.js";
import { decodeFolderImage, encodeFolderImage, type FolderImage, type ImageFile } from "./manifest.js";
import { FolderFault, type FolderVolume, sha256 } from "./native.js";
import { loadState, ordered, privateDirectory, saveState } from "./state.js";
import type { FolderLock } from "./writer.js";

// Root-level files have no intermediate directories. The root itself
// is independently pinned by the full native device and inode chain.
const Pin = z
  .strictObject({ path: FolderPath, identity: z.string().min(1), parent: z.string() })
  .refine((p) => p.path.includes("/") === p.parent.length > 0);

import { FolderExclusions } from "@ocw/contracts/folder-native";

export { FolderExclusions };

const Evidence = z.strictObject({
  identity: z.string().min(1),
  source: FolderSource,
  sha256: FolderSha256,
  baseline: FolderSha256,
  sourceDigest: FolderSha256,
  pins: z.array(Pin).max(L.nodes),
  exclusions: FolderExclusions,
});
export type CapturedBaseline = FolderImage & z.infer<typeof Evidence>;
type CaptureOptions = {
  lock?: FolderLock;
  scratch?: string;
  between?: () => Promise<void>;
  result?: boolean;
  check?: () => boolean;
  deadline?: number;
};
type Inspected = {
  files: ImageFile[];
  pins: z.infer<typeof Pin>[];
  exclusions: z.infer<typeof FolderExclusions>;
  witness: string;
  privateNames: string[];
};
function binary(bytes: Buffer) {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return text.includes("\0");
  } catch {
    return true;
  }
}
async function scan(fs: FolderVolume, check: () => void, result: boolean): Promise<Inspected> {
  let nodes = 0,
    bytes = 0;
  const files: ImageFile[] = [],
    pins: z.infer<typeof Pin>[] = [],
    proof: string[] = [],
    privateNames: string[] = [];
  const exclusions = { protected: 0, binary: 0, unsafe: 0 };
  const exclude = (kind: keyof typeof exclusions, path: string) => {
    if (result) throw new FolderFault("denied");
    exclusions[kind]++;
    privateNames.push(path);
  };
  async function walk(parent: string) {
    check();
    const list = await inventory(fs, parent, L.nodes - nodes);
    nodes += list.entries.length;
    proof.push(list.digest);
    for (const entry of list.entries) {
      check();
      const path = parent ? parent + "/" + entry.name : entry.name;
      const refusal = folderPathRefusal(path);
      if (refusal === "invalid") throw new FolderFault("invalid");
      if (refusal || sanitizeString(entry.name, []) !== entry.name) {
        exclude("protected", path);
        continue;
      }
      if (entry.directory) {
        await walk(path);
        continue;
      }
      const f = await fs.read(path, L.file);
      bytes += f.bytes.length;
      if (bytes > L.archive) throw new FolderFault("limit");
      const hash = sha256(f.bytes);
      proof.push(sha256(canonicalJson([path, f.identity, f.parent, f.mode, hash])));
      if (binary(f.bytes)) {
        exclude("binary", path);
        continue;
      }
      const text = decodeFolderText(f.bytes);
      if (text === null || sanitizeString(text, []) !== text) {
        exclude("unsafe", path);
        continue;
      }
      if (!FolderMode.safeParse(f.mode).success) throw new FolderFault("denied");
      files.push({ path, bytes: f.bytes, mode: f.mode });
      pins.push({ path, identity: f.identity, parent: f.parent });
    }
  }
  await walk("");
  await fs.check();
  return { files, pins, exclusions, privateNames, witness: sha256(canonicalJson(proof)) };
}
/** The two independently opened inventories cover excluded names and metadata
 * too. Only eligible bytes and modes enter the portable image. A return scan
 * cannot omit anything: an exclusion would look like an approved removal. */
export async function captureFolderBaseline(
  fs: FolderVolume,
  selection: FolderSource,
  opts: CaptureOptions = {},
): Promise<CapturedBaseline> {
  const source = FolderSource.parse(selection);
  const lock = opts.lock ?? (await fs.lock());
  const deadline = Math.min(Date.now() + L.scanMs, opts.deadline ?? Infinity);
  const check = () => {
    lock.assertHeld();
    if (Date.now() >= deadline) throw new FolderFault("limit");
    if (opts.check && !opts.check()) throw new FolderFault("stale");
  };
  try {
    check();
    const capture = async () => {
      const snapshot = await scan(fs, check, !!opts.result);
      if (source.kind === "archive") return { ...snapshot, commit: undefined, gitDigest: undefined };
      if (!opts.scratch || opts.result) throw new FolderFault("unsupported");
      const git = await selectGitBaseline(
        fs,
        source.ref,
        opts.scratch,
        snapshot.files,
        snapshot.privateNames,
        deadline,
      );
      return { ...snapshot, commit: git.commit, gitDigest: git.digest };
    };
    const before = await capture();
    const image = await encodeFolderImage(before.files, before.commit, deadline);
    await opts.between?.();
    const after = await capture();
    if (
      before.witness !== after.witness ||
      before.commit !== after.commit ||
      before.gitDigest !== after.gitDigest
    )
      throw new FolderFault("conflict");
    check();
    const sourceDigest = sha256(canonicalJson([before.witness, before.gitDigest ?? null]));
    return {
      ...image,
      sourceDigest,
      identity: fs.identity,
      pins: before.pins,
      source,
      exclusions: before.exclusions,
    };
  } finally {
    if (!opts.lock) await lock.release();
  }
}
const key = (id: string) => "baseline-" + z.uuid().parse(id);
export async function readPrivateImage(dir: string, filename: string) {
  if (!/^[a-z0-9-]+\.image$/.test(filename)) throw new FolderFault("invalid");
  const file = await open(
    join(await privateDirectory(dir), filename),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const st = await file.stat();
    if (
      !st.isFile() ||
      st.nlink !== 1 ||
      st.mode & 0o077 ||
      st.size > L.archive ||
      st.uid !== process.getuid?.()
    )
      throw new FolderFault("invalid");
    const b = Buffer.alloc(st.size);
    let at = 0;
    while (at < b.length) {
      const { bytesRead } = await file.read(b, at, b.length - at, at);
      if (!bytesRead) throw new FolderFault("io");
      at += bytesRead;
    }
    const end = await file.stat();
    if (end.size !== st.size || end.ctimeMs !== st.ctimeMs || end.nlink !== 1) throw new FolderFault("stale");
    return b;
  } finally {
    await file.close();
  }
}
export async function savePrivateImage(dir: string, filename: string, bytes: Buffer) {
  if (!/^[a-z0-9-]+\.image$/.test(filename) || bytes.length > L.archive) throw new FolderFault("invalid");
  return ordered(join(dir, "capacity"), async () => {
    await privateDirectory(dir);
    try {
      const existing = await readPrivateImage(dir, filename);
      if (!existing.equals(bytes)) throw new FolderFault("conflict");
      return;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    await reserveSpace(dir, bytes.length + 4096);
    const out = await open(join(dir, filename), "wx", 0o600);
    try {
      await out.writeFile(bytes);
      await out.sync();
    } finally {
      await out.close();
    }
    const parent = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      await parent.sync();
    } finally {
      await parent.close();
    }
  });
}
export async function sealBaseline(dir: string, preparationId: string, baseline: CapturedBaseline) {
  const name = key(preparationId);
  const { image, files: _, manifest: __, ...record } = baseline;
  await ordered(join(dir, name), async () => {
    const evidence = Evidence.parse(record);
    if (sha256(image) !== record.sha256) throw new FolderFault("invalid");
    const previous = await loadState(dir, name + ".json", Evidence);
    if (previous && canonicalJson(previous) !== canonicalJson(evidence)) throw new FolderFault("conflict");
    await savePrivateImage(dir, name + ".image", image);
    if (!previous) await saveState(dir, name + ".json", evidence);
  });
}
export async function openBaseline(dir: string, preparationId: string): Promise<CapturedBaseline> {
  const name = key(preparationId);
  const evidence = await loadState(dir, name + ".json", Evidence);
  if (!evidence) throw new FolderFault("missing");
  const image = await decodeFolderImage(await readPrivateImage(dir, name + ".image"));
  if (
    evidence.sha256 !== image.sha256 ||
    evidence.baseline !== image.baseline ||
    evidence.pins.length !== image.files.length
  )
    throw new FolderFault("stale");
  return { ...evidence, ...image };
}
