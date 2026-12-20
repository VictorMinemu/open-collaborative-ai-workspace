import assert from "node:assert/strict";
export function verifyEnvironment({ project, storage, ports, host, owned, vector, available }) {
  assert.match(project, /^ocw-chmu-739-[a-z0-9]{8,24}$/);
  assert.equal(storage, `${project}-storage`);
  assert.equal(host, "127.0.0.1");
  assert.ok(owned === true && vector === true && available === true);
  assert.ok(
    Array.isArray(ports) &&
      ports.length === 10 &&
      new Set(ports).size === 10 &&
      ports.every((p) => Number.isInteger(p) && p >= 6900 && p < 7000),
  );
}
export function verifyRecord(row) {
  assert.deepEqual(Object.keys(row).sort(), [
    "action",
    "expected",
    "file",
    "observed",
    "outcome",
    "revision",
    "role",
    "scenario",
    "viewport",
  ]);
  assert.match(row.revision, /^[a-f0-9]{64}$/);
  assert.match(row.scenario, /^[QIEMCUAV]$/);
  assert.match(row.role, /^(owner|peer|approver|lead|revoked|caller|operator)$/);
  assert.match(row.viewport, /^(320|390|480|639|640|767|768|1023|1024|1279|1280|1440|ios|android)$/);
  assert.match(row.action, /^[a-z][a-z-]{1,40}$/);
  assert.match(row.file, /^[QIEMCUAV]\/[a-z0-9-]{1,72}\.png$/);
  assert.equal(row.file[0], row.scenario);
  assert.ok(Number.isSafeInteger(row.expected) && row.expected >= 0 && row.observed === row.expected);
  assert.equal(row.outcome, "passed");
}

import { browserProfiles, webCaseKey, webCases, webChecks } from "../e2e/support/chmu-matrix.ts";

function exactKeys(value, keys) {
  assert.ok(value !== null && typeof value === "object" && !Array.isArray(value));
  assert.deepEqual(Object.keys(value).sort(), [...keys].sort());
}
export function verifyWeb(manifest, source, expectedFiles) {
  assert.match(source, /^[a-f0-9]{64}$/);
  exactKeys(manifest, ["revision", "profile", "cases", "captures", "reviewed"]);
  assert.equal(manifest.revision, source);
  assert.equal(manifest.profile, "web");
  assert.equal(manifest.reviewed, true);
  const cases = webCases();
  assert.ok(Array.isArray(manifest.cases));
  assert.equal(manifest.cases.length, cases.length);
  const missing = new Map(cases.map((row) => [webCaseKey(row), row]));
  const passed = Object.fromEntries(webChecks.map((check) => [check, true]));
  for (const row of manifest.cases) {
    const spec = missing.get(row.key);
    assert.ok(spec, "Unexpected or duplicate web case");
    assert.deepEqual(row, {
      ...spec,
      key: webCaseKey(spec),
      revision: source,
      checks: passed,
      outcome: "passed",
    });
    missing.delete(row.key);
  }
  assert.equal(missing.size, 0);
  const widths = new Set(["320", "390", "480", "768", "1279", "1440"]);
  const states = new Set(["before", "active", "completed", "denied", "stale"]);
  const used = new Set(),
    digests = new Set();
  let detached = false;
  assert.ok(Array.isArray(manifest.captures));
  for (const item of manifest.captures) {
    const { reviewed, surface, sha256, ...row } = item;
    verifyRecord(row);
    assert.equal(row.scenario, "A");
    assert.equal(row.revision, source);
    assert.match(row.action, /^(before|active|completed|denied|stale)$/);
    assert.match(surface, /^(browser|electron)$/);
    assert.match(row.viewport, /^[0-9]+$/);
    assert.equal(reviewed, true);
    assert.match(sha256, /^[0-9a-f]{64}$/);
    assert.equal(expectedFiles.get(row.file), sha256);
    assert.ok(!used.has(row.file) && !digests.has(sha256));
    if (surface === "electron") {
      assert.equal(row.viewport, "480");
      detached = true;
    }
    used.add(row.file);
    digests.add(sha256);
    widths.delete(row.viewport);
    states.delete(row.action);
  }
  assert.equal(used.size, expectedFiles.size);
  assert.equal(widths.size, 0);
  assert.equal(states.size, 0);
  assert.equal(detached, true);
  return "web-passed";
}

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

