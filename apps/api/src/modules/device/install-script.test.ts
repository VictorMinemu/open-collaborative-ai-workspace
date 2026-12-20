import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimeDistManifest } from "@ocw/contracts";
import { checkoutArtifactForHost } from "@ocw/contracts/checkout-artifact";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { writeRuntimeDist } from "../../testing-runtime-dist";
import { assertScriptSafeUrl, renderInstallScript as renderWithLock } from "./install-script";

/**
 * Phase 07.12-06 (HSR-01, D-01, D-10, PD-04, PD-05): the installer the API serves at `/api/v1/runtime/install.sh`.
 * The rendering cases check what is embedded and how; the behaviour cases below run the rendered script with `sh`
 * in a scratch HOME against a loopback stub, with a fake npm (PD-19: never the real HOME, npm or network).
 */

const SHA = "a".repeat(64);

const EXTERNAL = [
  { name: "@anthropic-ai/claude-agent-sdk", version: "0.3.282" },
  { name: "@anthropic-ai/sdk", version: "0.128.0" },
  { name: "@modelcontextprotocol/sdk", version: "1.30.1" },
  { name: "zod", version: "4.6.5" },
];

/** A small npm-shrinkwrap.json for the pins, shaped like the one build-bundle.mjs writes (ME-03). */
function lockFor(external = EXTERNAL, rootName = "ocw-runtime-deps"): string {
  const packages: Record<string, unknown> = {
    "": { name: rootName, dependencies: Object.fromEntries(external.map((p) => [p.name, p.version])) },
  };
  for (const p of external) {
    packages[`node_modules/${p.name}`] = {
      version: p.version,
      resolved: `https://registry.npmjs.org/${p.name}/-/${p.name.split("/").pop()}-${p.version}.tgz`,
      integrity: `sha512-${createHash("sha512").update(p.name).digest("base64")}`,
    };
  }
  packages["node_modules/ajv"] = {
    version: "8.20.0",
    resolved: "https://registry.npmjs.org/ajv/-/ajv-8.20.0.tgz",
    integrity: `sha512-${createHash("sha512").update("ajv").digest("base64")}`,
  };
  return `${JSON.stringify({ name: rootName, lockfileVersion: 3, requires: true, packages }, null, 2)}\n`;
}

const LOCK = lockFor();
const sha256Hex = (text: string) => createHash("sha256").update(text).digest("hex");

/** The real renderer with the fixture lockfile unless a case passes its own. */
function renderInstallScript(input: {
  serverUrl: string;
  manifest: RuntimeDistManifest;
  externalLock?: string;
}): string {
  return renderWithLock({ externalLock: LOCK, ...input });
}

function manifestFor(bundle: Buffer | string, version = "0.1.0"): RuntimeDistManifest {
  const bytes = Buffer.from(bundle);
  return {
    version,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    bytes: bytes.length,
    file: "ocw-runtime.mjs",
    minNode: 24,
    external: EXTERNAL,
    externalLockSha256: sha256Hex(LOCK),
    bundled: [{ name: "ws", version: "8.21.3", license: "MIT" }],
    source: { repository: "https://github.com/VictorMinemu/open-collaborative-ai-workspace", commit: null },
    builtAt: "2026-10-29T08:00:00.000Z",
  };
}

const MANIFEST: RuntimeDistManifest = { ...manifestFor("x"), sha256: SHA };

describe("assertScriptSafeUrl (07.12-06, PD-05)", () => {
  it.each([
    "javascript:x",
    "https://u:p@h",
    "https://h/?q",
    "https://h/#f",
    "https://h/$(id)",
    "https://h/'x",
    "ftp://h.example",
    "https://h example",
    "https://h/`id`",
    "https://h/\nx",
    "",
  ])("refuses %j", (url) => {
    expect(() => assertScriptSafeUrl(url)).toThrow();
  });

  it.each([
    ["https://ocw.example.com", "https://ocw.example.com"],
    ["http://127.0.0.1:4290", "http://127.0.0.1:4290"],
    ["https://h.example/ocw", "https://h.example/ocw"],
    ["https://ocw.example.com/", "https://ocw.example.com"],
  ])("accepts %j (no trailing slash)", (url, expected) => {
    expect(assertScriptSafeUrl(url)).toBe(expected);
  });
});

