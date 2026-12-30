#!/usr/bin/env node
// Upgrade this install to a release: backup, the release's code, new keys, new images, schema migration.
//   pnpm ocw upgrade [--to vX.Y.Z] [--yes] [--check] [--env-file F | --dir D]
//   --to vX.Y.Z   the release to install (default: the newest vX.Y.Z tag on origin; pre-releases only by name)
//   --check       print the current and the newest release, change nothing
//   --yes         do not ask (required when stdin is not a terminal)
// Steps: fetch the tag → `ocw backup --consistent` into backups/pre-<tag>-<time> → `git checkout <tag>` →
// OCW_IMAGE_TAG=<tag> (the previous images stay for a rollback) → `ocw setup --add-missing` → build, stop the agents'
// cell cleanly (ADR-0192), then `docker compose up -d --wait` (the one-shot migrate service upgrades the schema).
// Never moves backwards: a rollback is a restore.
// docs/self-hosting/backup-restore.md
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { asMigrator, main as backupMain, composeRunner as backupRunner, must } from "./backup.mjs";
import {
  composeArgs,
  parseArgs,
  REPO_ROOT,
  readEnv,
  resolveEnvFile,
  setKeys,
  usageError,
} from "./env-file.mjs";

const SPEC = { boolean: ["yes", "check", "help"], string: ["to", "env-file", "dir"] };
const RELEASE = /^v(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?$/;
const STABLE = /^v\d+\.\d+\.\d+$/;

/** [major, minor, patch, prerelease|null] of a release tag, or null when the name is not one. */
export function parseRelease(tag) {
  const m = RELEASE.exec(tag);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3]), m[4] ? m[4].slice(1) : null] : null;
}

