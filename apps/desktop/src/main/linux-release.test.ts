import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { releaseLayout, verifyReleaseFeed } from "./release-proof";
import { appImage, manual } from "./testing-linux-release";

const version = "1.2.3";
const layout = releaseLayout(version, "linux");
const app = layout.primary;
const deb = layout.payloads[1]!;
const verifier = new URL("../../scripts/verify-linux-package.mjs", import.meta.url);

type Request = { purpose: string; keyId: string; digest: string };
type Signer = (request: Request) => Promise<string>;
type LinuxOutput = { name: string; yaml: string; signatures: readonly { name: string; text: string }[] };
type Scripts = {
  produceRelease(options: unknown, signer: Signer): Promise<LinuxOutput>;
  inspectRelease(options: unknown): Promise<unknown>;
  verifyLinuxPackage(args: string[], trust?: unknown): Promise<string>;
};
async function scripts(): Promise<Scripts> {
  const release = new URL("../../scripts/release-proof.mjs", import.meta.url);
  return { ...(await import(release.href)), ...(await import(verifier.href)) };
}

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "ocw-linux-")));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
function fixture(image = appImage(), debian = manual(), mapSize = 32) {
  const now = Date.now();
  const pair = generateKeyPairSync("ed25519");
  const der = pair.publicKey.export({ format: "der", type: "spki" });
  const keyId = createHash("sha256").update(der).digest("hex");
  const trust = {
    keys: [
      {
        role: "desktop-release",
        publicKey: der.toString("base64url"),
        keyId,
        targets: ["linux-x64"],
        fromVersion: version,
        throughVersion: version,
        notBefore: now - 1000,
        expiresAt: now + 120000,
      },
    ],
    revoked: [] as string[],
  };
  const options = {
    release: root,
    platform: "linux",
    arch: "x64",
    version,
    trust,
    keyId,
    issuedAt: now,
    expiresAt: now + 60000,
  };
  const requests: Request[] = [];
  const signer: Signer = async (request) => {
    requests.push(request);
    return sign(null, Buffer.from(request.digest, "base64url"), pair.privateKey).toString("base64url");
  };
  const files = [image, debian].map((bytes, i) => {
    const name = layout.payloads[i]!;
    writeFileSync(join(root, name), bytes);
    return {
      url: name,
      size: bytes.length,
      sha512: createHash("sha512").update(bytes).digest("base64"),
      ...(i === 0 ? { blockMapSize: mapSize } : {}),
    };
  });
  writeFileSync(join(root, layout.names[2]!), "synthetic inventory");
  const input = { version, path: app, files, sha512: files[0]!.sha512 };
  writeFileSync(join(root, "latest-linux.yml"), JSON.stringify(input));
  function stage(output: LinuxOutput) {
    writeFileSync(join(root, output.name), output.yaml);
    for (const row of output.signatures) writeFileSync(join(root, row.name), row.text);
  }
  return { options, signer, requests, trust, stage, input };
}
const args = (file = app, kind = file === app ? "appimage" : "deb") => [
  "--file",
  join(root, file),
  "--type",
  kind,
  "--version",
  version,
];

