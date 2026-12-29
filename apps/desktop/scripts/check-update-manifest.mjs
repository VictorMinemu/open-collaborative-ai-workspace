// After `package` (07.13.1, D-03, D-04): proves that the update manifest electron-builder wrote on this runner points
// every device at exactly the files this runner built, under their release names, and that the packaged app asks the
// canonical repository for updates. The release workflow runs it on all three runners, for pull requests and tags.
//   node scripts/check-update-manifest.mjs [--release <dir>] [--version <x.y.z>] [--platform darwin|win32|linux] [--no-seal]
//                                          [--release-build | --unsigned-release-build] [--policy <file>]
//
// Checks, for this platform's manifest (`latest-mac.yml`, `latest.yml`, `latest-linux.yml`; for a `x.y.z-staging.N`
// version, ADR-0109, the staging channel's `staging-mac.yml`, `staging.yml`, `staging-linux.yml`):
//   - `version` is the expected one (the tag in CI, else apps/desktop/package.json);
//   - every `files[].url` is a plain release file name (`OCW-v<version>-…`, no folder, no `..`) that exists, with the
//     base64 sha512 and the size recomputed from its bytes; the legacy top-level `path` / `sha512` match their file;
//   - the file the updater installs is listed (macOS zip, Windows setup, Linux AppImage), and the zip / setup
//     blockmap exists;
//   - the packaged `app-update.yml` names the GitHub provider, the canonical owner and repository, a plain
//     `updaterCacheDirName`, `channel: staging` for a staging version and no channel otherwise, and, on protected
//     Windows only, the reviewed `publisherName`;
//   - unsigned development inspection is diagnostic only and cannot issue or consume release proofs.
//   - with `--release-build`: verify the independent proof and all final files before running a native check.
//     The packaged `app.asar` holds
//     `dist/main/build-flags.json` with `releaseBuild: true`, so the build that ships really turned its updater on.
//   - `ocwRequiredBelow` (ADR-0162) is exactly what apps/desktop/update-policy.json (or `--policy`) says for this
//     version, and absent when it says nothing;
//   - with `--unsigned-release-build` (ADR-0105, release-unsigned.yml): the packaged `app.asar` holds
//     `unsignedReleaseBuild: true` and `releaseBuild: false`, so an unsigned GitHub release updates from later ones.
// Inspect the native runtime on the matching runner. The metadata-only
// --no-seal option is limited to fixtures and cannot qualify a release.
// On macOS (unless `--no-seal`) it also extracts the zip with `ditto` into a temporary folder, runs `codesign --verify
// --deep --strict`, checks the bundle id `dev.ocw.desktop` and the version, and runs the extracted app's daemon the way
// the app starts it. Every child process takes an argv array, never a shell string. Messages name files relative to
// the release folder, never an absolute path. YAML is parsed with the js-yaml electron-updater itself loads.
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { measureReleaseAsset, PRODUCTION_RELEASE_TRUST } from "../src/main/release-proof.ts";
import { channelFile, channelOfVersion } from "../src/main/update-channel.ts";
import { inspectPackagedRuntime } from "./check-package.mjs";
import { checkTargetInventory, inspectRelease } from "./release-proof.mjs";
import { MARK, readRequiredBelow, requiredMark } from "./required-update.mjs";
import { checkWindowsPublisher, inspectWindowsPackage } from "./windows-release.mjs";

const OWNER = "VictorMinemu";
const REPO = "open-collaborative-ai-workspace";
const BUNDLE_ID = "dev.ocw.desktop";
const VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const yaml = createRequire(require.resolve("electron-updater"))("js-yaml");

const { values } = parseArgs({
  options: {
    release: { type: "string" },
    version: { type: "string" },
    platform: { type: "string" },
    "no-seal": { type: "boolean", default: false },
    "release-build": { type: "boolean", default: false },
    "unsigned-release-build": { type: "boolean", default: false },
    policy: { type: "string" },
  },
  strict: true,
});

const release = values.release ?? join(here, "..", "release");
const version = values.version ?? JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")).version;
const platform = values.platform ?? process.platform;
const seal = !values["no-seal"];
// ADR-0109: a staging build carries the staging channel's files; any other version the stable ones (as before).
const channel = typeof version === "string" && channelOfVersion(version) === "staging" ? "staging" : "stable";

