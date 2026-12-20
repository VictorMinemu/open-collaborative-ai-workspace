// ADR-0084. Shared by the main process and the offline release inspector.
// Nothing in an update response, environment or cache can add a publisher.
import { createHash, verify } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  unlinkSync,
} from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import type { DownloadedUpdateHelper } from "electron-updater/out/DownloadedUpdateHelper";
import { z } from "zod";

import {
  approvedReleaseKey,
  compareVersions,
  KeyId,
  PRODUCTION_RELEASE_POLICY,
  Time,
  Version,
} from "./release-policy.ts";

export const PRODUCTION_RELEASE_TRUST = PRODUCTION_RELEASE_POLICY.trust;

const denied = () => new Error("release verification failed");
function requireProof(ok: unknown): asserts ok {
  if (!ok) throw denied();
}
const Platform = z.enum(["darwin", "win32", "linux"]);
const Size = z
  .number()
  .int()
  .positive()
  .max(8 * 1024 ** 3);
const Sha512 = z
  .string()
  .length(88)
  .refine((s) => {
    const bytes = Buffer.from(s, "base64");
    return bytes.length === 64 && bytes.toString("base64") === s;
  });
const unpadded = (length: number) =>
  z
    .string()
    .length(Math.ceil((length * 8) / 6))
    .refine((s) => {
      const bytes = Buffer.from(s, "base64url");
      return bytes.length === length && bytes.toString("base64url") === s;
    });

const Name = z
  .string()
  .max(128)
  .regex(/^OCW-v[A-Za-z0-9._-]+$/);
const Asset = z.strictObject({
  name: Name,
  size: Size,
  sha512: Sha512,
  blockMapSize: Size.optional(),
});
const Manifest = z.strictObject({
  schema: z.literal(1),
  product: z.literal("dev.ocw.desktop"),
  channel: z.literal("stable"),
  algorithm: z.literal("Ed25519"),
  keyId: KeyId,
  platform: Platform,
  arch: z.enum(["x64", "arm64"]),
  version: Version,
  issuedAt: Time,
  expiresAt: Time,
  files: z.array(Asset).min(3).max(5),
});
const Envelope = z.strictObject({ manifest: Manifest, signature: unpadded(64) });
const Feed = z.strictObject({
  version: Version,
  tag: z.string().max(32).optional(),
  files: z
    .array(z.strictObject({ url: Name, sha512: Sha512, size: Size, blockMapSize: Size.optional() }))
    .min(1)
    .max(2),
  path: Name,
  sha512: Sha512,
  ocwReleaseProof: z.string().max(8192),
  // GitHub adds these for display. They never select or authorize a file.
  releaseName: z.string().nullable().optional(),
  releaseNotes: z.string().nullable().optional(),
  releaseDate: z.union([z.string(), z.date()]).optional(),
});
type Metadata = z.infer<typeof Manifest>;

/** The order of these names is part of the signed format. AppImage blockmaps
 * are embedded. The DMG and Debian package are separate manual downloads. */
export function releaseLayout(version: string, platform: string) {
  requireProof(Version.safeParse(version).success && Platform.safeParse(platform).success);
  const stem = `OCW-v${version}`;
  const mac = platform === "darwin";
  const win = platform === "win32";
  const target = mac ? "macos-arm64" : win ? "windows-x64" : "linux-x86_64";
  const primary = `${stem}-${target}${mac ? ".zip" : win ? "-setup.exe" : ".AppImage"}`;
  const payloads = win ? [primary] : [primary, `${stem}-${mac ? "macos-arm64.dmg" : "linux-amd64.deb"}`];
  return {
    arch: mac ? "arm64" : "x64",
    primary,
    payloads,
    names: [
      ...payloads,
      ...(mac || win ? payloads.map((name) => `${name}.blockmap`) : []),
      `${stem}-${target}.resources.json`,
    ],
  };
}

function checkedManifest(input: unknown): Metadata {
  const result = Manifest.safeParse(input);
  requireProof(result.success);
  const data = result.data;
  const layout = releaseLayout(data.version, data.platform);
  requireProof(data.arch === layout.arch && data.files.length === layout.names.length);
  requireProof(data.issuedAt < data.expiresAt && data.expiresAt - data.issuedAt <= 31 * 86400_000);
  for (const [i, file] of data.files.entries()) {
    requireProof(file.name === layout.names[i]);
    if (file.blockMapSize !== undefined)
      requireProof(data.platform === "linux" && i === 0 && file.blockMapSize < file.size);
  }
  return data;
}

/** Sign only this domain-separated 64-byte digest. Strict schemas construct
 * each object in declaration order. No unbounded strings enter the request. */
