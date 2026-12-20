import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { parseEnv } from "node:util";
import {
  assertMiniAppSetup,
  checkMiniAppProof,
  miniAppPlan,
  miniAppScreens,
  type ProofCase,
  type ProofInvocation,
  type ProofPlan,
  type ProofScreen,
  proofKey,
  validateInvocation,
} from "./mini-app-proof";

const root = resolve(import.meta.dirname, "../..");
const repo = (p: string) => join(root, p);
const buildId = repo("apps/web/.next-e2e/BUILD_ID");
function digest(content: Buffer | string) {
  return createHash("sha256").update(content).digest("hex");
}
function confirm(value: unknown, fact: string): asserts value {
  if (!value) throw new Error("Mini app proof requires " + fact + ".");
}
function localPath(path: string | undefined, dir: boolean) {
  confirm(path && isAbsolute(path) && !lstatSync(path).isSymbolicLink(), "a dedicated local path");
  const real = realpathSync(path);
  const rel = relative(root, real);
  confirm(
    rel.startsWith(".." + sep) && statSync(real).isDirectory() === dir,
    "an output and setup outside the checkout",
  );
  return real;
}

function setup() {
  confirm(realpathSync(process.cwd()) === realpathSync(root), "the repository root");
  const file = localPath(process.env.OCW_E2E_ENV_FILE, false);
  const output = localPath(process.env.OCW_E2E_SCREENSHOT_DIR, true);
  confirm(!process.env.CI && !process.env.OCW_E2E_SCREENSHOT_SPECS, "the isolated local runner");
  const cfg = parseEnv(readFileSync(file, "utf8"));
  assertMiniAppSetup(process.env, cfg);
  const dir = join(output, "0737-proof");
  if (!existsSync(dir)) mkdirSync(dir, { mode: 0o700 });
  confirm(realpathSync(dir) === dir, "a private proof directory");
  return dir;
}

function productionSource() {
  const paths = execFileSync(
    "git",
    [
      "ls-files",
      "-co",
      "--exclude-standard",
      "-z",
      "apps/web",
      "apps/api",
      "apps/desktop",
      "apps/openclaw-channel",
      "packages",
      "infra/fakes",
      "pnpm-lock.yaml",
      "e2e/support",
      "scripts/e2e-isolated.sh",
      "e2e/playwright.config.ts",
      "e2e/mini-app.config.ts",
    ],
    { cwd: root, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 },
  )
    .split("\0")
    .filter(
      (p) =>
        p &&
        /\.(?:ts|mts|cts|mjs|tsx|js|cjs|json|sql|css|yaml|sh)$/.test(p) &&
        !p.includes(".test.") &&
        !p.includes("/e2e/"),
    )
    .sort();
  const hash = createHash("sha256");
  for (const p of paths) hash.update(p + "\0" + digest(readFileSync(repo(p))) + "\0");
  return hash.digest("hex");
}
function currentBuild(source: string) {
  const web = readFileSync(buildId, "utf8").trim();
  confirm(/^[a-zA-Z0-9_-]{4,128}$/.test(web), "a production web build");
  return { web, build: digest(source + "\0" + web) };
}
function filename(entry: ProofPlan) {
  return entry.profile === "native"
    ? "apps/desktop/e2e/mini-app.e2e.ts"
    : "e2e/tests/" + entry.spec + ".spec.ts";
}
function checkSpec(entry: ProofPlan) {
  const file = repo(filename(entry));
  confirm(
    existsSync(file) && realpathSync(file) === file && statSync(file).isFile(),
    "the exact spec " + entry.spec,
  );
  // The bootstrap and native fixture run in different processes. A changed
  // helper or config invalidates its receipt even when the spec itself matches.
  const sources = ["e2e/tests/setup.spec.ts", filename(entry)];
  if (entry.profile === "native")
    sources.push("apps/desktop/e2e/support/mini-app.ts", "apps/desktop/e2e/playwright.config.ts");
  return digest(sources.map((name) => name + "\0" + digest(readFileSync(repo(name)))).join("\0"));
}

