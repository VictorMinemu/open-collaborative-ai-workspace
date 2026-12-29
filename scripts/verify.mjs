#!/usr/bin/env node
// `pnpm verify`: every check, cheapest first, stopping at the first stage that fails.
//   1. lint (seconds)   2. guard and typecheck at the same time, both reported   3. tests (fail-closed cache)
//   node scripts/verify.mjs --no-cache                 # run every check and every test without reusing cached passes
//   node scripts/verify.mjs --changed [ref]            # only the tests that reach a file changed since `ref`
//                                                      # (default: uncommitted changes) and have not passed yet. For
//                                                      # iterating; never a full verify.
//   node scripts/verify.mjs --warm [N] [--project P]   # fill up to N uncached test files into the cache in one bounded batch
// Made for several agents in several worktrees of one machine: they share what already passed (`shared-cache.mjs`),
// long test runs take turns (`verify-queue.mjs`), passes are kept every two minutes, and containers of killed runs are
// removed (`test-containers.mjs`). Runs at a lower priority, so it never slows the person's other apps.
import { execFile, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { setPriority, tmpdir } from "node:os";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { acquireLock } from "./gate/lib.mjs";
import { reapQuietly } from "./test-containers.mjs";
import { forgetRuns, storeRuns, testsStillPassing, unknownDatabaseUse } from "./used-code-store.mjs";
import {
  computeTestFingerprints,
  loadVerifyCacheState,
  passedFiles,
  planCachedTests,
  readVitestReport,
  recordResults,
  saveVerifyCache,
  verifyCacheDir,
} from "./verify-cache.mjs";
import { laneBusy, laneFor, takeTurn } from "./verify-queue.mjs";

const MAX_TEST_ARG_BYTES = 250_000;
const KEEP_PASSES_EVERY_MS = 120_000;
const RECORD_USED_CODE = [
  "--coverage.enabled",
  "--coverage.provider=custom",
  "--coverage.customProviderModule=./scripts/vitest/used-code-recorder.mjs",
];
const USAGE =
  "usage: verify.mjs [--no-cache] [--changed [ref]] [--warm [limit] [--project unit|web|integration]]";

/** Parses CLI flags for `verify.mjs`. */
export function parseArgs(args = []) {
  let noCache = process.env.OCW_VERIFY_NO_CACHE === "1";
  let changed = false;
  let ref;
  let warm = false;
  let warmLimit = 100;
  let project;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--no-cache") {
      noCache = true;
    } else if (a === "--changed") {
      if (changed || warm) throw new Error(USAGE);
      changed = true;
      const next = args[i + 1];
      if (next && !next.startsWith("-")) {
        ref = next;
        i += 1;
      } else if (next?.startsWith("-") && next !== "--no-cache") {
        throw new Error(USAGE);
      }
    } else if (a === "--warm") {
      if (warm || changed) throw new Error(USAGE);
      warm = true;
      const next = args[i + 1];
      if (next && /^\d+$/.test(next)) {
        warmLimit = Number(next);
        if (warmLimit < 1) throw new Error(USAGE);
        i += 1;
      }
    } else if (a === "--project") {
      const next = args[i + 1];
      if (!next || !["unit", "web", "integration"].includes(next)) throw new Error(USAGE);
      project = next;
      i += 1;
    } else {
      throw new Error(USAGE);
    }
  }
  if (project && !warm) throw new Error(USAGE);
  return { noCache, changed, ref, warm, warmLimit, project };
}

/** The stages to run, in order; the steps of one stage run at the same time. */
export function stages(args = []) {
  const { noCache, changed, ref, warm, warmLimit, project } = parseArgs(args);
  if (warm) {
    return [[{ name: "test", command: ["pnpm", "test"], cached: true, noCache: false, warmLimit, project }]];
  }
  const guardArgs = noCache ? ["pnpm", "guard", "--no-cache"] : ["pnpm", "guard"];
  return [
    [{ name: "lint", command: ["pnpm", "lint"] }],
    [
      { name: "guard", command: guardArgs },
      { name: "typecheck", command: ["pnpm", "typecheck"] },
    ],
    [{ name: "test", command: ["pnpm", "test"], cached: true, noCache, changed, ref }],
  ];
}

