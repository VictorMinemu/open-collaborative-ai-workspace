// Builds the Local Runtime as one self-contained file (07.12, D-01, D-10, PD-03):
//   node scripts/build-bundle.mjs [--out <dir>] [--commit <sha>]
// writes <out>/ocw-runtime.mjs, <out>/npm-shrinkwrap.json and <out>/manifest.json (RuntimeDistManifest in
// @ocw/contracts). The API serves the bundle and the manifest and embeds the lockfile in install.sh (07.12-06); install.sh
// verifies the file and installs the Claude Agent SDK, its peers and their whole dependency tree beside it with
// `npm ci`, at the exact versions and integrity this checkout was built with (the SDK is never inside the file, D-10).
//
// Fails when any bundled input comes from the Claude Agent SDK, when a bundled third-party package's license is outside
// the allowlist, or when the SDK, one of its peer dependencies or an extra external (playwright-core, 07.13) is not
// pinned to an exact version in package.json.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { buildFolderArchive } from "./build-archive.mjs";
import { controlPayload } from "./build-control.mjs";
import { buildEditorBridge, signedEditorMetadata } from "./build-editor.mjs";
import { buildFolderHelper } from "./build-folders.mjs";
import { checkoutPayload } from "./checkout-matrix.mjs";
import { buildExternalLock, EXTERNAL_LOCK_FILE, findPnpmLock } from "./external-lock.mjs";

/** Equal to `RUNTIME_BUNDLE_FILE` in packages/contracts/src/runtime-dist.ts. */
export const RUNTIME_BUNDLE_FILE = "ocw-runtime.mjs";
/** Equal to `BUNDLE_LICENSE_ALLOWLIST` in packages/contracts/src/runtime-dist.ts (bundle.test.ts checks it). */
export const BUNDLE_LICENSE_ALLOWLIST = [
  "MIT",
  "ISC",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "0BSD",
  "BlueOak-1.0.0",
];
export const CLAUDE_AGENT_SDK = "@anthropic-ai/claude-agent-sdk";
/**
 * Pinned externals beyond the SDK and its peers (07.13 PD-22), in manifest order after them. playwright-core (the brw
 * engine's exact version) is never bundled: it loads its own modules with dynamic requires and weighs
 * 13 MB. install.sh and self-update's `npm ci` (ADR-0040) install it beside the bundle from the shrinkwrap.
 * @lydell/node-pty (ADR-0203) loads a native module, so it cannot be in one file; without it only terminals are off.
 */
export const EXTRA_EXTERNALS = ["playwright-core", "@lydell/node-pty"];
export const SOURCE_REPOSITORY = "https://github.com/VictorMinemu/open-collaborative-ai-workspace";
const MIN_NODE = 24;
/** `ws`'s optional native accelerators: loaded in a try/catch, ws falls back without them. */
const OPTIONAL_NATIVES = ["bufferutil", "utf-8-validate"];
const EXACT_VERSION = /^\d+\.\d+\.\d+$/;
const COMMIT = /^[0-9a-f]{40}$/;

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function fail(message) {
  throw new Error(`build-bundle: ${message}`);
}

function parseArgs(argv) {
  const out = { out: join(pkgRoot, "dist"), commit: undefined };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const [name, inline] = arg.includes("=")
      ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)]
      : [arg];
    const value = () => inline ?? argv[++i] ?? fail(`${name} needs a value`);
    if (name === "--out") {
      const dir = value();
      out.out = isAbsolute(dir) ? dir : resolve(process.cwd(), dir);
    } else if (name === "--commit") out.commit = value();
    else if (name === "--checkout-matrix") out.checkoutMatrix = value();
    else if (name === "--checkout-review") out.checkoutReview = value();
    else if (arg === "--require-checkout-matrix") out.requireCheckoutMatrix = true;
    else fail(`unknown argument ${arg}`);
  }
  return out;
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

/** `--commit`, else `OCW_SOURCE_COMMIT`, else `git rev-parse HEAD` when this is a git checkout, else null. */
function sourceCommit(explicit) {
  const given = explicit ?? process.env.OCW_SOURCE_COMMIT;
  if (given !== undefined && given !== "") {
    if (!COMMIT.test(given)) fail(`the source commit must be 40 lowercase hex characters, got "${given}"`);
    return given;
  }
  if (!existsSync(resolve(pkgRoot, "../../.git"))) return null;
  try {
    const head = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: pkgRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return COMMIT.test(head) ? head : null;
  } catch {
    return null;
  }
}

/**
 * The SDK, its peer dependencies, then `EXTRA_EXTERNALS`, each at the exact version this package depends on (D-10,
 * 07.13 PD-22). The SDK stays first (RuntimeDistManifest requires it).
 */
