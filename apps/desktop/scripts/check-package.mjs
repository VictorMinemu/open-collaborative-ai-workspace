// Check an unpacked desktop package with the exact interpreter and entry that
// main will launch. The release inspector uses this same check on the zip.
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runtimeInput, standaloneDaemon } from "./runtime-inputs.mjs";

const windows = process.platform === "win32";
const layouts = {
  darwin: { exe: "mac-arm64/OCW.app/Contents/MacOS/OCW", resources: "mac-arm64/OCW.app/Contents/Resources" },
  win32: { exe: "win-unpacked/OCW.exe", resources: "win-unpacked/resources" },
  linux: { exe: "linux-unpacked/ocw", resources: "linux-unpacked/resources" },
};
const sdk = "@anthropic-ai/claude-agent-sdk";
const check = (ok) => {
  if (!ok) throw new Error("Invalid desktop package");
};

function companion(daemon, entries, name, run) {
  check(Array.isArray(entries) && entries.length === 1);
  const [meta] = entries;
  const file = join(daemon, name);
  const stat = lstatSync(file);
  check(
    meta.platform === process.platform &&
      meta.arch === process.arch &&
      meta.protocol === 1 &&
      stat.isFile() &&
      stat.nlink === 1 &&
      stat.size > 0 &&
      stat.size <= 1024 * 1024 &&
      (windows || (!(stat.mode & 0o7222) && stat.mode & 0o100)),
  );
  const bytes = readFileSync(file);
  check(createHash("sha256").update(bytes).digest("hex") === meta.sha256);
  if (name !== "ocw-folders") check(meta.basename === name && meta.bytes === bytes.length);
  if (process.platform === "darwin") run("/usr/bin/codesign", ["--verify", "--strict", file]);
  return file;
}

/** True when this Windows process runs with a High (elevated) mandatory integrity level. */
function elevated() {
  const root = process.env.SystemRoot;
  if (!root) return false;
  try {
    const groups = execFileSync(join(root, "System32", "whoami.exe"), ["/groups"], {
      encoding: "utf8",
      timeout: 30_000,
      windowsHide: true,
    });
    return groups.includes("S-1-16-12288") || groups.includes("S-1-16-16384");
  } catch {
    return false;
  }
}

function probeHelpers(daemon, manifest, home, run) {
  const checkout = companion(
    daemon,
    manifest.checkoutHelpers,
    windows ? "ocw-checkout.exe" : "ocw-checkout",
    run,
  );
  const tree = join(home, "tree");
  mkdirSync(tree, { mode: 0o700 });
  const stat = lstatSync(tree, { bigint: true });
  const key = `${stat.dev}:${stat.ino}`;
  // Same non-destructive admission, check and release as checkout.ts. No Git command.
  const request = [tree, key, key, "G", randomUUID().replaceAll("-", ""), "PR"].join("\0");
  if (windows && elevated()) {
    // An elevated token (hosted CI) creates files owned by Administrators, which the helper's owner-only
    // admission refuses by design. It still must start and refuse with its one-letter verdict.
    let verdict = "";
    try {
      run(checkout, [], { input: request });
    } catch (cause) {
      verdict = String(cause?.stdout ?? "").trim();
    }
    check(verdict === "X");
    console.log("Checkout helper admission skipped: elevated Windows token (refused as designed)");
  } else {
    const marker = run(checkout, [], { input: request });
    check(
      marker.match(/^OCW_CHECKOUT_V1:(darwin|linux|win32):(arm64|x64):[a-f0-9]{64}\nY$/) &&
        marker.startsWith(`OCW_CHECKOUT_V1:${process.platform}:${process.arch}:`),
    );
  }
  if (windows) {
    // The folder companion is POSIX only. Windows cannot claim that capability.
    check(
      Array.isArray(manifest.folderHelpers) &&
        !manifest.folderHelpers.length &&
        !existsSync(join(daemon, "ocw-folders")) &&
        !existsSync(join(daemon, "ocw-folders.exe")),
    );
    return;
  }
  const folders = companion(daemon, manifest.folderHelpers, "ocw-folders", run);
  const vault = join(home, "vault");
  mkdirSync(vault, { mode: 0o700 });
  const fields = ["probe", tree, vault, "", "", "", randomUUID(), "", "", "", ""];
  const input = Buffer.concat(
    fields.map((value) => {
      const bytes = Buffer.from(value);
      const header = Buffer.alloc(4);
      header.writeUInt32BE(bytes.length);
      return Buffer.concat([header, bytes]);
    }),
  );
  check(/^OCW1 [0-9a-f./]+ [0-9a-f./]+ 0 0$/.test(run(folders, [], { input })));
}