describe("independently signed Linux packages", () => {
  it("verifies both final packages independently with distinct signatures and no publishing side effects", async () => {
    const { produceRelease, inspectRelease, verifyLinuxPackage } = await scripts();
    const { options, signer, requests, stage, trust, input } = fixture();
    const output = await produceRelease(options, signer);
    expect(requests.map((r) => r.purpose)).toEqual([
      "ocw/desktop-release/v1",
      "ocw/desktop-linux-package/v1",
      "ocw/desktop-linux-package/v1",
    ]);
    expect(new Set(requests.map((r) => r.digest)).size).toBe(3);
    for (const request of requests)
      expect(request).toEqual({
        keyId: options.keyId,
        purpose: expect.any(String),
        digest: expect.stringMatching(/^[A-Za-z0-9_-]{86}$/),
      });
    expect(output.signatures.map((r) => r.name)).toEqual([`${app}.sig`, `${deb}.sig`]);
    expect(readFileSync(join(root, output.name), "utf8")).toBe(JSON.stringify(input));
    expect(JSON.stringify(output)).not.toContain(root);
    stage(output);
    const verified = await inspectRelease(options);
    const release = JSON.parse(output.signatures[0]!.text).release;
    expect(
      verifyReleaseFeed(
        { ...input, ocwReleaseProof: release },
        { platform: "linux", arch: "x64", currentVersion: "1.2.2" },
        trust,
      ),
    ).toEqual(verified);
    rmSync(join(root, output.name));
    rmSync(join(root, layout.names[2]!));
    for (const file of [app, deb]) {
      const before = readFileSync(join(root, file));
      const result = await verifyLinuxPackage(args(file), trust);
      expect(result).toBe(
        file === app ? "Verified Linux x64 AppImage" : "Verified Linux amd64 Debian package",
      );
      expect(readFileSync(join(root, file))).toEqual(before);
      await expect(verifyLinuxPackage(args(file))).rejects.toThrow(/^Linux package verification failed$/);
    }
  });

  it.each(["appimage", "deb"] as const)(
    "refuses changed %s bytes or a signature for the other package",
    async (kind) => {
      const { produceRelease, verifyLinuxPackage, inspectRelease } = await scripts();
      const { options, signer, stage, trust } = fixture();
      const output = await produceRelease(options, signer);
      stage(output);
      const file = kind === "appimage" ? app : deb;
      const target = join(root, file);
      const bytes = readFileSync(target);
      const changed = Buffer.from(bytes);
      changed[changed.length - 9] = changed[changed.length - 9]! ^ 1;
      writeFileSync(target, changed);
      await expect(verifyLinuxPackage(args(file), trust)).rejects.toThrow();
      await expect(inspectRelease(options)).rejects.toThrow();
      writeFileSync(target, bytes);
      const other = output.signatures[kind === "appimage" ? 1 : 0]!;
      writeFileSync(`${target}.sig`, other.text);
      await expect(verifyLinuxPackage(args(file), trust)).rejects.toThrow();
      await expect(inspectRelease(options)).rejects.toThrow();
      stage(output);
      rmSync(`${target}.sig`);
      await expect(verifyLinuxPackage(args(file), trust)).rejects.toThrow();
      await expect(inspectRelease(options)).rejects.toThrow();
    },
  );

  it.each(["arch", "format", "target", "version", "blockmap", "revoked", "missing"] as const)(
    "refuses %s drift before calling a signer",
    async (condition) => {
      const { produceRelease } = await scripts();
      const { options, signer, requests } = fixture(
        condition === "arch" ? appImage(183) : condition === "format" ? manual() : appImage(),
        condition === "target"
          ? manual("arm64")
          : condition === "version"
            ? manual("amd64", "1.2.2")
            : manual(),
        condition === "blockmap" ? 31 : 32,
      );
      if (condition === "revoked") options.trust.revoked.push(options.keyId);
      if (condition === "missing") options.trust.keys = [];
      await expect(produceRelease(options, signer)).rejects.toThrow(/^release verification failed$/);
      expect(requests).toHaveLength(0);
    },
  );

  it("requires the exact type, target, filename, key and canonical metadata", async () => {
    const { produceRelease, verifyLinuxPackage } = await scripts();
    const { options, signer, stage, trust } = fixture();
    const output = await produceRelease(options, signer);
    stage(output);
    const signature = output.signatures[0]!;
    const row = JSON.parse(signature.text);
    for (const bad of [
      `${signature.text} `,
      `\uFEFF${signature.text}`,
      JSON.stringify({ ...row, key: trust.keys[0] }),
      JSON.stringify({ ...row, signature: "A".repeat(86) }),
      signature.text.replace("x64", "arm64"),
      "{",
      "x".repeat(20000),
    ]) {
      writeFileSync(join(root, signature.name), bad);
      await expect(verifyLinuxPackage(args(), trust)).rejects.toThrow(/^Linux package verification failed$/);
    }
    stage(output);
    for (const bad of [
      args(app, "deb"),
      args("other.AppImage"),
      [...args(), "--version", version],
      [...args(), "--key", "any"],
      args().map((x) => (x === version ? "1.2.4" : x)),
    ]) {
      await expect(verifyLinuxPackage(bad, trust)).rejects.toThrow();
    }
    for (const bad of [
      { ...trust, keys: [] },
      { ...trust, revoked: [options.keyId] },
      { ...trust, keys: [{ ...trust.keys[0], publicKey: "A".repeat(59) }] },
    ]) {
      await expect(verifyLinuxPackage(args(), bad)).rejects.toThrow();
    }
    const result = spawnSync(process.execPath, [fileURLToPath(verifier), ...args()], {
      encoding: "utf8",
      timeout: 10000,
    });
    expect(result.status).toEqual(1);
    expect(result.stdout).toEqual("");
    expect(result.stderr.trim()).toEqual("Linux package verification failed");
  });

  it("rejects substitution during approval and invalid signer results", async () => {
    const { produceRelease } = await scripts();
    const { options, signer } = fixture();
    await expect(
      produceRelease(options, async (request) =>
        request.purpose === "ocw/desktop-release/v1" ? signer(request) : "A".repeat(86),
      ),
    ).rejects.toThrow();
    await expect(
      produceRelease(options, async (request) => {
        if (request.purpose === "ocw/desktop-linux-package/v1")
          writeFileSync(join(root, deb), "substitution");
        return signer(request);
      }),
    ).rejects.toThrow(/^release verification failed$/);
  });

  it("rejects linked metadata and regular-file substitutions", async () => {
    const { produceRelease, verifyLinuxPackage } = await scripts();
    const { options, signer, stage, trust } = fixture();
    const output = await produceRelease(options, signer);
    stage(output);
    for (const name of [app, output.signatures[0]!.name]) {
      const source = join(root, name);
      const other = join(root, "copy");
      const bytes = readFileSync(source);
      writeFileSync(other, bytes);
      rmSync(source);
      symlinkSync(other, source);
      await expect(verifyLinuxPackage(args(), trust)).rejects.toThrow();
      rmSync(source);
      writeFileSync(source, bytes);
    }
  });
});
