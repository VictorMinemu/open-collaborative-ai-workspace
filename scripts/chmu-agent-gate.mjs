// Run from e2e-isolated's --cmd, with that process still holding the machine lock.
// This helper owns no services, never resets data and never approves an image on its own.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statfsSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  checkWebEvidence,
  checkWebViewport,
  collectWebCases,
  sourceRevision,
  verifyWeb,
} from "./chmu-evidence.mjs";
import { checkEvidencePng, scanEvidence } from "./chmu-privacy.mjs";
import { bindProbes, runProbes } from "./chmu-probes.ts";

const capturePlan = [
  ["list-before", 320, "before", "owner"],
  ["dock-active", 390, "active", "owner"],
  ["context-denied", 768, "denied", "owner"],
  ["context-stale", 1279, "stale", "revoked"],
  ["usage-completed", 1440, "completed", "owner"],
  ["electron-completed", 480, "completed", "owner"],
];
const focused = ["privacy", "private", "quote", "minutes", "export", "calendar", "usage"];
const browser = ["--project=desktop", "--project=mobile", "--workers=1"];
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const save = (path, value) => writeFileSync(path, JSON.stringify(value) + "\n", { flag: "wx", mode: 0o600 });
function bytes(path) {
  const stat = lstatSync(path);
  assert.ok(stat.isFile() && stat.nlink === 1 && stat.size > 0 && stat.size <= 16 * 1024 * 1024);
  return readFileSync(path);
}
export function checkStack(env) {
  const project = env.COMPOSE_PROJECT_NAME;
  assert.equal(env.OCW_E2E_SANDBOX_NS, project);
  assert.equal(env.OCW_CHMU_EVIDENCE, "1");
  assert.equal(env.OCW_E2E_SANDBOX, "fake");
  assert.equal(env.OCW_MODEL_PROVIDER, "mock");
  for (const name of [
    "OCW_CHMU_PROFILE",
    "OCW_KEYS_PRIVATE",
    "OCW_E2E_MESSAGING",
    "OCW_E2E_SCREENSHOT_SPECS",
    "DEBUG",
  ])
    assert.ok(!env[name]);
  const pg = Number(env.OCW_POSTGRES_PORT),
    redis = Number(env.OCW_REDIS_PORT);
  const ports = [
    pg,
    redis,
    ...["WEB", "API", "FAKE", "STORAGE", "SANDBOX", "IMAP", "SMTP", "TEI"].map((name) =>
      Number(env["OCW_E2E_" + name + "_PORT"]),
    ),
  ];
  assert.ok(!ports.includes(6979));
  for (const [key, port, pathname] of [
    ["DATABASE_URL", pg, "/ocw_e2e"],
    ["REDIS_URL", redis, "/9"],
  ]) {
    const url = new URL(env[key]);
    assert.equal(url.hostname, "127.0.0.1");
    assert.equal(Number(url.port), port);
    assert.equal(url.pathname, pathname);
    assert.ok(!url.search && !url.hash);
    assert.ok(
      key === "REDIS_URL" ? url.protocol === "redis:" : ["postgres:", "postgresql:"].includes(url.protocol),
    );
  }
  // Ownership and vector checks run before scheduling the locked command.
  assert.match(project, /^ocw-chmu-739-[a-z0-9]{8,24}$/);
  assert.equal(env.OCW_E2E_STORAGE_PROJECT, project + "-storage");
  assert.equal(env.HOST, "127.0.0.1");
  assert.ok(ports.every((p) => Number.isInteger(p) && p >= 6900 && p < 7000) && new Set(ports).size === 10);
  assert.equal(env.OCW_E2E_BASE_URL, `http://127.0.0.1:${ports[2]}`);
  assert.equal(env.OCW_E2E_API_URL, `http://127.0.0.1:${ports[3]}`);
}