// A standalone setup has no positional spec filter. Keep its two sign-up
// screenshots out of the proof while retaining the setup case and receipt.
const setupCommand =
  "OCW_E2E_SCREENSHOT_DIR='' pnpm exec playwright test -c e2e/mini-app.config.ts --project=setup";
const electronCommand =
  "pnpm --filter @ocw/desktop exec playwright test -c e2e/playwright.config.ts mini-app.e2e.ts --reporter=../../e2e/support/mini-app-reporter.ts";
function invoke(entry: ProofPlan, runDir: string) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    OCW_MINI_APP_PROOF_KEY: proofKey(entry),
    OCW_MINI_APP_RESULT_DIR: runDir,
    OCW_APP_PUBLIC_ENABLED: entry.profile === "enabled" ? "on" : "off",
    OCW_E2E_SCREENSHOT_DIR: entry.profile === "legacy" ? "" : runDir,
  };
  if (entry.profile === "missing") delete env.OCW_APP_VIEWER_ORIGIN;
  // Only static spec and project literals from miniAppPlan reach the shell.
  const command =
    entry.profile === "native"
      ? setupCommand + " && " + electronCommand
      : "pnpm exec playwright test -c e2e/mini-app.config.ts " +
        filename(entry) +
        " --project=" +
        entry.project;
  const result = spawnSync("bash", ["scripts/e2e-isolated.sh", "--cmd", command], {
    cwd: root,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 4 * 1024 * 1024,
  });
  if (result.error || result.status !== 0 || result.signal) {
    const line = (result.stderr + "\n" + result.stdout).match(
      /proof did not pass at [a-z0-9-]+ line [0-9]+ \([a-zA-Z]+\)/,
    )?.[0];
    throw new Error("Isolated " + proofKey(entry) + " " + (line ?? "did not finish successfully") + ".");
  }
}
type Receipt = { web: string; started: number; finished: number; proof: ProofCase[]; controls: string[] };
function readJson(path: string): unknown {
  confirm(!lstatSync(path).isSymbolicLink() && statSync(path).size < 256 * 1024, "a bounded receipt");
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error("Invalid proof receipt.");
  }
}
function ensureRedacted(dir: string) {
  for (const file of readdirSync(dir)) {
    const path = join(dir, file);
    confirm(
      lstatSync(path).isFile() &&
        /^(?:browser\.json|native\.json|0737-quoted-export\.csv|0737-[a-z0-9-]+\.png)$/.test(file),
      "redacted evidence only",
    );
  }
}

function measure(entry: ProofPlan, dir: string, source: string) {
  const key = proofKey(entry);
  const spec = checkSpec(entry);
  const runId = randomUUID();
  const runDir = join(dir, runId);
  mkdirSync(runDir, { mode: 0o700 });
  const started = Date.now();
  process.stdout.write("Starting " + key + "\n");
  invoke(entry, runDir);
  const now = Date.now();
  const { build, web } = currentBuild(source);
  confirm(productionSource() === source && checkSpec(entry) === spec, "unchanged inputs during a run");
  ensureRedacted(runDir);
  const browser = readJson(join(runDir, "browser.json")) as Receipt;
  const app = entry.profile === "native" ? (readJson(join(runDir, "native.json")) as Receipt) : browser;
  confirm(
    browser.web === web && app.web === web && browser.started >= started && app.finished <= now,
    "a fresh built app",
  );
  if (entry.profile === "native")
    confirm(browser.proof.length === 1 && app.started >= browser.finished, "fresh desktop setup");
  const proof = browser === app ? browser.proof : [...browser.proof, ...app.proof];
  const report = {
    spec: entry.spec,
    profile: entry.profile,
    project: entry.project,
    runId,
    build,
    started,
    finished: now,
    status: "passed",
    fresh: proof[0]?.name === "setup",
    discovered: proof.length,
    proof,
    controls: app.controls,
  };
  validateInvocation(report, entry, build, now);
  const temp = join(dir, key + "." + runId + ".tmp");
  writeFileSync(temp, JSON.stringify({ report, spec }), { mode: 0o600, flag: "wx" });
  renameSync(temp, join(dir, key + ".json"));
  process.stdout.write(
    "Passed " +
      key +
      " (" +
      (entry.cases - entry.viewport) +
      " executed, " +
      entry.viewport +
      " viewport guards).\n",
  );
}

