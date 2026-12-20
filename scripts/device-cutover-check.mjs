import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Run from the checkout being evaluated. This rehearsal has no deployment or operator mode.
const project = fileURLToPath(new URL("../", import.meta.url));
const ignored = new Set([
  "node_modules",
  ".git",
  ".next",
  ".next-e2e",
  "dist",
  "coverage",
  ".turbo",
  ".cache",
  ".pnpm-store",
  "test-results",
  "playwright-report",
  ".DS_Store",
]);

export function candidateDigest(root) {
  const hash = createHash("sha256");
  const visit = (rel) => {
    const path = join(root, rel),
      stat = lstatSync(path);
    if (stat.isDirectory()) {
      for (const part of readdirSync(path).sort()) {
        if (ignored.has(part) || /^\.env(?:\.|$)/.test(part)) continue;
        visit(`${rel}/${part}`);
      }
    } else if (stat.isFile()) {
      const content = readFileSync(path);
      hash.update(rel).update("\0").update(String(content.length)).update("\0").update(content);
    } else reject();
  };
  for (const path of [
    "apps",
    "packages",
    "scripts",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "package.json",
    ".nvmrc",
    "vitest.config.ts",
  ])
    visit(path);
  const top = new Set(readdirSync(root));
  for (const path of [
    "infra",
    "e2e",
    "turbo.json",
    "biome.json",
    "compose.yaml",
    "compose.e2e.yaml",
    ".env.example",
  ])
    if (top.has(path)) visit(path);
  return hash.digest("hex");
}

export function parseMode(args, env) {
  if (args.length > 1 || (args.length === 1 && args[0] !== "--post-retirement")) reject();
  for (const key of Object.keys(env)) {
    if (key === "VITEST_MAX_WORKERS" && env[key] === "1") continue;
    if (
      /^(VITEST|VITE_|OCW_SKIP|TEST_NAME_PATTERN|(?:OCW_|AUTH_)?DATABASE_URL|REDIS_URL|TESTCONTAINERS_RYUK_DISABLED)/i.test(
        key,
      )
    )
      reject();
  }
  return args.length ? "post-retirement" : "rehearsal";
}

