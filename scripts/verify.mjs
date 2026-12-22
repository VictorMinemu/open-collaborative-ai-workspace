#!/usr/bin/env node
// `pnpm verify`: every check, cheapest first, stopping at the first stage that fails.
//   1. lint (seconds)   2. guard and typecheck at the same time, both reported   3. tests (fail-closed cache)
//   node scripts/verify.mjs --no-cache                 # run every check and every test without reusing cached passes
//   node scripts/verify.mjs --changed [ref]            # only the tests that reach a file changed since `ref`
//                                                      # (default: uncommitted changes). For iterating; never a full verify.
//   node scripts/verify.mjs --warm [N] [--project P]   # fill up to N uncached test files into the cache in one bounded batch
// Runs at a lower priority, so a long run never slows the person's other apps.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { setPriority, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { acquireLock } from "./gate/lib.mjs";
import {
  loadVerifyCacheState,
  planCachedTests,
  recordPassedFromVitestReport,
  saveVerifyCache,
  verifyCacheDir,
} from "./verify-cache.mjs";

const MAX_TEST_ARG_BYTES = 250_000;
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
  // --passWithNoTests: a change no test reaches (a document) is not a failure of the quick run.
  const testCommand = changed
    ? ["pnpm", "test", "--changed", ...(ref ? [ref] : []), "--passWithNoTests"]
    : ["pnpm", "test"];
  return [
    [{ name: "lint", command: ["pnpm", "lint"] }],
    [
      { name: "guard", command: guardArgs },
      { name: "typecheck", command: ["pnpm", "typecheck"] },
    ],
    [{ name: "test", command: testCommand, cached: !changed, noCache }],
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
  const release = await acquireLock(join(dir, "results.lock"), { pollMs: 25, timeoutMs: 5000 });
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
  return planCachedTests(root, options);
}

/** Runs the test stage with fail-closed per-file pass caching (or full uncached run with `--no-cache`). */
export async function runCachedTestStep(step, { root = process.cwd(), live = true } = {}) {
  const started = Date.now();
  const plan = await planTestBatch(root, { noCache: Boolean(step.noCache) });
  const total = plan.entries.size;
  const reusedCount = plan.reused.length;

  let selected = plan.toRun;
  let warmBatch = false;
  if (step.warmLimit) {
    warmBatch = true;
    // Only warm cacheable files (never waste a batch slot on uncacheable files).
    const candidates = plan.toRun.filter((f) => {
      const info = plan.entries.get(f);
      return info?.key && matchesBaseProject(info.project, step.project);
    });
    // Order unit/web ahead of integration so fast suites fill first.
    candidates.sort((a, b) => {
      const pa = plan.entries.get(a)?.project === "integration" ? 1 : 0;
      const pb = plan.entries.get(b)?.project === "integration" ? 1 : 0;
      return pa - pb || (a < b ? -1 : a > b ? 1 : 0);
    });
    selected = candidates.slice(0, step.warmLimit);
  }

  const ranCount = selected.length;
  const summary = warmBatch
    ? `(${ranCount} warmed, ${reusedCount} already cached)`
    : `(${ranCount} ran, ${reusedCount} reused)`;

  if (ranCount === 0) {
    console.log(`verify ${step.name}: ok ${summary} (${((Date.now() - started) / 1000).toFixed(1)} s)`);
    return true;
  }

  const uncacheableCount = plan.uncacheable.length;
  const dirtyCacheable = plan.toRun.length - uncacheableCount;
  const whyParts = [...plan.reasons];
  if (whyParts.length === 0 && dirtyCacheable > 0) {
    whyParts.push(`${dirtyCacheable} changed/uncached`);
  }
  const whySuffix = whyParts.length > 0 ? ` — ${whyParts.join("; ")}` : "";
  console.log(
    `verify ${step.name}: running ${ranCount}/${total} files (${reusedCount} reused${uncacheableCount ? `, ${uncacheableCount} uncacheable` : ""})${whySuffix}`,
  );

  const reportPath = join(tmpdir(), `ocw-verify-report-${process.pid}-${Date.now()}.json`);
  const argBytes = selected.reduce((sum, p) => sum + p.length + 1, 0);
  const narrow = (warmBatch || reusedCount > 0) && argBytes <= MAX_TEST_ARG_BYTES;
  const projectArgs = [];
  const childEnv = { ...process.env, OCW_VITEST_SPLIT: "1" };
  if (narrow) {
    const projects = [...new Set(selected.map((f) => plan.entries.get(f)?.project).filter(Boolean))];
    for (const p of projects) projectArgs.push("--project", p);
    const intDirty = selected.filter((f) => plan.entries.get(f)?.project === "integration").length;
    if (intDirty > 0 && !childEnv.OCW_INTEGRATION_WORKERS) {
      const cap = warmBatch ? 6 : 8;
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
    `--outputFile=${reportPath}`,
    ...projectArgs,
    ...(narrow ? selected : []),
  ];

  const actualSummary = narrow ? summary : `(${total} ran, 0 reused)`;
  try {
    const ok = await runCommandStep({ name: step.name, command, env: childEnv }, live, actualSummary);
    await withResultsLock(root, () => {
      recordPassedFromVitestReport(
        root,
        reportPath,
        plan.entries,
        step.noCache ? null : plan.cached,
        plan.meta,
      );
    });
    return ok;
  } finally {
    rmSync(reportPath, { force: true });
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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    setPriority(10);
  } catch {
    // Not allowed here: the same checks at normal priority.
  }
  process.exitCode = (await verify(stages(process.argv.slice(2)))) ? 0 : 1;
}