export function releaseDigest(input: unknown): Buffer {
  return createHash("sha512")
    .update("ocw/desktop-release/v1\0")
    .update(JSON.stringify(checkedManifest(input)), "utf8")
    .digest();
}
export function encodeReleaseProof(input: unknown, signature: unknown): string {
  const result = Envelope.safeParse({ manifest: checkedManifest(input), signature });
  requireProof(result.success);
  return JSON.stringify(result.data);
}

const UnsignedFeed = Feed.omit({ ocwReleaseProof: true });

function requireMatchingFeed(feed: z.infer<typeof UnsignedFeed>, m: Metadata) {
  requireProof(feed.version === m.version && (feed.tag === undefined || feed.tag === `v${m.version}`));
  const layout = releaseLayout(m.version, m.platform);
  requireProof(
    feed.files.length === layout.payloads.length &&
      feed.path === layout.primary &&
      feed.sha512 === m.files[0]!.sha512,
  );
  const urls = new Set(feed.files.map((file) => file.url));
  requireProof(layout.payloads.every((name) => urls.has(name)));
  for (const entry of feed.files) {
    const asset = m.files.find((file) => file.name === entry.url);
    requireProof(
      asset &&
        entry.sha512 === asset.sha512 &&
        entry.size === asset.size &&
        entry.blockMapSize === asset.blockMapSize,
    );
  }
}

/** The signer sees a bounded request only after local checks pass. A signer
 * must separately match this digest to the approved sealed deliverables. */
export function releaseSigningRequest(input: unknown, feed: unknown, trust: unknown) {
  try {
    const m = checkedManifest(input);
    approvedReleaseKey(trust, m, Date.now());
    requireMatchingFeed(UnsignedFeed.parse(feed), m);
    return Object.freeze({
      purpose: "ocw/desktop-release/v1",
      keyId: m.keyId,
      digest: releaseDigest(m).toString("base64url"),
    });
  } catch {
    throw denied();
  }
}

type Target = { platform: string; arch: string; now?: number } & (
  | { currentVersion: string; expectedVersion?: never }
  | { expectedVersion: string; currentVersion?: never }
);
const verified = new WeakSet<object>();

/** The updater supplies its installed version. The offline inspector supplies
 * the exact release it is preparing and cannot authorize a client downgrade. */
export function verifyReleaseFeed(input: unknown, target: Target, trustInput: unknown) {
  try {
    const feed = Feed.parse(input);
    const now = Time.parse(target.now ?? Date.now());
    requireProof(Buffer.byteLength(feed.ocwReleaseProof) <= 8192);
    const parsed = Envelope.parse(JSON.parse(feed.ocwReleaseProof));
    const m = checkedManifest(parsed.manifest);
    requireProof(JSON.stringify(parsed) === feed.ocwReleaseProof);
    requireProof(target.arch === m.arch && target.platform === m.platform);
    if ("currentVersion" in target)
      requireProof(compareVersions(m.version, Version.parse(target.currentVersion)) > 0);
    else requireProof(m.version === target.expectedVersion);

    const publicKey = approvedReleaseKey(trustInput, m, now);
    requireProof(verify(null, releaseDigest(m), publicKey, Buffer.from(parsed.signature, "base64url")));

    requireMatchingFeed(feed, m);
    const proof = Object.freeze({
      ...m,
      files: Object.freeze(m.files.map((file) => Object.freeze(file))),
    });
    verified.add(proof);
    return proof;
  } catch {
    throw denied();
  }
}

export type VerifiedRelease = ReturnType<typeof verifyReleaseFeed>;

/** Hash a bounded, regular file through one descriptor. A changed directory
 * entry or an incomplete read invalidates the measurement. */
export async function measureReleaseAsset(path: string) {
  try {
    const name = Name.parse(basename(path));
    requireProof(isAbsolute(path));
    const canonical = await realpath(path);
    const entry = await lstat(path, { bigint: true });
    requireProof(entry.isFile() && entry.nlink === 1n && entry.ino !== 0n);
    const size = Size.parse(Number(entry.size));
    const matches = (s: typeof entry) =>
      s.isFile() &&
      s.nlink === 1n &&
      s.dev === entry.dev &&
      s.ino === entry.ino &&
      s.size === entry.size &&
      s.mtimeNs === entry.mtimeNs &&
      s.ctimeNs === entry.ctimeNs;
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      requireProof(matches(await file.stat({ bigint: true })));
      const hash = createHash("sha512");
      const buffer = Buffer.alloc(Math.min(size, 1024 * 1024));
      for (let at = 0; at < size; ) {
        const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, size - at), at);
        requireProof(bytesRead > 0);
        hash.update(buffer.subarray(0, bytesRead));
        at += bytesRead;
      }
      requireProof(
        matches(await file.stat({ bigint: true })) &&
          matches(await lstat(path, { bigint: true })) &&
          (await realpath(path)) === canonical,
      );
      return {
        asset: { name, size, sha512: hash.digest("base64") },
        unchanged() {
          try {
            return matches(lstatSync(path, { bigint: true }));
          } catch {
            return false;
          }
        },
      };
    } finally {
      await file.close();
    }
  } catch {
    throw denied();
  }
}