export function gateCommands(profile) {
  if (profile === "focused")
    return [["focused", "pnpm", "e2e", ...focused.map((k) => `e2e/tests/chmu-${k}.spec.ts`), ...browser]];
  assert.equal(profile, "agent");
  return [
    ["realtime", "pnpm", "e2e", "e2e/tests/realtime-access.spec.ts", ...browser],
    ["electron", "pnpm", "--dir", "apps/desktop", "run", "test:smoke"],
    [
      "agent",
      "pnpm",
      "e2e",
      "e2e/tests/chmu-agent.spec.ts",
      "e2e/tests/chmu-agent-entries.spec.ts",
      "e2e/tests/chmu-agent-window.spec.ts",
      ...browser,
    ],
  ];
}

export function checkGroups(name, text) {
  const results = text
    .split("\n")
    .filter((s) => s.startsWith('{"scenario":'))
    .map((s) => JSON.parse(s));
  if (name === "electron") {
    assert.equal(results.length, 1);
    assert.equal(results[0].scenario, "smoke.e2e.ts");
    assert.equal(results[0].status, "passed");
    return 1;
  }
  const setup = results.filter((r) => r.project === "setup");
  assert.equal(setup.length, 1);
  assert.equal(setup[0].scenario, "setup.spec.ts");
  assert.ok(["passed", "skipped"].includes(setup[0].status));
  const n = name === "realtime" ? 2 : 17;
  assert.equal(results.length, 1 + 2 * n);
  for (const project of ["desktop", "mobile"]) {
    const cases = results.filter((r) => r.project === project);
    assert.equal(cases.length, n);
    assert.ok(cases.every((r) => r.status === "passed"));
    if (name === "realtime") assert.ok(cases.every((r) => r.scenario === "realtime-access.spec.ts"));
    if (name === "focused")
      assert.deepEqual(
        new Set(cases.map((r) => r.scenario)),
        new Set(focused.map((k) => `chmu-${k}.spec.ts`)),
      );
  }
  return n * 2;
}
export function humanReview(images, approved) {
  const hashes = Object.values(images);
  assert.ok(hashes.length > 0 && hashes.every((h) => /^[a-f0-9]{64}$/.test(h)));
  assert.deepEqual([...approved].sort(), hashes.sort());
}

function inventory(root, profile) {
  const dir = join(root, "captures");
  assert.ok(lstatSync(dir).isDirectory());
  const files = {};
  const plan = new Map(capturePlan.map(([name, width]) => [`A/${name}.png`, String(width)]));
  for (const folder of readdirSync(dir)) {
    assert.match(folder, profile === "agent" ? /^A$/ : /^[CEIMQU]$/);
    assert.ok(lstatSync(join(dir, folder)).isDirectory());
    for (const file of readdirSync(join(dir, folder))) {
      assert.match(file, /^[a-z0-9-]{1,72}\.png$/);
      const key = folder + "/" + file;
      const data = bytes(join(dir, key));
      if (profile === "agent") {
        assert.ok(plan.has(key));
        checkWebViewport(plan.get(key), data);
      }
      checkEvidencePng(data);
      files[key] = digest(data);
    }
  }
  assert.equal(Object.keys(files).length, profile === "agent" ? plan.size : 53);
  return files;
}

