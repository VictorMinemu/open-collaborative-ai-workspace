// Official Node.js v24.22.1 archives only. ADR-0082 records the independently
// authenticated SHASUMS256.txt, release signer and extraction procedure.
// These pins are bundled into main. The on-disk receipt never supplies trust.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, win32 } from "node:path";

const inputs = {
  "darwin-arm64": {
    archive: "node-v24.22.1-darwin-arm64.tar.gz",
    archiveBytes: 53062778,
    archiveSha256: "89c682593d76cd44233fa53b1563264e7de9cbb189cad169135c5b4fadfbc0a7",
    executableBytes: 122545856,
    executableSha256: "6f32069480ec14d52b6d7b1f3c7124cfbbc46203abf5ddf5c65b127435f3f329",
    licenseBytes: 157609,
    licenseSha256: "5888dbb9a1d2b18f2c3e6c5f6af1b39de658372b402a0577b002777f14c62ace",
  },
  "linux-x64": {
    archive: "node-v24.22.1-linux-x64.tar.gz",
    archiveBytes: 58290700,
    archiveSha256: "eb6728e77c576a35162c122c45ccadf224d89ff00abc8dae46cc2897c6002d7c",
    executableBytes: 126879696,
    executableSha256: "e32e2d16081cf644f88392934288086e7662529d0d43277c34f7aad2207cfafb",
    licenseBytes: 157609,
    licenseSha256: "5888dbb9a1d2b18f2c3e6c5f6af1b39de658372b402a0577b002777f14c62ace",
  },
  "win-x64": {
    archive: "node-v24.22.1-win-x64.zip",
    archiveBytes: 37748064,
    archiveSha256: "d2046d28c2c3dcd211ac5145c0bf30e2047ef9dfb306693c8c6e2eccd8b95fa5",
    executableBytes: 93915464,
    executableSha256: "d702daa815eabbff763c7d3808e235cf031cf2ca70211b56847bc72f51e240e5",
    licenseBytes: 160555,
    licenseSha256: "ed34dd8e3f0a78dbaf00d0444ce8e285b015b765379c2e17880455f70370f8e9",
  },
};

// Fuses are applied by the pinned builder between its afterPack hook and
// signing. Linux binds the archive to the separately verified release bytes.
export function packagePolicy(platform, arch) {
  if (
    !(
      (platform === "darwin" && arch === "arm64") ||
      ((platform === "linux" || platform === "win32") && arch === "x64")
    )
  ) {
    throw new Error("Unsupported desktop package");
  }
  return {
    runAsNode: false,
    enableNodeOptionsEnvironmentVariable: false,
    enableNodeCliInspectArguments: false,
    enableEmbeddedAsarIntegrityValidation: platform !== "linux",
    onlyLoadAppFromAsar: true,
  };
}

function refuse(at) {
  // Diagnostics name only a source site or an error code, never a path.
  const site =
    at instanceof Error
      ? at.message.startsWith("Standalone runtime refused")
        ? at.message
            .slice("Standalone runtime refused".length)
            .trim()
            .replace(/^\((.*)\)$/, "$1")
        : String(at.code ?? at.name)
      : at;
  throw new Error(site ? `Standalone runtime refused (${site})` : "Standalone runtime refused");
}

export function runtimeInput(platform, arch) {
  const target = `${platform === "win32" ? "win" : platform}-${arch}`;
  if (!["darwin", "win32", "linux"].includes(platform) || !Object.hasOwn(inputs, target)) refuse("L78");
  return Object.freeze({ version: "24.22.1", platform, arch, ...inputs[target] });
}

function directory(path) {
  if (!isAbsolute(path) || !lstatSync(path).isDirectory()) refuse("L83");
}

// Reject links and swaps. Hash the open descriptor, with a fixed bound even if
// the local file changes during verification. Never parse untrusted archives.
function measureFile(path, size, executable = false, keepBytes = false) {
  const stat = lstatSync(path);
  if (
    !stat.isFile() ||
    stat.nlink !== 1 ||
    stat.size !== size ||
    (process.platform !== "win32" && executable && (!(stat.mode & 0o100) || stat.mode & 0o7222))
  )
    refuse("L96");
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = fstatSync(fd);
    if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== size) refuse("L100");
    const hash = createHash("sha256");
    const data = Buffer.alloc(keepBytes ? size : Math.min(size, 1024 * 1024));
    for (let offset = 0; offset < size; ) {
      const index = keepBytes ? offset : 0;
      const count = readSync(fd, data, index, Math.min(size - offset, data.length), null);
      if (!count) refuse("L106");
      hash.update(data.subarray(index, index + count));
      offset += count;
    }
    const after = lstatSync(path);
    if (
      after.dev !== stat.dev ||
      after.ino !== stat.ino ||
      after.nlink !== 1 ||
      after.size !== size ||
      after.ctimeMs !== stat.ctimeMs
    )
      refuse("L118");
    return { data, sha256: hash.digest("hex") };
  } finally {
    closeSync(fd);
  }
}

function checkedFile(path, size, sha256, executable = false, keepBytes = false) {
  const result = measureFile(path, size, executable, keepBytes);
  if (result.sha256 !== sha256) refuse("L127");
  return result.data;
}

