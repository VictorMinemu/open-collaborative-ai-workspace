// Inspection uses the reader, archive and metadata libraries shipped with the
// pinned builder. No Electron entry point or helper is launched here.
import { createHash } from "node:crypto";
import { cpSync, lstatSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, relative, sep } from "node:path";
import { releaseLayout } from "../src/main/release-proof.ts";
import { UPDATE_VERSION } from "../src/main/update-channel.ts";
import {
  applicationDigest,
  createResourceManifest,
  memberDigest,
  packagePolicy,
  verifyResourceManifest,
  verifyStandalone,
} from "./runtime-inputs.mjs";

export { applicationDigest, createResourceManifest, packagePolicy, verifyResourceManifest };

const req = createRequire(import.meta.url);
const builder = createRequire(createRequire(req.resolve("electron-builder")).resolve("app-builder-lib"));
const { FuseV1Options: options, FuseVersion, getCurrentFuseWire } = builder("@electron/fuses");
const { getRawHeader } = builder("@electron/asar");
const sha256 = (input) => createHash("sha256").update(input).digest("hex");
const maxArchive = 512 * 1024 * 1024;

function check(ok) {
  if (!ok) throw new Error("Invalid desktop package");
}

export function checkFuses(wire, platform, arch) {
  const expected = packagePolicy(platform, arch);
  check(wire?.version === FuseVersion.V1);
  for (const [key, value] of Object.entries(expected)) {
    const option = options[key[0].toUpperCase() + key.slice(1)];
    // The official reader returns the V1 byte values for disabled and enabled.
    check(Number.isInteger(option) && wire[option] === (value ? 49 : 48));
  }
}

function regular(path, limit) {
  const stat = lstatSync(path);
  check(
    stat.isFile() && stat.nlink === 1 && stat.size > 0 && stat.size <= limit && realpathSync(path) === path,
  );
  return stat.size;
}

function read(path, limit) {
  const size = regular(path, limit);
  const bytes = readFileSync(path);
  check(bytes.length === size);
  return bytes;
}

// The launch entry is already bundled. The checkout-only tsx launcher pulls
// in a compiler and an optional macOS watcher. They have no runtime role and
// native signing would change their bytes after the inventory is embedded.
const developmentTool = /^(?:(?:esbuild|fsevents|tsx)$|@esbuild(?:\/|$))/;
export function stageDaemon(source, stage) {
  const lock = read(join(source, "npm-shrinkwrap.json"), 16 * 1024 * 1024);
  const manifest = JSON.parse(read(join(source, "manifest.json"), 1024 * 1024).toString());
  check(manifest.externalLockSha256 === sha256(lock));
  const { lockfileVersion, packages } = JSON.parse(lock.toString());
  check(lockfileVersion === 3 && packages?.[""] && !Array.isArray(packages));
  // If the bundle's locked external tree ever needs these tools, stop and
  // review that target before removing any regular, peer or optional input.
  for (const [location, pkg] of Object.entries(packages)) {
    check(!developmentTool.test(location.split("node_modules/").at(-1)));
    for (const group of ["dependencies", "peerDependencies", "optionalDependencies"]) {
      check(!Object.keys(pkg[group] ?? {}).some((name) => developmentTool.test(name)));
    }
  }
  cpSync(source, stage, {
    recursive: true,
    dereference: true,
    filter: (path) => {
      const name = relative(source, path).split(sep).join("/");
      if (/\.map$|\.test\.ts$|vitest\.config\.ts$/.test(name)) return false;
      if (!name.startsWith("node_modules/")) return true;
      const member = name.slice("node_modules/".length);
      return !developmentTool.test(member) && !/^\.bin\/(?:tsx|esbuild)(?:\.cmd|\.ps1)?$/.test(member);
    },
  });
}

export function readArchive(resources, expected) {
  try {
    check(lstatSync(resources).isDirectory() && realpathSync(resources) === resources);
    const names = readdirSync(resources).filter((name) => /^(?:app|default_app)(?:\.|$)|\.asar$/i.test(name));
    check(names.length === 1 && names[0] === "app.asar");
    const archive = join(resources, "app.asar");
    const bytes = read(archive, maxArchive);
    check(sha256(bytes) === expected);
    const { headerSize, headerString, header } = getRawHeader(archive);
    check(headerSize > 0 && headerSize <= 32 * 1024 * 1024 && header?.files);
    // Hash the actual contents of every member, including lazy renderer assets.
    // Do not resolve a link or follow an unpacked member outside the archive.
    const data = bytes.subarray(8 + headerSize);
    const entries = new Map();
    const ranges = [];
    const digests = new Map();
    function visit(files, dir, depth) {
      check(depth < 32 && files && typeof files === "object" && !Array.isArray(files));
      for (const [name, file] of Object.entries(files)) {
        check(name && name !== "." && name !== ".." && !/[/\\\0]/.test(name) && !file.unpacked && !file.link);
        const path = dir + name;
        if (file.files) {
          visit(file.files, `${path}/`, depth + 1);
          continue;
        }
        const offset = Number(file.offset);
        const size = file.size;
        check(
          Number.isSafeInteger(offset) &&
            offset >= 0 &&
            String(offset) === file.offset &&
            Number.isSafeInteger(size) &&
            size >= 0 &&
            size <= data.length - offset &&
            file.integrity?.algorithm === "SHA256",
        );
        const member = data.subarray(offset, offset + size);
        check(sha256(member) === file.integrity.hash);
        if (path !== "package.json") {
          check(path.startsWith("dist/"));
          if (path !== "dist/main/package-resources.json") digests.set(path, file.integrity.hash);
        }
        entries.set(path, member);
        if (size) ranges.push([offset, size]);
      }
    }
    visit(header.files, "", 0);
    let end = 0;
    for (const [offset, size] of ranges.sort((a, b) => a[0] - b[0])) {
      check(end === offset);
      end += size;
    }
    check(end === data.length);
    const { main, version } = JSON.parse(entries.get("package.json").toString());
    const { releaseBuild } = JSON.parse(entries.get("dist/main/build-flags.json").toString());
    const manifest = entries.get("dist/main/package-resources.json");
    check(
      main === "dist/main/index.cjs" &&
        entries.get(main)?.length &&
        entries.get("dist/main/mac-swap-helper.cjs")?.length &&
        manifest?.length &&
        manifest.length <= 16 * 1024 * 1024 &&
        typeof releaseBuild === "boolean" &&
        typeof version === "string" &&
        UPDATE_VERSION.test(version),
    );
    return {
      sha256: expected,
      headerHash: sha256(headerString),
      manifest,
      version,
      releaseBuild,
      application: memberDigest(digests),
    };
  } catch {
    throw new Error("Invalid desktop package archive");
  }
}