/** Semver order of two release tags (a pre-release sorts before its release). */
export function compareReleases(a, b) {
  const x = parseRelease(a);
  const y = parseRelease(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  if (x[3] === y[3]) return 0;
  if (x[3] === null) return 1;
  if (y[3] === null) return -1;
  return x[3] < y[3] ? -1 : 1;
}

/** Stable release tags from `git ls-remote --tags --refs` output, newest first. */
export function stableReleases(lsRemote) {
  const tags = lsRemote
    .split("\n")
    .map((l) => l.split("\t")[1]?.replace(/^refs\/tags\//, ""))
    .filter((t) => t && STABLE.test(t));
  return [...new Set(tags)].sort((a, b) => compareReleases(b, a));
}

// Same operator role as the backup. Only the busy bit leaves PostgreSQL.
function askDatabase(envFile, projectDir, what, sql) {
  const { stdout } = must(
    backupRunner(envFile, { projectDir }),
    `checking ${what} activity`,
    asMigrator("psql", ["-XAt", "-v", "ON_ERROR_STOP=1", "-c", sql]),
    { capture: true, env: { PGPASSWORD: readEnv(envFile).values.get("OCW_DB_MIGRATOR_PASSWORD") ?? "" } },
  );
  const answer = stdout.trim();
  if (answer !== "t" && answer !== "f") throw new Error(`Cannot determine ${what} activity`);
  return answer === "t";
}

// Queued prompts survive a restart, but a dispatched turn may already be executing.
export function workZoneBusy(envFile, projectDir) {
  return askDatabase(
    envFile,
    projectDir,
    "Work Zone",
    `SELECT EXISTS (SELECT 1 FROM app.work_prompts WHERE status IN ('dispatched', 'running'))
    OR EXISTS (SELECT 1 FROM app.work_sessions WHERE status IN ('running', 'waiting_approval'))`,
  );
}

// A turn nobody ever closed must not count for ever: only those of the last half hour do.
export function agentTurnsRunning(envFile, projectDir) {
  return askDatabase(
    envFile,
    projectDir,
    "agent",
    `SELECT EXISTS (SELECT 1 FROM app.agent_turns WHERE done_at IS NULL AND stopped_at IS NULL AND lost_at IS NULL
      AND created_at > now() - interval '30 minutes')`,
  );
}

const AGENT_TURNS_WAIT_MS = 180_000;

/**
 * Gives agents a moment to finish before their cell stops (ADR-0192). Unlike the Work Zone's, this wait is short and
 * never blocks the upgrade: the stopping cell ends its own turns, and the next cell answers what was left.
 */
async function waitForAgentTurns(envFile, projectDir, deps, log) {
  const step = 5000;
  try {
    for (let waited = 0; (deps.agentTurnsRunning ?? agentTurnsRunning)(envFile, projectDir); waited += step) {
      if (waited === 0) log("Waiting up to 3 minutes for agents to finish their turns.");
      if (waited >= AGENT_TURNS_WAIT_MS) {
        log(
          "An agent's turn is still running. It is answered again after the restart if it does not finish.",
        );
        return;
      }
      await (deps.sleep ?? sleep)(step);
    }
  } catch (err) {
    log(`${err.message}. Continuing without waiting for agents.`);
  }
}

async function waitForIdle(envFile, projectDir, deps, log) {
  let waiting = false;
  while ((deps.workZoneBusy ?? workZoneBusy)(envFile, projectDir)) {
    if (!waiting) log("Waiting for Work Zone turns to finish. Resolve pending approvals in the workspace.");
    waiting = true;
    await (deps.sleep ?? sleep)(5000);
  }
  if (waiting) log("Work Zone is idle. Continuing the upgrade.");
}

export function gitRunner(projectDir) {
  return (args) => {
    const r = spawnSync("git", ["-C", projectDir, ...args], { encoding: "utf8" });
    return { status: r.status ?? 1, stdout: (r.stdout ?? "").trim(), stderr: (r.stderr ?? "").trim() };
  };
}

function timestamp(d) {
  return d
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
}

async function askTerminal(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^y(es)?$/i.test((await rl.question(question)).trim());
  } finally {
    rl.close();
  }
}

export async function main(argv, deps = {}) {
  const log = deps.log ?? console.log;
  const { opts, positionals } = parseArgs(argv, SPEC);
  if (opts.help) {
    log(
      readFileSync(new URL(import.meta.url), "utf8")
        .split("\n")
        .slice(1, 10)
        .join("\n")
        .replace(/^\/\/ ?/gm, ""),
    );
    return 0;
  }
  if (positionals.length > 0) throw usageError(`Unexpected argument ${positionals[0]}; did you mean --to?`);
  if (opts.to !== undefined && !parseRelease(opts.to))
    throw usageError("--to takes a release tag such as v0.2.0");

  const projectDir = deps.projectDir ?? REPO_ROOT;
  const envFile = resolveEnvFile(opts);
  const envArgs = opts["env-file"] ? ["--env-file", envFile] : opts.dir ? ["--dir", opts.dir] : [];
  composeArgs(envFile, { projectDir }); // refuses the demo and a missing env file before anything else
  const git = deps.git ?? gitRunner(projectDir);

  // Where this install is now.
  if (git(["rev-parse", "--is-inside-work-tree"]).stdout !== "true") {
    throw new Error(
      `${projectDir} is not a git checkout: upgrade by hand (docs/self-hosting/backup-restore.md)`,
    );
  }
  const dirty = git(["status", "--porcelain", "--untracked-files=no"]).stdout;
  if (dirty) {
    throw new Error(
      `tracked files were changed in ${projectDir}; commit or revert them first (git status), nothing was changed`,
    );
  }
  const head = git(["rev-parse", "HEAD"]).stdout;
  const describe = git(["describe", "--tags", "--exact-match", "HEAD"]);
  const current = describe.status === 0 && parseRelease(describe.stdout) ? describe.stdout : null;
  const currentLabel =
    current ?? `${git(["rev-parse", "--abbrev-ref", "HEAD"]).stdout || "HEAD"}@${head.slice(0, 7)}`;

  // The release to install.
  const remote = git(["ls-remote", "--tags", "--refs", "origin", "v*"]);
  if (remote.status !== 0)
    throw new Error(`cannot list the releases on origin: ${remote.stderr || "git ls-remote failed"}`);
  const releases = stableReleases(remote.stdout);
  const target = opts.to ?? releases[0];
  if (!target) {
    log(`No release is published yet. This install runs ${currentLabel}.`);
    return 0;
  }
  if (opts.to && !remote.stdout.split("\n").some((l) => l.endsWith(`refs/tags/${opts.to}`))) {
    throw usageError(`${opts.to} is not a tag on origin (newest release: ${releases[0] ?? "none"})`);
  }
  if (opts.check) {
    log(`Current: ${currentLabel}`);
    log(`Newest release: ${releases[0] ?? "none"}`);
    if (current && releases[0] && compareReleases(releases[0], current) > 0) log("Upgrade with: ocw upgrade");
    return 0;
  }
  if (current === target) {
    log(`Already on ${target}. Nothing to do.`);
    return 0;
  }
  if (current && compareReleases(target, current) < 0) {
    throw new Error(
      `${target} is older than ${current}: migrations only move forward. Roll back by restoring the backup taken ` +
        "before the upgrade (docs/self-hosting/backup-restore.md#upgrading)",
    );
  }

  const fetchArgs = ["fetch", "--quiet", "--no-tags"];
  if (git(["rev-parse", "--is-shallow-repository"]).stdout === "true") fetchArgs.push("--depth", "1");
  const fetched = git([...fetchArgs, "origin", `refs/tags/${target}:refs/tags/${target}`]);
  if (fetched.status !== 0) throw new Error(`cannot fetch ${target}: ${fetched.stderr}`);
  if (!current) {
    // Not on a release (an install from main): moving to a release made before this commit would go backwards.
    const headTime = Number(git(["log", "-1", "--format=%ct", "HEAD"]).stdout);
    const targetTime = Number(git(["log", "-1", "--format=%ct", `refs/tags/${target}^{commit}`]).stdout);
    if (targetTime < headTime) {
      throw new Error(
        `${target} predates this install (${currentLabel}): it is not an upgrade. Stay on this install until a newer ` +
          "release is published (ocw upgrade --check)",
      );
    }
  }

  const backupDir = path.join(projectDir, "backups", `pre-${target}-${timestamp(deps.now ?? new Date())}`);
  log(`Upgrade ${currentLabel} → ${target}`);
  log(
    `  1. wait for Work Zone and agent turns, then backup (api, web and openclaw stop meanwhile) into ${backupDir}`,
  );
  log(`  2. git checkout ${target}, images tagged ${target}, new keys added to the env file`);
  log("  3. build images, wait for the turns again, then start services and migrate");
  if (!opts.yes) {
    const tty = deps.isTTY ?? Boolean(process.stdin.isTTY);
    if (!tty) throw usageError("Nothing was changed; re-run with --yes to proceed.");
    if (!(await (deps.confirm ?? askTerminal)("Proceed? [y/N] "))) {
      log("Nothing was changed.");
      return 1;
    }
  }

  await waitForIdle(envFile, projectDir, deps, log);
  await waitForAgentTurns(envFile, projectDir, deps, log);
  const backupStatus = await (deps.backup ?? backupMain)(["--consistent", "--out", backupDir, ...envArgs], {
    log,
  });
  if (backupStatus !== 0) throw new Error("the backup failed; nothing else was changed");

  const previousTag = readEnv(envFile).values.get("OCW_IMAGE_TAG") || "local";
  const rollback = [
    "To go back to where you were:",
    `  git -C ${JSON.stringify(projectDir)} checkout ${head.slice(0, 12)}`,
    `  set OCW_IMAGE_TAG=${previousTag} in ${envFile}, then: docker compose up -d --wait`,
    `  node scripts/ocw.mjs restore ${JSON.stringify(backupDir)} --yes`,
  ];
  const fail = (message) => {
    for (const line of [`ocw upgrade: ${message}`, ...rollback]) log(line);
    return 1;
  };

  const checkout = checkoutRelease(git, `refs/tags/${target}^{commit}`);
  if (checkout.status !== 0) return fail(`git checkout ${target} failed: ${checkout.stderr}`);
  setKeys(envFile, { OCW_IMAGE_TAG: target });

  // The new release's own setup adds the keys it needs (never rotates one).
  const setup = (deps.setup ?? runNewOcw(projectDir))(["setup", "--add-missing", ...envArgs]);
  if (setup !== 0) return fail("ocw setup --add-missing failed");

  // The consistent backup restarts the old services. Work can arrive during
  // the build, so check again immediately before replacing the API.
  const compose = deps.compose ?? composeRunner(projectDir);
  if (compose(envFile, ["build"]) !== 0) return fail("docker compose build failed");
  try {
    await waitForIdle(envFile, projectDir, deps, log);
  } catch (err) {
    return fail(err.message);
  }
  await waitForAgentTurns(envFile, projectDir, deps, log);
  // The cell goes first, while the API still takes its last answers (ADR-0192). `up` stops it too if this fails.
  compose(envFile, ["stop", "openclaw"]);
  const up = compose(envFile, ["up", "-d", "--no-build", "--wait"]);
  if (up !== 0) return fail("docker compose up failed (docker compose logs migrate api)");

  log(`Upgraded to ${target}. Backup: ${backupDir}`);
  return 0;
}

/** A branch of the same name must never shadow the selected tag or replace private ignored files. */
export function checkoutRelease(git, revision) {
  return git(["checkout", "--quiet", "--no-overwrite-ignore", "--detach", revision]);
}

/** Runs the checked-out release's `scripts/ocw.mjs` (not this process's code, which is the previous release). */
export function runNewOcw(projectDir) {
  return (args) => {
    const r = spawnSync(process.execPath, ["--", path.join(projectDir, "scripts", "ocw.mjs"), ...args], {
      cwd: projectDir,
      stdio: "inherit",
    });
    return r.status ?? 1;
  };
}

function composeRunner(projectDir) {
  return (envFile, args) => {
    const r = spawnSync("docker", ["compose", ...composeArgs(envFile, { projectDir }), ...args], {
      cwd: projectDir,
      stdio: "inherit",
    });
    return r.status ?? 1;
  };
}

export async function runMain(argv, deps = {}) {
  try {
    process.exitCode = await main(argv, deps);
  } catch (err) {
    console.error(`ocw upgrade: ${err.message}`);
    process.exitCode = err.usage ? 2 : 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runMain(process.argv.slice(2));
}
