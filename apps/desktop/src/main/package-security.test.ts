import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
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
import { afterEach, describe, expect, it } from "vitest";

const req = createRequire(import.meta.url);
const builder = createRequire(createRequire(req.resolve("electron-builder")).resolve("app-builder-lib"));
const asar = builder("@electron/asar") as {
  createPackage(src: string, dest: string): Promise<WriteStream>;
};
const yaml = builder("js-yaml") as { load(text: string): Record<string, unknown> };
const build = yaml.load(readFileSync(new URL("../../electron-builder.yml", import.meta.url), "utf8"));
const temp = new Set<string>();
afterEach(() => {
  for (const path of temp) rmSync(path, { recursive: true, force: true });
  temp.clear();
});

function directory() {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "ocw-package-fixture-")));
  temp.add(path);
  return path;
}

const settings = {
  runAsNode: false,
  enableNodeOptionsEnvironmentVariable: false,
  enableNodeCliInspectArguments: false,
  enableEmbeddedAsarIntegrityValidation: true,
  onlyLoadAppFromAsar: true,
};
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const targets = [
  ["darwin", "arm64", 49],
  ["win32", "x64", 49],
  ["linux", "x64", 48],
] as const;

describe("desktop package policy", () => {
  it("sets the builder's release options alongside the archive, before outer signing", () => {
    expect(build.asar).toBe(true);
    expect(build.electronFuses).toEqual(settings);
    expect(build.disableAsarIntegrity).not.toBe(true);
  });
  it.each(targets)("matches the shipped fuse readback for %s", async (platform, arch, embedded) => {
    const { checkFuses, packagePolicy } = await import("../../scripts/package-security.mjs");
    expect(packagePolicy(platform, arch)).toEqual({
      ...settings,
      enableEmbeddedAsarIntegrityValidation: platform !== "linux",
    });
    const wire = { version: "1", 0: 48, 2: 48, 3: 48, 4: embedded, 5: 49 };
    expect(() => checkFuses(wire, platform, arch)).not.toThrow();
    for (const index of [0, 2, 3, 4, 5] as const) {
      expect(() => checkFuses({ ...wire, [index]: wire[index] === 49 ? 48 : 49 }, platform, arch)).toThrow(
        "package",
      );
    }
    expect(() => checkFuses({ ...wire, version: "2" }, platform, arch)).toThrow("package");
    expect(() => checkFuses({ version: "1" }, platform, arch)).toThrow("package");
  });
  it("does not advertise unreviewed native builds", async () => {
    const { packagePolicy } = await import("../../scripts/package-security.mjs");
    expect(() => packagePolicy("linux", "arm64")).toThrow("package");
    expect(() => packagePolicy("darwin", "x64")).toThrow("package");
    expect(() => packagePolicy("win32", "arm64")).toThrow("package");
  });
});

async function fixture(main = "dist/main/index.cjs", version = "0.1.0") {
  const root = directory();
  const src = join(root, "src");
  const resources = join(root, "resources");
  mkdirSync(join(src, "dist", "main"), { recursive: true });
  mkdirSync(resources);
  writeFileSync(join(src, "package.json"), JSON.stringify({ main, version }));
  for (const [name, bytes] of Object.entries({
    "index.cjs": "// synthetic",
    "mac-swap-helper.cjs": "// standalone",
    "package-resources.json": "{}\n",
    "build-flags.json": '{"releaseBuild":false}',
  }))
    writeFileSync(join(src, "dist", "main", name), bytes);
  const archive = join(resources, "app.asar");
  const output = await asar.createPackage(src, archive);
  await finished(output, { cleanup: true });
  expect(output.writableFinished).toBe(true);
  return { resources, sha256: digest(readFileSync(archive)) };
}

describe("immutable build inputs", () => {
  it("checks the exact archive independently of the build flags on every platform", async () => {
    const { readArchive } = await import("../../scripts/package-security.mjs");
    const a = await fixture();
    const other = await fixture("dist/main/index.cjs", "0.1.1");
    const verified = readArchive(a.resources, a.sha256);
    expect(verified).toMatchObject({ version: "0.1.0", sha256: a.sha256, releaseBuild: false });
    expect(verified.manifest.toString()).toBe("{}\n");
    expect(verified.headerHash).toMatch(/^[0-9a-f]{64}$/);
    expect(() => readArchive(a.resources, other.sha256)).toThrow("package");
  });
  // ADR-0109: a Staging pre-release carries `x.y.z-staging.N`; any other pre-release is still refused.
  it("accepts a Staging build's version and refuses other pre-releases", async () => {
    const { readArchive } = await import("../../scripts/package-security.mjs");
    const staging = await fixture("dist/main/index.cjs", "0.7.5-staging.1");
    expect(readArchive(staging.resources, staging.sha256)).toMatchObject({ version: "0.7.5-staging.1" });
    for (const version of ["0.7.5-beta.1", "0.7.5-staging.01", "0.7.5-staging"]) {
      const other = await fixture("dist/main/index.cjs", version);
      expect(() => readArchive(other.resources, other.sha256), version).toThrow("package");
    }
  });
  it("requires the normal app archive entry and excludes loose alternatives", async () => {
    const { readArchive } = await import("../../scripts/package-security.mjs");
    const other = await fixture("dist/main/mac-swap-helper.cjs");
    expect(() => readArchive(other.resources, other.sha256)).toThrow("package");
    for (const name of ["app", "app.asar.unpacked", "default_app.asar", "second.asar"]) {
      const f = await fixture();
      mkdirSync(join(f.resources, name));
      expect(() => readArchive(f.resources, f.sha256)).toThrow("package");
    }
  });
});