const phaseDirectory = ".planning/phases/07.39-chat-meetings-usage-and-mobile";
const validation = join(phaseDirectory, "07.39-VALIDATION.md");
const digest = (value) => createHash("sha256").update(value).digest("hex");

export function taskCommands(source = readFileSync(validation, "utf8")) {
  const rows = [];
  for (const line of source.split("\n")) {
    const match = /^\| (07\.39-(\d{2})-([12])) \| [^`]+`([^`]+)` \| [^|]+\|$/u.exec(line);
    if (!match) continue;
    const [, id, number, task, command] = match;
    if (Number(number) === 65) continue;
    assert.equal(Number(number), Math.floor(rows.length / 2) + 1);
    assert.equal(Number(task), (rows.length % 2) + 1);
    const plan = readFileSync(join(phaseDirectory, "07.39-" + number + "-PLAN.md"), "utf8");
    const verified = Array.from(plan.matchAll(/<automated>([^<>]+)<\/automated>/gu), (m) => m[1]);
    assert.equal(verified.length, 2);
    assert.equal(verified[Number(task) - 1], command);
    for (const part of command.split(" && ")) validateCommand(part);
    rows.push({ id, command });
  }
  assert.equal(rows.length, 128);
  return rows;
}

/** Parse only the plan's bounded commands into argv. Never evaluate Markdown as shell input. */
function validateCommand(part) {
  const command = part.replace(" -t 'preview'", " -t preview");
  assert.ok(!command.includes("..") && !command.includes("//"));
  assert.ok(
    [
      /^pnpm exec vitest run --project (?:integration --maxWorkers 1|unit|web)(?: (?:apps|packages|e2e|infra)\/[a-zA-Z0-9_./-]+)+(?: -t preview)?$/u,
      /^node --test(?: (?:scripts|infra)\/[a-zA-Z0-9_./-]+\.test\.mjs)+$/u,
      /^bash scripts\/e2e-isolated\.sh(?: e2e\/tests\/chmu-[a-z-]+\.spec\.ts)+(?: --project=(?:mobile|desktop))?$/u,
      /^node scripts\/chmu-native-run\.mjs --platform both --scenario (?:startup|identity|decisions|notifications)$/u,
      /^node scripts\/chmu-evidence\.mjs --check-native$/u,
      /^pnpm --dir apps\/desktop run test:smoke$/u,
      /^pnpm --filter @ocw\/mobile (?:typecheck|exec expo export --platform all --output-dir \.expo\/chmu-export)$/u,
    ].some((pattern) => pattern.test(command)),
    "Unrecognized phase command",
  );
  return command.split(" ");
}

export function collectWebCases(records, source) {
  assert.match(source, /^[0-9a-f]{64}$/u);
  const expected = new Map(webCases().map((spec) => [webCaseKey(spec), spec]));
  assert.ok(Array.isArray(records));
  assert.equal(records.length, expected.size);
  return records.map((row) => {
    const spec = expected.get(row.key);
    assert.ok(spec, "Missing or duplicate branch");
    const project = spec.surface === "electron" ? "electron" : spec.width < 1024 ? "mobile" : "desktop";
    assert.deepEqual(row, {
      key: webCaseKey(spec),
      project,
      revision: source,
      status: "passed",
      attempts: 1,
    });
    expected.delete(row.key);
    return {
      ...spec,
      key: row.key,
      revision: source,
      checks: Object.fromEntries(webChecks.map((id) => [id, true])),
      outcome: "passed",
    };
  });
}

/** Hash actual files, including uncommitted inputs. Generated evidence and
 * planning summaries are deliberately outside this digest. */
export function sourceRevision() {
  const paths = execFileSync(
    "git",
    [
      "ls-files",
      "-z",
      "--cached",
      "--others",
      "--exclude-standard",
      "--",
      "apps",
      "packages",
      "infra",
      "e2e",
      "scripts",
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
      "package.json",
      "vitest.config.ts",
      "docs/adr/0075-chat-meetings-usage-and-mobile.md",
      validation,
    ],
    { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
  )
    .split("\0")
    .filter(Boolean);
  const hash = createHash("sha256");
  for (const file of [...new Set(paths)].sort()) {
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) {
      hash.update(file + "\0missing\0");
      continue;
    }
    if (!stat.isFile()) throw new Error("Unexpected non-file source");
    hash.update(file + "\0" + digest(readFileSync(file)) + "\0");
  }
  return hash.digest("hex");
}

function evidenceRoot() {
  const root = process.env.OCW_CHMU_EVIDENCE_ROOT;
  assert.ok(root && isAbsolute(root) && resolve(root) === root);
  const stat = lstatSync(root);
  assert.ok(stat.isDirectory() && (stat.mode & 0o077) === 0 && stat.uid === process.getuid?.());
  const dir = realpathSync(root);
  assert.ok(dir !== process.cwd() && !dir.startsWith(process.cwd() + "/"));
  return dir;
}
function boundedFile(path) {
  const stat = lstatSync(path);
  assert.ok(stat.isFile() && stat.nlink === 1 && stat.size > 0 && stat.size <= 16 * 1024 * 1024);
  return readFileSync(path);
}

/** Match the PNG's own dimensions, including device-scale captures. */
export function checkWebViewport(viewport, bytes) {
  const profile = browserProfiles.find((row) => String(row.width) === viewport);
  assert.ok(profile && bytes.length >= 24);
  assert.equal(bytes.subarray(0, 16).toString("hex"), "89504e470d0a1a0a0000000d49484452");
  const scale = bytes.readUInt32BE(16) / profile.width;
  assert.ok(scale >= 1 && scale <= 4 && Math.abs(bytes.readUInt32BE(20) - profile.height * scale) < 1);
}

export function checkWebEvidence() {
  const root = evidenceRoot();
  const source = sourceRevision();
  const report = JSON.parse(boundedFile(join(root, "web.json")).toString("utf8"));
  const records = boundedFile(join(root, "web-cases.jsonl"))
    .toString("utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.deepEqual(report.cases, collectWebCases(records, source));
  const files = reviewedFiles(root, (folder, name) => folder === "A" && !nativeShot(name));
  const result = verifyWeb(report, source, files);
  for (const item of report.captures) {
    const bytes = boundedFile(join(root, "reviewed", item.file));
    assert.equal(digest(bytes), item.sha256);
    checkWebViewport(item.viewport, bytes);
  }
  return result;
}

const scenarios = ["Q", "I", "E", "M", "C", "U", "A", "V"];
const platforms = ["ios", "android"];
const nativeStates = [
  "signed-out",
  "inbox",
  "generic-alert",
  "approval-review",
  "stale",
  "revoked",
  "permission-denied",
];
const nativeRuns = ["startup", "identity", "decisions", "notifications"];
const layers = {
  transport: "local-accepted",
  display: "simulated",
  tap: "authorized",
  liveDelivery: "untested",
};

/** Private fixture counts are retained only after all positive controls passed. */
export function checkPhaseEvidence(report, source) {
  assert.match(source, /^[0-9a-f]{64}$/u);
  exactKeys(report, [
    "revision",
    "reviewed",
    "platforms",
    "web",
    "native",
    "liveDelivery",
    "cases",
    "privacy",
    "tasks",
  ]);
  const { privacy, tasks } = report;
  assert.deepEqual(
    { ...report, privacy: undefined, tasks: undefined },
    {
      revision: source,
      reviewed: true,
      platforms,
      web: "web-passed",
      native: "simulator-passed",
      liveDelivery: "untested",
      cases: scenarios,
      privacy: undefined,
      tasks: undefined,
    },
  );
  exactKeys(privacy, ["files", "images", "controls", "probes"]);
  assert.ok(Object.values(privacy).every((n) => Number.isSafeInteger(n) && n > 0));
  assert.ok(privacy.files > privacy.images && privacy.images >= nativeStates.length * platforms.length + 6);
  assert.equal(privacy.controls, 8);
  assert.equal(privacy.probes, 8);
  const required = taskCommands();
  assert.equal(tasks.length, required.length);
  for (const [i, { id }] of required.entries()) {
    assert.deepEqual(tasks[i], { id, outcome: "passed", checks: 1, revision: source });
  }
  return "local-phase-passed";
}

export function verifyNative(manifest, source, expectedFiles) {
  assert.match(source, /^[0-9a-f]{64}$/u);
  assert.deepEqual(
    { ...manifest, platforms: undefined },
    { revision: source, profile: "native", reviewed: true, platforms: undefined, ...layers },
  );
  assert.equal(manifest.platforms.length, platforms.length);
  const names = new Set(),
    hashes = new Set(),
    builds = new Set();
  for (const [index, record] of manifest.platforms.entries()) {
    const { build, runtime, captures, runs } = record;
    const platform = platforms[index];
    assert.match(build, /^[0-9a-f]{64}$/u);
    assert.ok(!builds.has(build));
    builds.add(build);
    assert.match(runtime, platform === "ios" ? /^\d{2}\.\d{1,2}(?:\.\d{1,2})?$/u : /^\d{2}$/u);
    assert.deepEqual(
      { ...record, captures: undefined, runs: undefined },
      {
        platform,
        application: "dev.ocw.mobile.synthetic",
        target: platform === "ios" ? "simulator" : "emulator",
        runtime,
        build,
        revision: source,
        installed: true,
        releaseFixtureAbsent: true,
        accessibility: true,
        captures: undefined,
        runs: undefined,
      },
    );
    assert.deepEqual(
      runs,
      nativeRuns.map((scenario) => ({ revision: source, build, scenario, outcome: "passed" })),
    );
    const remaining = new Set(nativeStates);
    for (const { reviewed, build: binary, sha256, ...row } of captures) {
      verifyRecord(row);
      assert.equal(row.revision, source);
      assert.equal(row.scenario, "A");
      assert.equal(row.viewport, platform);
      assert.equal(binary, build);
      assert.ok(remaining.delete(row.action));
      assert.equal(reviewed, true);
      assert.equal(row.file, "A/" + platform + "-" + row.action + ".png");
      assert.equal(expectedFiles.get(row.file), sha256);
      assert.match(sha256, /^[0-9a-f]{64}$/u);
      assert.ok(!names.has(row.file) && !hashes.has(sha256));
      names.add(row.file);
      hashes.add(sha256);
    }
    assert.equal(remaining.size, 0);
  }
  assert.equal(expectedFiles.size, names.size);
  return "simulator-passed";
}

export function phaseStep(command) {
  const argv = validateCommand(command);
  if (argv[0] === "bash") return { isolated: true, argv: [argv[0], argv[1], "--keep-db", ...argv.slice(2)] };
  if (argv[1] === "scripts/chmu-native-run.mjs" || command === "pnpm --dir apps/desktop run test:smoke") {
    // These two fixed commands need the same first-party workspace and global
    // lock as the browser scenarios. No surrounding text reaches --cmd.
    return {
      isolated: true,
      argv: ["bash", "scripts/e2e-isolated.sh", "--keep-db", "--cmd", argv.join(" ")],
    };
  }
  return { isolated: false, argv };
}

function nativeShot(name) {
  return /^(ios|android)-/u.test(name);
}
function reviewedFiles(root, filter) {
  const dir = join(root, "reviewed");
  assert.ok(lstatSync(dir).isDirectory());
  const files = new Map();
  for (const folder of readdirSync(dir)) {
    assert.match(folder, /^[QIEMCUAV]$/u);
    const nested = join(dir, folder);
    assert.ok(lstatSync(nested).isDirectory());
    for (const name of readdirSync(nested)) {
      assert.match(name, /^[a-z0-9-]{1,72}\.png$/u);
      if (!filter(folder, name)) continue;
      const bytes = boundedFile(join(nested, name));
      assert.equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
      files.set(folder + "/" + name, digest(bytes));
    }
  }
  return files;
}
function readReport(root, name) {
  return JSON.parse(boundedFile(join(root, name)).toString("utf8"));
}
export function checkNativeEvidence() {
  const root = evidenceRoot();
  const source = sourceRevision();
  checkWebEvidence();
  const report = readReport(root, "native.json");
  const result = verifyNative(
    report,
    source,
    reviewedFiles(root, (folder, name) => folder === "A" && nativeShot(name)),
  );
  for (const run of report.platforms) {
    for (const step of run.runs) {
      assert.deepEqual(readReport(root, run.platform + "-" + step.scenario + ".json"), {
        ...step,
        platform: run.platform,
        runtime: run.runtime,
      });
    }
  }
  return result;
}

import { appendFileSync, closeSync, constants, openSync } from "node:fs";
import { createServer } from "node:net";
import { parseEnv } from "node:util";
import { scanEvidence } from "./chmu-privacy.mjs";
import { bindProbes, runProbes } from "./chmu-probes.ts";

function readProbeRun() {
  // A local controller holds the disposable seed in memory through review.
  // Never accept it via argv, include it in a report, or echo malformed input.
  assert.ok(!process.stdin.isTTY);
  const seed = readFileSync(0, "utf8").trim();
  assert.ok(/^[a-f0-9]{32}$/u.test(seed));
  return seed;
}

const services = ["WEB", "API", "FAKE", "STORAGE", "SANDBOX", "IMAP", "SMTP", "TEI"];
const displayPort = 6979;
const prefix = "OCW_E2E_";
function uniquePort(port) {
  assert.match(port, /^69\d\d$/u);
  assert.notEqual(Number(port), displayPort);
  return Number(port);
}
async function portAvailable(port) {
  const server = createServer();
  return new Promise((resolve) => {
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}
function readFixture(path) {
  assert.ok(path && isAbsolute(path) && resolve(path) === path);
  const stat = lstatSync(path);
  const real = realpathSync(path);
  assert.ok(
    stat.uid === process.getuid?.() && (stat.mode & 0o077) === 0 && !real.startsWith(process.cwd() + "/"),
  );
  const source = boundedFile(path).toString("utf8");
  const names = new Set();
  // e2e-isolated sources a local fixture. Refuse shell syntax and caller overrides.
  const permitted =
    /^(?:POSTGRES_PASSWORD|OCW_DB_(?:MIGRATOR|APP|AUTH)_PASSWORD|BETTER_AUTH_SECRET|OCW_(?:SETUP_TOKEN|ENCRYPTION_KEY|CELL_TOKEN|MODEL_PROVIDER|MOCK_MODEL_BASE_URL|SANDBOX_TOKEN|SANDBOX_URL|PUBLIC_WEB_URL|PUBLIC_API_URL|TRUSTED_ORIGINS|POSTGRES_PORT|REDIS_PORT|S3_(?:ACCESS_KEY_ID|SECRET_ACCESS_KEY|ENDPOINT|PUBLIC_URL|BUCKET|REGION|PORT)|ATTACHMENT_MAX_BYTES|WHISPER_URL|WHISPER_MODEL)|(?:AUTH_|MIGRATOR_)?DATABASE_URL|MIGRATE_SUPERUSER_URL|REDIS_URL|GARAGE_RPC_SECRET)$/u;
  for (const line of source.split(/\r?\n/u)) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const match = /^([A-Z0-9_]+)=([a-zA-Z0-9:/.@_+%=-]*)$/u.exec(line);
    assert.ok(match && permitted.test(match[1]) && !names.has(match[1]));
    names.add(match[1]);
  }
  const values = parseEnv(source);
  assert.ok(!values.OCW_TRUSTED_ORIGINS && !values.OCW_WHISPER_URL);
  const pg = uniquePort(values.OCW_POSTGRES_PORT),
    redis = uniquePort(values.OCW_REDIS_PORT);
  for (const key of [
    "DATABASE_URL",
    "AUTH_DATABASE_URL",
    "MIGRATOR_DATABASE_URL",
    "MIGRATE_SUPERUSER_URL",
    "REDIS_URL",
  ]) {
    const url = new URL(values[key]);
    assert.equal(url.hostname, "127.0.0.1");
    assert.ok(!url.search && !url.hash);
    assert.equal(Number(url.port), key === "REDIS_URL" ? redis : pg);
    assert.ok(
      key === "REDIS_URL" ? url.protocol === "redis:" : ["postgres:", "postgresql:"].includes(url.protocol),
    );
  }
  return { pg, redis };
}
const docker = (args, env) =>
  execFileSync("docker", args, {
    env,
    encoding: "utf8",
    timeout: 20000,
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
async function localEnvironment(root, source) {
  const env = Object.create(null);
  for (const [key, value] of Object.entries(process.env)) {
    if (
      /^(?:HOME|PATH|TMPDIR|USER|LANG|LC_ALL|PNPM_HOME|COREPACK_HOME|XDG_CACHE_HOME|DEVELOPER_DIR|ANDROID_HOME|ANDROID_SDK_ROOT|JAVA_HOME|ELECTRON_OVERRIDE_DIST_PATH|OCW_E2E_(?:(?:WEB|API|FAKE|STORAGE|SANDBOX|IMAP|SMTP|TEI)_PORT|ENV_FILE|STORAGE_PROJECT|SCREENSHOT_DIR|SANDBOX_NS)|COMPOSE_PROJECT_NAME)$/u.test(
        key,
      )
    )
      env[key] = value;
  }
  const project = env.COMPOSE_PROJECT_NAME,
    storage = env.OCW_E2E_STORAGE_PROJECT;
  assert.match(project, /^ocw-chmu-739-[a-z0-9]{8,24}$/u);
  assert.equal(storage, project + "-storage");
  assert.equal(env.OCW_E2E_SANDBOX_NS, project);
  const { pg, redis } = readFixture(env.OCW_E2E_ENV_FILE);
  const shots = env.OCW_E2E_SCREENSHOT_DIR;
  assert.ok(
    isAbsolute(shots) && lstatSync(shots).isDirectory() && realpathSync(shots) === join(root, "captures"),
  );
  const stack = services.map((name) => uniquePort(env[prefix + name + "_PORT"]));
  const ports = [pg, redis, ...stack];
  assert.equal(new Set(ports).size, ports.length);
  // Require a pre-initialized synthetic project. Never reset or adopt another database.
  const compose = ["compose", "--env-file", env.OCW_E2E_ENV_FILE, "-p", project];
  for (const [name, inner, port] of [
    ["postgres", "5432", pg],
    ["redis", "6379", redis],
  ]) {
    const id = docker([...compose, "ps", "--status", "running", "-q", name], env);
    assert.match(id, /^[a-f0-9]{12,64}$/u);
    const label = docker(["inspect", "-f", '{{index .Config.Labels "com.docker.compose.project"}}', id], env);
    assert.equal(label, project);
    assert.equal(docker(["port", id, inner + "/tcp"], env), "127.0.0.1:" + port);
  }
  const vector =
    docker(
      [
        ...compose,
        "exec",
        "-T",
        "postgres",
        "psql",
        "-U",
        "postgres",
        "-d",
        "ocw_e2e",
        "-tAc",
        "select 1 from pg_extension where extname = 'vector'",
      ],
      env,
    ) === "1";
  const available = (await Promise.all([...stack, displayPort].map(portAvailable))).every(Boolean);
  verifyEnvironment({ project, storage, ports, host: "127.0.0.1", owned: true, vector, available });
  return {
    ...env,
    OCW_CHMU_EVIDENCE: "1",
    OCW_CHMU_EVIDENCE_ROOT: root,
    OCW_CHMU_REVISION: source,
    EXPO_NO_TELEMETRY: "1",
    EXPO_OFFLINE: "1",
    NEXT_TELEMETRY_DISABLED: "1",
    GOMAXPROCS: "2",
  };
}

function taskLog(root) {
  const file = join(root, "tasks.jsonl");
  if (!lstatSync(file, { throwIfNoEntry: false })) return [];
  return boundedFile(file)
    .toString("utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}
const taskReceipt = (id, revision) => ({ id, outcome: "passed", checks: 1, revision });
function appendTask(root, receipt) {
  const fd = openSync(
    join(root, "tasks.jsonl"),
    constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_APPEND | constants.O_CREAT,
    0o600,
  );
  try {
    appendFileSync(fd, JSON.stringify(receipt) + "\n");
  } finally {
    closeSync(fd);
  }
}

/** Each checked plan task runs serially. The review checkpoints are intentional.
 * Resume can reuse only the exact, uninterrupted prefix for this source. */
export async function runLocalPhase() {
  const root = evidenceRoot(),
    revision = sourceRevision();
  const env = await localEnvironment(root, revision);
  const tasks = taskCommands(),
    records = taskLog(root);
  assert.deepEqual(
    records,
    tasks.slice(0, records.length).map(({ id }) => taskReceipt(id, revision)),
  );
  const seed = readProbeRun();
  bindProbes(root, revision, runProbes(seed), records.length === 0);
  for (const { id, command } of tasks.slice(records.length)) {
    if (Number(id.slice(6, 8)) >= 52) checkWebEvidence();
    for (const part of command.split(" && ")) {
      const {
        argv: [executable, ...args],
      } = phaseStep(part);
      const input = { ...env };
      if (part.startsWith("pnpm exec vitest ") || part.startsWith("bash scripts/e2e-isolated.sh "))
        input.OCW_CHMU_PROBE_RUN = seed;
      if (id === "07.39-50-2") delete input.OCW_CHMU_EVIDENCE_ROOT;
      if (part.includes("chmu-operator.spec.ts")) input.OCW_CHMU_NO_PROVIDERS = "1";
      try {
        execFileSync(executable, args, { stdio: "ignore", env: input });
      } catch {
        throw new Error("A required local task failed");
      }
    }
    assert.equal(sourceRevision(), revision);
    appendTask(root, taskReceipt(id, revision));
    console.log(id + " passed");
  }
  return "local-tasks-passed";
}

export function reviewPhase() {
  const root = evidenceRoot(),
    source = sourceRevision();
  const report = readReport(root, "phase.json");
  assert.equal(report.web, checkWebEvidence());
  assert.equal(report.native, checkNativeEvidence());
  assert.deepEqual(report.tasks, taskLog(root));
  const files = reviewedFiles(root, (folder) => folder !== "A");
  const covers = new Set(scenarios.filter((group) => group !== "A"));
  const captures = readReport(root, "captures.json");
  for (const { sha256, reviewed, ...row } of captures) {
    verifyRecord(row);
    assert.equal(row.revision, source);
    assert.equal(reviewed, true);
    assert.match(sha256, /^[0-9a-f]{64}$/u);
    assert.equal(files.get(row.file), sha256);
    assert.ok(files.delete(row.file));
    covers.delete(row.scenario);
  }
  assert.equal(covers.size + files.size, 0);
  const markers = runProbes(readProbeRun());
  bindProbes(root, source, markers, false);
  assert.deepEqual(
    report.privacy,
    scanEvidence({ root, markers, diagnostics: join(root, "restricted"), images: join(root, "reviewed") }),
  );
  return checkPhaseEvidence(report, source);
}

if (import.meta.main) {
  try {
    const actions = new Map([
      ["--revision", sourceRevision],
      ["--check-web", checkWebEvidence],
      ["--check-native", checkNativeEvidence],
      ["--run-local-phase", runLocalPhase],
      ["--check-phase", reviewPhase],
    ]);
    assert.equal(process.argv.length, 3);
    const action = actions.get(process.argv[2]);
    assert.ok(action);
    console.log(await action());
  } catch {
    console.error("Required local checks, workspace ownership or reviewed evidence are missing.");
    process.exitCode = 1;
  }
}
