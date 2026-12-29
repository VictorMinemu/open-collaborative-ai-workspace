// scripts/check-update-manifest.mjs (07.13.1, D-03, D-04): a fake release folder per platform, with the manifest
// electron-builder writes (`latest*.yml`, real base64 sha512 and size) and the packaged `app-update.yml`. The script
// passes on a faithful folder and fails, naming the file but never the folder's absolute path, on every way a release
// can point a device at the wrong bytes.
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import {
  copyFileSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  type WriteStream,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { finished } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { markManifest, readRequiredBelow, requiredMark } from "../../scripts/required-update.mjs";
import { releaseLayout, type VerifiedRelease, verifyReleaseFeed, verifyReleaseFile } from "./release-proof";
import { isRequiredUpdate } from "./required-update";
import { appImage, manual } from "./testing-linux-release";

const SCRIPT = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "scripts",
  "check-update-manifest.mjs",
);
const VERSION = "1.2.3";
const APPIMAGE = `OCW-v${VERSION}-linux-x86_64.AppImage`;

type Platform = "darwin" | "win32" | "linux";

const LAYOUT: Record<Platform, { manifest: string; resources: string; files: string[]; extra: string[] }> = {
  darwin: {
    manifest: "latest-mac.yml",
    resources: "mac-arm64/OCW.app/Contents/Resources",
    files: [`OCW-v${VERSION}-macos-arm64.zip`, `OCW-v${VERSION}-macos-arm64.dmg`],
    extra: [`OCW-v${VERSION}-macos-arm64.zip.blockmap`],
  },
  win32: {
    manifest: "latest.yml",
    resources: "win-unpacked/resources",
    files: [`OCW-v${VERSION}-windows-x64-setup.exe`],
    extra: [`OCW-v${VERSION}-windows-x64-setup.exe.blockmap`],
  },
  linux: {
    manifest: "latest-linux.yml",
    resources: "linux-unpacked/resources",
    files: [APPIMAGE, `OCW-v${VERSION}-linux-amd64.deb`],
    extra: [],
  },
};

const APP_UPDATE = [
  "owner: VictorMinemu",
  "repo: open-collaborative-ai-workspace",
  "provider: github",
  "releaseType: release",
  "updaterCacheDirName: '@ocwdesktop-updater'",
  "",
].join("\n");

let release: string;
beforeEach(() => {
  release = mkdtempSync(join(tmpdir(), "ocw-update-manifest-"));
});
afterEach(() => {
  rmSync(release, { recursive: true, force: true });
  rmSync(`${release}.policy.json`, { force: true });
});

/** Never the repository's own policy: the next required release would change these results. */
let requiredBelow: unknown = null;
beforeEach(() => {
  requiredBelow = null;
});
function policy(): string[] {
  const file = `${release}.policy.json`;
  writeFileSync(file, JSON.stringify({ requiredBelow }));
  return ["--policy", file];
}

function sha512(bytes: Buffer): string {
  return createHash("sha512").update(bytes).digest("base64");
}

/** Writes the folder electron-builder leaves behind on `platform`; returns the manifest's path. */
function fakeRelease(
  platform: Platform,
  opts: { version?: string; urls?: string[]; signedLinux?: boolean } = {},
): string {
  const layout = LAYOUT[platform];
  const entries = layout.files.map((name, i) => {
    const bytes = opts.signedLinux
      ? i === 0
        ? appImage()
        : manual("amd64", VERSION)
      : randomBytes(4096 + i);
    writeFileSync(join(release, name), bytes);
    return { url: opts.urls?.[i] ?? name, sha512: sha512(bytes), size: bytes.length };
  });
  for (const name of layout.extra) writeFileSync(join(release, name), randomBytes(64));
  const first = entries[0];
  if (!first) throw new Error("no files");
  const yml = [
    `version: ${opts.version ?? VERSION}`,
    "files:",
    ...entries.flatMap((e) => [`  - url: ${e.url}`, `    sha512: ${e.sha512}`, `    size: ${e.size}`]),
    `path: ${first.url}`,
    `sha512: ${first.sha512}`,
    "releaseDate: '2026-11-26T10:00:00.000Z'",
    "",
  ].join("\n");
  const manifest = join(release, layout.manifest);
  writeFileSync(manifest, yml);
  mkdirSync(join(release, layout.resources), { recursive: true });
  writeFileSync(join(release, layout.resources, "app-update.yml"), APP_UPDATE);
  return manifest;
}