/** Per platform: the manifest, the packaged resources folder, the file the updater installs and its blockmap. */
const LAYOUTS = {
  darwin: {
    manifest: channelFile(channel, "darwin"),
    resources: "mac-arm64/OCW.app/Contents/Resources",
    installs: `OCW-v${version}-macos-arm64.zip`,
    manual: `OCW-v${version}-macos-arm64.dmg`,
    blockmap: true,
  },
  win32: {
    manifest: channelFile(channel, "win32"),
    resources: "win-unpacked/resources",
    installs: `OCW-v${version}-windows-x64-setup.exe`,
    blockmap: true,
  },
  linux: {
    manifest: channelFile(channel, "linux"),
    resources: "linux-unpacked/resources",
    installs: `OCW-v${version}-linux-x86_64.AppImage`,
    manual: `OCW-v${version}-linux-amd64.deb`,
    // AppImage blockmaps are embedded in the file.
    blockmap: false,
  },
};

const problems = [];
const fail = (message) => problems.push(message);

/** Replaces any absolute folder the script knows about, so a tool's own message never leaks a host path. */
function scrub(text, ...folders) {
  let out = String(text);
  for (const f of folders) if (f) out = out.split(f).join("<folder>");
  return out.trim();
}

function loadYaml(rel, base = release) {
  const file = join(base, rel);
  if (!existsSync(file)) {
    fail(`${rel} is missing`);
    return null;
  }
  try {
    const entry = lstatSync(file);
    if (!entry.isFile() || entry.nlink !== 1 || entry.size > 64 * 1024) throw new Error();
    const doc = yaml.load(readFileSync(file, "utf8"), { schema: yaml.JSON_SCHEMA });
    if (doc === null || typeof doc !== "object" || Array.isArray(doc)) {
      fail(`${rel} is not a YAML mapping`);
      return null;
    }
    return doc;
  } catch {
    fail(`${rel} does not parse safely`);
    return null;
  }
}

async function checkManifest(layout) {
  const doc = loadYaml(layout.manifest);
  if (!doc) return;
  if (doc.version !== version) fail(`${layout.manifest}: version does not match ${version}`);
  const files = Array.isArray(doc.files) ? doc.files : [];
  if (
    "publisherName" in doc ||
    files.some((file) => file && typeof file === "object" && "publisherName" in file)
  )
    fail(`${layout.manifest}: publisherName is not a feed field`);
  checkRequired(doc, layout.manifest);
  const payloads = [layout.installs, ...(layout.manual ? [layout.manual] : [])];
  const expected = [layout.manifest, ...payloads];
  if (layout.blockmap) {
    const blockmap = `${layout.installs}.blockmap`;
    expected.push(blockmap);
    if (!existsSync(join(release, blockmap))) fail(`${blockmap} is missing`);
  }
  if (
    files.length !== payloads.length ||
    !payloads.every((name) => files.some((entry) => entry?.url === name))
  ) {
    fail(`${layout.manifest}: expected exactly ${payloads.join(", ")}`);
    return;
  }
  if (values["release-build"]) return; // The independent verifier reads all final bytes below.
  if ("ocwReleaseProof" in doc)
    fail(`${layout.manifest}: signed metadata requires protected release inspection`);
  // Older unsigned PR fixtures may have only the ZIP blockmap. Require a
  // complete, nonempty file if the builder also wrote a DMG blockmap.
  const dmgMap = `${layout.manual}.blockmap`;
  if (platform === "darwin" && existsSync(join(release, dmgMap))) expected.push(dmgMap);
  try {
    checkTargetInventory(release, expected);
    for (const entry of files) {
      const { asset } = await measureReleaseAsset(resolve(release, entry.url));
      if (entry.size !== asset.size) fail(`${asset.name}: size does not match ${layout.manifest}`);
      if (entry.sha512 !== asset.sha512) fail(`${asset.name}: sha512 does not match ${layout.manifest}`);
    }
  } catch {
    fail(`${layout.manifest}: missing, extra or unsafe target file, expected ${expected.join(", ")}`);
  }
  if (doc.path !== undefined || doc.sha512 !== undefined) {
    const listed = files.find((entry) => entry.url === doc.path);
    if (!listed || (doc.sha512 !== undefined && doc.sha512 !== listed.sha512))
      fail(`${layout.manifest}: invalid legacy path or sha512`);
  }
}

