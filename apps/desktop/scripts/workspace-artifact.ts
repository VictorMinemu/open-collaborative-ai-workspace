// Node 24 and the packaged Playwright harness share the same pre-launch checks.
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";

type Mode = "proof" | "ordinary" | "release";
export type PackageInput = {
  root: string;
  platform: string;
  arch: string;
  mode: Mode;
  source: string;
  tools: string;
  fixture: string;
};
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const sha = /^[0-9a-f]{64}$/;

export function assertPackageMode(bytes: Buffer, mode: Mode) {
  if (
    !["proof", "ordinary", "release"].includes(mode) ||
    bytes.includes("--proof-entry") ||
    bytes.includes("OCW_WORKSPACE_PROOF") ||
    (mode !== "proof" && bytes.includes("workspace-proof.ts")) ||
    bytes.includes("OCW_PACKAGED_LOGIN_TEST_ENTRY") !== (mode === "proof")
  ) {
    throw new Error("Wrong packaged workspace entry");
  }
}

function read(path: string, executable = false) {
  const stat = lstatSync(path);
  if (
    !stat.isFile() ||
    !stat.size ||
    stat.size > 512 * 1024 * 1024 ||
    realpathSync(path) !== path ||
    (executable && process.platform !== "win32" && !(stat.mode & 0o100))
  ) {
    throw new Error("Unexpected package member");
  }
  return readFileSync(path);
}

function findBundle({ root, platform, arch }: PackageInput) {
  const output = join(root, "release");
  const mac = platform === "darwin";
  const win = platform === "win32";
  if (!(mac && arch === "arm64") && !((platform === "linux" || win) && arch === "x64"))
    throw new Error("Unsupported package target");
  const target = mac ? "mac-arm64" : win ? "win-unpacked" : "linux-unpacked";
  const entries = readdirSync(output, { withFileTypes: true });
  // electron-builder can leave diagnostic YAML alongside the chosen target.
  if (
    !entries.some((e) => e.name === target && e.isDirectory()) ||
    entries.some(
      (e) => e.name !== target && !(e.isFile() && /^builder-(debug|effective-config)\.ya?ml$/.test(e.name)),
    )
  )
    throw new Error("Ambiguous packaged output");
  const base = join(output, target);
  const bundle = mac ? join(base, "OCW.app", "Contents") : base;
  if (
    mac &&
    readdirSync(base)
      .filter((n) => n.endsWith(".app"))
      .join() !== "OCW.app"
  )
    throw new Error("Ambiguous app directory");
  const folder = mac ? join(bundle, "MacOS") : bundle;
  const name = mac ? "OCW" : win ? "OCW.exe" : "ocw";
  if (mac && readdirSync(folder).join() !== name) throw new Error("Ambiguous main executable");
  return { executable: join(folder, name), resources: join(bundle, mac ? "Resources" : "resources") };
}

export function inspectWorkspacePackage(input: PackageInput) {
  const { root, mode, source, fixture, tools, platform, arch } = input;
  const dir = lstatSync(root);
  if (
    !dir.isDirectory() ||
    realpathSync(root) !== root ||
    (process.platform !== "win32" && (dir.uid !== process.getuid?.() || (dir.mode & 0o077) !== 0)) ||
    ![source, fixture, tools].every((v) => sha.test(v))
  )
    throw new Error("Invalid workspace build identity");
  const { executable, resources } = findBundle(input);
  const target = digest(read(executable, true));
  const archive = read(join(resources, "app.asar"));
  const dist = join(root, "dist");
  const main = read(join(dist, "main/index.cjs"));
  const flags = read(join(dist, "main/build-flags.json"));
  const renderer = read(join(dist, "renderer/workspace/assets.json"));
  assertPackageMode(main, mode);
  assertPackageMode(archive, mode);
  if (
    JSON.parse(flags.toString()).releaseBuild !== (mode === "release") ||
    !archive.includes(main) ||
    !archive.includes(flags) ||
    !archive.includes(renderer)
  )
    throw new Error("Package does not contain this build");
  const daemon = join(resources, "daemon");
  const manifest = read(join(daemon, "manifest.json"));
  if (!manifest.equals(read(join(dist, "daemon/manifest.json")))) throw new Error("Unknown daemon build");
  const meta = JSON.parse(manifest.toString());
  const script = read(join(daemon, "ocw-runtime.mjs"));
  if (
    meta.file !== "ocw-runtime.mjs" ||
    meta.sha256 !== digest(script) ||
    meta.bytes !== script.length ||
    !Array.isArray(meta.folderHelpers) ||
    !Array.isArray(meta.checkoutHelpers)
  )
    throw new Error("Invalid packaged daemon");
  for (const [name, helpers] of [
    ["ocw-folders", meta.folderHelpers],
    ["ocw-checkout", meta.checkoutHelpers],
  ] as const) {
    if (helpers.length > 1) throw new Error("Ambiguous daemon helper");
    for (const helper of helpers) {
      if (
        helper.platform !== platform ||
        helper.arch !== arch ||
        helper.sha256 !== digest(read(join(daemon, name + (platform === "win32" ? ".exe" : "")), true))
      )
        throw new Error("Changed daemon helper");
    }
  }
  return {
    version: 1,
    source,
    fixture,
    tools,
    platform,
    arch,
    mode,
    target,
    archive: digest(archive),
    main: digest(main),
    renderer: digest(renderer),
    daemon: digest(manifest),
  };
}

export function verifyWorkspacePackage(input: PackageInput, receipt: unknown) {
  if (JSON.stringify(inspectWorkspacePackage(input)) !== JSON.stringify(receipt))
    throw new Error("Stale workspace proof");
  return findBundle(input).executable;
}