export function verifyRuntimeExecutable(path, platform, arch) {
  try {
    const pin = runtimeInput(platform, arch);
    checkedFile(path, pin.executableBytes, pin.executableSha256, true);
  } catch (cause) {
    refuse(cause);
  }
}

function receipt(pin) {
  return Buffer.from(`${JSON.stringify(pin)}\n`);
}

export function verifyStandalone(resources, platform = process.platform, arch = process.arch) {
  try {
    const pin = runtimeInput(platform, arch);
    const runtime = join(resources, "runtime");
    directory(resources);
    directory(runtime);
    const name = platform === "win32" ? "node.exe" : "node";
    if (readdirSync(runtime).length !== 3) refuse("L151");
    const expected = receipt(pin);
    checkedFile(
      join(runtime, "manifest.json"),
      expected.length,
      createHash("sha256").update(expected).digest("hex"),
    );
    checkedFile(join(runtime, "LICENSE"), pin.licenseBytes, pin.licenseSha256);
    const command = join(runtime, name);
    verifyRuntimeExecutable(command, platform, arch);
    return command;
  } catch (cause) {
    refuse(cause);
  }
}

// The application and the runtime include the target-native control payloads
// as part of their bundles. The daemon tree also includes every external
// dependency, helper, launcher and their metadata. Use canonical relative names
// and hash open files. A manifest next to a helper cannot authorize that helper.
const resourceFile = "dist/main/package-resources.json";
export function memberDigest(rows) {
  const hash = createHash("sha256");
  for (const name of [...rows.keys()].sort()) {
    hash.update(name).update("\0").update(rows.get(name)).update("\0");
  }
  return hash.digest("hex");
}

function collect(root, names, files, prefix, depth = 0) {
  if (depth > 64) refuse("L181");
  directory(root);
  for (const name of names) {
    if (!name || /[\\/\0]/.test(name) || name === ".." || name === "." || files.size >= 100000)
      refuse("L184");
    const path = join(root, name);
    const key = prefix + name;
    const stat = lstatSync(path);
    if (stat.isDirectory()) {
      collect(path, readdirSync(path), files, `${key}/`, depth + 1);
    } else {
      if (!stat.isFile() || stat.size > 512 * 1024 * 1024) refuse("L191");
      const native = depth === 0 && /^(ocw-checkout(?:\.exe)?|ocw-folders)$/.test(name);
      files.set(key, measureFile(path, stat.size, native).sha256);
    }
  }
}

export function applicationDigest(dist) {
  const files = new Map();
  collect(dist, ["main", "preload", "renderer", "assets"], files, "dist/");
  files.delete(resourceFile);
  return memberDigest(files);
}

export function createResourceManifest(daemon, platform, arch, application) {
  const pin = runtimeInput(platform, arch);
  if (typeof application !== "string" || !/^[a-f0-9]{64}$/.test(application)) refuse("L207");
  const files = new Map();
  directory(daemon);
  collect(daemon, readdirSync(daemon), files, "");
  const windows = platform === "win32";
  const file = join(daemon, "manifest.json");
  const size = lstatSync(file).size;
  if (!size || size > 1024 * 1024) refuse("L214");
  const manifest = JSON.parse(checkedFile(file, size, files.get("manifest.json"), false, true).toString());
  const entry = "ocw-runtime.mjs";
  const checkout = windows ? "ocw-checkout.exe" : "ocw-checkout";
  const folders = "ocw-folders";
  if (
    manifest.file !== entry ||
    !manifest.bytes ||
    manifest.bytes !== lstatSync(join(daemon, entry)).size ||
    manifest.sha256 !== files.get(entry) ||
    files.has(windows ? "ocw-checkout" : "ocw-checkout.exe") ||
    files.has("ocw-folders.exe") ||
    !Array.isArray(manifest.folderHelpers) ||
    !Array.isArray(manifest.checkoutHelpers) ||
    manifest.checkoutHelpers.length !== 1 ||
    manifest.folderHelpers.length !== (windows ? 0 : 1) ||
    (windows && files.has(folders))
  )
    refuse("L232");
  function companion(meta, name) {
    const bytes = lstatSync(join(daemon, name)).size;
    if (
      !bytes ||
      bytes > 1024 * 1024 ||
      !files.has(name) ||
      meta?.arch !== arch ||
      meta.platform !== platform ||
      meta.sha256 !== files.get(name) ||
      meta.protocol !== 1 ||
      (name === checkout && (meta.basename !== name || meta.bytes !== bytes))
    )
      refuse("L245");
    return meta.sha256;
  }
  const inventory = {
    schema: 1,
    platform,
    arch,
    application,
    node: pin.executableSha256,
    license: pin.licenseSha256,
    daemon: manifest.sha256,
    checkout: companion(manifest.checkoutHelpers[0], checkout),
    folders: windows ? null : companion(manifest.folderHelpers[0], folders),
    files: files.size,
    tree: memberDigest(files),
  };
  return Buffer.from(`${JSON.stringify(inventory)}\n`);
}

