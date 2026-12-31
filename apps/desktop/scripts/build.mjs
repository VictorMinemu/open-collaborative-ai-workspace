// Builds the Electron main process, preloads and the bundled onboarding renderer with esbuild.
//   node scripts/build.mjs            → dist/{main,preload,renderer,assets}
//   node scripts/build.mjs --daemon   → also dist/daemon (self-contained apps/local-runtime for packaging)
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { buildBundle } from "../../local-runtime/scripts/build-bundle.mjs";
import { controlPayload } from "../../local-runtime/scripts/build-control.mjs";
import { buildWorkspace } from "../vite.workspace.mjs";
import { applicationDigest, createResourceManifest } from "./runtime-inputs.mjs";
import { windowsRelease } from "./windows-release.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outIndex = process.argv.indexOf("--out");
const dist = outIndex < 0 ? join(root, "dist") : resolve(process.argv[outIndex + 1]);
// Never clear an existing caller-supplied directory. Packaging checks use a private fresh destination.
if (outIndex >= 0) {
  if (process.platform === "win32" && /[&|<>^%!"]/.test(dist))
    throw new Error("Unsupported Windows packaging path");
  mkdirSync(dist, { mode: 0o700 });
}
const withDaemon = process.argv.includes("--daemon");
const prod = withDaemon || process.env.NODE_ENV === "production";
// src/main/build-flags.ts: only the release workflow's tag builds set OCW_RELEASE_BUILD=1 (07.13.1, D-02).
const releaseBuild = process.env.OCW_RELEASE_BUILD === "1";
// ADR-0105: release-unsigned.yml sets OCW_UNSIGNED_RELEASE_BUILD=1 so an unsigned GitHub release updates from later
// unsigned releases. It never combines with the protected flag.
const unsignedReleaseBuild = process.env.OCW_UNSIGNED_RELEASE_BUILD === "1";
if (releaseBuild && unsignedReleaseBuild)
  throw new Error("OCW_RELEASE_BUILD and OCW_UNSIGNED_RELEASE_BUILD are exclusive");
const proof = process.argv.includes("--proof-entry");
if (
  proof &&
  (releaseBuild || unsignedReleaseBuild || !withDaemon || outIndex < 0 || dist === join(root, "dist"))
)
  throw new Error("Workspace proof requires an isolated non-release daemon build");

for (const d of ["main", "preload", "renderer", "assets"])
  rmSync(join(dist, d), { recursive: true, force: true });

const winRelease = windowsRelease({ platform: process.platform, arch: process.arch, release: releaseBuild });
const macRelease =
  releaseBuild && withDaemon && process.platform === "darwin"
    ? (await import("./mac-release.mjs")).productionMacRelease({
        platform: process.platform,
        arch: process.arch,
        version: JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version,
      })
    : null;
const signDesktopHelpers = macRelease?.signDesktopHelpers ?? winRelease?.signDesktopHelpers;
const control = controlPayload("desktop");
await signDesktopHelpers?.({ control });

const common = {
  bundle: true,
  logLevel: "warning",
  sourcemap: prod ? false : "linked",
  minify: false,
  legalComments: "none",
};

await Promise.all([
  build({
    ...common,
    // The macOS swap helper runs with a verified copy of standalone Node after the app quits.
    entryPoints: {
      "main/index": proof ? "e2e/support/workspace-proof.ts" : "src/main/index.ts",
      "main/mac-swap-helper": "src/main/mac-swap-helper.ts",
    },
    outdir: dist,
    outExtension: { ".js": ".cjs" },
    platform: "node",
    format: "cjs",
    target: "node24",
    external: ["electron"],
    absWorkingDir: root,
    define: {
      __OCW_RELEASE_BUILD__: releaseBuild ? "true" : "false",
      __OCW_UNSIGNED_RELEASE_BUILD__: unsignedReleaseBuild ? "true" : "false",
      __OCW_CONTROL_PAYLOAD__: JSON.stringify(JSON.stringify(control)),
    },
  }),
  build({
    ...common,
    entryPoints: {
      "preload/main": "src/preload/main.ts",
      "preload/quick": "src/preload/quick.ts",
      "preload/onboarding": "src/preload/onboarding.ts",
      "preload/workspace": "src/preload/workspace.ts",
    },
    outdir: dist,
    outExtension: { ".js": ".cjs" },
    // Sandboxed preloads: CommonJS, only `electron` may be required at runtime.
    platform: "node",
    format: "cjs",
    target: "chrome140",
    external: ["electron"],
    absWorkingDir: root,
  }),
  build({
    ...common,
    entryPoints: {
      "renderer/onboarding/onboarding": "src/renderer/onboarding/onboarding.ts",
      "renderer/onboarding/offline": "src/renderer/onboarding/offline.ts",
    },
    outdir: dist,
    platform: "browser",
    format: "iife",
    target: "chrome140",
    absWorkingDir: root,
  }),
]);

// Review WR-05: the same flags, readable in the packaged app.asar, so the release workflow can prove a tag's build turned
// its updater on (scripts/check-update-manifest.mjs --release-build).
writeFileSync(
  join(dist, "main", "build-flags.json"),
  `${JSON.stringify({ releaseBuild, unsignedReleaseBuild })}\n`,
);

const rendererDir = join(dist, "renderer", "onboarding");
for (const f of ["index.html", "offline.html", "styles.css", "logo.svg"]) {
  cpSync(join(root, "src", "renderer", "onboarding", f), join(rendererDir, f));
}
mkdirSync(join(dist, "assets"), { recursive: true });
cpSync(join(root, "resources", "tray"), join(dist, "assets", "tray"), { recursive: true });
cpSync(join(root, "resources", "icon.png"), join(dist, "assets", "icon.png"));

const workspaceAssets = await buildWorkspace(join(dist, "renderer", "workspace"));
// Keep a compact build receipt for the packaged renderer and every lazy asset.
if (!workspaceAssets.length) throw new Error("Missing installed workspace");
console.log("verified", workspaceAssets.length, "local workspace resources");

if (withDaemon) {
  rmSync(join(dist, "package-archive.sha256"), { force: true });
  // Isolated packaging copies only the hook. Keep its reviewed verifier in
  // the fresh build directory, outside the app archive and the daemon.
  cpSync(join(root, "scripts", "runtime-inputs.mjs"), join(dist, "runtime-inputs.mjs"));
  // Self-contained copy of apps/local-runtime with production deps, run by standalone Node.
  const out = join(dist, "daemon");
  rmSync(out, { recursive: true, force: true });
  // Hoisted (flat, symlink-free) node_modules so electron-builder can copy it as a plain folder.
  // On Windows `pnpm` is a .cmd shim, which only a shell can start (fixed arguments, no user input).
  execFileSync(
    "pnpm",
    [
      ...["--filter", "@ocw/local-runtime", "deploy", "--prod", "--legacy", "--config.node-linker=hoisted"],
      // The workspace's patches (ADR-0197's Baileys) are for packages the daemon does not have. Without this pnpm
      // refuses the whole copy; a normal install still fails on an unused patch.
      "--config.allow-unused-patches=true",
      out,
    ],
    {
      cwd: root,
      stdio: "inherit",
      shell: process.platform === "win32",
    },
  );
  // Launch the same checksum-bound build used by service installations. Keep
  // the historical bin entry for older desktop launchers.
  await buildBundle({ out, desktop: true, signDesktopHelpers });
  writeFileSync(
    join(out, "bin", "ocw-runtime"),
    '#!/usr/bin/env node\nawait import("../ocw-runtime.mjs");\n',
  );
  // The SDK's bundled Claude Code binaries (~200 MB per platform) are not needed: the daemon
  // drives the user's installed `claude` CLI (their subscription login).
  const scoped = join(out, "node_modules", "@anthropic-ai");
  if (existsSync(scoped)) {
    for (const entry of readdirSync(scoped)) {
      if (/^claude-agent-sdk-(darwin|linux|win32)/.test(entry)) {
        rmSync(join(scoped, entry), { recursive: true, force: true });
      }
    }
  }
  // `dist` is what an earlier local build of the daemon left. Its helpers would be signed after the inventory below.
  for (const junk of ["src/claude/__fixtures__", "src/codex/__fixtures__", "scripts", "dist"]) {
    rmSync(join(out, junk), { recursive: true, force: true });
  }
  // Materialize the exact release copy before electron-builder creates the
  // app archive. The afterPack hook must reproduce this inventory verbatim.
  const stage = join(dist, "daemon-stage");
  rmSync(stage, { recursive: true, force: true });
  const { stageDaemon } = await import("./package-security.mjs");
  stageDaemon(out, stage);
  winRelease?.signNested(stage);
  macRelease?.signTerminal(stage);
  const manifest = createResourceManifest(stage, process.platform, process.arch, applicationDigest(dist));
  writeFileSync(join(dist, "main", "package-resources.json"), manifest, { flag: "wx" });
}

console.log(`built ${withDaemon ? "app + daemon" : "app"} → ${dist}`);