function readCaptures(dir: string, reports: ProofInvocation[]) {
  const expected = miniAppScreens();
  const approvals = readJson(join(dir, "reviewed.json"));
  confirm(
    Array.isArray(approvals) &&
      approvals.length === expected.length &&
      approvals.every((v) => typeof v === "string"),
    "manual image review by PNG digest",
  );
  const screens: ProofScreen[] = [];
  for (const screen of expected) {
    const run = reports.find(
      (r) => r.profile !== "missing" && r.spec === screen.spec && r.project === screen.project,
    );
    confirm(run, "matching image owner");
    const path = join(dir, run.runId, screen.name);
    const bytes = readFileSync(path);
    confirm(
      bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) && bytes.length > 2048,
      "a real PNG",
    );
    const sha = digest(bytes);
    screens.push({
      name: screen.name,
      width: bytes.readUInt32BE(16),
      height: bytes.readUInt32BE(20),
      sha,
      reviewed: approvals.includes(sha),
      runId: run.runId,
    });
  }
  return screens;
}
function checkedCommand(args: string[]) {
  const result = spawnSync("pnpm", args, { cwd: root, stdio: "ignore" });
  confirm(result.status === 0 && !result.error && !result.signal, "a successful " + args.join(" "));
}
function buildFingerprint(source: string) {
  return {
    source,
    plugin: digest(readFileSync(repo("apps/openclaw-channel/dist/index.js"))),
    native: digest(readFileSync(repo("apps/desktop/dist/main/index.cjs"))),
  };
}
function buildForProof(dir: string, source: string) {
  const receipt = join(dir, "builds.json");
  if (
    existsSync(receipt) &&
    existsSync(repo("apps/openclaw-channel/dist/index.js")) &&
    existsSync(repo("apps/desktop/dist/main/index.cjs")) &&
    JSON.stringify(readJson(receipt)) === JSON.stringify(buildFingerprint(source))
  )
    return;
  checkedCommand(["--filter", "@ocw/openclaw-channel", "build"]);
  checkedCommand(["--filter", "@ocw/api", "typecheck"]);
  checkedCommand(["typecheck:e2e"]);
  checkedCommand(["--filter", "@ocw/desktop", "build"]);
  confirm(source === productionSource(), "stable inputs for the local builds");
  writeFileSync(receipt, JSON.stringify(buildFingerprint(source)), { mode: 0o600 });
}
export async function miniAppProofCommand(args: string[]) {
  const [command, key] = args;
  confirm(
    args.length <= 2 && (command === "run" || command === "regressions" || command === "check"),
    "run, regressions or check",
  );
  const dir = setup();
  const source = productionSource();
  if (command !== "check") {
    const list = miniAppPlan(command).filter((e) => !key || proofKey(e) === key);
    confirm(list.length > 0, "at least one known spec");
    for (const e of list) checkSpec(e);
    if (list.some((e) => e.profile === "native")) buildForProof(dir, source);
    for (const [index, e] of list.entries()) {
      // Let another project acquire the shared lock before rejoining the queue.
      if (index > 0) await pause(4500);
      measure(e, dir, source);
    }
    return;
  }
  confirm(!key, "a complete evidence check");
  const { build } = currentBuild(source);
  const builds = readJson(join(dir, "builds.json"));
  confirm(
    JSON.stringify(builds) === JSON.stringify(buildFingerprint(source)),
    "the validated plugin and desktop build",
  );
  const reports = [...miniAppPlan("run"), ...miniAppPlan("regressions")].map((e) => {
    const { report, spec } = readJson(join(dir, proofKey(e) + ".json")) as {
      report: ProofInvocation;
      spec: string;
    };
    confirm(spec === checkSpec(e), "the current spec file");
    validateInvocation(report, e, build, Date.now());
    ensureRedacted(join(dir, report.runId));
    return report;
  });
  const screens = readCaptures(dir, reports);
  checkMiniAppProof({ build, now: Date.now(), reports, screens });
  process.stdout.write(
    "Verified " + reports.length + " isolated runs and " + screens.length + " reviewed captures.\n",
  );
}
