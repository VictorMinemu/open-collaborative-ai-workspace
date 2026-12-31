// 07.12-01 (D-01, D-10, PD-03, PD-19): the Local Runtime as one file that runs outside this monorepo with only the
// Claude Agent SDK installed beside it. Builds once into a temp dir, then runs the file from a scratch directory with a
// scratch HOME / OCW_HOME, PATH=/usr/bin:/bin, the fake runtimes and runtime updates off (nothing real is touched).

import { type ChildProcess, execFile, execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  BUNDLE_LICENSE_ALLOWLIST,
  RUNTIME_EXTERNAL_LOCK_FILE,
  RUNTIME_EXTERNAL_LOCK_ROOT,
  RuntimeDistManifest,
  runtimeExternalFiles,
} from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type WebSocket, WebSocketServer } from "ws";
import { fixtureAuthority, spawnFixtureRuntime } from "../../../e2e/support/headless-server.js";
import { verifyCheckoutHelper } from "./checkout.js";
import type { PairingAuthority } from "./pair.js";
import { signedDeviceFixture } from "./testing-signed-device.js";
import { RUNTIME_VERSION } from "./version.js";

const PKG_ROOT = join(import.meta.dirname, "..");
const SCRIPT = join(PKG_ROOT, "scripts", "build-bundle.mjs");
const SDK = "@anthropic-ai/claude-agent-sdk";
const PLAYWRIGHT = "playwright-core";
const NODE_PTY = "@lydell/node-pty";
const pkg = JSON.parse(readFileSync(join(PKG_ROOT, "package.json"), "utf8")) as {
  version: string;
  dependencies: Record<string, string>;
};

const dirs: string[] = [];
const children: ChildProcess[] = [];
let out = "";
let bundleText = "";
let manifest: RuntimeDistManifest;

function tempDir(prefix: string): string {
  // Short names: a Unix socket path must stay under 104 bytes on macOS.
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

function run(
  file: string,
  args: string[],
  env: Record<string, string>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [file, ...args],
      { env, encoding: "utf8", timeout: 30_000 },
      (err, stdout, stderr) =>
        resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout, stderr }),
    );
  });
}

beforeAll(async () => {
  out = tempDir("ocwb-");
  await new Promise<void>((resolve, reject) => {
    execFile(process.execPath, [SCRIPT, "--out", out], { encoding: "utf8" }, (err, _stdout, stderr) =>
      err ? reject(new Error(`build failed: ${stderr}`)) : resolve(),
    );
  });
  bundleText = readFileSync(join(out, "ocw-runtime.mjs"), "utf8");
  manifest = RuntimeDistManifest.parse(JSON.parse(readFileSync(join(out, "manifest.json"), "utf8")));
}, 120_000);

