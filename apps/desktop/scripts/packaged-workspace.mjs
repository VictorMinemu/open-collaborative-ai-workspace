// Only this parent controls the fresh build, the packaged binary and its profile.
// The ordinary executable never accepts a flag to switch to the proof entry.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  cpSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assertPackageMode, inspectWorkspacePackage, verifyWorkspacePackage } from "./workspace-artifact.ts";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const repo = join(root, "../..");
const req = createRequire(import.meta.url);
const [entry, ...args] = process.argv.slice(2);
const proof = entry === "--proof-entry";
const continuity = "desktop-continuity.e2e.ts";
const development = entry === "--development";
// Inspect its fresh archive without treating it as a successful UI test.
const inspectOnly = entry === "--ordinary" && args.length === 1 && args[0] === "--inspect-only";
const specs = inspectOnly ? [] : args;
// Power injection attaches only to a disposable development package before hardening.
const ordinaryOnly = new Set([
  "workspace-windows.e2e.ts",
  "quick-chat.e2e.ts",
  "power.e2e.ts",
  "workspace-relaunch.e2e.ts",
]);
const protectedSpecs = new Set([
  continuity,
  ...ordinaryOnly,
  "workspace-auth.e2e.ts",
  "workspace-session.e2e.ts",
  "workspace-routes.e2e.ts",
  "workspace-viewers.e2e.ts",
  "mini-app.e2e.ts",
]);
function validateEntry() {
  if (
    (!proof && !development && entry !== "--ordinary") ||
    (development && (specs.length !== 1 || specs[0] !== continuity)) ||
    (proof && specs.some((spec) => ordinaryOnly.has(spec))) ||
    (!inspectOnly && !specs.length) ||
    new Set(specs).size !== specs.length ||
    specs.some(
      (spec) =>
        !(
          (/^(workspace-[a-z-]+|quick-chat|mini-app|power)\.e2e\.ts$/.test(spec) ||
            (!proof && spec === "daemon-adoption.e2e.ts") ||
            (development && spec === continuity)) &&
          lstatSync(join(root, "e2e", spec)).isFile()
        ),
    )
  )
    throw new Error("Choose the package entry and unique desktop test files");
  if (
    process.env.OCW_RELEASE_BUILD ||
    process.env.ELECTRON_OVERRIDE_DIST_PATH ||
    process.env.ELECTRON_RUN_AS_NODE
  )
    throw new Error("Unexpected build environment");
}

export function developmentDigest(base) {
  // Source walks exclude build output. Include the staged main entry, preloads
  // and renderer explicitly, alongside the app manifest and daemon.
  return digest(["desktop/package.json", "desktop/dist", "local-runtime"], base);
}
const hash = () => createHash("sha256");
function digest(paths, origin = repo) {
  const h = hash();
  function visit(path) {
    const stat = lstatSync(path);
    if (stat.isDirectory()) {
      for (const name of readdirSync(path).sort()) {
        if (
          ![
            "node_modules",
            ".turbo",
            "dist",
            "release",
            ".next",
            ".next-e2e",
            "coverage",
            "test-results",
            "playwright-report",
            ".git",
          ].includes(name)
        )
          visit(join(path, name));
      }
      return;
    }
    if (!stat.isFile()) throw new Error("Unexpected packaged source input");
    h.update(relative(origin, path).replaceAll("\\", "/"))
      .update("\0")
      .update(hash().update(readFileSync(path)).digest())
      .update("\0");
  }
  for (const rel of paths) visit(join(origin, rel));
  return h.digest("hex");
}
function inputs() {
  const source = digest([
    "apps/desktop/src",
    "apps/desktop/resources",
    "apps/desktop/electron-builder.yml",
    "apps/desktop/vite.workspace.mjs",
    "apps/desktop/scripts",
    "apps/desktop/package.json",
    "apps/local-runtime/src",
    "apps/local-runtime/native",
    "apps/local-runtime/scripts",
    "apps/local-runtime/package.json",
    "apps/web/app",
    "apps/web/desktop",
    "apps/web/components",
    "apps/web/lib",
    "apps/web/package.json",
    "apps/web/public/emojibase/17.0.0/en",
    "apps/web/scripts/copy-pdfjs.mjs",
    "packages/contracts/src",
    "packages/protocol/src",
    "packages/browser-engine/src",
    "packages/egress-policy/src",
  ]);
  const fixture = digest([
    "apps/desktop/e2e",
    ...(development
      ? [
          "e2e/support/new-session.ts",
          "e2e/support/actors.ts",
          "e2e/support/screenshots.ts",
          "e2e/tests/env.ts",
        ]
      : []),
    ...(specs.some(
      (spec) => spec === "workspace-viewers.e2e.ts" || spec === "mini-app.e2e.ts" || ordinaryOnly.has(spec),
    )
      ? ["infra/garage/garage.toml", "e2e/support/pdf-fixtures.ts"]
      : []),
    ...(specs.some((spec) => protectedSpecs.has(spec))
      ? [
          "apps/api/src",
          "apps/api/package.json",
          "packages/db/src",
          "packages/db/package.json",
          "packages/db/drizzle",
          "packages/db/sql",
          "e2e/support/chmu-output.ts",
          "e2e/support/chmu-reporter.ts",
          "e2e/support/chmu-matrix.ts",
        ]
      : []),
  ]);
  const tool = hash()
    .update(digest([".nvmrc", "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"]))
    .update(process.version);
  for (const name of ["@playwright/test", "electron", "electron-builder", "esbuild", "vitest"]) {
    tool.update(name).update(req(`${name}/package.json`).version);
  }
  tool.update(execFileSync("pnpm", ["--version"], { cwd: root, shell: process.platform === "win32" }));
  return { source, fixture, tools: tool.digest("hex") };
}