// Executed by the installed standalone Node. The two inert files occupy the
// protected descriptors only in the parent. The synthetic adapter detects a
// leaked handle even if Node reuses either descriptor for its own event loop.
async function probeChildren() {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { execFileSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const identity = (fd) => {
    const st = fs.fstatSync(fd, { bigint: true });
    return `${st.dev}:${st.ino}`;
  };
  const ids = [identity(3), identity(4)];
  const deps = path.join(process.cwd(), "node_modules") + path.sep;
  for (const name of ["@anthropic-ai/claude-agent-sdk", "playwright-core", "@lydell/node-pty"]) {
    const file = fs.realpathSync(fileURLToPath(import.meta.resolve(name)));
    if (!file.startsWith(deps)) throw new Error("External dependency");
  }
  const sdk = await import("@anthropic-ai/claude-agent-sdk");
  if (typeof sdk.query !== "function") throw new Error("SDK unavailable");
  const call = (args) =>
    execFileSync(process.execPath, args, {
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 30_000,
    }).trim();
  const check = call([path.join(process.cwd(), "ocw-runtime.mjs"), "browser-agent", "--check"]);
  if (!/^browser-agent ok \d+\.\d+\.\d+$/.test(check)) throw new Error("Browser unavailable");
  // ADR-0203: the native terminal component loads under this Node, from this folder.
  const terminal = call([path.join(process.cwd(), "ocw-runtime.mjs"), "terminal-agent", "--check"]);
  if (!/^terminal-agent ok \d+\.\d+\.\d+$/.test(terminal)) throw new Error("Terminal unavailable");
  const adapter = call([
    "--eval",
    `
    const fs=require("node:fs");
    if(Object.keys(process.env).some(k=>/^(NODE_|ELECTRON_|OCW_DEVICE_|OCW_FOLDER_|LD_|DYLD_|VSCODE_)/i.test(k)))process.exit(2);
    for(let fd of [3,4]) {
      let st;
      try {st=fs.fstatSync(fd,{bigint:true});} catch {continue;}
      if(process.argv.slice(1).includes(String(st.dev)+":"+String(st.ino)))process.exit(3);
    }
    process.stdout.write(process.execPath)
  `,
    ...ids,
  ]);
  if (adapter !== process.execPath) throw new Error("Adapter runtime changed");
  process.stdout.write(check);
}

function checkDependencies(daemon, manifest) {
  const modules = join(daemon, "node_modules");
  check(lstatSync(modules).isDirectory());
  const scope = join(modules, "@anthropic-ai");
  check(lstatSync(scope).isDirectory());
  check(!readdirSync(scope).some((name) => /^claude-agent-sdk-(darwin|linux|win32)/.test(name)));
  const folder = join(scope, "claude-agent-sdk");
  check(!["cli.js", "claude", "claude.exe"].some((name) => existsSync(join(folder, name))));
  for (const name of [sdk, "playwright-core", "@lydell/node-pty"]) {
    const dep = join(modules, name);
    check(lstatSync(dep).isDirectory());
    const { version } = JSON.parse(readFileSync(join(dep, "package.json"), "utf8"));
    check(typeof version === "string" && manifest.external.find((p) => p.name === name)?.version === version);
  }
}

export async function inspectPackagedRuntime(resources, platform, release) {
  // The native realpath expands Windows 8.3 short names (RUNNER~1), which the checkout helper compares against
  // the final path of each handle.
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "ocw-runtime-check-")));
  let stage = "start";
  try {
    check(platform === process.platform);
    stage = "package";
    const { inspectPackage, checkResourceCopy } = await import("./package-security.mjs");
    const dist = join(dirname(fileURLToPath(import.meta.url)), "..", "dist");
    const installed = realpathSync(resources);
    const archive = await inspectPackage(installed, platform, process.arch, dist);
    if (process.env.OCW_RELEASE_BUILD === "1") check(archive.releaseBuild);
    if (archive.releaseBuild) {
      checkResourceCopy(release, platform, archive);
      const { verifyReleasePackage } = await import("./release-gate.mjs");
      await verifyReleasePackage(release, installed, archive);
    }
    stage = "daemon";
    const { command, entry, cwd, manifest } = standaloneDaemon(installed, archive.manifest);
    check(
      lstatSync(resources).isDirectory() &&
        manifest.file === "ocw-runtime.mjs" &&
        manifest.bytes === lstatSync(entry).size,
    );
    const empty = join(home, "empty");
    mkdirSync(empty, { mode: 0o700 });
    // Build the environment from scratch. Even an inherited Node coverage
    // override must be explicitly suppressed by the spawning process.
    const env = {
      HOME: home,
      USERPROFILE: home,
      OCW_HOME: home,
      PATH: empty,
      TMP: home,
      TEMP: home,
      TMPDIR: home,
      NODE_V8_COVERAGE: undefined,
      ...(windows ? { SystemRoot: process.env.SystemRoot, APPDATA: home, LOCALAPPDATA: home } : {}),
    };
    const run = (file, args, options = {}) =>
      execFileSync(file, args, {
        cwd,
        env,
        encoding: "utf8",
        timeout: 60_000,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
        ...options,
      }).trim();
    stage = "dependencies";
    checkDependencies(cwd, manifest);
    if (platform === "darwin") run("/usr/bin/codesign", ["--verify", "--strict", command]);
    stage = "node-version";
    check(run(command, ["--version"]) === `v${runtimeInput(platform, process.arch).version}`);
    stage = "helpers";
    probeHelpers(cwd, manifest, home, run);
    stage = "runtime-version";
    const out = run(command, [entry, "version"]);
    check(/^\d+\.\d+\.\d+/.test(out));
    stage = "browser";
    const files = [];
    try {
      for (const name of ["folder", "identity"]) files.push(openSync(join(home, name), "wx+", 0o600));
      const browser = run(
        command,
        ["--input-type=module", "--eval", `await (${probeChildren.toString()})();`],
        {
          stdio: ["ignore", "pipe", "pipe", ...files],
        },
      );
      check(/^browser-agent ok \d+\.\d+\.\d+$/.test(browser));
    } finally {
      for (const fd of files) closeSync(fd);
    }
    console.log("Verified packaged standalone runtime, browser engine, SDK, adapter and native companions");
  } catch (cause) {
    // Name the stage and an error code or exit status only: no paths or output.
    // A helper's one-letter verdict (B, X) is safe to show; any other output is not.
    const verdict = String(cause?.stdout ?? "")
      .trim()
      .split("\n")
      .at(-1);
    const detail =
      cause?.code ??
      (typeof cause?.status === "number"
        ? `exit ${cause.status}${/^[A-Z]$/.test(verdict ?? "") ? ` ${verdict}` : ""}`
        : cause?.name);
    throw new Error(`Packaged standalone runtime inspection failed (${stage}${detail ? `: ${detail}` : ""})`);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try {
    const release = join(dirname(fileURLToPath(import.meta.url)), "..", "release");
    const layout = layouts[process.platform];
    check(layout && lstatSync(join(release, layout.exe)).isFile());
    await inspectPackagedRuntime(join(release, layout.resources), process.platform, release);
  } catch (cause) {
    console.error(
      cause instanceof Error && cause.message.startsWith("Packaged standalone runtime inspection failed")
        ? cause.message
        : "Packaged standalone runtime inspection failed",
    );
    process.exitCode = 1;
  }
}