function externalPins(pkg) {
  const deps = pkg.dependencies ?? {};
  const pinned = (name) => {
    const version = deps[name];
    if (typeof version !== "string" || !EXACT_VERSION.test(version)) {
      fail(
        `${name} must be pinned to an exact version in apps/local-runtime/package.json (found ${version ?? "none"})`,
      );
    }
    return { name, version };
  };
  const sdk = pinned(CLAUDE_AGENT_SDK);
  const sdkPkgPath = join(pkgRoot, "node_modules", ...CLAUDE_AGENT_SDK.split("/"), "package.json");
  if (!existsSync(sdkPkgPath)) fail(`${CLAUDE_AGENT_SDK} is not installed (run pnpm install)`);
  const sdkPkg = readJson(sdkPkgPath);
  if (sdkPkg.version !== sdk.version) {
    fail(
      `installed ${CLAUDE_AGENT_SDK} is ${sdkPkg.version}, package.json pins ${sdk.version} (run pnpm install)`,
    );
  }
  const pins = [sdk, ...Object.keys(sdkPkg.peerDependencies ?? {}).map(pinned)];
  for (const name of EXTRA_EXTERNALS) if (!pins.some((p) => p.name === name)) pins.push(pinned(name));
  return pins;
}

/** `name` and package directory of a metafile input under node_modules; null for our own sources. */
function packageOf(input) {
  const path = input.replaceAll("\\", "/");
  const at = path.lastIndexOf("node_modules/");
  if (at === -1) return null;
  const rest = path.slice(at + "node_modules/".length).split("/");
  const name = rest[0]?.startsWith("@") ? `${rest[0]}/${rest[1]}` : rest[0];
  if (!name) return null;
  return { name, dir: resolve(pkgRoot, path.slice(0, at + "node_modules/".length) + name) };
}

/** One allowlisted license from a package.json `license` (an SPDX `A OR B` takes the first allowed alternative). */
function allowedLicense(raw) {
  const text = typeof raw === "string" ? raw : typeof raw?.type === "string" ? raw.type : "";
  const trimmed = text.trim().replace(/^\((.*)\)$/, "$1");
  if (/\sAND\s/i.test(trimmed)) return null;
  for (const alternative of trimmed.split(/\s+OR\s+/i)) {
    if (BUNDLE_LICENSE_ALLOWLIST.includes(alternative.trim())) return alternative.trim();
  }
  return null;
}

function licenseText(dir) {
  const file = readdirSync(dir).find((f) => /^(licen[cs]e|copying)(\.(md|txt|markdown))?$/i.test(f));
  return file ? readFileSync(join(dir, file), "utf8").trim() : null;
}