function deployed(platform: string, arch: string, payload = "SDK") {
  const root = directory();
  const daemon = join(root, "daemon");
  const win = platform === "win32";
  const helper = win ? "ocw-checkout.exe" : "ocw-checkout";
  const deps = join(daemon, "node_modules", "sdk");
  mkdirSync(deps, { recursive: true });
  writeFileSync(join(deps, "index.js"), payload);
  const app = Buffer.from("// embedded control payload\n");
  const native = Buffer.from("synthetic helper\n");
  const row = { platform, arch, sha256: digest(native), protocol: 1 };
  writeFileSync(join(daemon, helper), native, { mode: 0o555 });
  if (!win) writeFileSync(join(daemon, "ocw-folders"), native, { mode: 0o555 });
  writeFileSync(join(daemon, "ocw-runtime.mjs"), app);
  writeFileSync(
    join(daemon, "manifest.json"),
    JSON.stringify({
      file: "ocw-runtime.mjs",
      sha256: digest(app),
      bytes: app.length,
      checkoutHelpers: [{ ...row, basename: helper, bytes: native.length }],
      folderHelpers: win ? [] : [row],
    }),
  );
  return daemon;
}

describe("resources protected by the app archive", () => {
  it.each(targets)(
    "binds the standalone input, companions and dependencies for %s",
    async (platform, arch) => {
      const { createResourceManifest, verifyResourceManifest } = await import(
        "../../scripts/package-security.mjs"
      );
      const daemon = deployed(platform, arch);
      const app = digest(Buffer.from("app"));
      const expected = createResourceManifest(daemon, platform, arch, app);
      expect(expected.toString()).not.toContain(daemon);
      expect(expected.equals(createResourceManifest(deployed(platform, arch), platform, arch, app))).toBe(
        true,
      );
      expect(() => verifyResourceManifest(daemon, platform, arch, expected, app)).not.toThrow();
      expect(() =>
        verifyResourceManifest(daemon, platform, arch, expected, digest(Buffer.from("another app"))),
      ).toThrow();
      const other = deployed(platform, arch, "new");
      expect(() => verifyResourceManifest(other, platform, arch, expected, app)).toThrow();
      const extra = deployed(platform, arch);
      writeFileSync(join(extra, "unexpected.js"), "data");
      expect(() => verifyResourceManifest(extra, platform, arch, expected, app)).toThrow();
      expect(() => verifyResourceManifest(daemon, platform, arch, Buffer.from("{}"), app)).toThrow();
      expect(() =>
        createResourceManifest(daemon, platform === "win32" ? "linux" : "win32", "x64", app),
      ).toThrow();
    },
  );
  it("binds the protected launch to the archive of this actual install", async () => {
    const { resolveDaemonCommand } = await import("./daemon-launch");
    const runtime = await import("../../scripts/runtime-inputs.mjs");
    const { vi } = await import("vitest");
    const resourcesPath = directory();
    const cwd = join(resourcesPath, "daemon");
    const command = join(resourcesPath, "runtime", process.platform === "win32" ? "node.exe" : "node");
    const entry = join(cwd, "ocw-runtime.mjs");
    const verify = vi
      .spyOn(runtime, "standaloneDaemon")
      .mockReturnValue({ command, entry, cwd, manifest: {} });
    try {
      const args = {
        protectedLaunch: true,
        isPackaged: true,
        resourcesPath,
        execPath: join(
          resourcesPath,
          "..",
          process.platform === "darwin" ? "MacOS/OCW" : process.platform === "win32" ? "OCW.exe" : "ocw",
        ),
        appPath: join(resourcesPath, "app.asar"),
        env: {},
      };
      expect(resolveDaemonCommand(args)).toMatchObject({
        command,
        cwd,
        args: [entry, "run"],
        electronAsNode: false,
      });
      expect(() => resolveDaemonCommand({ ...args, appPath: join(resourcesPath, "app") })).toThrow();
      expect(() => resolveDaemonCommand({ ...args, execPath: join(resourcesPath, "OCW") })).toThrow();
      expect(verify).toHaveBeenCalledTimes(1);
    } finally {
      verify.mockRestore();
    }
  });
});