export function verifyResourceManifest(daemon, platform, arch, expected, application) {
  try {
    if (
      !Buffer.isBuffer(expected) ||
      expected.length > 4096 ||
      !createResourceManifest(daemon, platform, arch, application).equals(expected)
    )
      refuse("L271");
  } catch (cause) {
    refuse(cause);
  }
}

// Electron exposes its trusted archive through node:fs. Offline inspection
// supplies the same bytes extracted from the independently checked archive.
function embeddedManifest(resources) {
  const path = join(resources, "app.asar", resourceFile);
  if (lstatSync(path).size > 4096) refuse("L281");
  return readFileSync(path);
}

export function standaloneDaemon(resources, archiveManifest) {
  try {
    const command = verifyStandalone(resources);
    const cwd = join(resources, "daemon");
    directory(cwd);
    const inventory = archiveManifest ?? embeddedManifest(resources);
    verifyResourceManifest(
      cwd,
      process.platform,
      process.arch,
      inventory,
      JSON.parse(inventory.toString()).application,
    );
    const file = join(cwd, "manifest.json");
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024) refuse("L300");
    const manifest = JSON.parse(readFileSync(file, "utf8"));
    const entry = join(cwd, "ocw-runtime.mjs");
    const size = lstatSync(entry).size;
    if (!size || size > 64 * 1024 * 1024 || manifest.file !== "ocw-runtime.mjs" || manifest.bytes !== size)
      refuse("L305");
    checkedFile(entry, size, manifest.sha256);
    return { command, entry, cwd, manifest };
  } catch (cause) {
    refuse(cause);
  }
}

// Build time only. Feed verified bytes directly to the OS archive reader. It
// writes a single named member to a new descriptor, never archive-chosen paths.
function extract(archive, member, dest, executable) {
  const windows = process.platform === "win32";
  const root = process.env.SystemRoot;
  if (windows && (!root || !win32.isAbsolute(root))) refuse("L318");
  const tar = windows ? win32.join(root, "System32", "tar.exe") : "/usr/bin/tar";
  const fd = openSync(dest, "wx", 0o600);
  const zip = member.startsWith("node-v24.22.1-win-");
  // Windows tar cannot stream a ZIP from stdin (its directory is at the end). It reads a private copy of the
  // already verified bytes instead; every extracted byte is still checked against the member pins below.
  const scratch = zip ? mkdtempSync(join(tmpdir(), "ocw-node-")) : null;
  try {
    const source = scratch ? join(scratch, "node.zip") : "-";
    if (scratch) writeFileSync(source, archive, { mode: 0o600, flag: "wx" });
    const result = spawnSync(tar, [zip ? "-xOf" : "-xzOf", source, member], {
      env: { ...(windows ? { SystemRoot: root } : { PATH: "/usr/bin:/bin" }), NODE_V8_COVERAGE: undefined },
      stdio: [scratch ? "ignore" : "pipe", fd, "pipe"],
      ...(scratch ? {} : { input: archive }),
      timeout: 60_000,
      windowsHide: true,
    });
    // BSD tar stops reading the ZIP once it finds the member. The parent may
    // still be writing the unused tail. Require successful exit and verify
    // every output byte against the independent member pins below.
    if (
      result.status !== 0 ||
      result.stderr?.length ||
      (result.error && !(zip && result.error.code === "EPIPE"))
    )
      refuse(
        result.status !== 0
          ? `L338 status ${result.status}`
          : result.stderr?.length
            ? "L338 stderr"
            : "L338 error",
      );
  } finally {
    closeSync(fd);
    if (scratch) rmSync(scratch, { force: true, recursive: true });
  }
  chmodSync(dest, executable ? 0o555 : 0o444);
}

export function stageStandalone({ resources, archives, platform, arch }) {
  let created;
  try {
    const pin = runtimeInput(platform, arch);
    directory(archives);
    directory(resources);
    const archive = checkedFile(
      join(archives, pin.archive),
      pin.archiveBytes,
      pin.archiveSha256,
      false,
      true,
    );
    const runtime = join(resources, "runtime");
    mkdirSync(runtime, { mode: 0o700 });
    created = runtime;
    const prefix = pin.archive.replace(/\.(tar\.gz|zip)$/, "");
    const windows = platform === "win32";
    extract(
      archive,
      `${prefix}/${windows ? "node.exe" : "bin/node"}`,
      join(runtime, windows ? "node.exe" : "node"),
      true,
    );
    extract(archive, `${prefix}/LICENSE`, join(runtime, "LICENSE"), false);
    writeFileSync(join(runtime, "manifest.json"), receipt(pin), { mode: 0o444, flag: "wx" });
    const exe = verifyStandalone(resources, platform, arch);
    if (platform === "darwin")
      execFileSync("/usr/bin/codesign", ["--verify", "--strict", exe], {
        stdio: "pipe",
        env: { NODE_V8_COVERAGE: undefined },
        timeout: 60_000,
      });
    chmodSync(runtime, 0o755);
    return exe;
  } catch (cause) {
    if (created) rmSync(created, { force: true, recursive: true });
    refuse(cause);
  }
}