// Each number and SHA-256 fixes the sorted JSON array of full Vitest scenario names in one file.
// Replacing one positive case with another is a mismatch even when all counts are unchanged.
const rehearsal = {
  "apps/api/src/device-link-auth.int.test.ts": [
    7,
    "cbf2d9f7de722eb254d235ad47236e178e88e863330aba01adecc690cb0772d7",
  ],
  "apps/api/src/modules/account-pool/device-sign-ins.int.test.ts": [
    36,
    "8b02c2217eff03f1636e575877425ecbf78fd4d8311af71b200391d592484e9d",
  ],
  "apps/api/src/modules/account-pool/slots.int.test.ts": [
    16,
    "a1285a8b679e935dbd9fc9471dba2ae23196a750547de4b285ee1dfc1e89117f",
  ],
  "apps/api/src/modules/device/cutover.int.test.ts": [
    9,
    "530e51cbc3c93988921f88d2bfd9b78d89ec0bf07930d17fb113c6360e2aeca2",
  ],
  "apps/api/src/modules/device/device-grant.int.test.ts": [
    19,
    "b40bfadfb0d2bf7da116d3c5a83162fcbac004f79cab4297f63d85950b78fc1f",
  ],
  "apps/api/src/modules/device/device-identity.int.test.ts": [
    11,
    "3630fd83c34a526b59370011165761cef68dd01a0be2469c0c8c9c40c6315124",
  ],
  "apps/api/src/modules/device/device-transports.int.test.ts": [
    26,
    "4a350e1a8208cd1dae77102058485ce5938972c20b162404f849bbd1667bd395",
  ],
  "apps/api/src/modules/device/handler-authority.int.test.ts": [
    26,
    "9e9c70cdb44ba38bd4fcaaee0c65f76a7f7662b6c40d1ca2d741434611818308",
  ],
  "apps/api/src/modules/device/pairing.int.test.ts": [
    20,
    "7342df7a96d9a33d9ce4509d9a959c427ee5fad7e15b668857765d134f15cdd1",
  ],
  "apps/api/src/modules/device/signed-exchange.int.test.ts": [
    9,
    "55e320796b465ae7923b8f0fe2f776d125426a1f324b321610c9241327a13117",
  ],
  "apps/api/src/modules/device/socket-proof.int.test.ts": [
    16,
    "3d2126212cd4491329c712688638e641503973bc5a255cd6079a8cde51b3f7bb",
  ],
  "apps/api/src/modules/ocw-mcp/device-churn.int.test.ts": [
    10,
    "f18c414bb9c374aef716c4340bdf7de22bb6296fc5cfab2e415af893f59e5d12",
  ],
  "apps/api/src/modules/ocw-mcp/ocw-mcp-device.int.test.ts": [
    17,
    "f9540234d56aedf16f987b45d745f6e9be5c657f60052e2dc0fa8049aaa8cd18",
  ],
  "apps/api/src/modules/work-browser/live-handoff.int.test.ts": [
    8,
    "5fe044b4c13089eca355401edc4a6fba735127519ec5da35af52ca4acc1b2985",
  ],
  "apps/api/src/upgrade.int.test.ts": [
    44,
    "09295072c579bb56dc6f94b0020c8e611a9ea2eeadb3957d26be0f1968bdeba4",
  ],
  "packages/db/src/device-identity.int.test.ts": [
    5,
    "d7a49b523bb34206346e968db1b6c060f7997e77f21d946f67c6b24e32bf3df7",
  ],
};
// The rehearsal remains frozen. The live inventory includes lost replies,
// cross-replica clock skew and all populated upgrades through session files.
const changes = {
  "apps/api/src/modules/device/device-grant.int.test.ts": [
    23,
    "4c130f353ef288886c6cc638d704cec9a3597c958a7fcab176ff7f4e80c630b4",
  ],
  "apps/api/src/upgrade.int.test.ts": [
    55,
    "95260cad68901a9ab9543a5e1fb6bc4791303a69b61b8de979c067dae2442623",
  ],
  "apps/api/src/modules/device/pairing.int.test.ts": [
    20,
    "1f8f3830d99cb84bf2a02bb966dd34ee73c7bb65ab0d5f44307b836a12261360",
  ],
  "apps/api/src/device-link-auth.int.test.ts": [
    7,
    "c6a249c5f866fa689d70d2c62586548e0bbda1ee082d78fd30425d27085d478b",
  ],
  "apps/api/src/modules/device/cutover.int.test.ts": [
    27,
    "aced7ff03e68343b2ae32868e858140d53986f34c6ff8f7eb2706d8c8e01de84",
  ],
  "apps/api/src/modules/device/signed-exchange.int.test.ts": [
    11,
    "3c067ebec6b810296245f47ad51c0c35eb5acde522972d40872ea0b027e67023",
  ],
  "apps/api/src/modules/device/socket-proof.int.test.ts": [
    18,
    "36a9745a9b518e5a47bca505d7d083c828f98289c56b0b44b1d5f0623386b02a",
  ],
};

export function plannedSuites(mode) {
  if (mode === "rehearsal") return structuredClone(rehearsal);
  if (mode === "post-retirement") return structuredClone({ ...rehearsal, ...changes });
  return reject();
}

function reject() {
  throw new Error("Device migration evidence is incomplete");
}

function stamp(titles) {
  return createHash("sha256")
    .update(JSON.stringify([...titles].sort()))
    .digest("hex");
}