function nativeHeader(platform, bundle, executable, hash) {
  if (platform === "darwin") {
    const { parse } = builder("plist");
    const plist = parse(read(join(bundle, "Info.plist"), 4 * 1024 * 1024).toString());
    const metadata = plist.ElectronAsarIntegrity?.["Resources/app.asar"];
    check(
      plist.CFBundleIdentifier === "dev.ocw.desktop" &&
        plist.CFBundleExecutable === "OCW" &&
        metadata?.algorithm === "SHA256" &&
        metadata.hash === hash,
    );
  }
  if (platform === "win32") {
    // Read the PE resources, including on signed files. Publisher verification is separate.
    const { NtExecutable, NtExecutableResource } = builder("resedit");
    const pe = NtExecutable.from(read(executable, maxArchive), { ignoreCert: true });
    const entries = NtExecutableResource.from(pe).entries.filter(
      (item) => item.type === "INTEGRITY" && item.id === "ELECTRONASAR",
    );
    check(entries.length === 1 && entries[0].bin.byteLength < 8192);
    const rows = JSON.parse(Buffer.from(entries[0].bin).toString());
    check(
      Array.isArray(rows) &&
        rows.length === 1 &&
        rows[0].file === "resources\\app.asar" &&
        rows[0].alg === "SHA256" &&
        rows[0].value === hash,
    );
  }
}

// The independent release proof includes the exact companion named by the
// existing release layout. Only a protected build produces a release copy.
function resourceCopy(release, platform, archive) {
  check(
    archive.releaseBuild === true &&
      Buffer.isBuffer(archive.manifest) &&
      archive.manifest.length > 0 &&
      archive.manifest.length <= 4096 &&
      lstatSync(release).isDirectory(),
  );
  const name = releaseLayout(archive.version, platform).names.find((file) =>
    file.endsWith(".resources.json"),
  );
  check(name);
  return join(realpathSync(release), name);
}

export function checkResourceCopy(release, platform, archive) {
  check(read(resourceCopy(release, platform, archive), 4096).equals(archive.manifest));
}

export function writeResourceCopy(release, platform, archive) {
  if (archive.releaseBuild === false) return;
  writeFileSync(resourceCopy(release, platform, archive), archive.manifest, { mode: 0o444, flag: "wx" });
  checkResourceCopy(release, platform, archive);
}

// The build gate captures the exact archive digest before the outer signature.
// Linux has no Electron embedded check and also requires a verified outer artifact
// at release. A local directory inspection makes no publisher claim.
export async function inspectPackage(resources, platform, arch, dist) {
  try {
    packagePolicy(platform, arch);
    const mac = platform === "darwin";
    const bundle = dirname(resources);
    check(basename(resources) === (mac ? "Resources" : "resources"));
    const executable = join(bundle, mac ? "MacOS/OCW" : platform === "win32" ? "OCW.exe" : "ocw");
    regular(executable, maxArchive);
    if (mac) {
      const framework = join(bundle, "Frameworks", "Electron Framework.framework");
      const path = realpathSync(join(framework, "Electron Framework"));
      check(path === join(framework, "Versions", "A", "Electron Framework"));
      regular(path, maxArchive);
    }
    const expected = read(join(dist, "package-archive.sha256"), 64).toString();
    const archive = readArchive(resources, expected);
    check(archive.manifest.equals(read(join(dist, "main", "package-resources.json"), 4096)));
    nativeHeader(platform, bundle, executable, archive.headerHash);
    checkFuses(await getCurrentFuseWire(executable), platform, arch);
    verifyStandalone(resources, platform, arch);
    verifyResourceManifest(join(resources, "daemon"), platform, arch, archive.manifest, archive.application);
    return { ...archive, executableSha256: sha256(read(executable, maxArchive)) };
  } catch (cause) {
    // Keep the refusal generic, but carry which check failed so a release build can be diagnosed.
    throw new Error("Invalid desktop package", { cause });
  }
}