/** ADR-0162: the manifest requires an update exactly when the policy in Git says so. */
function checkRequired(doc, manifest) {
  let mark;
  try {
    const floor = readRequiredBelow(values.policy ?? join(here, "..", "update-policy.json"));
    mark = requiredMark(floor, version, { published: values["unsigned-release-build"] });
  } catch (err) {
    fail(err.message);
    return;
  }
  if (MARK in doc ? doc[MARK] !== mark : mark !== null)
    fail(`${manifest}: ${MARK} must be ${mark ?? "absent"}, as update-policy.json says`);
}

/** The packaged `app-update.yml`: the canonical GitHub source, a plain cache folder name and target policy. */
function checkAppUpdate(rel, base = release) {
  const doc = loadYaml(rel, base);
  if (!doc) return;
  if (doc.provider !== "github" || doc.owner !== OWNER || doc.repo !== REPO)
    fail(`${rel}: expected canonical GitHub release feed`);
  // ADR-0109: electron-builder names the channel only when the build sets it (the github provider ignores the version).
  if (channel === "staging" ? doc.channel !== "staging" : "channel" in doc)
    fail(`${rel}: expected ${channel === "staging" ? "channel: staging" : "no channel"} for this version`);
  if (platform === "win32" && values["release-build"]) {
    try {
      checkWindowsPublisher(doc.publisherName);
    } catch {
      fail(`${rel}: expected the approved Windows publisherName`);
    }
  } else if ("publisherName" in doc) {
    fail(`${rel}: unexpected publisherName`);
  }
  const cache = doc.updaterCacheDirName;
  if (
    typeof cache !== "string" ||
    cache.length === 0 ||
    cache === "." ||
    cache === ".." ||
    /[/\\\0]/.test(cache) ||
    cache.includes("..")
  ) {
    fail(`${rel}: updaterCacheDirName is not a plain folder name`);
  }
}

/**
 * Review WR-05: the packaged app was built with `OCW_RELEASE_BUILD=1` (scripts/build.mjs writes the flag beside the
 * main bundle; electron-builder packs it into app.asar). Read with the @electron/asar electron-builder packs with.
 */
function checkReleaseBuild(resources, unsigned = false) {
  const rel = join(resources, "app.asar");
  const file = join(release, rel);
  if (!existsSync(file)) {
    fail(`${rel} is missing, so the release-build flag cannot be checked`);
    return;
  }
  let flags = null;
  try {
    const lib = createRequire(require.resolve("electron-builder")).resolve("app-builder-lib");
    const asar = createRequire(lib)("@electron/asar");
    // @electron/asar splits the inner path on the platform's separator: a "/" path is not found on Windows.
    flags = JSON.parse(asar.extractFile(file, join("dist", "main", "build-flags.json")).toString("utf8"));
  } catch {
    flags = null;
  }
  if (unsigned) {
    if (flags?.unsignedReleaseBuild !== true || flags.releaseBuild !== false) {
      fail(
        `${rel}: the packaged app was not built with only OCW_UNSIGNED_RELEASE_BUILD=1, so its updater would be off`,
      );
      return;
    }
    console.log(`${rel}: unsigned release build flag present`);
    return;
  }
  if (flags?.releaseBuild !== true) {
    fail(`${rel}: the packaged app was not built with OCW_RELEASE_BUILD=1, so its updater would be off`);
    return;
  }
  console.log(`${rel}: release build flag present`);
}