describe("release resource companion", () => {
  it.each([
    ["darwin", "macos-arm64"],
    ["win32", "windows-x64"],
    ["linux", "linux-x86_64"],
  ] as const)("keeps the exact %s companion out of unsigned directories", async (platform, target) => {
    const { writeResourceCopy, checkResourceCopy } = await import("../../scripts/package-security.mjs");
    const release = directory();
    const manifest = Buffer.from('{"schema":1}\n');
    const result = { version: "1.2.3", manifest, releaseBuild: false };
    writeResourceCopy(release, platform, result);
    expect(readdirSync(release)).toEqual([]);
    const sealed = { ...result, releaseBuild: true };
    expect(() => checkResourceCopy(release, platform, sealed)).toThrow();
    writeResourceCopy(release, platform, sealed);
    const name = `OCW-v1.2.3-${target}.resources.json`;
    expect(readFileSync(join(release, name))).toEqual(manifest);
    expect(() => checkResourceCopy(release, platform, sealed)).not.toThrow();
    expect(() => checkResourceCopy(release, platform, { ...sealed, manifest: Buffer.from("{}") })).toThrow();
    expect(() => checkResourceCopy(release, platform, { ...sealed, version: "2.0.0" })).toThrow();
    expect(() => checkResourceCopy(release, platform, result)).toThrow();
    expect(() => writeResourceCopy(release, platform, sealed)).toThrow();
  });
  it("binds the same application files before and after archive creation", async () => {
    const { applicationDigest, readArchive } = await import("../../scripts/package-security.mjs");
    const root = directory();
    const source = join(root, "source");
    const dist = join(source, "dist");
    const resources = join(root, "resources");
    mkdirSync(resources);
    for (const dir of ["main", "renderer", "preload", "assets"])
      mkdirSync(join(dist, dir), { recursive: true });
    for (const name of [
      "main/index.cjs",
      "main/mac-swap-helper.cjs",
      "renderer/chunk.js",
      "preload/main.cjs",
      "assets/x.svg",
    ])
      writeFileSync(join(dist, name), name);
    writeFileSync(join(source, "package.json"), '{"main":"dist/main/index.cjs","version":"1.2.3"}');
    writeFileSync(join(dist, "main/build-flags.json"), '{"releaseBuild":false}');
    const approved = applicationDigest(dist);
    writeFileSync(join(dist, "main/package-resources.json"), "{}\n");
    expect(applicationDigest(dist)).toBe(approved);
    const file = join(resources, "app.asar");
    const output = await asar.createPackage(source, file);
    await finished(output, { cleanup: true });
    expect(output.writableFinished).toBe(true);
    expect(readArchive(resources, digest(readFileSync(file))).application).toBe(approved);
  });
});

describe("desktop daemon staging", () => {
  function deployedSource(extra: Record<string, unknown> = {}) {
    const root = directory();
    const out = join(root, "source");
    const stage = join(root, "staged");
    const sdk = "node_modules/@anthropic-ai/claude-agent-sdk";
    const lock = JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": { dependencies: { "@anthropic-ai/claude-agent-sdk": "1.0.0", "playwright-core": "1.0.0" } },
        [sdk]: { version: "1.0.0", ...extra },
        "node_modules/playwright-core": { version: "1.0.0" },
      },
    });
    const keep = [
      `${sdk}/index.mjs`,
      "node_modules/playwright-core/index.js",
      "node_modules/.bin/playwright-core",
      "node_modules/safe/esbuild/index.js",
      "ocw-runtime.mjs",
      "ocw-checkout",
      "ocw-folders",
    ];
    const tools = [
      "node_modules/.bin/esbuild",
      "node_modules/.bin/esbuild.cmd",
      "node_modules/.bin/tsx.ps1",
      "node_modules/@esbuild/darwin-arm64/bin/esbuild",
      "node_modules/esbuild/bin/esbuild",
      "node_modules/fsevents/fsevents.node",
      "node_modules/tsx/dist/cli.mjs",
    ];
    for (const file of [...keep, ...tools]) {
      mkdirSync(dirname(join(out, file)), { recursive: true });
      writeFileSync(join(out, file), "fixture");
    }
    writeFileSync(join(out, "npm-shrinkwrap.json"), lock);
    writeFileSync(
      join(out, "manifest.json"),
      JSON.stringify({ externalLockSha256: digest(Buffer.from(lock)) }),
    );
    return { out, stage, keep, tools };
  }
  it("omits only the development compiler and watcher while preserving required resources", async () => {
    const { stageDaemon } = await import("../../scripts/package-security.mjs");
    const { out, stage, keep, tools } = deployedSource();
    stageDaemon(out, stage);
    for (const file of keep) expect(readFileSync(join(stage, file), "utf8")).toBe("fixture");
    for (const file of tools) {
      expect(existsSync(join(stage, file))).toBe(false);
      expect(readFileSync(join(out, file), "utf8")).toBe("fixture");
    }
  });
  it.each(["dependencies", "optionalDependencies", "peerDependencies"])(
    "keeps the watcher if it becomes required by %s and refuses staging",
    async (field) => {
      const { stageDaemon } = await import("../../scripts/package-security.mjs");
      const { out, stage } = deployedSource({ [field]: { fsevents: "~2.3.3" } });
      expect(() => stageDaemon(out, stage)).toThrow("package");
      expect(existsSync(stage)).toBe(false);
    },
  );
});