// Pure result validation allows the Node tests to construct a tiny synthetic inventory.
// The executable accepts no inventory path or stored report.
export function checkResults(report, run, inventory) {
  const entries = Object.entries(inventory);
  const expected = entries.reduce((n, [, [count]]) => n + count, 0);
  const { root, mode, started, finished, code, signal, before, after } = run;
  if (
    code !== 0 ||
    signal !== null ||
    !Number.isSafeInteger(started) ||
    !Number.isSafeInteger(finished) ||
    finished < started ||
    !/^[a-f0-9]{64}$/.test(before) ||
    after !== before ||
    !["rehearsal", "post-retirement"].includes(mode) ||
    !report ||
    report.success !== true ||
    !Number.isFinite(report.startTime) ||
    report.startTime < started ||
    report.startTime > finished ||
    !Array.isArray(report.testResults) ||
    report.testResults.length !== entries.length ||
    !Number.isSafeInteger(report.numTotalTestSuites) ||
    report.numTotalTestSuites < entries.length ||
    report.numPassedTestSuites !== report.numTotalTestSuites ||
    report.numFailedTestSuites !== 0 ||
    report.numPendingTestSuites !== 0 ||
    report.numPassedTests !== expected ||
    expected <= 0 ||
    report.numTotalTests !== expected ||
    report.numFailedTests !== 0 ||
    report.numPendingTests !== 0 ||
    report.numTodoTests !== 0
  )
    reject();
  const remaining = new Map(entries.map(([f, pin]) => [join(root, f), pin]));
  for (const suite of report.testResults) {
    const pin = remaining.get(suite?.name);
    if (
      !pin ||
      !remaining.delete(suite.name) ||
      suite.status !== "passed" ||
      suite.message !== "" ||
      !Number.isFinite(suite.startTime) ||
      suite.startTime < report.startTime ||
      !Number.isFinite(suite.endTime) ||
      suite.endTime < suite.startTime ||
      suite.endTime > finished ||
      !Array.isArray(suite.assertionResults) ||
      suite.assertionResults.length !== pin[0]
    )
      reject();
    const titles = [];
    for (const item of suite.assertionResults) {
      if (
        !item ||
        typeof item.title !== "string" ||
        !item.title ||
        !Array.isArray(item.ancestorTitles) ||
        !item.ancestorTitles.every((t) => typeof t === "string") ||
        item.fullName !== [...item.ancestorTitles, item.title].join(" ") ||
        item.status !== "passed" ||
        !Number.isFinite(item.duration) ||
        item.duration < 0 ||
        !Array.isArray(item.failureMessages) ||
        item.failureMessages.length
      )
        reject();
      titles.push(item.fullName);
    }
    if (new Set(titles).size !== titles.length || stamp(titles) !== pin[1]) reject();
  }
  if (remaining.size !== 0) reject();
  return { mode, digest: after, files: entries.length, tests: expected };
}

// A new private directory per invocation keeps this run independent of every earlier report.
function main() {
  const mode = parseMode(process.argv.slice(2), process.env);
  const root = realpathSync(project);
  if (root !== realpathSync(process.cwd())) reject();
  const inventory = plannedSuites(mode);
  const args = [
    "exec",
    "vitest",
    "run",
    "--project",
    "integration",
    "--maxWorkers",
    "1",
    "--retry=0",
    "--expect.requireAssertions",
    "--reporter=json",
  ];
  // Avoid inheriting operator connection strings or test selection options.
  const env = {};
  for (const key of [
    "HOME",
    "PATH",
    "LANG",
    "LC_ALL",
    "USER",
    "LOGNAME",
    "TMPDIR",
    "TMP",
    "TEMP",
    "SystemRoot",
    "LOCALAPPDATA",
    "APPDATA",
    "USERPROFILE",
    "GOMAXPROCS",
    "DOCKER_CONTEXT",
    "OCW_TEST_FOLDER_GIT",
  ]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  env.npm_config_ignore_scripts = "true";
  env.npm_config_offline = "true";
  env.VITEST_MAX_WORKERS = "1";
  env.NEXT_TELEMETRY_DISABLED = "1";
  env.TURBO_TELEMETRY_DISABLED = "1";
  const dir = mkdtempSync(join(tmpdir(), "ocw-device-migration-"));
  try {
    const file = join(dir, "outcome.json");
    const before = candidateDigest(root);
    const started = Date.now();
    const result = spawnSync("pnpm", [...args, `--outputFile=${file}`, ...Object.keys(inventory)], {
      cwd: root,
      env,
      stdio: "ignore",
    });
    const finished = Date.now();
    if (result.error || result.status !== 0 || result.signal !== null) reject();
    const stat = lstatSync(file);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.size > 8 * 1024 * 1024 ||
      stat.mtimeMs < started - 1 ||
      stat.mtimeMs > finished + 1
    )
      reject();
    const report = JSON.parse(readFileSync(file, "utf8"));
    const after = candidateDigest(root);
    return checkResults(
      report,
      { root, before, after, mode, started, finished, code: result.status, signal: result.signal },
      inventory,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  process.umask(0o077);
  try {
    console.log(JSON.stringify(main()));
  } catch {
    console.error("Local device rehearsal incomplete. Do not retire compatibility or deploy.");
    process.exitCode = 1;
  }
}
