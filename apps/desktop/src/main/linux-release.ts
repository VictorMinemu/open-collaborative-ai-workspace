import { createHash } from "node:crypto";
import {
  type BigIntStats,
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import type { VerifiedRelease } from "./release-proof";

/** Verify a type-2 x86-64 AppImage on the descriptor that holds the measured bytes. */
export function checkAppImage(fd: number, size: number, blockMapSize?: number): void {
  const header = Buffer.alloc(64);
  if (
    size < header.length ||
    readSync(fd, header, 0, header.length, 0) !== header.length ||
    header.readUInt32BE() !== 0x7f454c46 ||
    header[4] !== 2 ||
    header[5] !== 1 ||
    header[6] !== 1 ||
    header[8] !== 65 ||
    header[9] !== 73 ||
    header[10] !== 2 ||
    ![2, 3].includes(header.readUInt16LE(16)) ||
    header.readUInt16LE(18) !== 62
  )
    throw new Error("AppImage verification failed");
  if (blockMapSize !== undefined) {
    const trailer = Buffer.alloc(4);
    if (
      !Number.isSafeInteger(blockMapSize) ||
      blockMapSize <= 0 ||
      size - header.length < blockMapSize + 4 ||
      readSync(fd, trailer, 0, 4, size - 4) !== 4 ||
      trailer.readUInt32BE(0) !== blockMapSize
    )
      throw new Error("AppImage verification failed");
  }
}

type Env = Readonly<Record<string, string | undefined>>;
type FileProof = VerifiedRelease["files"][number];

const assertImage: (value: unknown) => asserts value = (value) => {
  if (!value) throw new Error("AppImage verification failed");
};

function safe(action: () => boolean) {
  try {
    return action();
  } catch {
    return false;
  }
}

function entry(file: string, folder = false) {
  const stat = lstatSync(file, { bigint: true });
  assertImage(
    isAbsolute(file) &&
      realpathSync(file) === file &&
      stat.ino !== 0n &&
      process.getuid &&
      stat.uid === BigInt(process.getuid()) &&
      !(stat.mode & 0o6022n) &&
      (stat.mode & 0o100n) !== 0n &&
      (folder ? stat.isDirectory() : stat.isFile() && stat.nlink === 1n && stat.size > 0n),
  );
  return stat;
}

function same(before: BigIntStats, after: BigIntStats) {
  return (
    before.dev === after.dev &&
    before.ino === after.ino &&
    (before.isDirectory() ||
      (before.size === after.size && before.ctimeNs === after.ctimeNs && before.mtimeNs === after.mtimeNs))
  );
}

function imageFile(file: string, asset?: FileProof, measure = false) {
  const stat = entry(file);
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    assertImage(same(stat, fstatSync(fd, { bigint: true })));
    checkAppImage(fd, Number(stat.size), asset?.blockMapSize);
    if (asset && measure) {
      assertImage(BigInt(asset.size) === stat.size);
      const hash = createHash("sha512");
      const block = Buffer.alloc(Math.min(1024 * 1024, asset.size));
      for (let at = 0; at < asset.size; ) {
        const count = readSync(fd, block, 0, Math.min(block.length, asset.size - at), at);
        assertImage(count > 0);
        hash.update(block.subarray(0, count));
        at += count;
      }
      assertImage(hash.digest("base64") === asset.sha512);
    }
    assertImage(same(stat, fstatSync(fd, { bigint: true })) && same(stat, entry(file)));
    return stat;
  } finally {
    closeSync(fd);
  }
}

// APPIMAGE is an input to the native updater, never independent evidence of
// an installed AppImage. Bind it to the running app directory and recheck the
// same directory, executable and write permissions at every handoff.
export function selectAppImage(env: Env, writable: (name: string) => boolean) {
  try {
    const file = env.APPIMAGE;
    const mount = env.APPDIR;
    assertImage(
      file &&
        mount &&
        process.arch === "x64" &&
        process.platform === "linux" &&
        isAbsolute(mount) &&
        realpathSync(mount) === mount &&
        dirname(realpathSync(process.execPath)) === mount &&
        basename(file).endsWith(".AppImage"),
    );
    const directory = dirname(file);
    const parent = entry(directory, true);
    const original = imageFile(file);
    const current = () =>
      safe(() => {
        const folder = entry(directory, true),
          installed = entry(file);
        return (
          process.env.APPIMAGE === file &&
          env.APPIMAGE === file &&
          process.env.APPDIR === mount &&
          env.APPDIR === mount &&
          !process.env.APPIMAGE_EXTRACT_AND_RUN &&
          same(parent, folder) &&
          same(original, installed) &&
          (folder.mode & 0o200n) !== 0n &&
          (installed.mode & 0o200n) !== 0n &&
          writable(directory) &&
          writable(file)
        );
      });
    return current() ? { file, directory, current } : null;
  } catch {
    return null;
  }
}
export type AppImageTarget = NonNullable<ReturnType<typeof selectAppImage>>;

