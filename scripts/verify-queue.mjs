// Turns for `pnpm verify` on one machine, across worktrees and agents. Several full test runs at once are far slower
// than one after another (each starts up to 8 PostgreSQL and 8 Redis containers), so long runs take turns, first come
// first served. Short runs have a lane of their own and never wait for a long one.
// A ticket is a file named by time and process; the oldest live ticket of a lane has the turn. A ticket whose process
// has gone is dropped, so a killed run never blocks anyone.
import { lstatSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { basename, join } from "node:path";

const SHORT_RUN_FILES = 60;
const MAX_HOLD_MS = 4 * 3_600_000;
const MAX_WAIT_MS = 2 * 3_600_000;

/** Fixed per user, not per worktree and not from TMPDIR, so every agent sees the same queue. */
export const queueDir = () =>
  process.platform === "win32"
    ? join(tmpdir(), "ocw-verify-queue")
    : `/tmp/ocw-verify-queue-${userInfo().uid}`;

/** `/tmp` is open to every user: use the folder only if it is ours alone, never a link or one somebody else prepared. */
function ownFolder(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (process.platform === "win32") return stat.isDirectory();
  return stat.isDirectory() && stat.uid === userInfo().uid && (stat.mode & 0o077) === 0;
}

export const laneFor = (files) => (files <= SHORT_RUN_FILES ? "short" : "long");

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

function drop(file) {
  try {
    unlinkSync(file);
  } catch {
    // Already gone.
  }
}

/** Live tickets of a lane, oldest first. */
function tickets(lane, dir) {
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names.sort().flatMap((name) => {
    const [ticketLane, at, pid] = name.split(".");
    if (ticketLane !== lane) return [];
    if (alive(Number(pid)) && Date.now() - Number(at) < MAX_HOLD_MS) return [{ name, at: Number(at) }];
    drop(join(dir, name));
    return [];
  });
}

export const laneBusy = (lane, dir = queueDir()) => tickets(lane, dir).length > 0;

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits for this process's turn in `lane`; resolves with the function that ends it (also ended by its exit). */
export async function takeTurn(
  lane,
  {
    dir = queueDir(),
    label = basename(process.cwd()),
    pollMs = 2000,
    settleMs = 150,
    maxWaitMs = MAX_WAIT_MS,
    say = console.log,
  } = {},
) {
  if (!ownFolder(dir)) {
    say(`verify: ${dir} is not a private folder of this user; going ahead without a turn`);
    return () => {};
  }
  const started = Date.now();
  const name = `${lane}.${String(started).padStart(15, "0")}.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
  const file = join(dir, name);
  writeFileSync(file, label, { flag: "wx", mode: 0o600 });
  const release = () => {
    process.off("exit", release);
    drop(file);
  };
  process.once("exit", release);

  let saidAt = 0;
  let wasFirst = false;
  for (;;) {
    const queue = tickets(lane, dir);
    const ahead = queue.findIndex((ticket) => ticket.name === name);
    if (ahead <= 0) {
      // Look twice: another run may have taken an earlier time and not yet written its ticket.
      if (wasFirst) return release;
      wasFirst = true;
      await pause(settleMs);
      continue;
    }
    wasFirst = false;
    if (Date.now() - started >= maxWaitMs) {
      say(`verify: waited ${Math.round(maxWaitMs / 60_000)} min for a turn; going ahead`);
      return release;
    }
    if (Date.now() - saidAt >= 60_000) {
      saidAt = Date.now();
      let holder = "another run";
      try {
        holder = readFileSync(join(dir, queue[0].name), "utf8");
      } catch {
        // It ended just now.
      }
      const minutes = Math.round((Date.now() - queue[0].at) / 60_000);
      say(
        `verify: waiting for the tests of ${holder} (${minutes} min so far), ${ahead} ahead. This is not stuck; do not start another run.`,
      );
    }
    await pause(pollMs);
  }
}
