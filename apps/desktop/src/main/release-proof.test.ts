import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { approvedMacTeam } from "./mac-swap";
import { checkedReleasePolicy, PRODUCTION_RELEASE_POLICY } from "./release-policy";
import {
  PRODUCTION_RELEASE_TRUST,
  releaseDigest,
  verifyReleaseFeed,
  verifyReleaseFile,
} from "./release-proof";
import { PRODUCTION_WINDOWS_PUBLISHER, windowsPublisher } from "./windows-publisher";

const now = 1_800_000_000_000;
const target = { platform: "win32", arch: "x64", currentVersion: "1.2.3", now };
const name = "OCW-v1.2.4-windows-x64-setup.exe";

function fixture() {
  const pair = generateKeyPairSync("ed25519");
  const der = pair.publicKey.export({ format: "der", type: "spki" });
  const keyId = createHash("sha256").update(der).digest("hex");
  const key = {
    role: "desktop-release",
    keyId,
    publicKey: der.toString("base64url"),
    targets: ["win32-x64"],
    fromVersion: "1.2.0",
    throughVersion: "2.0.0",
    notBefore: now - 60_000,
    expiresAt: now + 600_000,
  };
  const trust = { keys: [key], revoked: [] };
  const file = (name: string, bytes: string) => ({
    name,
    size: Buffer.byteLength(bytes),
    sha512: createHash("sha512").update(bytes).digest("base64"),
  });
  const payload = file(name, "final");
  const manifest = {
    schema: 1,
    product: "dev.ocw.desktop",
    channel: "stable",
    algorithm: "Ed25519",
    keyId,
    platform: "win32",
    arch: "x64",
    version: "1.2.4",
    issuedAt: now,
    expiresAt: now + 300_000,
    files: [
      payload,
      file(`${name}.blockmap`, "blocks"),
      file("OCW-v1.2.4-windows-x64.resources.json", "resources"),
    ],
  };
  const digest = createHash("sha512")
    .update("ocw/desktop-release/v1\0")
    .update(JSON.stringify(manifest), "utf8")
    .digest();
  expect(releaseDigest(manifest)).toEqual(digest);
  const signature = sign(null, digest, pair.privateKey).toString("base64url");
  const info = {
    version: manifest.version,
    tag: "v1.2.4",
    files: [{ url: name, size: payload.size, sha512: payload.sha512 }],
    path: name,
    sha512: payload.sha512,
    ocwReleaseProof: JSON.stringify({ manifest, signature }),
  };
  return { info, manifest, signature, key, trust };
}