async function machineLock() {
  const lock = process.platform === "win32" ? join(tmpdir(), "ocw-e2e.lock") : "/tmp/ocw-e2e.lock";
  if (process.platform === "linux") {
    const fd = openSync(lock, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
    if (!fstatSync(fd).isFile()) throw new Error("Invalid E2E lock");
    execFileSync("flock", ["-x", "3"], { stdio: ["ignore", "ignore", "ignore", fd] });
    return () => closeSync(fd);
  }
  if (process.platform === "win32") {
    const fd = openSync(lock, "wx", 0o600);
    return () => {
      closeSync(fd);
      unlinkSync(lock);
    };
  }
  for (;;) {
    const r = spawnSync("shlock", ["-f", lock, "-p", String(process.pid)], { stdio: "ignore" });
    if (r.status === 0) break;
    if (r.status !== 1) throw new Error("Missing E2E lock helper");
    await wait(3000);
  }
  return () => {
    if (lstatSync(lock).isFile() && readFileSync(lock, "utf8").trim() === String(process.pid))
      unlinkSync(lock);
  };
}

// Development uses the ordinary main entry and the same isolated renderer and
// bounded reporter. It never opens an application archive or relaxes its fuses.
function runDevelopment(base, before, options) {
  const application = join(base, "desktop");
  const daemon = join(base, "local-runtime");
  const runtime = join(repo, "apps/local-runtime");
  const electron = realpathSync(dirname(req.resolve("electron/package.json")));
  const binary = join(
    electron,
    "dist",
    process.platform === "darwin" ? "Electron.app/Contents/MacOS/Electron" : "electron",
  );
  if (
    !["darwin", "linux"].includes(process.platform) ||
    !lstatSync(binary).isFile() ||
    realpathSync(binary) !== binary
  )
    throw Error("A local development Electron installation is required");
  mkdirSync(application, { mode: 0o700 });
  cpSync(join(root, "package.json"), join(application, "package.json"));
  const dist = join(application, "dist");
  execFileSync(process.execPath, [join(root, "scripts/build.mjs"), "--out", dist], options);
  assertPackageMode(readFileSync(join(dist, "main/index.cjs")), "ordinary");
  if (JSON.parse(readFileSync(join(dist, "main/build-flags.json"), "utf8")).releaseBuild !== false)
    throw Error("Unexpected build mode");
  execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      "const {buildBundle}=await import(process.argv[1]); await buildBundle({out:process.argv[2],desktop:true});",
      pathToFileURL(join(runtime, "scripts/build-bundle.mjs")).href,
      daemon,
    ],
    { ...options, cwd: runtime },
  );
  const modules = realpathSync(join(runtime, "node_modules"));
  symlinkSync(modules, join(daemon, "node_modules"), "dir");
  mkdirSync(join(daemon, "bin"));
  writeFileSync(join(daemon, "package.json"), '{"type":"module"}\n', { flag: "wx" });
  writeFileSync(
    join(daemon, "bin", "ocw-runtime"),
    '#!/usr/bin/env node\nawait import("../ocw-runtime.mjs");\n',
    { flag: "wx", mode: 0o700 },
  );
  const measure = () => {
    if (realpathSync(join(daemon, "node_modules")) !== modules)
      throw Error("Unexpected development dependencies");
    const entry = developmentDigest(base);
    return hash().update(entry).update(readFileSync(binary)).digest("hex");
  };
  const build = measure();
  const verify = () => {
    if (JSON.stringify(inputs()) !== JSON.stringify(before) || build !== measure())
      throw Error("Development inputs changed");
  };
  runSpecs(base, options, verify);
  verify();
  console.log(
    JSON.stringify({ ...before, mode: "instrumented-development", build, passed: 1, installed: 0 }),
  );
}