/** Runs one shell command step. `live` streams output; otherwise prints whole at completion. */
function runCommandStep({ name, command: [cmd, ...args], env }, live, suffix = "") {
  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      stdio: live ? "inherit" : ["ignore", "pipe", "pipe"],
      ...(env ? { env } : {}),
    });
    const output = [];
    child.stdout?.on("data", (chunk) => output.push(chunk));
    child.stderr?.on("data", (chunk) => output.push(chunk));
    const end = (ok, why) => {
      if (output.length > 0) process.stdout.write(Buffer.concat(output));
      const detail = suffix ? ` ${suffix}` : "";
      console.log(
        `verify ${name}: ${ok ? "ok" : why}${detail} (${((Date.now() - started) / 1000).toFixed(1)} s)`,
      );
      resolve(ok);
    };
    child.on("error", (error) => end(false, `could not start: ${error.message}`));
    child.on("close", (code, signal) =>
      end(code === 0, signal ? `stopped by ${signal}` : `failed (${code})`),
    );
  });
}

function matchesBaseProject(projectName, base) {
  if (!base) return true;
  return projectName === base || projectName === `${base}-isolated`;
}

// Neither fingerprinting nor running Vitest holds the lock.
async function withResultsLock(root, write) {
  const dir = verifyCacheDir(root);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const release = await acquireLock(join(dir, "results.lock"), { pollMs: 25, timeoutMs: 30_000 });
  try {
    return write();
  } finally {
    release();
  }
}

export async function planTestBatch(root, options) {
  // Agree on one salt before parallel batches hash environment inputs for the first time.
  await withResultsLock(root, () => {
    if (loadVerifyCacheState(root).status !== "ok") {
      saveVerifyCache(root, new Map(), { envSalt: randomBytes(32).toString("base64url") });
    }
  });
  const plan = planCachedTests(root, options);
  return options?.noCache ? plan : addUsedCodePasses(root, plan);
}

/** Test file → base, for the tests whose used code can be recorded. */
const basesOf = (entries, files) =>
  new Map([...files].map((file) => [file, entries.get(file)?.base]).filter(([, base]) => base));