function appUpdatePath(platform: Platform): string {
  return join(release, LAYOUT[platform].resources, "app-update.yml");
}

/** @electron/asar, the one electron-builder packs the app with (reached through it, as the script does). */
const asar = (() => {
  const require = createRequire(SCRIPT);
  const lib = createRequire(require.resolve("electron-builder")).resolve("app-builder-lib");
  return createRequire(lib)("@electron/asar") as {
    createPackage(src: string, dest: string): Promise<WriteStream>;
  };
})();

/** Packs `app.asar` into the platform's resources with `dist/main/build-flags.json` (or nothing, with `null`). */
async function packApp(platform: Platform, flags: unknown) {
  const src = mkdtempSync(join(tmpdir(), "ocw-asar-src-"));
  try {
    mkdirSync(join(src, "dist", "main"), { recursive: true });
    writeFileSync(join(src, "dist", "main", "index.cjs"), "// main\n");
    if (flags !== null) writeFileSync(join(src, "dist", "main", "build-flags.json"), JSON.stringify(flags));
    const output = await asar.createPackage(src, join(release, LAYOUT[platform].resources, "app.asar"));
    await finished(output, { cleanup: true });
    expect(output.writableFinished).toBe(true);
  } finally {
    rmSync(src, { recursive: true, force: true });
  }
}

function check(platform: Platform, extra: string[] = [], metadataOnly = true) {
  const args = [
    SCRIPT,
    "--release",
    release,
    "--version",
    VERSION,
    "--platform",
    platform,
    ...policy(),
    ...extra,
  ];
  if (metadataOnly && !extra.includes("--release-build")) args.push("--no-seal");
  const r = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 30_000 });
  return { status: r.status, out: `${r.stdout}${r.stderr}`, stderr: r.stderr };
}

function expectNoAbsolutePath(out: string) {
  expect(out).not.toContain(release);
  expect(out).not.toContain(realpathSync(release));
}

type SigningRequest = { purpose: string; keyId: string; digest: string };
type Signer = (request: SigningRequest) => Promise<string>;
type Options = {
  release: string;
  platform: Platform;
  arch: string;
  version: string;
  keyId: string;
  issuedAt: number;
  expiresAt: number;
  trust: unknown;
};
type ReleaseTools = {
  produceRelease(
    options: Options,
    signer: Signer,
  ): Promise<{ name: string; yaml: string; signatures?: { name: string; text: string }[] }>;
  inspectRelease(options: Options): Promise<VerifiedRelease>;
};

async function releaseTools(): Promise<ReleaseTools> {
  const module = new URL("../../scripts/release-proof.mjs", import.meta.url);
  return import(module.href);
}

