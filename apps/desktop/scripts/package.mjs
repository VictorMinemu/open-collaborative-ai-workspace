// `pnpm --filter @ocw/desktop package` builds the app and the bundled daemon, then runs electron-builder for
// this machine's platform (or `--mac` / `--win` / `--linux`), into apps/desktop/release/:
//   macOS   arm64 .app + .dmg (local ad hoc or protected Developer ID build)
//   Windows x64 NSIS installer (unsigned development or protected Authenticode)
//   Linux   x64 AppImage + .deb
// Build each platform on that platform: the daemon's dependencies carry native binaries (esbuild, used by tsx).
//
// Both `pnpm deploy` and electron-builder's dependency collector spawn `pnpm`. Some installs put a
// non-executable placeholder named `pnpm` first on PATH (spawn → ENOEXEC), so on macOS and Linux we
// prepend a shim that points at the pnpm binary running this script (npm_execpath).
import { execFileSync } from "node:child_process";
import {
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { channelFile, channelOfVersion } from "../src/main/update-channel.ts";
import { stagingBuilderConfig } from "./builder-channel.mjs";
import { inspectPackage, writeResourceCopy } from "./package-security.mjs";
import { abortRelease, prepareRelease, sealRelease } from "./release-gate.mjs";
import { withNativePackage } from "./release-provider.mjs";
import { markManifest, readRequiredBelow, requiredMark } from "./required-update.mjs";
import { windowsRelease } from "./windows-release.mjs";
import { assertPackageMode } from "./workspace-artifact.ts";

const TARGETS = {
  "--mac": ["--mac", "--arm64"],
  "--win": ["--win", "--x64"],
  "--linux": ["--linux", "--x64"],
};
const HOST = { darwin: "--mac", win32: "--win", linux: "--linux" }[process.platform];
const flag = process.argv.slice(2).find((a) => a in TARGETS) ?? HOST;
if (!flag) throw new Error(`no desktop build for ${process.platform}`);

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const isolated = process.argv.indexOf("--isolated");
const proof = process.argv.includes("--proof-entry");
const release = process.env.OCW_RELEASE_BUILD === "1";
if (proof && (isolated < 0 || release))
  throw new Error("Refusing proof entry in an ordinary or release build");
if (
  release &&
  (flag === "--win" || process.platform === "win32") &&
  (flag !== HOST || isolated >= 0 || process.argv.includes("--dir"))
)
  throw new Error("Protected Windows packaging requires a native installer build");
if (release && (flag !== HOST || process.argv.slice(2).some((arg) => arg !== HOST)))
  throw new Error("Protected packaging requires the complete native target");
// ADR-0162: decided before the build, so a wrong policy fails at once.
const required = readRequiredBelow(join(root, "update-policy.json"));
if (release && required) throw new Error("A protected release cannot carry the required-update mark yet");
const permit = release
  ? await prepareRelease(JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version)
  : null;
try {
  if (permit && permit.platform !== "linux") await withNativePackage(permit, packageDesktop);
  else await packageDesktop();
} finally {
  if (permit) abortRelease(permit);
}

async function packageDesktop() {
  const winRelease = windowsRelease({ platform: process.platform, arch: process.arch, release });
  let project = root;
  const extra = [];
  if (isolated >= 0) {
    if (!process.argv.includes("--dir") || flag !== HOST)
      throw new Error("An isolated build requires the host directory target");
    project = resolve(process.argv[isolated + 1]);
    const parent = dirname(project);
    const info = lstatSync(parent);
    if (
      realpathSync(parent) !== parent ||
      !info.isDirectory() ||
      !/^ocw-package-[a-zA-Z0-9]{6}$/.test(basename(parent)) ||
      (process.platform !== "win32" && ((info.mode & 0o077) !== 0 || info.uid !== process.getuid?.())) ||
      basename(project) !== "stage"
    )
      throw new Error("Private workspace build required");
    mkdirSync(project, { mode: 0o700 });
    for (const relative of ["package.json", "electron-builder.yml", "resources", "scripts/after-pack.cjs"])
      cpSync(join(root, relative), join(project, relative), { recursive: true });
    extra.push("--out", join(project, "dist"));
    if (proof) extra.push("--proof-entry");
  }
  // Never fall back to the development identity on a protected Mac target.
  const macRelease =
    release && flag === "--mac"
      ? (await import("./mac-release.mjs")).productionMacRelease({
          platform: process.platform,
          arch: process.arch,
          version: JSON.parse(readFileSync(join(project, "package.json"), "utf8")).version,
        })
      : null;
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;

  const shimDir = mkdtempSync(join(tmpdir(), "ocw-pnpm-"));
  const pnpmBin = process.env.npm_execpath;
  if (process.platform !== "win32" && pnpmBin && !/\.(c|m)?js$/.test(pnpmBin)) {
    symlinkSync(pnpmBin, join(shimDir, "pnpm"));
    env.PATH = `${shimDir}${delimiter}${env.PATH ?? ""}`;
  }

  try {
    const entry = join(root, "scripts", "build.mjs");
    if (macRelease || winRelease) {
      // The standalone build normally runs in a child. The native helper
      // compiler must use this job's in-memory publisher before embedding it.
      const argv = process.argv;
      const originalPath = process.env.PATH;
      const electronMode = process.env.ELECTRON_RUN_AS_NODE;
      try {
        process.argv = [process.execPath, entry, "--daemon"];
        if (env.PATH !== undefined) process.env.PATH = env.PATH;
        delete process.env.ELECTRON_RUN_AS_NODE;
        await import("./build.mjs");
      } finally {
        process.argv = argv;
        if (electronMode !== undefined) process.env.ELECTRON_RUN_AS_NODE = electronMode;
        if (originalPath === undefined) delete process.env.PATH;
        else process.env.PATH = originalPath;
      }
    } else {
      execFileSync(process.execPath, [entry, "--daemon", ...extra], { cwd: root, env, stdio: "inherit" });
    }
    const mode = proof ? "proof" : release ? "release" : "ordinary";
    assertPackageMode(readFileSync(join(project, "dist/main/index.cjs")), mode);
    if (winRelease) {
      await winRelease.build(project);
    } else {
      const req = createRequire(import.meta.url);
      const cli = req.resolve("electron-builder/cli.js");
      const overrides = {
        ...(flag === "--linux" ? { electronFuses: { enableEmbeddedAsarIntegrityValidation: false } } : {}),
        ...(isolated < 0 ? {} : { electronVersion: req("electron/package.json").version }),
      };
      // ADR-0109: a staging build (x.y.z-staging.N, never a protected one) names its update channel in one config file.
      const staging = macRelease
        ? null
        : stagingBuilderConfig(
            readFileSync(join(project, "electron-builder.yml"), "utf8"),
            JSON.parse(readFileSync(join(project, "package.json"), "utf8")).version,
            overrides,
          );
      const config = macRelease
        ? join(shimDir, "protected-mac.json")
        : staging
          ? join(shimDir, "staging.json")
          : "electron-builder.yml";
      if (staging) writeFileSync(config, JSON.stringify(staging), { flag: "wx", mode: 0o600 });
      if (macRelease) {
        macRelease.checkHelpers(
          join(project, "dist", "daemon-stage"),
          readFileSync(join(project, "dist", "main", "package-resources.json")),
        );
        writeFileSync(config, JSON.stringify(macRelease.builderConfig(shimDir)), { flag: "wx", mode: 0o600 });
      }
      execFileSync(
        process.execPath,
        [
          cli,
          "--config",
          config,
          ...TARGETS[flag],
          ...(!staging && flag === "--linux"
            ? ["--config.electronFuses.enableEmbeddedAsarIntegrityValidation=false"]
            : []),
          ...(staging || isolated < 0
            ? []
            : [`--config.electronVersion=${req("electron/package.json").version}`]),
          ...(macRelease || process.argv.includes("--dir") ? ["--dir"] : []),
          "--publish",
          "never",
        ],
        { cwd: project, env, stdio: "inherit" },
      );
      if (!macRelease && isolated < 0 && !process.argv.includes("--dir")) {
        const { version } = JSON.parse(readFileSync(join(project, "package.json"), "utf8"));
        const target = { "--mac": "darwin", "--linux": "linux", "--win": "win32" }[flag];
        const channel = channelOfVersion(version) === "staging" ? "staging" : "stable";
        markManifest(
          join(project, "release", channelFile(channel, target)),
          requiredMark(required, version, { published: process.env.OCW_UNSIGNED_RELEASE_BUILD === "1" }),
        );
      }
    }
    // Check the distribution too. A clean bundle alone cannot rule out a
    // second entry copied by the packager or one of its hooks.
    const resources = {
      "--mac": ["mac-arm64", "OCW.app", "Contents", "Resources"],
      "--linux": ["linux-unpacked", "resources"],
      "--win": ["win-unpacked", "resources"],
    };
    const packaged = realpathSync(join(project, "release", ...resources[flag]));
    assertPackageMode(readFileSync(join(packaged, "app.asar")), mode);
    const platform = { "--mac": "darwin", "--linux": "linux", "--win": "win32" }[flag];
    const inspect = () =>
      inspectPackage(
        packaged,
        platform,
        flag === "--mac" ? "arm64" : "x64",
        realpathSync(join(project, "dist")),
      );
    if (macRelease) {
      await macRelease.finish(join(project, "release"), inspect);
    } else {
      const result = await inspect();
      if (result.releaseBuild !== release) throw new Error("Unexpected desktop package mode");
      writeResourceCopy(join(project, "release"), platform, result);
    }
    if (permit) await sealRelease(permit);
  } finally {
    rmSync(shimDir, { recursive: true, force: true });
  }
}