/** Migrates a database of its own (some 8 s) and reads what is in it, to tell which tests new migrations concern. */
async function readMigratedDatabase(root, key) {
  console.log("verify: the migrations changed, comparing the databases they make");
  const folder = mkdtempSync(join(tmpdir(), "ocw-verify-database-"));
  try {
    const out = join(folder, "database.json");
    const tsx = pathToFileURL(createRequire(join(root, "packages/db/package.json")).resolve("tsx")).href;
    const args = ["--import", tsx, join(root, "scripts/vitest/read-database.ts"), out];
    const read = () => promisify(execFile)(process.execPath, args, { cwd: root, timeout: 180_000 });
    // Once more: Testcontainers fails to start while its reaper of the previous run is shutting down.
    await read().catch(read);
    if (computeTestFingerprints(root).tree.databaseKey !== key)
      throw new Error("the migrations are being edited");
    return JSON.parse(readFileSync(out, "utf8"));
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** Also reuses tests that ran nothing of what changed, and keeps them as passes of this tree. */
async function addUsedCodePasses(root, plan) {
  let passing;
  try {
    const tree = { ...plan.tree, readDatabase: () => readMigratedDatabase(root, plan.tree.databaseKey) };
    passing = await testsStillPassing(verifyCacheDir(root), basesOf(plan.entries, plan.toRun), tree);
  } catch (error) {
    console.log(`verify: recorded runs not used (${error.message})`);
    return plan;
  }
  if (passing.size === 0) return plan;
  const results = [...passing].map((file) => ({
    name: join(root, file),
    status: "passed",
    assertionResults: [{ status: "passed" }],
  }));
  await withResultsLock(root, () => recordResults(root, results, plan.entries, plan.meta));
  return {
    ...plan,
    toRun: plan.toRun.filter((file) => !passing.has(file)),
    reused: [...plan.reused, ...passing],
    usedCode: passing,
  };
}

/** The files a run has to execute, given what is cached (`plan`) and what the step asks for. */
export function selectTests(plan, { affected, warmLimit, project }) {
  if (affected)
    return [...affected].filter((file) => plan.toRun.includes(file) || !plan.entries.has(file)).sort();
  if (!warmLimit) return plan.toRun;
  // Only warm cacheable files (never waste a batch slot on uncacheable files), fast suites first.
  const late = (file) => (plan.entries.get(file)?.project === "integration" ? 1 : 0);
  return plan.toRun
    .filter((file) => {
      const info = plan.entries.get(file);
      return info?.key && matchesBaseProject(info.project, project);
    })
    .sort((a, b) => late(a) - late(b) || (a < b ? -1 : a > b ? 1 : 0))
    .slice(0, warmLimit);
}

/** The test files that reach a file changed since `ref` (or uncommitted), as Vitest resolves them; null if it fails. */
async function affectedTests(root, ref) {
  const out = join(tmpdir(), `ocw-verify-changed-${process.pid}-${Date.now()}.json`);
  const args = ["exec", "vitest", "list", "--filesOnly", `--json=${out}`, "--changed", ...(ref ? [ref] : [])];
  try {
    const ok = await new Promise((resolve) => {
      const child = spawn("pnpm", args, {
        cwd: root,
        stdio: ["ignore", "ignore", "inherit"],
        env: { ...process.env, OCW_VITEST_SPLIT: "1" },
      });
      child.on("error", () => resolve(false));
      child.on("close", (code) => resolve(code === 0));
    });
    if (!ok) return null;
    return new Set(
      JSON.parse(readFileSync(out, "utf8")).map((t) => relative(root, t.file).replaceAll("\\", "/")),
    );
  } catch {
    return null;
  } finally {
    rmSync(out, { force: true });
  }
}

/** What `pass-log.mjs` has written so far; a line still being written is left for the next read. */
export function readPassLog(file) {
  let lines = [];
  try {
    lines = readFileSync(file, "utf8").split("\n").slice(0, -1);
  } catch {}
  const entries = lines.flatMap((line) => {
    try {
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });
  return {
    results: entries.filter((e) => e.name),
    servers: new Set(entries.flatMap((e) => e.servers ?? [])),
  };
}

/** Runs the test stage with fail-closed per-file pass caching (or full uncached run with `--no-cache`). */
export async function runCachedTestStep(step, { root = process.cwd(), live = true } = {}) {
  const started = Date.now();
  const seconds = () => ((Date.now() - started) / 1000).toFixed(1);
  let affected;
  if (step.changed) {
    affected = await affectedTests(root, step.ref);
    if (!affected) {
      console.log(`verify ${step.name}: failed, Vitest could not list the changed tests (${seconds()} s)`);
      return false;
    }
  }
  const planRun = async () => {
    const plan = await planTestBatch(root, { noCache: Boolean(step.noCache) });
    return { plan, selected: selectTests(plan, { ...step, affected }) };
  };
  const nothingToRun = ({ plan }) => {
    const reused = affected ? affected.size : plan.reused.length;
    console.log(`verify ${step.name}: ok (0 ran, ${reused} reused) (${seconds()} s)`);
    return true;
  };

  let run = await planRun();
  if (run.selected.length === 0) return nothingToRun(run);
  const lane = laneFor(run.selected.length);
  const askedAt = Date.now();
  const endTurn = await takeTurn(lane);
  try {
    // Whoever was ahead may have passed these very files.
    if (Date.now() - askedAt > 1000) run = await planRun();
    if (run.selected.length === 0) return nothingToRun(run);
    reapQuietly();
    return await runSelected(step, run, { root, live, started, affected, lane });
  } finally {
    endTurn();
  }
}

async function runSelected(step, { plan, selected }, { root, live, started, affected, lane }) {
  const total = affected ? affected.size : plan.entries.size;
  const reusedCount = affected ? total - selected.length : plan.reused.length;
  const ranCount = selected.length;
  const summary = step.warmLimit
    ? `(${ranCount} warmed, ${reusedCount} already cached)`
    : `(${ranCount} ran, ${reusedCount} reused)`;

  const uncacheableCount = selected.filter((file) => !plan.entries.get(file)?.key).length;
  const whyParts = [...plan.reasons];
  if (plan.usedCode) whyParts.push(`${plan.usedCode.size} tests never ran the changed code`);
  if (whyParts.length === 0 && ranCount > uncacheableCount) {
    whyParts.push(`${ranCount - uncacheableCount} changed/uncached`);
  }
  const whySuffix = whyParts.length > 0 ? ` — ${whyParts.join("; ")}` : "";
  console.log(
    `verify ${step.name}: running ${ranCount}/${total} files (${reusedCount} reused${uncacheableCount ? `, ${uncacheableCount} uncacheable` : ""})${whySuffix}`,
  );

  const reportPath = join(tmpdir(), `ocw-verify-report-${process.pid}-${started}.json`);
  const passLog = join(tmpdir(), `ocw-verify-passes-${process.pid}-${started}.jsonl`);
  const argBytes = selected.reduce((sum, p) => sum + p.length + 1, 0);
  const partial = Boolean(affected || step.warmLimit);
  if (partial && argBytes > MAX_TEST_ARG_BYTES) throw new Error("too many test files for one command line");
  const narrow = (partial || reusedCount > 0) && argBytes <= MAX_TEST_ARG_BYTES;
  const projectArgs = [];
  const childEnv = { ...process.env, OCW_VITEST_SPLIT: "1", OCW_VERIFY_PASS_LOG: passLog };
  const usedDir = join(tmpdir(), `ocw-verify-used-${process.pid}-${started}`);
  const recorded = basesOf(plan.entries, selected);
  if (recorded.size > 0) {
    mkdirSync(usedDir, { mode: 0o700 });
    childEnv.OCW_VERIFY_USED_DIR = usedDir;
  }
  if (narrow) {
    const projects = [...new Set(selected.map((f) => plan.entries.get(f)?.project).filter(Boolean))];
    // A file the plan does not know could be in any project: do not narrow them then.
    if (selected.every((f) => plan.entries.has(f)))
      for (const p of projects) projectArgs.push("--project", p);
    const intDirty = selected.filter((f) => plan.entries.get(f)?.project === "integration").length;
    if (intDirty > 0 && !childEnv.OCW_INTEGRATION_WORKERS) {
      // Beside a long run, a short one takes half the workers.
      const cap = lane === "short" && laneBusy("long") ? 4 : step.warmLimit ? 6 : 8;
      childEnv.OCW_INTEGRATION_WORKERS = String(Math.min(cap, Math.max(1, intDirty)));
    }
  }
  const command = [
    "pnpm",
    "exec",
    "vitest",
    "run",
    "--reporter=default",
    "--reporter=json",
    "--reporter=./scripts/vitest/pass-log.mjs",
    `--outputFile.json=${reportPath}`,
    ...(recorded.size > 0 ? RECORD_USED_CODE : []),
    ...projectArgs,
    ...(narrow ? selected : []),
  ];

  // A file edited during the run is not stored: the test may have read either version.
  const keep = async (results, forced = false) => {
    if (results.length === 0 && !forced) return;
    const { entries: current, tree } = computeTestFingerprints(root, undefined, plan.meta.envSalt);
    await withResultsLock(root, () =>
      recordResults(root, results, plan.entries, plan.meta, { forced, current }),
    );
    if (tree.databaseKey !== plan.tree.databaseKey) return; // the tests ran on other migrations
    try {
      const passed = passedFiles(root, results, plan.entries, current);
      const wanted = [...passed].filter((file) => recorded.has(file));
      const stored = await storeRuns(
        verifyCacheDir(root),
        usedDir,
        basesOf(current, wanted),
        tree,
        usedMemory,
      );
      for (const file of stored) recorded.delete(file); // not again at the end of the run
      const failed = results
        .filter((r) => r.status !== "passed")
        .map((r) => relative(root, r.name).replaceAll("\\", "/"));
      await forgetRuns(verifyCacheDir(root), basesOf(current, failed), tree);
    } catch (error) {
      console.log(`verify: the code these tests used was not recorded (${error.message})`);
    }
  };
  const usedMemory = new Map();
  let kept = 0;
  let keeping = Promise.resolve();
  const timer = setInterval(() => {
    const results = readPassLog(passLog).results;
    if (results.length === kept) return;
    const fresh = results.slice(kept);
    kept = results.length;
    keeping = keeping.then(() => keep(fresh)).catch(() => {}); // the end of the run stores them all again
  }, KEEP_PASSES_EVERY_MS);
  timer.unref();

  const actualSummary = narrow ? summary : `(${total} ran, 0 reused)`;
  try {
    const ok = await runCommandStep({ name: step.name, command, env: childEnv }, live, actualSummary);
    clearInterval(timer);
    await keeping;
    const report = readVitestReport(reportPath);
    // No report: the run was cut short. What it had finished still counts.
    await keep(report ?? readPassLog(passLog).results, Boolean(step.noCache && report));
    for (const [why, from] of unknownDatabaseUse(usedDir))
      console.log(`verify: any migration will rerun ${from.length} of these tests: ${why} (${from[0]})`);
    return ok;
  } finally {
    clearInterval(timer);
    reapQuietly(readPassLog(passLog).servers);
    rmSync(reportPath, { force: true });
    rmSync(passLog, { force: true });
    rmSync(usedDir, { recursive: true, force: true });
  }
}

/** Runs the stages; false as soon as one has a failed step, after every step of that stage has reported. */
export async function verify(plan, opts = {}) {
  for (const steps of plan) {
    const live = steps.length === 1;
    const results = await Promise.all(
      steps.map((step) =>
        step.cached ? runCachedTestStep(step, { ...opts, live }) : runCommandStep(step, live),
      ),
    );
    if (results.includes(false)) return false;
  }
  return true;
}

/** Signals every process this one started, at any depth (pnpm does not pass signals on to Vitest's workers). */
function signalDescendants(signal) {
  const res = spawnSync("ps", ["-Ao", "pid=,ppid="], { encoding: "utf8" });
  const pairs = (res.stdout ?? "").split("\n").map((line) => line.trim().split(/\s+/).map(Number));
  const found = [process.pid];
  for (const parent of found)
    for (const [pid, ppid] of pairs) if (ppid === parent && pid !== res.pid) found.push(pid);
  for (const pid of found.slice(1)) {
    try {
      process.kill(pid, signal);
    } catch {
      // It ended by itself.
    }
  }
  return found.length - 1;
}

/** A stopped verify takes its tests with it, then ends as usual: keep the passes, clean up, give up the turn. */
function stopCleanly(signal) {
  console.log(`verify: ${signal}, stopping`);
  if (signalDescendants("SIGTERM") === 0) process.exit(1);
  setTimeout(() => signalDescendants("SIGKILL"), 10_000).unref();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    setPriority(10);
  } catch {
    // Not allowed here: the same checks at normal priority.
  }
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.once(signal, stopCleanly);
  process.exitCode = (await verify(stages(process.argv.slice(2)))) ? 0 : 1;
}