describe("renderInstallScript (07.12-06, PD-04)", () => {
  const script = renderInstallScript({ serverUrl: "https://ocw.example.com/", manifest: MANIFEST });
  const lines = script.split("\n");

  it("is a POSIX sh script whose body runs only from main(), called on the last line", () => {
    expect(lines[0]).toBe("#!/bin/sh");
    expect(script).toContain("set -eu");
    expect(script).toContain("umask 077");
    expect(script).toMatch(/^main\(\) \{$/m);
    expect(script.trimEnd().split("\n").at(-1)).toBe('main "$@"');
  });

  it("embeds the server URL single-quoted, the version and the sha256", () => {
    expect(script).toContain("'https://ocw.example.com'");
    expect(script).toContain("'0.1.0'");
    expect(script).toContain(`'${SHA}'`);
    expect(script).toContain(`'${SHA.slice(0, 12)}'`);
  });

  it("embeds the lockfile and its package.json in quoted heredocs and installs them with npm ci (ME-03)", () => {
    const body = (marker: string) => {
      const start = lines.findIndex((l) => l.endsWith(`<<'${marker}'`));
      const end = lines.indexOf(marker, start + 1);
      expect(start, marker).toBeGreaterThan(0);
      expect(end, marker).toBeGreaterThan(start);
      return `${lines.slice(start + 1, end).join("\n")}\n`;
    };
    expect(body("OCW_EXTERNAL_LOCK")).toBe(LOCK);
    expect(JSON.parse(body("OCW_PACKAGE_JSON"))).toEqual({
      name: "ocw-runtime-deps",
      private: true,
      dependencies: Object.fromEntries(EXTERNAL.map((p) => [p.name, p.version])),
    });
    expect(script).toContain(
      'npm ci --prefix "$version_dir" --no-audit --no-fund --omit=optional --ignore-scripts',
    );
    expect(script).not.toMatch(/npm install\b/);
  });

  it("refuses an unsafe URL, a manifest that does not parse, and a lockfile that is not the manifest's", () => {
    expect(() => renderInstallScript({ serverUrl: "https://h/$(id)", manifest: MANIFEST })).toThrow();
    expect(() =>
      renderInstallScript({
        serverUrl: "https://ocw.example.com",
        manifest: { ...MANIFEST, version: "1.0.0'; id; '" },
      }),
    ).toThrow();
    const ok = { serverUrl: "https://ocw.example.com", manifest: MANIFEST };
    // Bytes other than the ones the manifest hashed.
    expect(() => renderInstallScript({ ...ok, externalLock: LOCK.replace("8.20.0", "8.20.1") })).toThrow(
      /externalLockSha256/,
    );
    // Hashed by its own manifest, but rooted at other pins or under another name, or not JSON.
    for (const lock of [
      lockFor(EXTERNAL.slice(0, 2)),
      lockFor(EXTERNAL, "other"),
      "{",
      `${LOCK}OCW_EXTERNAL_LOCK\n`,
    ]) {
      expect(() =>
        renderInstallScript({
          ...ok,
          manifest: { ...MANIFEST, externalLockSha256: sha256Hex(lock) },
          externalLock: lock,
        }),
      ).toThrow();
    }
  });

  it("never elevates and never evaluates text (outside comments)", () => {
    const code = lines.filter((l) => !/^\s*#/.test(l)).join("\n");
    expect(code).not.toMatch(/\bsudo\b/);
    expect(code).not.toMatch(/\beval\b/);
    expect(code).not.toMatch(/\|\s*(ba|da|z)?sh\b/);
  });

  // 07.17.1-03 (D-03, E27): the output is pinned byte for byte. The sha256 was captured from the renderer before the
  // lockfile checks moved to `runtimeExternalFiles` in contracts; a change to the template or its values breaks it.
  it("renders byte-identical install.sh (golden sha256, 07.17.1-03 E27)", () => {
    const golden = renderInstallScript({ serverUrl: "https://ocw.example.com/", manifest: MANIFEST });
    expect(sha256Hex(golden)).toBe("03ce2465754239086595d9b37b2f67e8fd6f224de2d0b12feb654f12684d8b40");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Behaviour: the rendered script run by `/bin/sh` (dash on Linux) in a scratch HOME. PATH holds only a case's own
// bin directory (a `node` link to this process's node and a fake `npm` that records its arguments and lays out a
// stub SDK) and a tools directory linking the few system commands the script uses, so no developer `~/.local/bin`,
// real npm or other node is ever reachable. The only server is a loopback stub serving the bundle.
// ---------------------------------------------------------------------------------------------------------------

const SDK = "@anthropic-ai/claude-agent-sdk";
const SYSTEM_TOOLS = ["uname", "id", "mktemp", "curl", "mkdir", "rm", "mv", "readlink", "cat", "ln", "chmod"];

const bundleFor = (version: string) =>
  `import "${SDK}";\nif (process.argv[2] === "version") console.log(${JSON.stringify(version)});\n` +
  `if (process.argv[2] === "home") console.log(process.env.OCW_HOME ?? "<unset>");\n`;

let root: string;
let tools: string;
let server: Server;
let stubUrl: string;
const stub = { bundle: bundleFor("0.1.0"), hits: 0 };
let caseSeq = 0;

interface Case {
  dir: string;
  home: string;
  bin: string;
  npmArgs: string;
  path: string;
}

/** A fresh scratch HOME and bin dir. `node`: a link to the real node, a fake that reports `22.12.0`, or none. */
async function newCase(opts: { node?: "real" | "old"; npm?: boolean } = {}): Promise<Case> {
  const dir = join(root, `case-${++caseSeq}`);
  const home = join(dir, "home");
  const bin = join(dir, "bin");
  const npmArgs = join(dir, "npm-args.txt");
  await mkdir(home, { recursive: true });
  await mkdir(bin, { recursive: true });
  if ((opts.node ?? "real") === "real") {
    await symlink(process.execPath, join(bin, "node"));
  } else {
    await writeFile(join(bin, "node"), "#!/bin/sh\necho 22.12.0\n");
    await chmod(join(bin, "node"), 0o755);
  }
  if (opts.npm ?? true) {
    const sdkDir = `"$prefix/node_modules/${SDK}"`;
    await writeFile(
      join(bin, "npm"),
      [
        "#!/bin/sh",
        `printf '%s\\n' "$@" > '${npmArgs}'`,
        "prefix=",
        'while [ $# -gt 0 ]; do if [ "$1" = --prefix ]; then prefix=$2; fi; shift; done',
        // `npm ci` installs only what package.json and the lockfile beside it name: keep copies to check them.
        'for f in package.json npm-shrinkwrap.json; do [ -f "$prefix/$f" ] || { echo "fake npm: no $f" >&2; exit 1; }; done',
        `cat "$prefix/package.json" > '${join(dir, "npm-package.json")}'`,
        `cat "$prefix/npm-shrinkwrap.json" > '${join(dir, "npm-shrinkwrap.json")}'`,
        `mkdir -p ${sdkDir}`,
        `printf '{"name":"${SDK}","version":"0.3.282","main":"index.js"}\\n' > ${sdkDir}/package.json`,
        `printf 'module.exports = {};\\n' > ${sdkDir}/index.js`,
        "",
      ].join("\n"),
    );
    await chmod(join(bin, "npm"), 0o755);
  }
  return { dir, home, bin, npmArgs, path: `${bin}:${tools}` };
}

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Runs `sh <file>` with an explicit environment: HOME, PATH, LANG and the case's variables only. */
function sh(file: string, c: Case, env: Record<string, string> = {}, args: string[] = []): Promise<Run> {
  return new Promise((resolveRun, reject) => {
    const child = spawn("/bin/sh", [file, ...args], {
      env: { HOME: c.home, PATH: c.path, LANG: "C", ...env },
      cwd: c.dir,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    child.on("error", reject);
    child.on("close", (code) => resolveRun({ code, stdout, stderr }));
  });
}

async function install(c: Case, script: string, env: Record<string, string> = {}): Promise<Run> {
  const file = join(c.dir, "install.sh");
  await writeFile(file, script);
  return sh(file, c, env);
}

const ocwRuntime = (c: Case) => join(c.home, ".ocw", "runtime");
const shimPath = (c: Case) => join(c.home, ".local", "bin", "ocw-runtime");

/** Every path under `dir` (symlinks not followed) whose mode lets the group or others write. */
async function groupOrWorldWritable(dir: string): Promise<string[]> {
  const out: string[] = [];
  const st = await lstat(dir);
  if (!st.isSymbolicLink() && (st.mode & 0o022) !== 0) out.push(dir);
  if (st.isDirectory()) {
    for (const name of await readdir(dir)) out.push(...(await groupOrWorldWritable(join(dir, name))));
  }
  return out;
}

function expectNothingWritten(c: Case) {
  expect(existsSync(join(c.home, ".ocw"))).toBe(false);
  expect(existsSync(join(c.home, ".local"))).toBe(false);
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "ocw-install-sh-"));
  tools = join(root, "tools");
  await mkdir(tools);
  for (const tool of SYSTEM_TOOLS) {
    const found = ["/usr/bin", "/bin"].map((d) => join(d, tool)).find((p) => existsSync(p));
    if (!found) throw new Error(`the install.sh tests need ${tool} in /usr/bin or /bin`);
    await symlink(found, join(tools, tool));
  }
  server = createServer((req, res) => {
    if (req.method === "GET" && req.url === "/api/v1/runtime/bundle") {
      stub.hits++;
      res.writeHead(200, { "content-type": "application/javascript; charset=utf-8" });
      res.end(stub.bundle);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  stubUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((ok) => server?.close(ok));
  if (root) await rm(root, { recursive: true, force: true });
});

it("keeps the published installer byte-for-byte for both earlier manifest generations", async () => {
  const { manifest, lock } = await writeRuntimeDist(join(root, "published"));
  const render = (m: RuntimeDistManifest) =>
    sha256Hex(renderInstallScript({ serverUrl: "https://ocw.example.com", manifest: m, externalLock: lock }));
  expect(render(manifest)).toBe("ce8a22e283b9261445194b3448b9d5b3246cc8f553b3f9644ec698012dc6a2ed");
  expect(render({ ...manifest, folderHelpers: [] })).toBe(
    "eee0f429960d7adaae7528be63386762a207958fb2aaac4f2c009bb775b83dac",
  );
});

// Parser vectors only. The installer never executes the helper to verify its bytes.
function checkoutFixture() {
  const sourceSha256 = "e".repeat(64);
  const artifacts = (["darwin", "linux"] as const).flatMap((platform) =>
    (["arm64", "x64"] as const).map((arch) => {
      const bytes = Buffer.alloc(256);
      if (platform === "darwin") {
        bytes.writeUInt32LE(0xfeedfacf);
        bytes.writeUInt32LE(arch === "arm64" ? 0x0100000c : 0x01000007, 4);
        bytes.writeUInt32LE(2, 12);
      } else {
        bytes.set([127, 69, 76, 70, 2, 1]);
        bytes.writeUInt16LE(3, 16);
        bytes.writeUInt16LE(arch === "arm64" ? 183 : 62, 18);
      }
      bytes.write(`OCW_CHECKOUT_V1:${platform}:${arch}:${sourceSha256}`, 96);
      return {
        metadata: {
          platform,
          arch,
          protocol: 1 as const,
          basename: "ocw-checkout" as const,
          bytes: bytes.length,
          sha256: createHash("sha256").update(bytes).digest("hex"),
        },
        bytes: bytes.toString("base64"),
      };
    }),
  );
  const host = artifacts.find(
    (a) => a.metadata.platform === process.platform && a.metadata.arch === process.arch,
  )!;
  const payload = {
    purpose: "service",
    source: MANIFEST.source,
    sourceSha256,
    license: "AGPL-3.0-only",
    artifacts,
  };
  const build = () =>
    [
      "// ocw-runtime OCW_CHECKOUT_REQUIRED_V1",
      "// runtime",
      "// OCW_FOLDER_HELPERS_V1 []",
      `// OCW_CHECKOUT_HELPERS_V1 ${JSON.stringify(payload)}`,
      bundleFor("0.1.0"),
    ].join("\n");
  const descriptor = () => ({
    ...manifestFor(build()),
    folderHelpers: [],
    checkoutHelpers: artifacts.map((a) => a.metadata),
  });
  return { host, payload, build, descriptor };
}

it("installs exactly the current target with private execute permission and reuses unchanged bytes", async () => {
  const c = await newCase();
  const { host, build, descriptor } = checkoutFixture();
  stub.bundle = build();
  expect(checkoutArtifactForHost(Buffer.from(stub.bundle), descriptor())?.metadata).toEqual(host.metadata);
  const script = renderInstallScript({ serverUrl: stubUrl, manifest: descriptor() });
  const result = await install(c, script);
  expect(result.code, result.stderr).toBe(0);
  const helper = join(ocwRuntime(c), "current", "ocw-checkout");
  expect(existsSync(helper)).toBe(true);
  const st = await lstat(helper);
  expect(st.isFile()).toBe(true);
  expect(st.nlink).toBe(1);
  expect(st.uid).toBe(process.getuid!());
  expect(st.mode & 0o7777).toBe(0o500);
  expect(await readFile(helper, "base64")).toBe(host.bytes);
  const reuse = await install(c, script);
  expect(reuse.code, reuse.stderr).toBe(0);
  expect((await lstat(helper)).ino).toBe(st.ino);
  expect(reuse.stdout).toContain("reusing it");
  const current = await readlink(join(ocwRuntime(c), "current"));
  const previous = await readFile(join(ocwRuntime(c), "install.json"), "utf8");
  await chmod(helper, 0o700);
  expect((await install(c, script)).code).not.toBe(0);
  await writeFile(helper, "changed");
  await chmod(helper, 0o500);
  expect((await install(c, script)).code).not.toBe(0);
  expect(await readFile(helper, "utf8")).toBe("changed");
  await rm(helper);
  expect((await install(c, script)).code).not.toBe(0);
  expect(existsSync(helper)).toBe(false);
  const outside = join(c.dir, "outside");
  await writeFile(outside, Buffer.from(host.bytes, "base64"), { mode: 0o500 });
  await symlink(outside, helper);
  expect((await install(c, script)).code).not.toBe(0);
  expect((await lstat(helper)).isSymbolicLink()).toBe(true);
  expect(await readFile(outside, "base64")).toBe(host.bytes);
  expect(await readlink(join(ocwRuntime(c), "current"))).toBe(current);
  expect(await readFile(join(ocwRuntime(c), "install.json"), "utf8")).toBe(previous);
}, 30000);

it("keeps the previous install on missing, foreign, stale or malformed checkout data", async () => {
  const c = await newCase();
  stub.bundle = bundleFor("0.1.0");
  expect(
    (await install(c, renderInstallScript({ serverUrl: stubUrl, manifest: manifestFor(stub.bundle) }))).code,
  ).toBe(0);
  const current = await readlink(join(ocwRuntime(c), "current"));
  const before = await readFile(join(ocwRuntime(c), "install.json"), "utf8");
  for (const fault of [
    "target",
    "format",
    "marker",
    "size",
    "digest",
    "source",
    "metadata",
    "unadvertised",
  ]) {
    const { host, payload, build, descriptor } = checkoutFixture();
    const native = Buffer.from(host.bytes, "base64");
    if (fault === "target") payload.artifacts = payload.artifacts.filter((a) => a !== host);
    if (fault === "format" || fault === "marker") {
      native[fault === "format" ? 0 : 96] = 0;
      host.bytes = native.toString("base64");
      host.metadata.sha256 = createHash("sha256").update(native).digest("hex");
    }
    if (fault === "size") host.metadata.bytes++;
    if (fault === "digest") host.metadata.sha256 = "f".repeat(64);
    if (fault === "source") payload.sourceSha256 = "b".repeat(64);
    if (fault === "unadvertised") Object.assign(payload.artifacts[0]!, { unknown: 1 });
    stub.bundle = build();
    const description = structuredClone(descriptor());
    if (fault === "metadata") description.checkoutHelpers[0]!.sha256 = "1".repeat(64);
    const script = renderInstallScript({ serverUrl: stubUrl, manifest: description });
    expect(() => checkoutArtifactForHost(Buffer.from(stub.bundle), description), fault).toThrow();
    const result = await install(c, script);
    expect(result.code, fault).not.toBe(0);
    expect(result.stderr).toContain("checkout");
    expect(await readlink(join(ocwRuntime(c), "current"))).toBe(current);
    expect(await readFile(join(ocwRuntime(c), "install.json"), "utf8")).toBe(before);
    expect(existsSync(join(ocwRuntime(c), "versions", description.sha256.slice(0, 12)))).toBe(false);
  }
}, 30000);

it("refuses a linked versions directory without writing through it", async () => {
  const c = await newCase();
  const { build, descriptor } = checkoutFixture();
  stub.bundle = build();
  const outside = join(c.dir, "outside");
  await mkdir(outside);
  await mkdir(ocwRuntime(c), { recursive: true, mode: 0o700 });
  await symlink(outside, join(ocwRuntime(c), "versions"), "dir");
  const result = await install(c, renderInstallScript({ serverUrl: stubUrl, manifest: descriptor() }));
  expect(result.code).not.toBe(0);
  expect(await readdir(outside)).toEqual([]);
  expect(existsSync(join(ocwRuntime(c), "current"))).toBe(false);
});

describe("install.sh run with sh in a scratch HOME (07.12-06, D-01, D-10, PD-04, PD-19)", {
  timeout: 60_000,
}, () => {
  it("checks Linux Claude tools as the installing account and reports a failed namespace probe", async () => {
    const c = await newCase();
    const fake = async (name: string, body: string) => {
      await writeFile(join(c.bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    };
    await fake("uname", "echo Linux");
    await fake("id", "echo 1001");
    await fake("claude", "exit 1");
    stub.bundle = bundleFor("0.1.0");
    const script = renderInstallScript({ serverUrl: stubUrl, manifest: manifestFor(stub.bundle) });
    const missing = await install(c, script);
    expect(missing.stderr).toContain("bubblewrap socat ripgrep libreoffice-writer");
    expect(missing.stderr).toContain("--prepare-runtime-only");
    for (const tool of ["socat", "rg", "libreoffice", "unzip"]) await fake(tool, "exit 0");
    await fake("bwrap", "exit 1");
    const denied = await install(c, script);
    expect(denied.stderr).toContain("user namespace");
    expect(denied.stdout).not.toContain("Claude Code sandbox ready");
    await fake("bwrap", 'test "$1" = --unshare-user');
    const ready = await install(c, script);
    expect(ready.code, ready.stderr).toBe(0);
    expect(ready.stdout).toContain("Claude Code sandbox ready");
  });

  it("installs the verified bundle with the SDK beside it, current, install.json and a 0755 launcher", async () => {
    stub.bundle = bundleFor("0.1.0");
    const manifest = manifestFor(stub.bundle, "0.1.0");
    const sha12 = manifest.sha256.slice(0, 12);
    const c = await newCase();
    const res = await install(c, renderInstallScript({ serverUrl: stubUrl, manifest }));
    expect(res.code, res.stderr).toBe(0);

    const versionDir = join(ocwRuntime(c), "versions", sha12);
    expect(existsSync(join(versionDir, "ocw-runtime.mjs"))).toBe(true);
    expect(await readlink(join(ocwRuntime(c), "current"))).toBe(`versions/${sha12}`);

    // Exactly the fields apps/local-runtime's RuntimeInstallInfo reads (checked by shape, no cross-app import).
    const info = JSON.parse(await readFile(join(ocwRuntime(c), "install.json"), "utf8")) as Record<
      string,
      string
    >;
    expect(Object.keys(info).sort()).toEqual(["installedAt", "nodePath", "serverUrl", "sha256", "version"]);
    expect(info.serverUrl).toBe(stubUrl);
    expect(info.version).toBe("0.1.0");
    expect(info.sha256).toBe(manifest.sha256);
    expect(new Date(info.installedAt ?? "").toISOString()).toBe(info.installedAt);
    expect(info.nodePath).toBe(join(c.bin, "node"));

    const shim = await stat(shimPath(c));
    expect(shim.mode & 0o777).toBe(0o755);
    const ran = await sh(shimPath(c), c, {}, ["version"]);
    expect(ran.code, ran.stderr).toBe(0);
    expect(ran.stdout.trim()).toBe("0.1.0");

    const npmArgs = (await readFile(c.npmArgs, "utf8")).trimEnd().split("\n");
    // ME-03: `npm ci` from the embedded lockfile, so the whole tree is exact and integrity-checked.
    expect(npmArgs).toEqual([
      "ci",
      "--prefix",
      versionDir,
      "--no-audit",
      "--no-fund",
      "--omit=optional",
      "--ignore-scripts",
    ]);
    expect(await readFile(join(c.dir, "npm-shrinkwrap.json"), "utf8")).toBe(LOCK);
    expect(JSON.parse(await readFile(join(c.dir, "npm-package.json"), "utf8"))).toEqual({
      name: "ocw-runtime-deps",
      private: true,
      dependencies: Object.fromEntries(manifest.external.map((p) => [p.name, p.version])),
    });
    expect(await readFile(join(versionDir, "npm-shrinkwrap.json"), "utf8")).toBe(LOCK);
    expect(await groupOrWorldWritable(join(c.home, ".ocw"))).toEqual([]);
    expect(res.stdout).toContain("Next: ocw-runtime setup");
    expect(res.stdout).toContain("is not on your PATH");
    expect(res.stdout).not.toContain("service restart");
  });

  it("a bundle whose bytes differ from the embedded sha256 is refused and nothing is installed", async () => {
    stub.bundle = bundleFor("0.1.0");
    const c = await newCase();
    const res = await install(
      c,
      renderInstallScript({ serverUrl: stubUrl, manifest: manifestFor(bundleFor("9.9.9"), "0.1.0") }),
    );
    expect(res.code).not.toBe(0);
    expect(res.stderr).toContain("checksum mismatch");
    expect(existsSync(join(ocwRuntime(c), "versions"))).toBe(false);
    expect(existsSync(join(ocwRuntime(c), "current"))).toBe(false);
    expect(existsSync(shimPath(c))).toBe(false);
  });

  it("Node below 24 is refused, naming Node 24 and where to get it; nothing is written", async () => {
    const c = await newCase({ node: "old" });
    const hits = stub.hits;
    const res = await install(
      c,
      renderInstallScript({ serverUrl: stubUrl, manifest: manifestFor(stub.bundle) }),
    );
    expect(res.code).not.toBe(0);
    expect(res.stderr).toContain("Node 24 or later is required (found 22.12.0)");
    expect(res.stderr).toContain("https://nodejs.org");
    expect(stub.hits).toBe(hits);
    expectNothingWritten(c);
  });

  it("a missing npm is refused by name; nothing is written", async () => {
    const c = await newCase({ npm: false });
    const res = await install(
      c,
      renderInstallScript({ serverUrl: stubUrl, manifest: manifestFor(stub.bundle) }),
    );
    expect(res.code).not.toBe(0);
    expect(res.stderr).toContain("npm is required");
    expectNothingWritten(c);
  });

  it("plain http to a non-loopback host is refused unless OCW_INSTALL_ALLOW_HTTP=1", async () => {
    stub.bundle = bundleFor("0.1.0");
    const script = renderInstallScript({
      serverUrl: "http://ocw.lan:4000",
      manifest: manifestFor(stub.bundle),
    });

    const refused = await newCase();
    const res = await install(refused, script);
    expect(res.code).not.toBe(0);
    expect(res.stderr).toContain("plain http to a non-loopback host");
    expectNothingWritten(refused);

    // Public DNS names that only start like 127/8 are not loopback (LO-03).
    for (const lookalike of ["http://127.0.0.1.nip.io:4000", "http://127.evil.example"]) {
      const c = await newCase();
      const r = await install(c, script, { OCW_SERVER_URL: lookalike });
      expect(r.code, lookalike).not.toBe(0);
      expect(r.stderr, lookalike).toContain("plain http to a non-loopback host");
      expectNothingWritten(c);
    }

    // The rule applies to OCW_SERVER_URL too. With the flag the script goes on to the download: 0.0.0.0:1 never
    // leaves this machine and refuses the connection at once.
    const viaEnv = await newCase();
    const env = { OCW_SERVER_URL: "http://0.0.0.0:1" };
    expect((await install(viaEnv, script, env)).stderr).toContain("plain http to a non-loopback host");
    const allowed = await install(viaEnv, script, { ...env, OCW_INSTALL_ALLOW_HTTP: "1" });
    expect(allowed.code).not.toBe(0);
    expect(allowed.stderr).not.toContain("plain http");
    expect(allowed.stderr).toContain(
      "could not download the runtime from http://0.0.0.0:1/api/v1/runtime/bundle",
    );
    expectNothingWritten(viaEnv);

    // OCW_SERVER_URL reaches the stub (a container reaching the API by another name) and is what install.json keeps.
    const ok = await newCase();
    const done = await install(ok, script, { OCW_SERVER_URL: stubUrl, OCW_INSTALL_ALLOW_HTTP: "1" });
    expect(done.code, done.stderr).toBe(0);
    const info = JSON.parse(await readFile(join(ocwRuntime(ok), "install.json"), "utf8"));
    expect(info.serverUrl).toBe(stubUrl);
  });

  it("installs the embedded companion and refuses a corrupt copy without switching current", async () => {
    const c = await newCase();
    const metadata = {
      platform: process.platform === "darwin" ? ("darwin" as const) : ("linux" as const),
      arch: process.arch === "arm64" ? ("arm64" as const) : ("x64" as const),
      protocol: 1 as const,
      sha256: sha256Hex("native"),
    };
    const build = (body: string) =>
      "// banner\n// runtime\n// OCW_FOLDER_HELPERS_V1 " +
      JSON.stringify([{ metadata, bytes: Buffer.from(body).toString("base64") }]) +
      "\n" +
      bundleFor("0.1.0");
    const script = () =>
      renderInstallScript({
        serverUrl: stubUrl,
        manifest: { ...manifestFor(stub.bundle), folderHelpers: [metadata] },
      });
    stub.bundle = build("native");
    const first = await install(c, script());
    expect(first.code, first.stderr).toBe(0);
    const path = join(ocwRuntime(c), "current", "ocw-folders");
    expect(await readFile(path, "utf8")).toBe("native");
    expect((await stat(path)).mode & 0o222).toBe(0);
    const old = await readlink(join(ocwRuntime(c), "current"));
    stub.bundle = build("tampered");
    expect((await install(c, script())).code).not.toBe(0);
    expect(await readlink(join(ocwRuntime(c), "current"))).toBe(old);
  });

  it("an OCW_HOME given at install is kept by the launcher (ME-02); the default adds nothing", async () => {
    stub.bundle = bundleFor("0.1.0");
    const script = renderInstallScript({ serverUrl: stubUrl, manifest: manifestFor(stub.bundle) });

    const custom = await newCase();
    const home = join(custom.dir, "srv o'cw $x");
    const res = await install(custom, script, { OCW_HOME: home });
    expect(res.code, res.stderr).toBe(0);
    expect(existsSync(join(home, "runtime", "install.json"))).toBe(true);
    // Every later command (setup, service install, doctor) sees the install's home without OCW_HOME exported...
    const ran = await sh(shimPath(custom), custom, {}, ["home"]);
    expect(ran.code, ran.stderr).toBe(0);
    expect(ran.stdout.trim()).toBe(home);
    // ...and an explicit OCW_HOME still wins.
    const other = await sh(shimPath(custom), custom, { OCW_HOME: "/elsewhere" }, ["home"]);
    expect(other.stdout.trim()).toBe("/elsewhere");

    const plain = await newCase();
    expect((await install(plain, script)).code).toBe(0);
    expect(await readFile(shimPath(plain), "utf8")).not.toContain("OCW_HOME");
    expect((await sh(shimPath(plain), plain, {}, ["home"])).stdout.trim()).toBe("<unset>");
  });

  it("a truncated download runs nothing", async () => {
    const script = renderInstallScript({ serverUrl: stubUrl, manifest: manifestFor(stub.bundle) });
    const lines = script.split("\n");
    const half = lines.slice(0, Math.floor(lines.length / 2)).join("\n");
    expect(half).toMatch(/^main\(\) \{$/m);
    expect(half).not.toContain('main "$@"');
    const c = await newCase();
    const hits = stub.hits;
    await install(c, `${half}\n`);
    expect(stub.hits).toBe(hits);
    expectNothingWritten(c);
  });

  it("re-runs upgrade: the previous version is kept, older ones removed, and the restart hint is shown", async () => {
    const c = await newCase();
    const shas: string[] = [];
    const runs: Run[] = [];
    for (const version of ["0.1.0", "0.1.1", "0.1.2"]) {
      stub.bundle = bundleFor(version);
      const manifest = manifestFor(stub.bundle, version);
      shas.push(manifest.sha256.slice(0, 12));
      const res = await install(c, renderInstallScript({ serverUrl: stubUrl, manifest }));
      expect(res.code, res.stderr).toBe(0);
      runs.push(res);
    }
    expect(runs[0]?.stdout).not.toContain("ocw-runtime service restart");
    expect(runs[1]?.stdout).toContain(
      "If the service runs, restart it when no session runs: ocw-runtime service restart",
    );
    expect((await readdir(join(ocwRuntime(c), "versions"))).sort()).toEqual([shas[1], shas[2]].sort());
    expect(await readlink(join(ocwRuntime(c), "current"))).toBe(`versions/${shas[2]}`);
    const ran = await sh(shimPath(c), c, {}, ["version"]);
    expect(ran.stdout.trim()).toBe("0.1.2");

    // The same version again reuses its directory (no npm run) and removes nothing.
    await rm(c.npmArgs);
    const again = await install(
      c,
      renderInstallScript({ serverUrl: stubUrl, manifest: manifestFor(stub.bundle, "0.1.2") }),
    );
    expect(again.code, again.stderr).toBe(0);
    expect(again.stdout).toContain("reusing it");
    expect(existsSync(c.npmArgs)).toBe(false);
    expect((await readdir(join(ocwRuntime(c), "versions"))).sort()).toEqual([shas[1], shas[2]].sort());
  });
});