function signedFixture(platform: Platform) {
  const manifest = fakeRelease(platform, { signedLinux: platform === "linux" });
  const layout = releaseLayout(VERSION, platform);
  const resource = `OCW-v${VERSION}-${platform === "darwin" ? "macos-arm64" : platform === "win32" ? "windows-x64" : "linux-x86_64"}.resources.json`;
  if (platform === "darwin")
    writeFileSync(join(release, `${LAYOUT.darwin.files[1]}.blockmap`), randomBytes(64));
  writeFileSync(join(release, resource), JSON.stringify({ version: VERSION, platform, arch: layout.arch }));
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const der = publicKey.export({ type: "spki", format: "der" });
  const keyId = createHash("sha256").update(der).digest("hex");
  const now = Date.now();
  const key = {
    role: "desktop-release",
    keyId,
    publicKey: der.toString("base64url"),
    targets: [`${platform}-${layout.arch}`],
    fromVersion: "1.0.0",
    throughVersion: "2.0.0",
    notBefore: now - 60000,
    expiresAt: now + 600000,
  };
  const options = {
    release,
    platform,
    arch: layout.arch,
    version: VERSION,
    keyId,
    issuedAt: now,
    expiresAt: now + 300000,
    trust: { keys: [key], revoked: [] },
  };
  const requests: SigningRequest[] = [];
  const signer: Signer = async (request) => {
    requests.push(request);
    return sign(null, Buffer.from(request.digest, "base64url"), privateKey).toString("base64url");
  };
  return { layout, options, signer, requests, manifest, resource };
}

describe("independent release proof production and inspection", () => {
  it.each(["darwin", "win32", "linux"] as const)(
    "matches the final %s files in the inspector and the client",
    async (platform) => {
      const { produceRelease, inspectRelease } = await releaseTools();
      const { layout, options, signer, requests, manifest } = signedFixture(platform);
      const before = readFileSync(manifest, "utf8");
      const result = await produceRelease(options, signer);
      expect(result.name).toBe(LAYOUT[platform].manifest);
      expect(requests).toHaveLength(platform === "linux" ? 3 : 1);
      if (platform === "linux") {
        expect(result.signatures?.map((row) => row.name)).toEqual(
          layout.payloads.map((name) => `${name}.sig`),
        );
        for (const signature of result.signatures!)
          writeFileSync(join(release, signature.name), signature.text);
      } else expect(result.signatures).toBeUndefined();
      const request = requests[0]!;
      expect(request).toEqual({
        purpose: "ocw/desktop-release/v1",
        keyId: options.keyId,
        digest: expect.stringMatching(/^[A-Za-z0-9_-]{86}$/),
      });
      expect(Buffer.byteLength(JSON.stringify(request))).toBeLessThan(256);
      expect(readFileSync(manifest, "utf8")).toBe(before);
      expectNoAbsolutePath(result.yaml);
      writeFileSync(manifest, result.yaml);
      const inspected = await inspectRelease(options);
      expect(inspected.files.map((f) => f.name)).toEqual(layout.names);
      expect(inspected.files.map((f) => f.name)).toEqual([
        ...LAYOUT[platform].files,
        ...LAYOUT[platform].extra,
        ...(platform === "darwin" ? [`${LAYOUT.darwin.files[1]}.blockmap`] : []),
        layout.names.at(-1),
      ]);
      const require = createRequire(import.meta.url);
      const yaml = createRequire(require.resolve("electron-updater"))("js-yaml");
      const feed = { ...yaml.load(result.yaml), tag: `v${VERSION}` };
      const target = { platform, arch: layout.arch, currentVersion: "1.2.2" };
      const verified = verifyReleaseFeed(feed, target, options.trust);
      expect(verified).toEqual(inspected);
      await verifyReleaseFile(verified, join(release, layout.primary));
      for (const other of layout.names.slice(1))
        await expect(verifyReleaseFile(verified, join(release, other))).rejects.toThrow();
      expect(() => verifyReleaseFeed(feed, { ...target, arch: "wrong" }, options.trust)).toThrow();
      await expect(inspectRelease({ ...options, arch: "wrong" })).rejects.toThrow();
      await expect(inspectRelease({ ...options, trust: { keys: [], revoked: [] } })).rejects.toThrow();
      // Even well-formed local evidence cannot qualify a packaged release.
      const unsigned = check(platform);
      expect(unsigned.status).toBe(1);
      expectNoAbsolutePath(unsigned.out);
      await packApp(platform, { releaseBuild: true });
      const protectedCheck = check(platform, ["--release-build"]);
      expect(protectedCheck.status).toBe(1);
      expect(protectedCheck.stderr).toContain("independent release proof");
      expectNoAbsolutePath(protectedCheck.out);
      for (const file of layout.names) {
        const path = join(release, file);
        const original = readFileSync(path);
        const changed = Buffer.from(original);
        changed[0] = changed[0]! ^ 1;
        writeFileSync(path, changed);
        await expect(inspectRelease(options)).rejects.toThrow("release verification failed");
        writeFileSync(path, original);
      }
      const proof = JSON.parse(feed.ocwReleaseProof);
      writeFileSync(manifest, result.yaml.replace(proof.signature, "A".repeat(86)));
      await expect(inspectRelease(options)).rejects.toThrow();
    },
  );
  it("checks a response against the final files and never passes paths or raw signer failures through", async () => {
    const { produceRelease } = await releaseTools();
    const { manifest, options, signer, layout } = signedFixture("darwin");
    const before = readFileSync(manifest, "utf8");
    await expect(
      produceRelease(options, async () => {
        throw new Error(release);
      }),
    ).rejects.toThrow(/^release verification failed$/);
    await expect(produceRelease(options, async () => "A".repeat(86))).rejects.toThrow();
    await expect(
      produceRelease(options, async (request) => {
        writeFileSync(join(release, `${layout.primary}.blockmap`), "swapped");
        return signer(request);
      }),
    ).rejects.toThrow();
    expect(readFileSync(manifest, "utf8")).toBe(before);
  });
  it.each([
    "missing",
    "extra",
    "duplicate",
    "wrong-digest",
    "unsafe",
    "linked",
    "revoked",
    "expired",
    "wrong-target",
  ] as const)("rejects %s input before invoking a signer", async (kind) => {
    const { produceRelease } = await releaseTools();
    const { options, requests, signer, manifest, resource, layout } = signedFixture("linux");
    const original = readFileSync(manifest, "utf8");
    if (kind === "missing") rmSync(join(release, resource));
    if (kind === "extra") writeFileSync(join(release, "OCW-v1.2.3-linux-arm64.deb"), "extra");
    if (kind === "duplicate") writeFileSync(manifest, original.replace(layout.payloads[1]!, layout.primary));
    if (kind === "wrong-digest") writeFileSync(join(release, layout.primary), "changed");
    if (kind === "unsafe") writeFileSync(manifest, original.replace(layout.primary, "../other"));
    if (kind === "linked") linkSync(join(release, resource), join(release, "alias"));
    const input: Options = {
      ...options,
      ...(kind === "revoked" ? { trust: { ...options.trust, revoked: [options.keyId] } } : {}),
      ...(kind === "expired" ? { expiresAt: options.issuedAt - 1 } : {}),
      ...(kind === "wrong-target" ? { arch: "arm64" } : {}),
    };
    await expect(produceRelease(input, signer)).rejects.toThrow(/^release verification failed$/);
    expect(requests).toHaveLength(0);
  });
});