function run(base) {
  const stage = join(base, "stage");
  const before = inputs();
  const env = {
    ...process.env,
    CSC_IDENTITY_AUTO_DISCOVERY: "false",
    npm_config_offline: "true",
    npm_config_ignore_scripts: "true",
    NEXT_TELEMETRY_DISABLED: "1",
  };
  for (const key of [
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "APPLE_ID",
    "APPLE_APP_SPECIFIC_PASSWORD",
    "APPLE_TEAM_ID",
    "CSC_LINK",
    "CSC_KEY_PASSWORD",
    "DEBUG",
    "PWDEBUG",
    "OCW_HOME",
    "OCW_WEB_URL",
    "OCW_DAEMON_ENTRY",
    "OCW_PACKAGED_LOGIN_LOOPBACK",
    "OCW_DESKTOP_USER_DATA",
    "OCW_PACKAGE_TEST_ROOT",
    "OCW_DEVELOPMENT_TEST_ROOT",
  ])
    delete env[key];
  const options = { cwd: root, stdio: "inherit", env };
  if (development) return runDevelopment(base, before, options);
  execFileSync(
    process.execPath,
    [join(root, "scripts/package.mjs"), "--dir", "--isolated", stage, ...(proof ? [entry] : [])],
    options,
  );
  const input = {
    ...before,
    mode: proof ? "proof" : "ordinary",
    platform: process.platform,
    arch: process.arch,
    root: stage,
  };
  const receipt = inspectWorkspacePackage(input);
  if (process.platform === "darwin")
    execFileSync("/usr/bin/codesign", [
      "--verify",
      "--deep",
      "--strict",
      join(stage, "release/mac-arm64/OCW.app"),
    ]);
  writeFileSync(join(base, "target.json"), JSON.stringify({ ...before, receipt }), {
    mode: 0o600,
    flag: "wx",
  });
  runSpecs(base, options, () => {
    if (JSON.stringify(inputs()) !== JSON.stringify(before))
      throw new Error("The application changed during packaging");
    verifyWorkspacePackage(input, receipt);
  });
  verifyWorkspacePackage({ ...input, ...inputs() }, receipt);
  console.log(JSON.stringify({ ...receipt, passed: specs.length }));
}
function runSpecs(base, options, verify) {
  for (const spec of specs) {
    verify();
    const runRoot = mkdtempSync(join(base, "test-"));
    const privateRun = protectedSpecs.has(spec);
    try {
      const report = execFileSync(
        process.execPath,
        [
          join(dirname(req.resolve("@playwright/test/package.json")), "cli.js"),
          "test",
          "-c",
          "e2e/playwright.config.ts",
          "--workers=1",
          "--retries=0",
          privateRun ? `--reporter=${join(repo, "e2e/support/chmu-reporter.ts")}` : "--reporter=dot",
          `--output=${runRoot}`,
          `e2e/${spec.replaceAll(".", "\\.")}$`,
        ],
        {
          ...options,
          // Never inherit worker stderr for a private suite, including setup
          // and teardown failures outside the reporter.
          ...(privateRun ? { stdio: ["ignore", "pipe", "ignore"], maxBuffer: 65536 } : {}),
          env: {
            ...options.env,
            ...(development
              ? { OCW_KEYS_PRIVATE: "1", OCW_DEVELOPMENT_TEST_ROOT: base }
              : { OCW_PACKAGE_TEST_ROOT: base }),
            ...(privateRun
              ? {
                  PLAYWRIGHT_NO_COPY_PROMPT: "1",
                  OCW_CHMU_EVIDENCE: "1",
                  TMPDIR: runRoot,
                  TEMP: runRoot,
                  TMP: runRoot,
                }
              : {}),
          },
        },
      );
      if (privateRun) {
        const rows = report
          .toString("utf8")
          .trim()
          .split("\n")
          .filter((line) => line.startsWith("{"))
          .map((line) => JSON.parse(line));
        const result = rows[0];
        if (
          rows.length !== 1 ||
          result?.scenario !== spec ||
          result?.status !== "passed" ||
          !Number.isSafeInteger(result.ms) ||
          result.ms < 0
        )
          throw new Error("Missing private test result");
        console.log(JSON.stringify({ scenario: spec, passed: 1, ms: result.ms }));
      }
    } catch (error) {
      if (!privateRun) throw error;
      const path = join(base, "workspace-status.json");
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (stat?.isFile() && stat.size <= 256) {
        const data = readFileSync(path, "utf8");
        if (/^\[\d{1,3}(?:,\d{1,3}){26}\]$/.test(data))
          console.log(development ? "Development checks" : "Installed checks", data);
      }
      throw new Error(
        development ? "Development workspace check failed" : "Installed workspace check failed",
      );
    }
  }
}

if (import.meta.main) {
  validateEntry();
  process.umask(0o077);
  const release = await machineLock();
  try {
    const base = mkdtempSync(join(realpathSync(tmpdir()), "ocw-package-"));
    try {
      run(base);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  } finally {
    release();
  }
}