/** Read only the native downloader's current, non-elevated selection.
 * The check runs for cache hits too, before trusting an event path. */
export function selectedReleaseCache(
  base: string,
  installer: string | null,
  helper: DownloadedUpdateHelper | null,
) {
  const info = helper?.downloadedFileInfo;
  if (
    !installer ||
    !helper ||
    installer !== helper.file ||
    helper.packageFile !== null ||
    info?.isAdminRightsRequired !== false
  )
    return null;
  return Object.freeze({
    base,
    cacheDir: helper.cacheDir,
    pending: helper.cacheDirForPendingUpdate,
    file: installer,
    name: info.fileName,
    sha512: info.sha512,
  });
}

type Selection = ReturnType<typeof selectedReleaseCache>;

function directoryIdentity(dir: string) {
  const entry = lstatSync(dir, { bigint: true });
  requireProof(entry.isDirectory() && entry.ino !== 0n);
  return [entry.dev, entry.ino, realpathSync(dir)].join(":");
}

export function bindReleaseCache(select: () => Selection, file: string, proof: VerifiedRelease) {
  const first = select();
  const asset = proof.files[0];
  requireProof(
    verified.has(proof) &&
      first &&
      asset &&
      first.name === asset.name &&
      first.sha512 === asset.sha512 &&
      file === first.file &&
      isAbsolute(first.base) &&
      dirname(first.cacheDir) === first.base &&
      first.pending === join(first.cacheDir, "pending") &&
      file === join(first.pending, asset.name),
  );
  const identity = () => [first.base, first.cacheDir, first.pending].map(directoryIdentity);
  const dirs = identity();
  const original = lstatSync(file, { bigint: true });
  requireProof(original.isFile() && original.nlink === 1n && original.ino !== 0n);
  const current = () => {
    try {
      const selected = select();
      const entry = lstatSync(file, { bigint: true });
      return (
        selected !== null &&
        JSON.stringify(first) === JSON.stringify(selected) &&
        entry.isFile() &&
        entry.nlink === 1n &&
        original.dev === entry.dev &&
        original.ino === entry.ino &&
        original.ctimeNs === entry.ctimeNs &&
        original.mtimeNs === entry.mtimeNs &&
        original.size === entry.size &&
        identity().every((value, i) => value === dirs[i])
      );
    } catch {
      return false;
    }
  };
  return {
    current,
    discard() {
      // The library's clear() empties the entire pending directory. Never
      // remove a sibling, an unrecognized path or a replacement.
      try {
        if (current()) unlinkSync(file);
      } catch {
        /* The next check always measures the candidate again. */
      }
    },
  };
}

/** The last check runs synchronously in Electron's quit callback. Measure
 * through one open descriptor and compare the signed digest again. */
function matchesFinalAsset(path: string, expected: VerifiedRelease["files"][number]) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd, { bigint: true });
    requireProof(stat.isFile() && stat.nlink === 1n && stat.size === BigInt(expected.size));
    const bytes = Buffer.alloc(Math.min(expected.size, 1024 * 1024));
    const hash = createHash("sha512");
    for (let at = 0; at < expected.size; ) {
      const n = readSync(fd, bytes, 0, Math.min(bytes.length, expected.size - at), at);
      requireProof(n > 0);
      hash.update(bytes.subarray(0, n));
      at += n;
    }
    const named = lstatSync(path, { bigint: true });
    return (
      hash.digest("base64") === expected.sha512 &&
      named.dev === stat.dev &&
      named.ino === stat.ino &&
      named.ctimeNs === stat.ctimeNs &&
      named.mtimeNs === stat.mtimeNs
    );
  } finally {
    closeSync(fd);
  }
}

/** Bind only the automatic install target. Manual packages are inspected by
 * the release producer and never become an application-driven installer. */
export async function verifyReleaseFile(proof: VerifiedRelease, path: string, now = Date.now()) {
  requireProof(verified.has(proof) && proof.issuedAt <= now && now < proof.expiresAt);
  const expected = proof.files[0]!;
  requireProof(typeof path === "string" && basename(path) === expected.name);
  try {
    const parent = directoryIdentity(dirname(path));
    const { asset, unchanged } = await measureReleaseAsset(path);
    requireProof(asset.size === expected.size && asset.sha512 === expected.sha512);
    const current = (at = Date.now()) => {
      try {
        return (
          at >= proof.issuedAt &&
          at < proof.expiresAt &&
          unchanged() &&
          directoryIdentity(dirname(path)) === parent
        );
      } catch {
        return false;
      }
    };
    requireProof(current(now));
    return Object.assign(current, {
      final() {
        try {
          return current() && matchesFinalAsset(path, expected) && current();
        } catch {
          return false;
        }
      },
    });
  } catch {
    throw denied();
  }
}