describe("check-update-manifest.mjs", () => {
  it("checks the additional DMG blockmap emitted by the pinned packager", () => {
    fakeRelease("darwin");
    const blockmap = join(release, `${LAYOUT.darwin.files[1]}.blockmap`);
    writeFileSync(blockmap, randomBytes(64));
    expect(check("darwin").status).toBe(0);
    writeFileSync(blockmap, "");
    expect(check("darwin").status).toBe(1);
  });

  it("labels development inspection as unsigned and refuses a duplicate or extra target", () => {
    const file = fakeRelease("linux");
    const unsigned = check("linux");
    expect(unsigned.status).toBe(0);
    expect(unsigned.out).toContain("unsigned development inspection");
    expect(readFileSync(file, "utf8")).not.toContain("ocwReleaseProof");
    const before = readFileSync(file, "utf8");
    writeFileSync(file, before.replace(LAYOUT.linux.files[1]!, APPIMAGE));
    expect(check("linux").status).toBe(1);
    writeFileSync(file, before);
    writeFileSync(join(release, "OCW-v1.2.3-linux-other.deb"), "unexpected");
    expect(check("linux").status).toBe(1);
  });
  it("the unpacked inspector refuses a substituted runtime before invoking the app", () => {
    const scripts = join(release, "scripts");
    mkdirSync(scripts);
    for (const name of ["runtime-inputs.mjs", "check-package.mjs"])
      copyFileSync(join(dirname(SCRIPT), name), join(scripts, name));
    const host = process.platform as Platform;
    const resources = join(release, "release", LAYOUT[host].resources);
    const app =
      host === "darwin"
        ? join(resources, "..", "MacOS", "OCW")
        : join(resources, "..", host === "linux" ? "ocw" : "OCW.exe");
    mkdirSync(join(resources, "runtime"), { recursive: true });
    mkdirSync(dirname(app), { recursive: true });
    writeFileSync(app, "synthetic");
    writeFileSync(join(resources, "runtime", host === "win32" ? "node.exe" : "node"), "substituted");
    const result = spawnSync(process.execPath, [join(scripts, "check-package.mjs")], {
      encoding: "utf8",
      timeout: 10000,
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("standalone runtime inspection failed");
    expectNoAbsolutePath(result.stderr);
  });
  it.each(["linux", "win32", "darwin"] as const)(
    "rejects missing verified resources for a %s native inspection",
    (platform) => {
      fakeRelease(platform);
      const r = check(platform, [], false);
      expect(r.status).toBe(1);
      expect(r.out).toContain("standalone runtime");
      expectNoAbsolutePath(r.out);
    },
  );
  it("forbids bypassing a release inspection using the metadata-only switch", async () => {
    fakeRelease("linux");
    await packApp("linux", { releaseBuild: true });
    const r = check("linux", ["--release-build", "--no-seal"]);
    expect(r.status).toBe(1);
    expect(r.out).toContain("--no-seal");
    expectNoAbsolutePath(r.out);
  });
  for (const platform of ["linux", "win32", "darwin"] as const) {
    it(`passes a faithful ${platform} release folder`, () => {
      fakeRelease(platform);
      const r = check(platform);
      expect(r.out).toContain(LAYOUT[platform].manifest);
      expect(r.status).toBe(0);
      expectNoAbsolutePath(r.out);
    });
  }

  it("never echoes a malformed platform, version or manifest field in errors", () => {
    const file = fakeRelease("linux");
    const doc = readFileSync(file, "utf8");
    writeFileSync(file, doc.replace(APPIMAGE, join(release, "other")));
    for (const extra of [["--version", release], ["--platform", release], []]) {
      const result = check("linux", extra);
      expect(result.status).toBe(1);
      expectNoAbsolutePath(result.out);
    }
  });

  it("fails when a payload byte changes (sha512)", () => {
    fakeRelease("linux");
    const file = join(release, APPIMAGE);
    const bytes = readFileSync(file);
    bytes[10] = (bytes[10] ?? 0) ^ 0xff;
    writeFileSync(file, bytes);
    const r = check("linux");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(APPIMAGE);
    expectNoAbsolutePath(r.out);
  });

  it("fails when a listed file is missing", () => {
    fakeRelease("linux");
    rmSync(join(release, APPIMAGE));
    const r = check("linux");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(APPIMAGE);
    expectNoAbsolutePath(r.out);
  });

  it("fails when the manifest's version is not the expected one", () => {
    fakeRelease("linux", { version: "1.2.4" });
    const r = check("linux");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("latest-linux.yml");
    expectNoAbsolutePath(r.out);
  });

  it("requires both detached package signatures for a protected Linux inspection", async () => {
    fakeRelease("linux");
    await packApp("linux", { releaseBuild: true });
    const result = check("linux", ["--release-build"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("independent release proof");
    expect(result.stderr).toContain("detached Linux package signatures");
    expectNoAbsolutePath(result.out);
  });

  it("refuses Windows publisher identity supplied by a feed even in diagnostic mode", () => {
    const file = fakeRelease("win32");
    expect(check("win32").out).toContain("unsigned development inspection");
    writeFileSync(file, `${readFileSync(file, "utf8")}publisherName: Synthetic Publisher\n`);
    const result = check("win32");
    expect(result.status).toBe(1);
    expect(result.out).toContain("publisherName");
    expectNoAbsolutePath(result.out);
  });

  it("requires a pinned publisher as well as release proof for protected Windows", async () => {
    fakeRelease("win32");
    await packApp("win32", { releaseBuild: true });
    const result = check("win32", ["--release-build"]);
    expect(result.status).toBe(1);
    expect(result.out).toContain("publisherName");
    expect(result.out).toContain("independent release proof");
    expectNoAbsolutePath(result.out);
  });

  it("fails when an unsigned app-update.yml names a publisherName", () => {
    fakeRelease("win32");
    writeFileSync(appUpdatePath("win32"), `${APP_UPDATE}publisherName:\n  - Someone\n`);
    const r = check("win32");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("app-update.yml");
    expect(r.stderr).toContain("publisherName");
    expectNoAbsolutePath(r.out);
  });

  it("fails when app-update.yml points at another repository", () => {
    fakeRelease("linux");
    writeFileSync(appUpdatePath("linux"), APP_UPDATE.replace("open-collaborative-ai-workspace", "a-fork"));
    const r = check("linux");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("app-update.yml");
    expectNoAbsolutePath(r.out);
  });

  for (const url of [`../${APPIMAGE}`, `sub/${APPIMAGE}`]) {
    it(`fails when a files[].url is not a plain file name (${url})`, () => {
      fakeRelease("linux", { urls: [url] });
      const r = check("linux");
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("latest-linux.yml");
      expectNoAbsolutePath(r.out);
    });
  }

  it("fails when updaterCacheDirName contains a separator", () => {
    fakeRelease("linux");
    writeFileSync(appUpdatePath("linux"), APP_UPDATE.replace("'@ocwdesktop-updater'", "'../elsewhere'"));
    const r = check("linux");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("updaterCacheDirName");
    expectNoAbsolutePath(r.out);
  });

  // Review WR-05: a tag's build must have turned the updater on; nothing else would notice a lost OCW_RELEASE_BUILD.
  it("--release-build requires proof after reading the flag and before standalone runtime inspection", async () => {
    fakeRelease("linux");
    await packApp("linux", { releaseBuild: true });
    const r = check("linux", ["--release-build"]);
    expect(r.out).toContain("release build");
    expect(r.out).toContain("independent release proof");
    expect(r.status).toBe(1);
    expect(r.out).toContain("standalone runtime");
    expectNoAbsolutePath(r.out);
  });

  for (const [what, flags] of [
    ["built without OCW_RELEASE_BUILD=1", { releaseBuild: false }],
    ["without build-flags.json", null],
    ["with a flag that is not true", { releaseBuild: "true" }],
  ] as const) {
    it(`--release-build fails for a packaged app ${what}`, async () => {
      fakeRelease("win32");
      await packApp("win32", flags);
      const r = check("win32", ["--release-build"]);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("OCW_RELEASE_BUILD");
      expectNoAbsolutePath(r.out);
    });
  }

  // ADR-0105: an unsigned GitHub release must ship with its updater on, or 0.7.x devices stop updating.
  it("--unsigned-release-build reads the unsigned flag from the packaged app", async () => {
    fakeRelease("linux");
    await packApp("linux", { releaseBuild: false, unsignedReleaseBuild: true });
    const r = check("linux", ["--unsigned-release-build"], false);
    expect(r.out).toContain("unsigned release build flag present");
    expect(r.out).not.toContain("OCW_UNSIGNED_RELEASE_BUILD=1");
    expectNoAbsolutePath(r.out);
  });

  for (const [what, flags] of [
    ["built without OCW_UNSIGNED_RELEASE_BUILD=1", { releaseBuild: false, unsignedReleaseBuild: false }],
    ["from before the flag existed", { releaseBuild: false }],
    ["without build-flags.json", null],
    ["with a protected flag as well", { releaseBuild: true, unsignedReleaseBuild: true }],
  ] as const) {
    it(`--unsigned-release-build fails for a packaged app ${what}`, async () => {
      fakeRelease("win32");
      await packApp("win32", flags);
      const r = check("win32", ["--unsigned-release-build"], false);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("OCW_UNSIGNED_RELEASE_BUILD");
      expectNoAbsolutePath(r.out);
    });
  }

  it("--unsigned-release-build and --release-build are exclusive", () => {
    fakeRelease("linux");
    const r = check("linux", ["--unsigned-release-build", "--release-build"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("exclusive");
  });

  it("--release-build fails when the packaged app.asar is missing", () => {
    fakeRelease("linux");
    const r = check("linux", ["--release-build"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("app.asar");
    expectNoAbsolutePath(r.out);
  });

  it("fails when the Windows blockmap is missing", () => {
    fakeRelease("win32");
    rmSync(join(release, `OCW-v${VERSION}-windows-x64-setup.exe.blockmap`));
    const r = check("win32");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`OCW-v${VERSION}-windows-x64-setup.exe.blockmap`);
    expectNoAbsolutePath(r.out);
  });
});

// ADR-0109: a `vX.Y.Z-staging.N` build is published with its own channel files (staging.yml, staging-mac.yml,
// staging-linux.yml) and an app-update.yml naming `channel: staging`; a stable build keeps latest*.yml and no channel.
describe("check-update-manifest.mjs staging channel (ADR-0109)", () => {
  const STAGING = "1.2.3-staging.4";
  const STAGING_FILE: Record<Platform, string> = {
    darwin: "staging-mac.yml",
    win32: "staging.yml",
    linux: "staging-linux.yml",
  };

  /** The folder a staging build leaves: release names carry the full version, the manifest is the staging one. */
  function stagingRelease(platform: Platform, opts: { manifest?: string; appUpdate?: string } = {}) {
    const layout = LAYOUT[platform];
    const rename = (name: string) => name.replace(`v${VERSION}`, `v${STAGING}`);
    const entries = layout.files.map((name, i) => {
      const bytes = randomBytes(4096 + i);
      writeFileSync(join(release, rename(name)), bytes);
      return { url: rename(name), sha512: sha512(bytes), size: bytes.length };
    });
    for (const name of layout.extra) writeFileSync(join(release, rename(name)), randomBytes(64));
    const first = entries[0];
    if (!first) throw new Error("no files");
    writeFileSync(
      join(release, opts.manifest ?? STAGING_FILE[platform]),
      [
        `version: ${STAGING}`,
        "files:",
        ...entries.flatMap((e) => [`  - url: ${e.url}`, `    sha512: ${e.sha512}`, `    size: ${e.size}`]),
        `path: ${first.url}`,
        `sha512: ${first.sha512}`,
        "releaseDate: '2026-12-21T10:00:00.000Z'",
        "",
      ].join("\n"),
    );
    mkdirSync(join(release, layout.resources), { recursive: true });
    writeFileSync(appUpdatePath(platform), opts.appUpdate ?? `${APP_UPDATE}channel: staging\n`);
  }

  function checkStaging(platform: Platform) {
    const args = [
      SCRIPT,
      "--release",
      release,
      "--version",
      STAGING,
      "--platform",
      platform,
      ...policy(),
      "--no-seal",
    ];
    const r = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 30_000 });
    return { status: r.status, out: `${r.stdout}${r.stderr}`, stderr: r.stderr };
  }

  for (const platform of ["linux", "win32", "darwin"] as const) {
    it(`passes a faithful ${platform} staging folder`, () => {
      stagingRelease(platform);
      const r = checkStaging(platform);
      expect(r.out).toContain(STAGING_FILE[platform]);
      expect(r.status).toBe(0);
      expectNoAbsolutePath(r.out);
    });
  }

  it("fails when a staging build wrote the stable manifest instead", () => {
    stagingRelease("linux", { manifest: "latest-linux.yml" });
    const r = checkStaging("linux");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("staging-linux.yml");
    expectNoAbsolutePath(r.out);
  });

  it("fails when a staging build's app-update.yml does not name the staging channel", () => {
    for (const appUpdate of [APP_UPDATE, `${APP_UPDATE}channel: latest\n`]) {
      stagingRelease("win32", { appUpdate });
      const r = checkStaging("win32");
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("channel");
      expectNoAbsolutePath(r.out);
    }
  });

  it("fails when a stable build's app-update.yml names a channel", () => {
    fakeRelease("linux");
    writeFileSync(appUpdatePath("linux"), `${APP_UPDATE}channel: staging\n`);
    const r = check("linux");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("channel");
    expectNoAbsolutePath(r.out);
  });
});

describe("required releases (ADR-0162)", () => {
  it("the published mark is exactly what the policy in Git says", () => {
    const file = fakeRelease("win32");
    const plain = readFileSync(file, "utf8");
    requiredBelow = "1.2.0";
    const missing = check("win32");
    expect(missing.status).toBe(1);
    expect(missing.out).toContain("ocwRequiredBelow must be 1.2.0");
    expectNoAbsolutePath(missing.out);
    markManifest(file, "1.2.0");
    expect(check("win32").status).toBe(0);
    writeFileSync(file, plain);
    markManifest(file, "1.1.0");
    expect(check("win32").status).toBe(1);
    requiredBelow = null;
    expect(check("win32").out).toContain("ocwRequiredBelow must be absent");
    for (const bad of ["v1.2.0", "latest", 1.2, "", "1.2.0-beta.1"]) {
      requiredBelow = bad;
      expect(check("win32").status).toBe(1);
    }
  });

  it("a release cannot require a version newer than itself; an unpublished build has no mark", () => {
    expect(requiredMark(null, VERSION)).toBeNull();
    expect(requiredMark(VERSION, VERSION, { published: true })).toBe(VERSION);
    expect(requiredMark("1.2.3-staging.2", VERSION, { published: true })).toBe("1.2.3-staging.2");
    expect(requiredMark("1.2.4", VERSION)).toBeNull();
    expect(() => requiredMark("1.2.4", VERSION, { published: true })).toThrow("newer than this release");
    expect(() => requiredMark(VERSION, "1.2.3-staging.4", { published: true })).toThrow();
  });

  it("the updater every installed app already has reads a marked manifest the same way", () => {
    const { parseUpdateInfo, getFileList } = createRequire(SCRIPT)(
      "electron-updater/out/providers/Provider",
    ) as {
      parseUpdateInfo(raw: string, name: string, url: string): Record<string, unknown>;
      getFileList(info: Record<string, unknown>): unknown;
    };
    const file = fakeRelease("linux");
    const read = () =>
      parseUpdateInfo(readFileSync(file, "utf8"), "latest-linux.yml", "https://example.test");
    const before = read();
    markManifest(file, "1.2.0");
    const { ocwRequiredBelow, ...rest } = read();
    expect(rest).toEqual(before);
    expect(getFileList(rest)).toEqual(before.files);
    expect(isRequiredUpdate({ ...rest, ocwRequiredBelow }, "1.1.9")).toBe(true);
    expect(isRequiredUpdate({ ...rest, ocwRequiredBelow }, "1.2.0")).toBe(false);
    expect(() => markManifest(file, "1.2.0")).toThrow("already marked");
  });

  it("the repository's own policy is valid", () => {
    expect(() => readRequiredBelow(join(dirname(SCRIPT), "..", "update-policy.json"))).not.toThrow();
  });
});
