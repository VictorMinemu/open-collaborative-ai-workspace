#!/usr/bin/env node
// `pnpm verify`: every check, cheapest first, stopping at the first stage that fails.
//   1. lint (seconds)   2. guard and typecheck at the same time, both reported   3. tests (fail-closed cache)
//   node scripts/verify.mjs --no-cache        # run every check and every test without reusing cached passes
//   node scripts/verify.mjs --changed [ref]   # only the tests that reach a file changed since `ref`
//                                             # (default: uncommitted changes). For iterating; never a full verify.
// Runs at a lower priority, so a long run never slows the person's other apps.
import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { setPriority, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { planCachedTests, recordPassedFromVitestReport } from "./verify-cache.mjs";

const MAX_TEST_ARG_BYTES = 250_000;

/** Parses CLI flags for `verify.mjs`. */
export function parseArgs(args = []) {
  let noCache = process.env.OCW_VERIFY_NO_CACHE === "1";
  let changed = false;
  let ref;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--no-cache") {
      noCache = true;
    } else if (a === "--changed") {
      if (changed) throw new Error("usage: verify.mjs [--no-cache] [--changed [ref]]");
      changed = true;
      const next = args[i + 1];
      if (next && !next.startsWith("-")) {
        ref = next;
        i += 1;
      } else if (next?.startsWith("-") && next !== "--no-cache") {
        throw new Error("usage: verify.mjs [--no-cache] [--changed [ref]]");
      }
    } else {
      throw new Error("usage: verify.mjs [--no-cache] [--changed [ref]]");
    }
  }
  return { noCache, changed, ref };
}

/** The stages to run, in order; the steps of one stage run at the same time. */
export function stages(args = []) {
  const { noCache, changed, ref } = parseArgs(args);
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

/** Runs the test stage with fail-closed per-file pass caching (or full uncached run with `--no-cache`). */
export async function runCachedTestStep(step, { root = process.cwd(), live = true } = {}) {
  const started = Date.now();
  const plan = planCachedTests(root, { noCache: Boolean(step.noCache) });
  const total = plan.entries.size;
  const ranCount = plan.toRun.length;
  const reusedCount = plan.reused.length;
  const summary = `(${ranCount} ran, ${reusedCount} reused)`;

  if (ranCount === 0) {
    console.log(`verify ${step.name}: ok ${summary} (${((Date.now() - started) / 1000).toFixed(1)} s)`);
    return true;
  }

  console.log(
    `verify ${step.name}: running ${ranCount}/${total} files (${reusedCount} reused${plan.uncacheable.length ? `, ${plan.uncacheable.length} uncacheable` : ""})`,
  );

  const reportPath = join(tmpdir(), `ocw-verify-report-${process.pid}-${Date.now()}.json`);
  const argBytes = plan.toRun.reduce((sum, p) => sum + p.length + 1, 0);
  const narrow = reusedCount > 0 && argBytes <= MAX_TEST_ARG_BYTES;
  const projectArgs = [];
  const childEnv = { ...process.env, OCW_VITEST_SPLIT: "1" };
  if (narrow) {
    const projects = [...new Set(plan.toRun.map((f) => plan.entries.get(f)?.project).filter(Boolean))];
    for (const p of projects) projectArgs.push("--project", p);
    const intDirty = plan.toRun.filter((f) => {
      const p = plan.entries.get(f)?.project;
      return p === "integration" || p === "integration-isolated";
    }).length;
    if (intDirty > 0 && !childEnv.OCW_INTEGRATION_WORKERS) {
      childEnv.OCW_INTEGRATION_WORKERS = String(Math.min(8, Math.max(1, intDirty)));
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
    ...(narrow ? plan.toRun : []),
  ];

  const actualSummary = narrow ? summary : `(${total} ran, 0 reused)`;
  try {
    const ok = await runCommandStep({ name: step.name, command, env: childEnv }, live, actualSummary);
    recordPassedFromVitestReport(root, reportPath, plan.entries, plan.cached);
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