function measure(root, profile, revision) {
  const env = { ...process.env, OCW_CHMU_REVISION: revision, PLAYWRIGHT_NO_COPY_PROMPT: "1" };
  checkStack(env);
  assert.equal(realpathSync(env.OCW_E2E_SCREENSHOT_DIR), join(root, "captures"));
  assert.deepEqual(readdirSync(root), ["captures"]);
  assert.deepEqual(readdirSync(join(root, "captures")), []);
  assert.match(env.OCW_CHMU_PROBE_RUN, /^[a-f0-9]{32}$/);
  bindProbes(root, revision, runProbes(env.OCW_CHMU_PROBE_RUN), true);
  mkdirSync(join(root, "restricted"), { mode: 0o700 });
  const groups = {};
  for (const [name, command, ...args] of gateCommands(profile)) {
    const free = statfsSync(".");
    assert.ok(free.bavail * free.bsize >= 1887437 * 1024);
    const file = join(root, "restricted", name + ".log");
    const fd = openSync(file, "wx", 0o600);
    const vars = { ...env };
    if (name === "realtime") {
      delete vars.OCW_E2E_SCREENSHOT_DIR;
      delete vars.OCW_CHMU_EVIDENCE_ROOT;
    }
    try {
      execFileSync(command, args, { env: vars, stdio: ["ignore", fd, fd] });
    } finally {
      closeSync(fd);
    }
    assert.equal(sourceRevision(), revision);
    groups[name] = checkGroups(name, bytes(file).toString("utf8"));
    // Fail here if the display driver embedded a profile, before running both full browser projects.
    if (name === "electron") {
      const png = bytes(join(root, "captures", "A", "electron-completed.png"));
      checkWebViewport("480", png);
      checkEvidencePng(png);
    }
  }
  if (profile === "agent") cases(root, revision);
  save(join(root, "measured.json"), { profile, revision, groups, images: inventory(root, profile) });
  return { profile, groups, revision, review: "pending" };
}
function cases(root, revision) {
  const records = bytes(join(root, "web-cases.jsonl"))
    .toString("utf8")
    .trim()
    .split("\n")
    .map((s) => JSON.parse(s));
  return collectWebCases(records, revision);
}
function review(root, profile, revision, hashes) {
  const measured = JSON.parse(bytes(join(root, "measured.json")).toString("utf8"));
  assert.equal(measured.profile, profile);
  assert.equal(measured.revision, revision);
  const images = inventory(root, profile);
  assert.deepEqual(images, measured.images);
  humanReview(images, hashes);
  const seed = readFileSync(0, "utf8").trim();
  assert.match(seed, /^[a-f0-9]{32}$/);
  const markers = runProbes(seed);
  bindProbes(root, revision, markers, false);
  for (const [name] of gateCommands(profile))
    assert.equal(
      measured.groups[name],
      checkGroups(name, bytes(join(root, "restricted", name + ".log")).toString("utf8")),
    );
  const reviewed = join(root, "reviewed");
  assert.ok(!lstatSync(reviewed, { throwIfNoEntry: false }));
  renameSync(join(root, "captures"), reviewed);
  const privacy = scanEvidence({ root, markers, diagnostics: join(root, "restricted"), images: reviewed });
  save(join(root, "gate-scan.json"), { profile, revision, ...privacy });
  if (profile === "focused") return { profile, revision, privacy, groups: measured.groups };
  const captures = capturePlan.map(([name, width, action, role]) => {
    const file = `A/${name}.png`;
    return {
      scenario: "A",
      revision,
      role,
      action,
      viewport: String(width),
      expected: 1,
      observed: 1,
      outcome: "passed",
      file,
      sha256: images[file],
      reviewed: true,
      surface: name === "electron-completed" ? "electron" : "browser",
    };
  });
  const report = { revision, profile: "web", reviewed: true, cases: cases(root, revision), captures };
  verifyWeb(report, revision, new Map(Object.entries(images)));
  save(join(root, "web.json"), report);
  return {
    profile,
    revision,
    privacy,
    groups: measured.groups,
    cases: report.cases.length,
    status: checkWebEvidence(),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.umask(0o077);
    const [action, profile, ...hashes] = process.argv.slice(2);
    gateCommands(profile);
    const dir = process.env.OCW_CHMU_EVIDENCE_ROOT;
    assert.ok(dir && isAbsolute(dir) && resolve(dir) === dir);
    const root = realpathSync(dir),
      stat = lstatSync(dir);
    assert.ok(
      stat.isDirectory() &&
        (stat.mode & 0o077) === 0 &&
        stat.uid === process.getuid?.() &&
        root !== process.cwd() &&
        !root.startsWith(process.cwd() + "/"),
    );
    const revision = sourceRevision();
    assert.ok(action === "--review" || (action === "--run" && !hashes.length));
    console.log(
      JSON.stringify(
        action === "--review" ? review(root, profile, revision, hashes) : measure(root, profile, revision),
      ),
    );
  } catch {
    console.error(
      "Protected gate stopped. Check isolated resources, measured groups, source binding and reviewed captures.",
    );
    process.exitCode = 1;
  }
}