export function selectImageDownload(
  target: AppImageTarget,
  cacheRoot: string,
  file: string,
  release: VerifiedRelease,
) {
  const asset = release.files[0];
  assertImage(
    asset &&
      release.platform === "linux" &&
      release.arch === "x64" &&
      asset.name === `OCW-v${release.version}-linux-x86_64.AppImage` &&
      target.current(),
  );
  const pending = dirname(file);
  const cache = dirname(pending);
  assertImage(
    dirname(cache) === cacheRoot && basename(pending) === "pending" && basename(file) === asset.name,
  );
  const base = entry(cacheRoot, true),
    dir = entry(cache, true),
    pendingDir = entry(pending, true);
  const saved = imageFile(file, asset);
  const destination = /\d+\.\d+\.\d+/.test(basename(target.file))
    ? join(target.directory, asset.name)
    : target.file;
  const current = () =>
    safe(
      () =>
        target.current() &&
        same(base, entry(cacheRoot, true)) &&
        same(dir, entry(cache, true)) &&
        same(pendingDir, entry(pending, true)) &&
        same(saved, entry(file)) &&
        (destination === target.file || !lstatSync(destination, { throwIfNoEntry: false })),
    );
  assertImage(current());
  return { target, asset, file, destination, current };
}
export type ImageDownload = ReturnType<typeof selectImageDownload>;

// Stage beside the installed file so a cache on another volume needs no shell
// or privileged helper. The old version remains available until launch starts.
// A custom name needs a private backup before its atomic replacement.
export function publishAppImage(
  image: ImageDownload,
  authorized: () => boolean,
  launch?: (file: string) => Promise<boolean>,
): boolean {
  const { target, file, destination, current, asset } = image;
  const custom = destination === target.file;
  let dir: string | undefined;
  let previous: BigIntStats | undefined;
  let published: BigIntStats | undefined;
  let work: BigIntStats | undefined;
  let swapped = false;
  const finish = (ok: boolean) => {
    try {
      if (!dir || !work || !same(work, entry(dir, true))) return;
      if (swapped) {
        // Leave the original (or its private backup) intact if a different
        // process replaced the destination while the app was starting.
        if (!published || !same(published, entry(destination))) return;
        if (ok) {
          if (!custom && target.current()) unlinkSync(target.file);
        } else if (custom) {
          const fallback = join(dir, "previous");
          if (!previous || !same(previous, entry(fallback))) return;
          renameSync(fallback, target.file);
        } else unlinkSync(destination);
      }
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Cleanup cannot authorize another start or delete a changed target.
    }
  };
  try {
    assertImage(current() && authorized());
    dir = mkdtempSync(join(target.directory, ".ocw-update-"));
    work = entry(dir, true);
    const fresh = join(dir, "next");
    const flags = constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE;
    copyFileSync(file, fresh, flags);
    chmodSync(fresh, 0o700);
    if (custom) {
      const backup = join(dir, "previous");
      copyFileSync(target.file, backup, flags);
      previous = imageFile(backup);
    }
    const staged = imageFile(fresh, asset, true);
    assertImage(authorized() && current() && same(work, entry(dir, true)) && same(staged, entry(fresh)));
    if (custom) renameSync(fresh, destination);
    else {
      // Never overwrite a neighboring version, even if it appeared mid-copy.
      linkSync(fresh, destination);
      unlinkSync(fresh);
    }
    swapped = true;
    const observed = entry(destination);
    assertImage(staged.dev === observed.dev && staged.ino === observed.ino);
    published = observed;
    assertImage(same(observed, imageFile(destination, asset, true)));
    if (!launch) finish(true);
    else void launch(destination).then(finish, () => finish(false));
    return true;
  } catch {
    finish(false);
    return false;
  }
}
