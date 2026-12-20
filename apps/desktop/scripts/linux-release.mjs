// Detached Linux signatures accompany the canonical release. Each one
// authorizes exactly one package kind, version and set of final bytes.
import { createHash, createPublicKey, verify } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { basename, join } from "node:path";
import { gunzipSync, zstdDecompressSync } from "node:zlib";
import { z } from "zod";

import { checkAppImage } from "../src/main/linux-release.ts";
import { measureReleaseAsset, releaseLayout, verifyReleaseFeed } from "../src/main/release-proof.ts";

const purpose = "ocw/desktop-linux-package/v1";
const kinds = ["appimage", "deb"];
const limit = 2 * 1024 * 1024;
const Envelope = z.strictObject({
  schema: z.literal(1),
  kind: z.enum(kinds),
  release: z.string().max(8192),
  signature: z
    .string()
    .length(86)
    .regex(/^[A-Za-z0-9_-]+$/),
});

function check(value) {
  if (!value) throw new Error("Linux package verification failed");
}

function read(fd, position, length) {
  check(Number.isSafeInteger(length) && length > 0 && length <= limit);
  const bytes = Buffer.alloc(length);
  for (let offset = 0; offset < length; ) {
    const count = readSync(fd, bytes, offset, length - offset, position + offset);
    check(count);
    offset += count;
  }
  return bytes;
}

// Read only the Debian control metadata. Never extract, execute or install
// a package member. Both compressed input and decoded output have a hard cap.
function checkControl(bytes, version) {
  check(bytes.length % 512 === 0 && bytes.length <= limit);
  let found = false;
  for (let offset = 0; offset + 512 <= bytes.length; ) {
    const header = bytes.subarray(offset, offset + 512);
    if (header.every((n) => n === 0)) {
      check(bytes.subarray(offset).every((n) => n === 0));
      break;
    }
    const field = (at, length) =>
      header
        .toString("latin1", at, at + length)
        .split("\0")[0]
        .trim();
    const octal = (at, length) => {
      const value = field(at, length);
      check(/^[0-7]+$/.test(value));
      return Number.parseInt(value, 8);
    };
    const sum = header.reduce((s, c, i) => s + (i >= 148 && i < 156 ? 32 : c), 0);
    check(sum === octal(148, 8));
    const size = octal(124, 12);
    offset += 512;
    check(offset + size <= bytes.length);
    if (["control", "./control"].includes(field(0, 100))) {
      check(!found && (header[156] === 0 || header[156] === 48) && !field(345, 155));
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(offset, offset + size));
      const single = (key, value) => {
        const rows = text.split("\n").filter((line) => line.toLowerCase().startsWith(`${key}:`));
        check(rows.length === 1 && rows[0].slice(key.length + 1).trim() === value);
      };
      single("architecture", "amd64");
      single("version", version);
      found = true;
    }
    offset += Math.ceil(size / 512) * 512;
  }
  check(found);
}

function checkDeb(fd, bytes, version) {
  check(read(fd, 0, 8).toString() === "!<arch>\n");
  let at = 8;
  for (const section of ["debian-binary", "control", "data"]) {
    const head = read(fd, at, 60);
    const name = head.toString("latin1", 0, 16).trim().replace(/\/$/, "");
    const digits = head.toString("latin1", 48, 58).trim();
    check(/^\d+$/.test(digits) && head.readUInt16BE(58) === 0x600a);
    const size = Number(digits);
    at += 60;
    check(size > 0 && at + size <= bytes);
    if (section === "debian-binary") {
      check(name === section && size === 4 && read(fd, at, size).toString() === "2.0\n");
    } else if (section === "control") {
      check(/^control\.tar(?:\.gz|\.zst)?$/.test(name));
      const raw = read(fd, at, size);
      const opts = { maxOutputLength: limit };
      const control = name.endsWith(".gz")
        ? gunzipSync(raw, opts)
        : name.endsWith(".zst")
          ? zstdDecompressSync(raw, opts)
          : raw;
      checkControl(control, version);
    } else check(/^data\.tar(?:\.gz|\.xz|\.zst|\.bz2|\.lzma)?$/.test(name));
    at += size + (size % 2);
  }
  check(at === bytes);
}