describe("independent desktop release trust", () => {
  it("shares immutable reviewed pins with both native checks and refuses unapproved builds", () => {
    expect(PRODUCTION_RELEASE_TRUST).toBe(PRODUCTION_RELEASE_POLICY.trust);
    expect(PRODUCTION_RELEASE_TRUST.keys).toHaveLength(0);
    expect(approvedMacTeam()).toBeUndefined();
    expect(PRODUCTION_WINDOWS_PUBLISHER).toBeNull();
    const { info, key } = fixture();
    const other = fixture();
    const windows = { name: "Synthetic Publisher", certificateSha256: "1".repeat(64) };
    const macTeam = "TEST000001";
    const keys = [{ ...key, targets: ["win32-x64", "darwin-arm64"] }, other.key];
    const policy = checkedReleasePolicy({ trust: { keys, revoked: [other.key.keyId] }, windows, macTeam });
    keys[0]!.targets.pop();
    windows.name = "Changed";
    expect(Object.isFrozen(policy.trust.keys[0]?.targets)).toBe(true);
    expect(policy.trust.keys[0]?.targets).toContain("darwin-arm64");
    expect(Object.isFrozen(policy.windows)).toBe(true);
    expect(windowsPublisher(policy.windows).name).toBe("Synthetic Publisher");
    expect(policy.macTeam).toBe(macTeam);
    expect(verifyReleaseFeed(info, target, policy.trust).keyId).toBe(key.keyId);
    expect(() => verifyReleaseFeed(other.info, target, policy.trust)).toThrow();
    expect(() => verifyReleaseFeed(info, { ...target, platform: "linux" }, policy.trust)).toThrow();
  });

  it("refuses partially approved targets and invalid pins even when another pin verifies", () => {
    const { key, info, trust } = fixture();
    const next = fixture().key;
    const windows = { name: "Test", certificateSha256: "1".repeat(64) };
    const input = { trust, windows, macTeam: null };
    for (const invalid of [
      { ...input, windows: null },
      { ...input, macTeam: "bad" },
      { ...input, macTeam: "TEST000001" },
      { ...input, windows: { ...windows, certificateSha256: "bad" } },
      { ...input, windows: { ...windows, name: "bad\nname" } },
      { ...input, trust: { ...trust, revoked: [key.keyId, key.keyId] } },
      { ...input, trust: { ...trust, keys: [{ ...key, targets: ["darwin-arm64"] }] } },
      { ...input, tool: "unreviewed" },
    ])
      expect(() => checkedReleasePolicy(invalid)).toThrow();
    for (const change of [
      { keyId: key.keyId },
      { publicKey: key.publicKey },
      { targets: ["win32-x64", "win32-x64"] },
      { targets: ["other"] },
      { expiresAt: next.notBefore },
      { fromVersion: "3.0.0" },
    ]) {
      const broken = { ...trust, keys: [key, { ...next, ...change }] };
      expect(() => checkedReleasePolicy({ ...input, trust: broken })).toThrow();
      expect(() => verifyReleaseFeed(info, target, broken)).toThrow();
    }
  });

  it("binds the independently signed release to the downloaded file", async () => {
    const { info, trust } = fixture();
    const proof = verifyReleaseFeed(info, target, trust);
    const root = mkdtempSync(join(tmpdir(), "ocw-proof-"));
    try {
      const path = join(root, name);
      writeFileSync(path, "final");
      await verifyReleaseFile(proof, path, now);
      writeFileSync(path, "other");
      await expect(verifyReleaseFile(proof, path, now)).rejects.toThrow("release verification failed");
      const renamed = join(root, "other.exe");
      writeFileSync(renamed, "final");
      await expect(verifyReleaseFile(proof, renamed, now)).rejects.toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects replacement of the cache directory even when the file inode survives", async () => {
    const { info, trust } = fixture();
    const proof = verifyReleaseFeed(info, target, trust);
    const root = mkdtempSync(join(tmpdir(), "ocw-proof-"));
    try {
      const directory = join(root, "pending");
      const retained = join(root, "retained");
      mkdirSync(directory);
      const path = join(directory, name);
      writeFileSync(path, "final");
      const current = await verifyReleaseFile(proof, path, now);
      expect(current(now)).toBe(true);
      renameSync(directory, retained);
      symlinkSync(retained, directory, "junction");
      expect(current(now)).toBe(false);
      await expect(verifyReleaseFile(proof, path, now)).rejects.toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("requires the verified release object and the complete payload on each handoff", async () => {
    const { info, trust, manifest } = fixture();
    const proof = verifyReleaseFeed(info, target, trust);
    const root = mkdtempSync(join(tmpdir(), "ocw-proof-"));
    try {
      const path = join(root, name);
      writeFileSync(path, "final");
      await expect(verifyReleaseFile(structuredClone(proof), path, now)).rejects.toThrow();
      const current = await verifyReleaseFile(proof, path, now);
      expect(current(now)).toBe(true);
      expect(current(manifest.expiresAt)).toBe(false);
      const next = join(root, "replacement");
      writeFileSync(next, "final");
      renameSync(next, path);
      expect(current(now)).toBe(false);
      writeFileSync(path, "fin");
      await expect(verifyReleaseFile(proof, path, now)).rejects.toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects mutable checksums, wrong target, replay, malformed proofs and stale metadata", () => {
    const { info, manifest, trust, signature } = fixture();
    const forged = createHash("sha512").update("other").digest("base64");
    for (const change of [
      { ocwReleaseProof: undefined },
      { sha512: forged, files: [{ ...info.files[0], sha512: forged }] },
      { files: [{ ...info.files[0], size: 99 }] },
      { files: [{ ...info.files[0], url: "../other" }] },
      { files: [...info.files, ...info.files] },
      { version: "1.2.5" },
      { tag: "v1.2.3" },
      { path: "other" },
      { packages: {} },
      { ocwReleaseProof: `${info.ocwReleaseProof} ` },
      { ocwReleaseProof: JSON.stringify({ signature, manifest }) },
      { ocwReleaseProof: JSON.stringify({ manifest, signature, extra: "value" }) },
      { ocwReleaseProof: JSON.stringify({ manifest, signature: `${signature}=` }) },
      { ocwReleaseProof: JSON.stringify({ manifest, signature: "Z".repeat(86) }) },
      { ocwReleaseProof: "a".repeat(8193) },
    ])
      expect(() => verifyReleaseFeed({ ...info, ...change }, target, trust)).toThrow();
    for (const change of [
      { platform: "darwin" },
      { arch: "arm64" },
      { currentVersion: "1.2.4" },
      { currentVersion: "1.2.5" },
      { currentVersion: "1.2.3-beta.1" },
      { now: now - 1 },
      { now: manifest.expiresAt },
      { now: Number.NaN },
    ])
      expect(() => verifyReleaseFeed(info, { ...target, ...change }, trust)).toThrow();
  });

  it("overlaps reviewed pins during rotation and enforces revocation on the signing pin", () => {
    const old = fixture();
    const next = fixture();
    const keys = [old.key, next.key];
    for (const info of [old.info, next.info]) verifyReleaseFeed(info, target, { keys, revoked: [] });
    const rotated = { keys, revoked: [old.key.keyId] };
    expect(() => verifyReleaseFeed(old.info, target, rotated)).toThrow();
    const verified = verifyReleaseFeed(next.info, target, rotated);
    expect(verified.keyId).toBe(next.key.keyId);
    expect(Object.isFrozen(verified.files[0])).toBe(true);
  });

  it("rejects noncanonical fields and tampering with each signed companion", () => {
    const { info, manifest, signature, trust } = fixture();
    for (const change of [
      { schema: 2 },
      { channel: "preview" },
      { product: "other" },
      { algorithm: "test" },
      { version: "01.2.4" },
      { version: "1.2.4-alpha" },
      { version: "1.2.4+build" },
      { expiresAt: now + 32 * 86400_000 },
      { extra: true },
      { files: manifest.files.slice(0, -1) },
      { files: manifest.files.toReversed() },
      ...manifest.files.map((_, index) => ({
        files: manifest.files.map((file, i) => (i === index ? { ...file, size: file.size + 1 } : file)),
      })),
    ]) {
      const proof = JSON.stringify({ manifest: { ...manifest, ...change }, signature });
      expect(() => verifyReleaseFeed({ ...info, ocwReleaseProof: proof }, target, trust)).toThrow();
    }
  });
  it("does not obtain trust from a feed, a different role, a duplicated pin or a revoked key", () => {
    const { info, key, trust } = fixture();
    expect(() => verifyReleaseFeed({ ...info, trust }, target, PRODUCTION_RELEASE_TRUST)).toThrow();
    expect(() => verifyReleaseFeed(info, target, PRODUCTION_RELEASE_TRUST)).toThrow();
    expect(() => verifyReleaseFeed(info, target, fixture().trust)).toThrow();
    for (const policy of [
      { keys: [] },
      { keys: [key, key] },
      { revoked: [key.keyId] },
      ...[
        { role: "evidence" },
        { role: "release-writer" },
        { targets: ["darwin-arm64"] },
        { fromVersion: "1.2.5" },
        { throughVersion: "1.2.3" },
        { expiresAt: now },
        { notBefore: now + 1 },
        { publicKey: fixture().key.publicKey },
      ].map((change) => ({ keys: [{ ...key, ...change }] })),
    ])
      expect(() => verifyReleaseFeed(info, target, { ...trust, ...policy })).toThrow();
  });
});
