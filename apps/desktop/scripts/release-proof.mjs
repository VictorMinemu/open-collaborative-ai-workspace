// ADR-0084. Local assembly and read-only inspection share the client's verifier.
// No signing key, signer endpoint, publication or test-mode CLI lives here.
import { constants, lstatSync, readdirSync } from "node:fs";
import { open } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import {
  encodeReleaseProof,
  measureReleaseAsset,
  releaseLayout,
  releaseSigningRequest,
  verifyReleaseFeed,
} from "../src/main/release-proof.ts";
import { checkLinuxPackages, inspectLinuxSignatures, signLinuxPackages } from "./linux-release.mjs";

const require = createRequire(import.meta.url);
const yaml = createRequire(require.resolve("electron-updater"))("js-yaml");
const names = { darwin: "latest-mac.yml", win32: "latest.yml", linux: "latest-linux.yml" };
const limit = 64 * 1024;
const denied = () => new Error("release verification failed");
function check(value) {
  if (!value) throw denied();
}

/** Only the exact target's update files may coexist in the staging directory.
 * Leave builder diagnostics and unpacked application folders out of the feed. */
export function checkTargetInventory(release, expected) {
  const remaining = new Set(expected);
  check(remaining.size === expected.length);
  for (const entry of readdirSync(release, { withFileTypes: true })) {
    if (remaining.delete(entry.name)) {
      const stat = lstatSync(join(release, entry.name));
      check(entry.isFile() && stat.isFile() && stat.nlink === 1 && stat.size > 0);
    } else {
      check(!/^(?:ocw-|latest)|\.(?:resources\.json|zip|dmg|exe|deb|appimage|blockmap)$/i.test(entry.name));
    }
  }
  check(!remaining.size);
}

function context(options, final = false) {
  const { platform, arch, version } = options;
  const layout = releaseLayout(version, platform);
  check(layout.arch === arch);
  const root = resolve(options.release);
  const name = names[platform];
  const sidecars = final && platform === "linux" ? layout.payloads.map((file) => `${file}.sig`) : [];
  const expected = [name, ...layout.names, ...sidecars];
  const dir = lstatSync(root, { bigint: true });
  check(dir.isDirectory() && dir.ino !== 0n);
  const inventory = () => {
    const current = lstatSync(root, { bigint: true });
    check(current.isDirectory() && current.dev === dir.dev && current.ino === dir.ino);
    checkTargetInventory(root, expected);
  };
  inventory();
  return {
    platform,
    arch,
    version,
    root,
    name,
    layout,
    inventory,
    sidecars,
    trust: structuredClone(options.trust),
  };
}

function parse(text) {
  check(Buffer.byteLength(text) <= limit);
  const feed = yaml.load(text, { schema: yaml.JSON_SCHEMA });
  check(feed && typeof feed === "object" && !Array.isArray(feed));
  return feed;
}

export async function readReleaseMetadata(path) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat({ bigint: true });
    check(stat.isFile() && stat.nlink === 1n && stat.size > 0n && stat.size <= BigInt(limit));
    const bytes = Buffer.alloc(Number(stat.size));
    for (let offset = 0; offset < bytes.length; ) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      check(bytesRead);
      offset += bytesRead;
    }
    const unchanged = () => {
      const named = lstatSync(path, { bigint: true });
      check(
        named.isFile() &&
          named.nlink === 1n &&
          named.dev === stat.dev &&
          named.ino === stat.ino &&
          named.size === stat.size &&
          named.ctimeNs === stat.ctimeNs &&
          named.mtimeNs === stat.mtimeNs,
      );
    };
    unchanged();
    // Keep a leading BOM visible to canonical signature verification.
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    return { text, unchanged };
  } finally {
    await handle.close();
  }
}

async function readFeed(ctx) {
  const input = await readReleaseMetadata(join(ctx.root, ctx.name));
  return { feed: parse(input.text), unchanged: input.unchanged };
}

async function measure(ctx) {
  const entries = [];
  for (const name of ctx.layout.names) entries.push(await measureReleaseAsset(join(ctx.root, name)));
  const unchanged = () => {
    ctx.inventory();
    check(entries.every((entry) => entry.unchanged()));
  };
  unchanged();
  return { files: entries.map(({ asset }) => asset), unchanged };
}

async function inspect(ctx, feed) {
  const proof = verifyReleaseFeed(
    feed,
    {
      platform: ctx.platform,
      arch: ctx.arch,
      expectedVersion: ctx.version,
    },
    ctx.trust,
  );
  const { files, unchanged } = await measure(ctx);
  for (const [i, asset] of files.entries()) {
    const signed = proof.files[i];
    check(asset.name === signed.name && asset.size === signed.size && asset.sha512 === signed.sha512);
  }
  if (ctx.platform === "linux") checkLinuxPackages(ctx.root, proof);
  unchanged();
  check(Date.now() < proof.expiresAt);
  return proof;
}

/** Read the serialized manifest and every final artifact, independently of
 * the release producer's in-memory measurements and signer response. */
export async function inspectRelease(options) {
  try {
    const ctx = context(options, true);
    const input = await readFeed(ctx);
    const signatures = await Promise.all(
      ctx.sidecars.map((file) => readReleaseMetadata(join(ctx.root, file))),
    );
    const proof = await inspect(ctx, input.feed);
    if (ctx.platform === "linux") {
      inspectLinuxSignatures(
        proof,
        input.feed.ocwReleaseProof,
        ctx.trust,
        signatures.map((item) => item.text),
      );
      for (const signature of signatures) signature.unchanged();
    }
    input.unchanged();
    return proof;
  } catch {
    throw denied();
  }
}

/** A protected caller supplies its authenticated signer and stages the
 * returned bytes. This module cannot overwrite a feed or publish a release. */
export async function produceRelease(options, signer) {
  try {
    const ctx = context(options);
    const { keyId, issuedAt, expiresAt } = options;
    const input = await readFeed(ctx);
    const measured = await measure(ctx);
    const manifest = {
      schema: 1,
      product: "dev.ocw.desktop",
      channel: "stable",
      algorithm: "Ed25519",
      keyId,
      platform: ctx.platform,
      arch: ctx.arch,
      version: ctx.version,
      issuedAt,
      expiresAt,
      files: measured.files.map((file) => {
        const entry = input.feed.files.find((item) => item.url === file.name);
        return entry?.blockMapSize === undefined ? file : { ...file, blockMapSize: entry.blockMapSize };
      }),
    };
    input.unchanged();
    const request = releaseSigningRequest(manifest, input.feed, ctx.trust);
    if (ctx.platform === "linux") checkLinuxPackages(ctx.root, manifest);
    measured.unchanged();
    const signature = await signer(request);
    measured.unchanged();
    const ocwReleaseProof = encodeReleaseProof(manifest, signature);
    const text = yaml.dump({ ...input.feed, ocwReleaseProof }, { noRefs: true, lineWidth: -1 });
    const proof = await inspect(ctx, parse(text));
    const unchanged = () => {
      input.unchanged();
      measured.unchanged();
      check(Date.now() < proof.expiresAt);
    };
    const signatures =
      ctx.platform === "linux"
        ? await signLinuxPackages(proof, ocwReleaseProof, ctx.trust, signer, unchanged)
        : undefined;
    unchanged();
    return Object.freeze({ name: ctx.name, yaml: text, ...(signatures ? { signatures } : {}) });
  } catch {
    throw denied();
  }
}