function checkFormat(file, kind, asset, version) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    check(stat.isFile() && stat.nlink === 1 && stat.size === asset.size);
    if (kind === "appimage") checkAppImage(fd, stat.size, asset.blockMapSize);
    else checkDeb(fd, stat.size, version);
  } finally {
    closeSync(fd);
  }
}

export function checkLinuxPackages(root, manifest) {
  check(manifest.platform === "linux" && manifest.arch === "x64");
  for (const [index, kind] of kinds.entries()) {
    const asset = manifest.files[index];
    checkFormat(join(root, asset.name), kind, asset, manifest.version);
  }
}

// The release envelope has already been authenticated with verifyReleaseFeed.
// Derive a separate, domain-separated digest for each of its two package slots.
function request(kind, release, proof) {
  const hash = createHash("sha512").update(purpose).update("\0").update(kind).update("\0").update(release);
  return Object.freeze({ purpose, keyId: proof.keyId, digest: hash.digest("base64url") });
}

function checkSignature(row, proof, trust) {
  const input = request(row.kind, row.release, proof);
  const key = trust.keys.find((key) => key.keyId === proof.keyId);
  const der = Buffer.from(key.publicKey, "base64url");
  check(createHash("sha256").update(der).digest("hex") === proof.keyId);
  const publicKey = createPublicKey({ key: der, format: "der", type: "spki" });
  const signature = Buffer.from(row.signature, "base64url");
  check(signature.length === 64 && signature.toString("base64url") === row.signature);
  check(verify(null, Buffer.from(input.digest, "base64url"), publicKey, signature));
}

function decode(text) {
  check(typeof text === "string" && Buffer.byteLength(text) <= 16384);
  const row = Envelope.parse(JSON.parse(text));
  check(JSON.stringify(row) === text);
  return row;
}

export async function signLinuxPackages(proof, release, trust, signer, unchanged) {
  const outputs = [];
  for (const [index, kind] of kinds.entries()) {
    unchanged();
    check(Date.now() < proof.expiresAt);
    const signature = await signer(request(kind, release, proof));
    unchanged();
    const row = Envelope.parse({ schema: 1, kind, release, signature });
    checkSignature(row, proof, trust);
    outputs.push(Object.freeze({ name: `${proof.files[index].name}.sig`, text: JSON.stringify(row) }));
  }
  return Object.freeze(outputs);
}

export function inspectLinuxSignatures(proof, release, trust, signatures) {
  check(signatures.length === kinds.length);
  for (const [index, kind] of kinds.entries()) {
    const row = decode(signatures[index]);
    check(row.kind === kind && row.release === release);
    checkSignature(row, proof, trust);
  }
}

// Reconstruct the exact feed fields from a standalone signature. The public
// key, requested version, package kind and local file are independent inputs.
export async function verifyLinuxFile(file, kind, version, text, trust) {
  const row = decode(text);
  const layout = releaseLayout(version, "linux");
  check(row.kind === kind && basename(file) === layout.payloads[kinds.indexOf(kind)]);
  const manifest = JSON.parse(row.release).manifest;
  const files = manifest.files.slice(0, 2).map(({ name, ...asset }) => ({ url: name, ...asset }));
  const proof = verifyReleaseFeed(
    { version, path: layout.primary, sha512: files[0].sha512, files, ocwReleaseProof: row.release },
    { platform: "linux", arch: "x64", expectedVersion: version },
    trust,
  );
  checkSignature(row, proof, trust);
  const expected = proof.files[kinds.indexOf(kind)];
  const { asset, unchanged } = await measureReleaseAsset(file);
  check(expected.name === asset.name && expected.size === asset.size && expected.sha512 === asset.sha512);
  checkFormat(file, kind, expected, version);
  check(unchanged() && Date.now() < proof.expiresAt);
}