afterAll(() => {
  for (const c of children.splice(0)) if (c.exitCode === null) c.kill("SIGKILL");
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const checkoutPrefix = "// OCW_CHECKOUT_HELPERS_V1 ";
function checkoutHeader(bundle: string) {
  const [, , folders, line] = bundle.split("\n", 4);
  expect(folders?.startsWith("// OCW_FOLDER_HELPERS_V1 ")).toBe(true);
  expect(line?.startsWith(checkoutPrefix)).toBe(true);
  return JSON.parse(line!.slice(checkoutPrefix.length));
}
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

it("keeps the editor launch spy exclusive to the disposable desktop smoke bundle", async () => {
  const scripts = await import(pathToFileURL(SCRIPT).href);
  const marker = "OCW_TEST_ONLY_SESSION_EDITOR_V1";
  const desktop = tempDir("smoke-app-");
  const normal = join(desktop, "ordinary");
  const staged = join(desktop, "local-runtime");
  const read = (root: string) => readFileSync(join(root, "ocw-runtime.mjs"), "utf8");
  expect(bundleText).not.toContain(marker);
  await scripts.buildBundle({ out: normal, desktop: true });
  expect(read(normal)).not.toContain(marker);
  expect(scripts.buildDesktopEditorSmoke).toBeTypeOf("function");
  await expect(scripts.buildDesktopEditorSmoke(normal)).rejects.toThrow();
  await scripts.buildDesktopEditorSmoke(staged);
  expect(read(staged)).toContain(marker);
  expect(read(normal)).not.toContain(marker);
}, 120_000);

describe("checkout helper distribution", () => {
  it("binds the host executable and its purpose beside the independently licensed bundle", async () => {
    const header = checkoutHeader(bundleText);
    expect(header).toMatchObject({ purpose: "local", source: manifest.source, license: "AGPL-3.0-only" });
    expect(header.artifacts).toHaveLength(1);
    const [{ metadata, bytes }] = header.artifacts;
    expect(manifest.checkoutHelpers).toEqual([metadata]);
    const directory = realpathSync(out);
    const executable = join(directory, metadata.basename);
    const binary = readFileSync(executable);
    expect(metadata).toEqual({
      platform: process.platform,
      arch: process.arch,
      protocol: 1,
      basename: process.platform === "win32" ? "ocw-checkout.exe" : "ocw-checkout",
      bytes: binary.length,
      sha256: hash(binary),
    });
    expect(binary.equals(Buffer.from(bytes, "base64"))).toBe(true);
    if (process.platform !== "win32") expect(lstatSync(executable).mode & 0o7777).toBe(0o500);
    const source = hash(readFileSync(join(PKG_ROOT, "native/checkout/main.c")));
    expect(header.sourceSha256).toBe(source);
    expect(await verifyCheckoutHelper(directory, metadata)).toEqual({
      executable,
      marker: `OCW_CHECKOUT_V1:${process.platform}:${process.arch}:${source}`,
    });
  });

  it("refuses missing, linked, writable, substituted and wrong-target helpers before execution", async () => {
    const [{ metadata, bytes }] = checkoutHeader(bundleText).artifacts;
    const directory = realpathSync(tempDir("checkout-copy-"));
    const entry = join(directory, metadata.basename);
    const original = join(realpathSync(out), metadata.basename);
    const refused = (row = metadata) =>
      expect(verifyCheckoutHelper(directory, row)).rejects.toThrow(/^checkout_unavailable$/);
    await refused();
    if (process.platform !== "win32") {
      symlinkSync(original, entry);
      await refused();
      unlinkSync(entry);
    }
    const put = (binary: Buffer) => writeFileSync(entry, binary, { mode: 0o500, flag: "wx" });
    put(Buffer.from(bytes, "base64"));
    await refused({ ...metadata, protocol: 2 });
    await refused({ ...metadata, basename: "ocw-folders" });
    await refused({ ...metadata, arch: process.arch === "arm64" ? "x64" : "arm64" });
    await refused({ ...metadata, bytes: metadata.bytes + 1 });
    await refused({ ...metadata, sha256: "0".repeat(64) });
    const alias = join(directory, "alias");
    linkSync(entry, alias);
    await refused();
    unlinkSync(alias);
    if (process.platform !== "win32") {
      chmodSync(entry, 0o700);
      await refused();
    }
    unlinkSync(entry);
    const damaged = Buffer.from(bytes, "base64");
    damaged.writeUInt32LE(0, 0);
    put(damaged);
    await refused();
    await refused({ ...metadata, sha256: hash(damaged) });
    unlinkSync(entry);
    const foreign = Buffer.from(bytes, "base64");
    const marker = foreign.indexOf("OCW_CHECKOUT_V1:");
    expect(marker).toBeGreaterThan(0);
    foreign.write("OCW_FOLDERS_V1:", marker);
    put(foreign);
    await refused({ ...metadata, sha256: hash(foreign) });
  });

  it("requires separate reviewed input for every service target without a host fallback", async () => {
    const failed = await run(SCRIPT, ["--out", tempDir("no-review-"), "--require-checkout-matrix"], {
      PATH: process.env.PATH ?? "",
    });
    expect(failed.code).toBe(1);
    expect(failed.stderr).toContain("reviewed checkout matrix required");
  });
});

// Deterministic file-format vectors only. These are never executed, installed or approved for release.
function serviceVectors(sourceSha256: string) {
  const artifacts = ["darwin", "linux"].flatMap((platform) =>
    ["arm64", "x64"].map((arch) => {
      const raw = Buffer.alloc(256);
      if (platform === "darwin") {
        raw.writeUInt32LE(0xfeedfacf);
        raw.writeUInt32LE(arch === "arm64" ? 0x0100000c : 0x01000007, 4);
        raw.writeUInt32LE(2, 12);
      } else {
        raw.set([0x7f, 69, 76, 70, 2, 1]);
        raw.writeUInt16LE(2, 16);
        raw.writeUInt16LE(arch === "arm64" ? 183 : 62, 18);
      }
      raw.write(`OCW_CHECKOUT_V1:${platform}:${arch}:${sourceSha256}`, 96);
      return {
        metadata: {
          platform,
          arch,
          protocol: 1,
          basename: "ocw-checkout",
          bytes: raw.length,
          sha256: hash(raw),
        },
        bytes: raw.toString("base64"),
      };
    }),
  );
  const matrix = { sourceSha256, license: "AGPL-3.0-only", artifacts };
  const review = {
    sourceSha256,
    targets: Object.fromEntries(artifacts.map(({ metadata: m }) => [`${m.platform}/${m.arch}`, m.sha256])),
  };
  return { matrix, review };
}

it("checks every service target, reviewed digest, source, size and executable family during assembly", async () => {
  const source = hash(readFileSync(join(PKG_ROOT, "native/checkout/main.c")));
  const { matrix, review } = serviceVectors(source);
  const { validateCheckoutMatrix: validate } = (await import(
    pathToFileURL(join(PKG_ROOT, "scripts/checkout-matrix.mjs")).href
  )) as {
    validateCheckoutMatrix: (matrix: unknown, review: unknown) => unknown;
  };
  expect(validate(matrix, review)).toEqual(matrix.artifacts);
  const [first, second] = matrix.artifacts;
  for (const artifacts of [
    [],
    matrix.artifacts.slice(1),
    [...matrix.artifacts, first],
    [first, ...matrix.artifacts.slice(0, 3)],
    [second, first, ...matrix.artifacts.slice(2)],
    ...[
      { protocol: 2 },
      { basename: "ocw-folders" },
      { bytes: 1048577 },
      { bytes: 255 },
      { unexpected: 1 },
    ].map((changes) => [
      { ...first, metadata: { ...first!.metadata, ...changes } },
      ...matrix.artifacts.slice(1),
    ]),
    [{ ...first, bytes: "A".repeat(1400001) }, ...matrix.artifacts.slice(1)],
  ])
    expect(() => validate({ ...matrix, artifacts }, review)).toThrow();
  expect(() =>
    validate(matrix, { ...review, targets: { ...review.targets, "linux/x64": "0".repeat(64) } }),
  ).toThrow();
  expect(() => validate({ ...matrix, license: "MIT" }, review)).toThrow();
  expect(() =>
    validate({ ...matrix, sourceSha256: "a".repeat(64) }, { ...review, sourceSha256: "a".repeat(64) }),
  ).toThrow();
  for (const at of [0, 4, 96, 130]) {
    const wrong = structuredClone(matrix);
    const row = wrong.artifacts[0]!;
    const binary = Buffer.from(row.bytes, "base64");
    binary[at] = binary[at]! ^ 1;
    row.metadata.sha256 = hash(binary);
    row.bytes = binary.toString("base64");
    expect(() =>
      validate(wrong, { ...review, targets: { ...review.targets, "darwin/arm64": row.metadata.sha256 } }),
    ).toThrow();
  }
  const dir = tempDir("checkout-matrix-");
  const input = join(dir, "input.json"),
    pins = join(dir, "pins.json");
  writeFileSync(input, JSON.stringify(matrix));
  writeFileSync(pins, JSON.stringify(review));
  const built = await run(
    SCRIPT,
    ["--out", dir, "--require-checkout-matrix", "--checkout-matrix", input, "--checkout-review", pins],
    { PATH: process.env.PATH ?? "" },
  );
  expect(built.code).toBe(1);
  expect(built.stderr).toContain("reviewed checkout");
  expect(existsSync(join(dir, "ocw-runtime.mjs"))).toBe(false);
}, 30000);

it("the Linux proof image provisions the native compiler and disables dependency scripts before fake maintenance", () => {
  const proof = readFileSync(join(PKG_ROOT, "../../scripts/runtime-update-proof.sh"), "utf8");
  const inner = proof.slice(proof.indexOf("INNER="));
  expect(inner).toMatch(/apt-get install -y --no-install-recommends gcc libc6-dev linux-libc-dev/);
  expect(inner.indexOf("apt-get install")).toBeLessThan(inner.indexOf("su node"));
  expect(inner).toMatch(/pnpm install --frozen-lockfile --ignore-scripts/);
  expect(inner).toMatch(/--project unit --maxWorkers 1 apps\/local-runtime\/src\/maintenance/);
  expect(inner).not.toMatch(/\b(systemctl|launchctl)\b|ocw-runtime service/);
});

it("assembles the reviewed four-target service inputs and keeps the folder payload independent", async () => {
  const evidence = join(PKG_ROOT, "native/checkout/service-inputs.json");
  const recipe = readFileSync(join(PKG_ROOT, "../api/Dockerfile"), "utf8");
  expect(recipe).toContain("COPY apps/local-runtime/native/checkout/");
  expect(recipe).toContain("--require-checkout-matrix --checkout-matrix native/checkout/service-inputs.json");
  const dir = tempDir("service-native-");
  const built = await run(
    SCRIPT,
    ["--out", dir, "--require-checkout-matrix", "--checkout-matrix", evidence],
    { PATH: process.env.PATH ?? "" },
  );
  expect(built.code, built.stderr).toBe(0);
  const file = readFileSync(join(dir, "ocw-runtime.mjs"));
  const header = checkoutHeader(file.toString());
  const matrix = JSON.parse(readFileSync(evidence, "utf8"));
  const source = hash(readFileSync(join(PKG_ROOT, "native/checkout/main.c")));
  expect(header).toMatchObject({
    purpose: "service",
    source: manifest.source,
    sourceSha256: source,
    license: "AGPL-3.0-only",
  });
  const targets = ["darwin/arm64", "darwin/x64", "linux/arm64", "linux/x64"];
  expect(matrix.targets).toHaveLength(4);
  expect(header.artifacts).toHaveLength(4);
  for (const [i, target] of targets.entries()) {
    const [platform, arch] = target.split("/");
    const row = matrix.targets[i];
    const raw = Buffer.from(row.base64, "base64");
    expect(row).toMatchObject({
      platform,
      arch,
      protocol: 1,
      sourceSha256: source,
      format: platform === "darwin" ? "mach-o64" : "elf64",
      license: "AGPL-3.0-only",
      basename: "ocw-checkout",
      sha256: hash(raw),
      bytes: raw.length,
    });
    expect(header.artifacts[i]).toEqual({
      metadata: {
        platform,
        arch,
        protocol: 1,
        basename: "ocw-checkout",
        bytes: raw.length,
        sha256: hash(raw),
      },
      bytes: row.base64,
    });
  }
  expect(existsSync(join(dir, "ocw-checkout"))).toBe(false);
  const distribution = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
  expect(distribution.sha256).toBe(hash(file));
  expect(distribution.checkoutHelpers).toEqual(
    header.artifacts.map((a: { metadata: unknown }) => a.metadata),
  );
  expect(distribution.folderHelpers).toEqual(manifest.folderHelpers);
  expect(file.subarray(0, 512).toString().split("\n")[0]).toContain("OCW_CHECKOUT_REQUIRED_V1");
  expect(distribution.bytes).toBe(file.length);
}, 30000);

describe("the runtime bundle build (07.12, D-01, D-10)", () => {
  it("writes the file and a manifest whose sha256, bytes and version match it", () => {
    const bytes = readFileSync(join(out, "ocw-runtime.mjs"));
    expect(manifest.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
    expect(manifest.bytes).toBe(bytes.length);
    expect(manifest.version).toBe(pkg.version);
    expect(manifest.file).toBe("ocw-runtime.mjs");
    expect(manifest.minNode).toBe(24);
  });

  it("pins the SDK and its peer dependencies at this package's exact versions, and never bundles the SDK", () => {
    const sdkPkg = JSON.parse(
      readFileSync(
        join(PKG_ROOT, "node_modules", "@anthropic-ai", "claude-agent-sdk", "package.json"),
        "utf8",
      ),
    ) as { peerDependencies: Record<string, string> };
    // The SDK first (the contract requires it), its peers, then the extra pins: playwright-core (07.13 PD-22), node-pty (ADR-0203).
    const expected = [SDK, ...Object.keys(sdkPkg.peerDependencies), PLAYWRIGHT, NODE_PTY].map((name) => ({
      name,
      version: pkg.dependencies[name],
    }));
    expect(manifest.external).toEqual(expected);
    expect(manifest.external.at(-2)).toEqual({ name: PLAYWRIGHT, version: "1.64.1" });
    expect(manifest.external.at(-1)).toEqual({ name: NODE_PTY, version: "1.1.0" });
    expect(manifest.bundled.map((p) => p.name)).not.toContain(SDK);
    expect(manifest.bundled.every((p) => !p.name.startsWith(SDK))).toBe(true);
    for (const p of manifest.bundled) expect(BUNDLE_LICENSE_ALLOWLIST).toContain(p.license);
    expect(bundleText).not.toContain("node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs");
  });

  it("keeps playwright-core external: in the shrinkwrap with brw's integrity, never in the file (07.13 PD-22)", async () => {
    const mod = (await import(pathToFileURL(SCRIPT).href)) as { EXTRA_EXTERNALS: string[] };
    expect(mod.EXTRA_EXTERNALS).toEqual([PLAYWRIGHT, NODE_PTY]);
    const lock = JSON.parse(readFileSync(join(out, RUNTIME_EXTERNAL_LOCK_FILE), "utf8")) as {
      packages: Record<string, { version?: string; integrity?: string; optional?: boolean }>;
    };
    expect(lock.packages[`node_modules/${PLAYWRIGHT}`]).toMatchObject({
      version: "1.64.1",
      integrity:
        "sha512-BC4s8y6SEVA6Q1rSxZTto8hI1KUI3xXlHGZgvGqP4IqPdI/a6FX9H29IDNz7vKo9l21b6LfYosScPL6M3xxyDQ==",
    });
    expect(lock.packages[`node_modules/${PLAYWRIGHT}`]?.optional).toBeUndefined();
    expect(manifest.bundled.map((p) => p.name)).not.toContain(PLAYWRIGHT);
    expect(bundleText).not.toContain("playwright-core/lib/server");
    expect(bundleText).not.toContain("node_modules/playwright-core/");
  });

  it("lists the terminal component's server builds so that `npm ci --omit=optional` keeps them (ADR-0203)", () => {
    const { packages } = JSON.parse(readFileSync(join(out, RUNTIME_EXTERNAL_LOCK_FILE), "utf8")) as {
      packages: Record<string, Record<string, unknown>>;
    };
    const builds = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"].map((t) => `${NODE_PTY}-${t}`);
    expect(packages[`node_modules/${NODE_PTY}`]).toMatchObject({
      version: "1.1.0",
      dependencies: Object.fromEntries(builds.map((name) => [name, "1.1.0"])),
    });
    expect(packages[`node_modules/${NODE_PTY}`]).not.toHaveProperty("optionalDependencies");
    for (const name of builds) {
      const entry = packages[`node_modules/${name}`];
      expect(entry, name).toMatchObject({ version: "1.1.0", integrity: expect.stringMatching(/^sha512-/) });
      for (const field of ["optional", "os", "cpu", "libc"]) expect(entry, name).not.toHaveProperty(field);
    }
    expect(Object.keys(packages).filter((loc) => loc.includes("node-pty-win32"))).toEqual([]);
    // The screen copy is ordinary JavaScript and is in the file; the native part is not.
    expect(manifest.bundled.map((p) => p.name)).toEqual(
      expect.arrayContaining(["@xterm/headless", "@xterm/addon-serialize"]),
    );
    expect(manifest.bundled.map((p) => p.name)).not.toContain(NODE_PTY);
  });

  describe("pins the whole external tree with integrity (07.12 review ME-03)", () => {
    interface LockEntry {
      name?: string;
      version?: string;
      resolved?: string;
      integrity?: string;
      optional?: boolean;
      dependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
      peerDependenciesMeta?: Record<string, { optional?: boolean }>;
    }
    const lockText = () => readFileSync(join(out, RUNTIME_EXTERNAL_LOCK_FILE), "utf8");
    const lock = () =>
      JSON.parse(lockText()) as { lockfileVersion: number; packages: Record<string, LockEntry> };
    /** What `name` resolves to from the package at `location`, through npm's nested node_modules layout. */
    const resolveIn = (packages: Record<string, LockEntry>, location: string, name: string) => {
      for (let loc = location; ; ) {
        const hit = packages[`${loc ? `${loc}/` : ""}node_modules/${name}`];
        if (hit) return hit;
        if (!loc) return undefined;
        const at = loc.lastIndexOf("/node_modules/");
        loc = at === -1 ? "" : loc.slice(0, at);
      }
    };

    it("writes npm-shrinkwrap.json, hashed in the manifest, rooted at the pins", () => {
      expect(manifest.externalLockSha256).toBe(createHash("sha256").update(lockText()).digest("hex"));
      const { lockfileVersion, packages } = lock();
      expect(lockfileVersion).toBe(3);
      expect(packages[""]).toEqual({
        name: RUNTIME_EXTERNAL_LOCK_ROOT,
        dependencies: Object.fromEntries(manifest.external.map((p) => [p.name, p.version])),
      });
    });

    it("every package has an exact version, its registry tarball and a sha512 integrity", () => {
      const { packages } = lock();
      const entries = Object.entries(packages).filter(([loc]) => loc !== "");
      // The SDK, its peers and their transitive dependencies (the MCP SDK alone pulls express, ajv, …).
      expect(entries.length).toBeGreaterThan(30);
      for (const name of ["ajv", "express", "zod-to-json-schema", "json-schema-to-ts"]) {
        expect(packages[`node_modules/${name}`], name).toBeDefined();
      }
      for (const [loc, entry] of entries) {
        expect(entry.version, loc).toMatch(/^\d+\.\d+\.\d+/);
        expect(entry.integrity, loc).toMatch(/^sha512-[A-Za-z0-9+/]+=*$/);
        const name = loc.slice(loc.lastIndexOf("node_modules/") + "node_modules/".length);
        expect(entry.resolved, loc).toBe(
          `https://registry.npmjs.org/${name}/-/${name.split("/").pop()}-${entry.version}.tgz`,
        );
      }
      for (const pin of manifest.external)
        expect(packages[`node_modules/${pin.name}`]?.version).toBe(pin.version);
    });

    it("every required dependency resolves inside the lockfile; optional platform packages are marked optional", () => {
      const { packages } = lock();
      for (const [loc, entry] of Object.entries(packages)) {
        if (loc === "" || entry.optional) continue;
        const required = [
          ...Object.keys(entry.dependencies ?? {}),
          ...Object.keys(entry.peerDependencies ?? {}).filter(
            (n) => entry.peerDependenciesMeta?.[n]?.optional !== true,
          ),
        ];
        for (const dep of required) expect(resolveIn(packages, loc, dep), `${loc} → ${dep}`).toBeDefined();
      }
      const platform = Object.entries(packages).filter(([loc]) => loc.includes(`${SDK}-`));
      expect(platform.length).toBeGreaterThan(0);
      for (const [loc, entry] of platform) expect(entry.optional, loc).toBe(true);
    });

    it("keeps the script's lockfile names equal to the contract's", async () => {
      const mod = (await import(pathToFileURL(join(PKG_ROOT, "scripts", "external-lock.mjs")).href)) as {
        EXTERNAL_LOCK_FILE: string;
        EXTERNAL_LOCK_ROOT_NAME: string;
      };
      expect(mod.EXTERNAL_LOCK_FILE).toBe(RUNTIME_EXTERNAL_LOCK_FILE);
      expect(mod.EXTERNAL_LOCK_ROOT_NAME).toBe(RUNTIME_EXTERNAL_LOCK_ROOT);
    });

    it("reads the block-style lockfile `turbo prune` writes for the image build as well as pnpm's flow style", async () => {
      const mod = (await import(pathToFileURL(join(PKG_ROOT, "scripts", "external-lock.mjs")).href)) as {
        readPnpmPackages: (
          text: string,
        ) => Map<string, { integrity?: string; os?: string[]; cpu?: string[] }>;
      };
      const flow = [
        "lockfileVersion: '9.0'",
        "packages:",
        "  '@scope/a@1.0.0':",
        "    resolution: {integrity: sha512-AAA=}",
        "    os: [darwin, linux]",
        "    cpu: [arm64]",
        "  b@2.0.0:",
        "    resolution: {integrity: sha512-BBB=}",
        "snapshots:",
        "  b@2.0.0: {}",
      ].join("\n");
      const block = [
        "lockfileVersion: '9.0'",
        "packages:",
        "  '@scope/a@1.0.0':",
        "    resolution:",
        "      integrity: sha512-AAA=",
        "    engines:",
        "      node: '>=18'",
        "    os:",
        "    - darwin",
        "    - linux",
        "    cpu:",
        "    - arm64",
        "  b@2.0.0:",
        "    resolution:",
        "      integrity: sha512-BBB=",
        "snapshots:",
        "  b@2.0.0: {}",
      ].join("\n");
      for (const text of [flow, block]) {
        const read = mod.readPnpmPackages(text);
        expect(read.get("@scope/a@1.0.0")).toMatchObject({
          integrity: "sha512-AAA=",
          os: ["darwin", "linux"],
          cpu: ["arm64"],
        });
        expect(read.get("b@2.0.0")).toMatchObject({ integrity: "sha512-BBB=" });
      }
    });
  });

  it("names the runtime, its version and its license on line 1 and ends with the third-party notices", () => {
    const first = bundleText.split("\n", 1)[0] ?? "";
    expect(first).toMatch(/^\/\/ ocw-runtime /);
    expect(first).toContain(pkg.version);
    expect(first).toContain("AGPL-3.0-only");
    const tail = bundleText.slice(bundleText.lastIndexOf("/*\n * Third-party software"));
    expect(tail).toMatch(/\*\/\n$/);
    expect(tail).toMatch(/ \* ws \d+\.\d+\.\d+ \(MIT\)/);
    expect(tail).toMatch(/ \* zod \d+\.\d+\.\d+ \(MIT\)/);
  });

  it("keeps the script's license allowlist equal to the contract's", async () => {
    const url = pathToFileURL(SCRIPT).href;
    const mod = (await import(url)) as { BUNDLE_LICENSE_ALLOWLIST: string[]; RUNTIME_BUNDLE_FILE: string };
    expect(mod.BUNDLE_LICENSE_ALLOWLIST).toEqual([...BUNDLE_LICENSE_ALLOWLIST]);
    expect(mod.RUNTIME_BUNDLE_FILE).toBe("ocw-runtime.mjs");
  });
});

/** Invoke the actual installed entry with a synthetic service operator outside the child. */
function supervised(bundle: string, env: NodeJS.ProcessEnv, authority: PairingAuthority, args: string[]) {
  const child = spawnFixtureRuntime(authority, { bundle, env, home: env.OCW_HOME!, cwd: env.HOME!, args });
  children.push(child);
  child.stderr?.resume();
  return child;
}

async function operatorCommand(
  bundle: string,
  env: NodeJS.ProcessEnv,
  authority: PairingAuthority,
  args: string[],
) {
  const proc = supervised(bundle, env, authority, args);
  let output = "";
  proc.stdout?.on("data", (data: Buffer) => {
    output += data.toString();
  });
  const deadline = setTimeout(() => proc.kill("SIGKILL"), 15000);
  try {
    const [code] = await once(proc, "close");
    if (code !== 0) throw new Error("Installed command failed");
    return JSON.parse(output);
  } finally {
    clearTimeout(deadline);
  }
}

/** A private loopback peer per device. Only a signed, resumed connection enters the race. */
async function installedPeer() {
  const api = createServer();
  const sockets = new WebSocketServer({ server: api });
  await new Promise<void>((resolve, reject) => api.once("error", reject).listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  const close = async () => {
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
    await new Promise<void>((resolve) => api.close(() => resolve()));
  };
  const identity = await signedDeviceFixture(origin, randomUUID(), randomUUID(), undefined, {
    account: userInfo().username,
    uid: process.getuid?.() ?? -1,
  }).catch(async () => {
    await close();
    throw new Error("Disposable signer unavailable");
  });
  api.on("request", (req, res) => void identity.exchange(req, res, req.url ?? ""));
  const sessions: Array<{ socket: WebSocket; localId: string }> = [];
  const results: Array<{ ok: boolean; error?: string }> = [];
  sockets.on("connection", (socket, req) => {
    const proven = identity.prove(socket, req);
    let resumed = false;
    socket.on("message", (data) => {
      const frame = JSON.parse(data.toString());
      if (!proven(frame)) return;
      if (frame.type === "hello") {
        socket.send(
          JSON.stringify({
            type: "welcome",
            deviceId: identity.binding.deviceId,
            organizationId: identity.binding.organizationId,
            resume: 1,
            eventReceipts: 1,
          }),
        );
      } else if (frame.type === "resume") {
        resumed = true;
        socket.send(JSON.stringify({ type: "resume.ack", cursors: [] }));
      } else if (
        resumed &&
        frame.type === "projects.sync" &&
        frame.projects.length === 1 &&
        !sessions.some((s) => s.socket === socket)
      ) {
        sessions.push({ socket, localId: frame.projects[0].localId });
      } else if (resumed && frame.type === "ack") {
        results.push({ ok: frame.ok, error: frame.error });
      }
    });
  });
  return { identity, sessions, results, close };
}

/** Two copies of the same installed build use distinct protected homes and one real checkout.
 * Only a repository is exclusive (ADR-0111), so the contested project is one. */
async function raceInstalledProfiles(file: string, root: string) {
  const project = join(root, "project");
  mkdirSync(project);
  execFileSync("git", ["init", "-q"], { cwd: project });
  const profiles: Awaited<ReturnType<typeof installedPeer>>[] = [];
  const workers: ChildProcess[] = [];
  const stop = async (child: ChildProcess) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const ended = once(child, "close");
    child.kill("SIGTERM");
    const force = setTimeout(() => child.kill("SIGKILL"), 12000);
    try {
      await ended;
    } finally {
      clearTimeout(force);
    }
  };
  const deadline = { timeout: 20000 };
  try {
    for (const id of ["a", "b"]) {
      const peer = await installedPeer();
      profiles.push(peer);
      const user = join(root, id);
      const env = {
        HOME: user,
        OCW_HOME: join(user, "p"),
        PATH: "/usr/bin:/bin",
        OCW_RUNTIME_FAKE: "1",
        OCW_RUNTIME_UPDATES: "off",
        OCW_SERVER_URL: peer.identity.config.serverUrl,
      };
      mkdirSync(env.OCW_HOME, { recursive: true, mode: 0o700 });
      writeFileSync(join(env.OCW_HOME, "runtime.json"), JSON.stringify(peer.identity.config), {
        mode: 0o600,
      });
      const authority = peer.identity.authority;
      await operatorCommand(file, env, authority, ["add-project", project]);
      const start = () => {
        const child = supervised(file, env, authority, ["run"]);
        child.stdout?.resume();
        workers.push(child);
        return child;
      };
      const first = start();
      await vi.waitFor(() => expect(peer.sessions.length).toBe(1), deadline);
      if (id === "a") {
        const prior = peer.sessions[0]!;
        await stop(first);
        expect(first.exitCode).toBe(0);
        start();
        await vi.waitFor(() => expect(peer.sessions.length).toBe(2), deadline);
        expect(peer.sessions[1]?.localId === prior.localId).toBe(true);
        expect(peer.sessions[1]?.socket !== prior.socket).toBe(true);
      }
      expect(existsSync(join(env.OCW_HOME, "device-token"))).toBe(false);
      expect(peer.identity.counts).toMatchObject({ proofs: id === "a" ? 2 : 1, failures: 0 });
    }
    for (const peer of profiles) {
      const { socket, localId } = peer.sessions.at(-1)!;
      socket.send(
        JSON.stringify({
          type: "command",
          id: randomUUID(),
          sessionId: randomUUID(),
          kind: "session.start",
          payload: { projectLocalId: localId, permissionMode: "plan" },
        }),
      );
    }
    await vi.waitFor(() => expect(profiles.map((p) => p.results.length)).toEqual([1, 1]), deadline);
    const results = profiles.flatMap((p) => p.results);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok)).toEqual([{ ok: false, error: "checkout_busy" }]);
  } finally {
    await Promise.all(workers.map(stop));
    await Promise.all(profiles.map((peer) => peer.close()));
  }
}

describe("the bundle outside the repository (07.12, D-01, D-10, PD-19)", () => {
  function scratch(
    withSdk: boolean,
    withPlaywright = withSdk,
  ): {
    file: string;
    env: Record<string, string>;
    ocwHome: string;
    root: string;
  } {
    // The real path, as on Linux and in an install: macOS's tmpdir is behind the /var → /private/var symlink, which
    // once hid a bundled module's "am I the main script?" guard firing for the runtime's own file (07.13-20).
    const root = realpathSync(tempDir("ocwr-"));
    const app = join(root, "app");
    mkdirSync(app);
    const file = join(app, "ocw-runtime.mjs");
    // A copy, not a symlink: Node resolves packages from the real path of the main module.
    copyFileSync(join(out, "ocw-runtime.mjs"), file);
    if (withSdk) {
      // Only the externals beside the file: the SDK and playwright-core (07.13 PD-22).
      mkdirSync(join(app, "node_modules", "@anthropic-ai"), { recursive: true });
      const real = realpathSync(join(PKG_ROOT, "node_modules", "@anthropic-ai", "claude-agent-sdk"));
      symlinkSync(real, join(app, "node_modules", "@anthropic-ai", "claude-agent-sdk"), "dir");
    }
    if (withPlaywright) {
      mkdirSync(join(app, "node_modules"), { recursive: true });
      const playwright = realpathSync(join(PKG_ROOT, "node_modules", PLAYWRIGHT));
      symlinkSync(playwright, join(app, "node_modules", PLAYWRIGHT), "dir");
    }
    const home = join(root, "u");
    const ocwHome = join(root, "h");
    mkdirSync(home);
    return {
      file,
      ocwHome,
      root,
      env: {
        HOME: home,
        OCW_HOME: ocwHome,
        PATH: "/usr/bin:/bin",
        OCW_RUNTIME_FAKE: "1",
        OCW_RUNTIME_UPDATES: "off",
      },
    };
  }

  it("runs the previous updater's version probe in its real staging layout and contests the installed checkout across profiles", async () => {
    const built = tempDir("ocw-svc-");
    const result = await run(
      SCRIPT,
      [
        "--out",
        built,
        "--require-checkout-matrix",
        "--checkout-matrix",
        join(PKG_ROOT, "native/checkout/service-inputs.json"),
      ],
      { PATH: process.env.PATH ?? "" },
    );
    expect(result.code, result.stderr).toBe(0);
    const next = RuntimeDistManifest.parse(JSON.parse(readFileSync(join(built, "manifest.json"), "utf8")));
    const previous = RuntimeDistManifest.omit({ checkoutHelpers: true }).strip().parse(next);
    expect(previous).not.toHaveProperty("checkoutHelpers");
    const s = scratch(true);
    const runtime = join(s.ocwHome, "runtime");
    const versions = join(runtime, "versions");
    const stage = join(versions, `.staging-${randomUUID()}`);
    const old = Buffer.from("// previous service\n");
    const oldDigest = hash(old);
    const oldName = `versions/${oldDigest.slice(0, 12)}`;
    mkdirSync(join(runtime, oldName), { recursive: true, mode: 0o700 });
    writeFileSync(join(runtime, oldName, "ocw-runtime.mjs"), old, { mode: 0o600 });
    writeFileSync(
      join(runtime, "install.json"),
      JSON.stringify({
        serverUrl: "https://example.test",
        version: "0.3.1",
        sha256: oldDigest,
        installedAt: new Date().toISOString(),
        nodePath: process.execPath,
      }),
      { mode: 0o600 },
    );
    symlinkSync(oldName, join(runtime, "current"));
    renameSync(join(s.root, "app"), stage);
    chmodSync(stage, 0o700);
    const file = join(stage, "ocw-runtime.mjs");
    copyFileSync(join(built, "ocw-runtime.mjs"), file);
    chmodSync(file, 0o600);
    expect(hash(readFileSync(file))).toBe(previous.sha256);
    const lock = readFileSync(join(built, RUNTIME_EXTERNAL_LOCK_FILE), "utf8");
    const files = runtimeExternalFiles(previous, lock);
    writeFileSync(join(stage, RUNTIME_EXTERNAL_LOCK_FILE), files.lock, { mode: 0o600 });
    writeFileSync(join(stage, "package.json"), files.packageJson, { mode: 0o600 });
    const folder = join(built, "ocw-folders");
    if (existsSync(folder)) copyFileSync(folder, join(stage, "ocw-folders"));
    const helper = join(stage, "ocw-checkout");
    const { OCW_HOME: ignored, ...probeEnv } = s.env;
    expect(ignored).toBe(s.ocwHome);
    const probe = (at: string, cwd: string, cmd = "version") =>
      spawnSync(process.execPath, [join(at, "ocw-runtime.mjs"), cmd], {
        cwd,
        env: probeEnv,
        encoding: "utf8",
        timeout: 15000,
      });
    expect(probe(stage, s.root).status).not.toBe(0);
    expect(existsSync(helper)).toBe(false);
    expect(probe(stage, stage, "--version").status).not.toBe(0);
    expect(existsSync(helper)).toBe(false);
    writeFileSync(join(stage, "interrupted"), "pending");
    expect(probe(stage, stage).status).not.toBe(0);
    expect(existsSync(helper)).toBe(false);
    unlinkSync(join(stage, "interrupted"));
    const lockPath = join(stage, RUNTIME_EXTERNAL_LOCK_FILE);
    renameSync(lockPath, join(s.root, "lock"));
    symlinkSync(join(s.root, "lock"), lockPath);
    expect(probe(stage, stage).status).not.toBe(0);
    expect(existsSync(helper)).toBe(false);
    unlinkSync(lockPath);
    renameSync(join(s.root, "lock"), lockPath);
    const checked = probe(stage, stage);
    expect(checked.status, checked.stderr).toBe(0);
    expect(checked.stdout).toBe(`${previous.version}\n`);
    const local = next.checkoutHelpers!.find(
      (m) => m.platform === process.platform && m.arch === process.arch,
    )!;
    expect(hash(readFileSync(helper))).toBe(local.sha256);
    expect(lstatSync(helper).mode & 0o7777).toBe(0o500);
    expect(probe(stage, stage, "run").stderr).toContain("checkout_unavailable");
    const installed = join(versions, next.sha256.slice(0, 12));
    renameSync(stage, installed);
    const currentName = join(runtime, "current");
    unlinkSync(currentName);
    symlinkSync(`versions/${next.sha256.slice(0, 12)}`, currentName);
    expect(probe(installed, installed).status).toBe(0);
    await raceInstalledProfiles(join(currentName, "ocw-runtime.mjs"), s.root);
    unlinkSync(join(installed, "ocw-checkout"));
    expect(probe(installed, installed).status).not.toBe(0);
    expect(probe(installed, installed, "run").stderr).toContain("checkout_unavailable");
    expect(existsSync(join(installed, "ocw-checkout"))).toBe(false);
  }, 60000);

  it("prints its version, runs the daemon, answers status and registers a project; SIGTERM exits 0", async () => {
    const s = scratch(true);
    for (const arg of ["version", "--version"]) {
      const r = await run(s.file, [arg], s.env);
      expect(r.code, r.stderr).toBe(0);
      expect(r.stdout).toBe(`${pkg.version}\n`);
    }

    const host = fixtureAuthority("http://127.0.0.1:4000");
    mkdirSync(s.ocwHome, { mode: 0o700, recursive: true });
    // ADR-0110: without a supervisor the service account keeps control itself, and an unsafe custody folder
    // stops the very same entry before management starts.
    const custody = join(s.ocwHome, "device-key");
    mkdirSync(custody, { mode: 0o755 });
    chmodSync(custody, 0o755);
    const locked = await run(s.file, ["run"], s.env);
    expect(locked.code).toBe(1);
    expect(locked.stderr.trim()).toBe("ocw-runtime: Protected runtime control unavailable");
    const socket = join(s.ocwHome, "runtime.sock");
    expect(existsSync(socket)).toBe(false);
    rmSync(custody, { recursive: true });
    const daemon = supervised(s.file, s.env, host, ["run"]);
    daemon.stdout?.resume();
    await vi.waitFor(() => expect(existsSync(socket)).toBe(true), { timeout: 20000 });
    const status = await operatorCommand(s.file, s.env, host, ["status"]);
    const body = status as { runtimes: { id: string }[]; paired: boolean };
    expect(body.paired).toBe(false);
    expect(body.runtimes.map((r) => r.id).sort()).toEqual(["claude-code", "codex"]);

    const project = join(s.root, "repo");
    mkdirSync(project);
    const added = await operatorCommand(s.file, s.env, host, [
      "add-project",
      project,
      "--name",
      "scratch-repo",
    ]);
    expect(added).toMatchObject({ name: "scratch-repo" });

    const exited = new Promise<number | null>((resolve) => daemon.once("exit", (code) => resolve(code)));
    daemon.kill("SIGTERM");
    expect(await exited).toBe(0);
  }, 60_000);

  it("is the 0.8.3 build and proves it loads the browser engine with only the externals beside it (07.13-20, PD-22)", async () => {
    expect(manifest.version).toBe("0.8.3");
    const s = scratch(true);
    const r = await run(s.file, ["browser-agent", "--check"], s.env);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toBe("browser-agent ok 1.64.1\n");
  }, 60_000);

  it("fails the browser check naming playwright-core when only the SDK is beside it", async () => {
    const s = scratch(true, false);
    const r = await run(s.file, ["browser-agent", "--check"], s.env);
    expect(r.code).toBe(1);
    expect(r.stdout).toBe("browser-agent failed: playwright-core is not installed\n");
    // The rest of the runtime still runs: playwright-core loads only for the browser.
    const v = await run(s.file, ["version"], s.env);
    expect(v.code, v.stderr).toBe(0);
  }, 60_000);

  it("fails naming the Claude Agent SDK when nothing is installed beside it (the SDK is not inside)", async () => {
    const s = scratch(false);
    const r = await run(s.file, ["version"], s.env);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain(SDK);
  });
});

describe("RUNTIME_VERSION under tsx", () => {
  it("is 0.0.0-dev when no build defines it", () => {
    expect(RUNTIME_VERSION).toBe("0.0.0-dev");
  });
});