/** macOS: the zip the updater installs keeps its seal, its identity and a daemon that runs. */
async function checkMacZip(zipName) {
  const zip = join(release, zipName);
  if (!existsSync(zip)) return; // already reported by the manifest check
  const tmp = mkdtempSync(join(tmpdir(), "ocw-update-check-"));
  const run = (cmd, args, opts = {}) =>
    execFileSync(cmd, args, {
      encoding: "utf8",
      timeout: 120_000,
      stdio: ["ignore", "pipe", "pipe"],
      env: { NODE_V8_COVERAGE: undefined },
      ...opts,
    });
  const said = (err) =>
    scrub(`${err?.stderr ?? ""}${err?.stdout ?? ""}` || err?.message || err, tmp, release);
  try {
    try {
      run("/usr/bin/ditto", ["-x", "-k", zip, tmp]);
    } catch (err) {
      fail(`${zipName}: ditto cannot extract it: ${said(err)}`);
      return;
    }
    const app = join(tmp, "OCW.app");
    if (!existsSync(app)) {
      fail(`${zipName}: has no OCW.app at its root`);
      return;
    }
    try {
      run("/usr/bin/codesign", ["--verify", "--deep", "--strict", app]);
      console.log(`${zipName}: codesign --verify --deep --strict passes on the extracted OCW.app`);
    } catch (err) {
      fail(`${zipName}: the extracted OCW.app fails codesign --verify --deep --strict: ${said(err)}`);
    }
    const plist = join(app, "Contents", "Info.plist");
    const read = (key) => {
      try {
        return run("/usr/bin/plutil", ["-extract", key, "raw", "-o", "-", plist]).trim();
      } catch {
        return null;
      }
    };
    const id = read("CFBundleIdentifier");
    if (id !== BUNDLE_ID)
      fail(`${zipName}: bundle id is ${JSON.stringify(id)}, expected ${JSON.stringify(BUNDLE_ID)}`);
    const shortVersion = read("CFBundleShortVersionString");
    if (shortVersion !== version) {
      fail(
        `${zipName}: CFBundleShortVersionString is ${JSON.stringify(shortVersion)}, expected ${JSON.stringify(version)}`,
      );
    }
    checkAppUpdate("OCW.app/Contents/Resources/app-update.yml", tmp);
    const exe = join(app, "Contents", "MacOS", "OCW");
    const resources = join(app, "Contents", "Resources");
    const entry = join(resources, "daemon", "ocw-runtime.mjs");
    if (!existsSync(exe) || !existsSync(entry)) {
      fail(`${zipName}: the extracted OCW.app has no app binary or bundled daemon`);
      return;
    }
    if (!problems.length) await inspectRuntime(resources);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

async function inspectRuntime(resources) {
  try {
    await inspectPackagedRuntime(resources, platform, release);
  } catch {
    fail("Packaged standalone runtime inspection failed");
  }
}

const layout = Object.hasOwn(LAYOUTS, platform) ? LAYOUTS[platform] : undefined;
if (!layout) {
  console.error("check-update-manifest: unsupported desktop platform");
  process.exit(1);
}
if (typeof version !== "string" || !VERSION.test(version)) {
  console.error("check-update-manifest: invalid version");
  process.exit(1);
}

if (values["release-build"] && values["unsigned-release-build"]) {
  console.error("check-update-manifest: --release-build and --unsigned-release-build are exclusive");
  process.exit(1);
}

await checkManifest(layout);
checkAppUpdate(join(layout.resources, "app-update.yml"));
if (values["unsigned-release-build"]) checkReleaseBuild(layout.resources, true);
if (values["release-build"]) {
  checkReleaseBuild(layout.resources);
  try {
    await inspectRelease({ release, version, platform, arch: process.arch, trust: PRODUCTION_RELEASE_TRUST });
  } catch {
    fail("independent release proof required before standalone runtime inspection");
    if (platform === "linux")
      fail("verified detached Linux package signatures required for AppImage and deb");
  }
}
if (!seal && (values["release-build"] || existsSync(join(release, layout.resources, "app.asar"))))
  fail("--no-seal cannot qualify a packaged app or release");
if (platform === "win32" && values["release-build"] && !problems.length) {
  try {
    inspectWindowsPackage(resolve(release), version);
  } catch {
    fail("Windows Authenticode verification failed");
  }
}
if (seal && !problems.length) await inspectRuntime(join(release, layout.resources));
if (platform === "darwin" && seal && !problems.length) await checkMacZip(layout.installs);

if (problems.length > 0) {
  for (const p of problems) console.error(`check-update-manifest: ${p}`);
  process.exit(1);
}
const scope = values["release-build"] ? "verified release metadata" : "unsigned development inspection";
console.log(`${layout.manifest}: ${scope} v${version}, file checks passed for ${OWNER}/${REPO}`);
