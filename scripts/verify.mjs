#!/usr/bin/env node
// `pnpm verify`: every check, cheapest first, stopping at the first stage that fails.
//   1. lint (seconds)   2. guard and typecheck at the same time, both reported   3. every test
//   node scripts/verify.mjs --changed [ref]   # the same, but only the tests that reach a file changed since `ref`
//                                             # (default: uncommitted changes). For iterating; never a full verify.
// Runs at a lower priority, so a long run never slows the person's other apps.
import { spawn } from "node:child_process";
import { setPriority } from "node:os";
import { pathToFileURL } from "node:url";

/** The stages to run, in order; the steps of one stage run at the same time. */
export function stages(args = []) {
  const at = args.indexOf("--changed");
  const unknown = args.filter((_, i) => i !== at && (at < 0 || i !== at + 1));
  const ref = at >= 0 ? args[at + 1] : undefined;
  if (unknown.length > 0 || ref?.startsWith("-")) throw new Error("usage: verify.mjs [--changed [ref]]");
  // --passWithNoTests: a change no test reaches (a document) is not a failure of the quick run.
  const changed = at >= 0 ? ["--changed", ...(ref ? [ref] : []), "--passWithNoTests"] : [];
  return [
    [{ name: "lint", command: ["pnpm", "lint"] }],
    [
      { name: "guard", command: ["pnpm", "guard"] },
      { name: "typecheck", command: ["pnpm", "typecheck"] },
    ],
    [{ name: "test", command: ["pnpm", "test", ...changed] }],
  ];
}

/** Runs one step. `live` streams its output; otherwise it is printed whole when the step ends. */
function runStep({ name, command: [cmd, ...args] }, live) {
  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: live ? "inherit" : ["ignore", "pipe", "pipe"] });
    const output = [];
    child.stdout?.on("data", (chunk) => output.push(chunk));
    child.stderr?.on("data", (chunk) => output.push(chunk));
    const end = (ok, why) => {
      if (output.length > 0) process.stdout.write(Buffer.concat(output));
      console.log(`verify ${name}: ${ok ? "ok" : why} (${((Date.now() - started) / 1000).toFixed(1)} s)`);
      resolve(ok);
    };
    child.on("error", (error) => end(false, `could not start: ${error.message}`));
    child.on("close", (code, signal) =>
      end(code === 0, signal ? `stopped by ${signal}` : `failed (${code})`),
    );
  });
}

/** Runs the stages; false as soon as one has a failed step, after every step of that stage has reported. */
export async function verify(plan) {
  for (const steps of plan) {
    const results = await Promise.all(steps.map((step) => runStep(step, steps.length === 1)));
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