/** Every third-party package inlined into the bundle, sorted by name; fails on the SDK or a disallowed license. */
function bundledPackages(metafile) {
  const found = new Map();
  for (const input of Object.keys(metafile.inputs)) {
    const pkg = packageOf(input);
    if (!pkg) continue;
    if (pkg.name === CLAUDE_AGENT_SDK || pkg.name.startsWith(`${CLAUDE_AGENT_SDK}-`)) {
      fail(`${input} comes from ${CLAUDE_AGENT_SDK}, which is never bundled (D-10)`);
    }
    if (found.has(pkg.name)) continue;
    const meta = readJson(join(pkg.dir, "package.json"));
    const license = allowedLicense(meta.license);
    if (!license) {
      fail(
        `${pkg.name}@${meta.version} is licensed "${JSON.stringify(meta.license)}", outside the bundle allowlist`,
      );
    }
    found.set(pkg.name, { name: pkg.name, version: meta.version, license, text: licenseText(pkg.dir) });
  }
  return [...found.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

function noticesFooter(packages) {
  const lines = ["", "/*", " * Third-party software included in this file, with its license notices:"];
  for (const p of packages) {
    lines.push(" *", ` * ${p.name} ${p.version} (${p.license})`);
    if (p.text) {
      lines.push(" *");
      for (const line of p.text.replaceAll("*/", "* /").split(/\r?\n/)) lines.push(` *   ${line}`.trimEnd());
    }
  }
  lines.push(" */", "");
  return lines.join("\n");
}

export function buildBundle(options = {}) {
  return compileBundle(options);
}

// Isolated Electron smoke only. This fixed alias has no CLI, environment or
// public build option and is unavailable to the signing and release paths.
export async function buildDesktopEditorSmoke(out) {
  if (
    !isAbsolute(out) ||
    basename(out) !== "local-runtime" ||
    !/^smoke-app-[a-zA-Z0-9]{6}$/.test(basename(dirname(out))) ||
    existsSync(out)
  )
    fail("Expected a new disposable desktop smoke layout");
  const fixture = join(pkgRoot, "..", "desktop", "e2e", "support", "work-zone-editor-daemon.mjs");
  return compileBundle(
    { out, desktop: true },
    {
      name: "desktop-editor-smoke",
      setup(builder) {
        builder.onResolve({ filter: /^\.\/daemon\.js$/ }, ({ importer }) =>
          importer === join(pkgRoot, "src", "cli.ts") ? { path: fixture } : undefined,
        );
      },
    },
  );
}

async function compileBundle({ out, commit, ...options }, smoke) {
  const outDir = out ?? join(pkgRoot, "dist");
  const pkg = readJson(join(pkgRoot, "package.json"));
  const version = pkg.version;
  const external = externalPins(pkg);
  const source = { repository: SOURCE_REPOSITORY, commit: sourceCommit(commit) };
  const checkout = checkoutPayload(outDir, source, options);
  const control = controlPayload(checkout.purpose);
  const folderHelper = buildFolderHelper(outDir);
  let editorMetadata = null;
  if (options.signDesktopHelpers) {
    if (!options.desktop || checkout.purpose !== "desktop" || !["win32", "darwin"].includes(process.platform))
      throw new Error("Desktop signing requires a native target");
    const editorBridge = !smoke && process.platform === "darwin" ? buildEditorBridge(outDir) : null;
    await options.signDesktopHelpers({
      checkout,
      control,
      folderHelper,
      outDir,
      ...(editorBridge ? { editorBridge } : {}),
    });
    if (editorBridge) editorMetadata = signedEditorMetadata(outDir, editorBridge);
  }
  const checkoutHelpers = checkout.artifacts.map(({ metadata }) => metadata);
  const folderHelpers = folderHelper ? [folderHelper] : [];
  const nativePayload = folderHelpers.map((metadata) => ({
    metadata,
    bytes: readFileSync(join(outDir, "ocw-folders")).toString("base64"),
  }));
  const archive = await buildFolderArchive();
  const result = await build({
    absWorkingDir: pkgRoot,
    entryPoints: [join(pkgRoot, "src", "cli.ts")],
    ...(smoke ? { plugins: [smoke] } : {}),
    outfile: join(outDir, RUNTIME_BUNDLE_FILE),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node24",
    write: false,
    metafile: true,
    minify: false,
    sourcemap: false,
    legalComments: "none",
    logLevel: "warning",
    external: [CLAUDE_AGENT_SDK, ...EXTRA_EXTERNALS, ...OPTIONAL_NATIVES],
    define: {
      __OCW_EDITOR_BRIDGE__: JSON.stringify(editorMetadata),
      __OCW_CONTROL_PAYLOAD__: JSON.stringify(JSON.stringify(control)),
      __OCW_ARCHIVE_WORKER__: JSON.stringify(archive.outputFiles[0].text),
      __OCW_FOLDER_HELPERS__: JSON.stringify(folderHelpers),
      __OCW_CHECKOUT_HELPERS__: JSON.stringify(checkoutHelpers),
      __OCW_CHECKOUT_SOURCE_SHA256__: JSON.stringify(checkout.sourceSha256),
      __OCW_RUNTIME_VERSION__: JSON.stringify(version),
    },
  });
  const packages = bundledPackages({
    ...result.metafile,
    inputs: { ...archive.metafile.inputs, ...result.metafile.inputs },
  });
  const code = result.outputFiles.find((f) => f.path.endsWith(RUNTIME_BUNDLE_FILE));
  if (!code) fail("esbuild produced no bundle");

  // Line 1 names the file; line 2 gives CommonJS dependencies (ws) a `require` in ESM (RESEARCH Pitfall 1).
  const banner = [
    `// ocw-runtime ${version}: Open Collaborative AI Workspace Local Runtime. License: AGPL-3.0-only. Source: ${SOURCE_REPOSITORY}${checkout.purpose === "service" ? " OCW_CHECKOUT_REQUIRED_V1" : ""}`,
    `import { createRequire as __ocwCreateRequire } from "node:module"; const require = __ocwCreateRequire(import.meta.url);`,
    `// OCW_FOLDER_HELPERS_V1 ${JSON.stringify(nativePayload)}`,
    `// OCW_CHECKOUT_HELPERS_V1 ${JSON.stringify(checkout)}`,
    "",
  ].join("\n");
  const text = `${banner}${code.text}${noticesFooter(packages)}`;
  const bytes = Buffer.from(text, "utf8");
  const sha256 = createHash("sha256").update(bytes).digest("hex");

  // The whole external tree, exact versions and integrity (ME-03): install.sh installs it with `npm ci`.
  const lock = buildExternalLock({
    pkgRoot,
    pins: external,
    pnpmLockText: readFileSync(findPnpmLock(pkgRoot), "utf8"),
  });
  const lockBytes = Buffer.from(`${JSON.stringify(lock, null, 2)}\n`, "utf8");

  const manifest = {
    version,
    sha256,
    bytes: bytes.length,
    file: RUNTIME_BUNDLE_FILE,
    minNode: MIN_NODE,
    external,
    folderHelpers,
    checkoutHelpers,
    externalLockSha256: createHash("sha256").update(lockBytes).digest("hex"),
    bundled: packages.map(({ name, version: v, license }) => ({ name, version: v, license })),
    source,
    builtAt: new Date().toISOString(),
  };
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, RUNTIME_BUNDLE_FILE), bytes);
  writeFileSync(join(outDir, EXTERNAL_LOCK_FILE), lockBytes);
  writeFileSync(join(outDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return { manifest, outDir };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const { manifest, outDir } = await buildBundle(parseArgs(process.argv.slice(2)));
    const mb = (manifest.bytes / 1024 / 1024).toFixed(1);
    process.stdout.write(
      `ocw-runtime ${manifest.version} sha256 ${manifest.sha256.slice(0, 12)} ${mb} MB (${manifest.bundled.length} bundled packages) → ${outDir}\n`,
    );
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}
