import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { PROJECT_FOLDER_UNAVAILABLE } from "@ocw/contracts";

/** Errors that mean the folder is not there (yet) or not readable, as opposed to a wrong folder. */
const TRANSIENT = new Set(["ENOENT", "ENOTDIR", "EACCES"]);
const FIRST_DELAY_MS = 1_000;
const MAX_DELAY_MS = 15_000;
/** How long a start or resume waits for its project folder, e.g. a disk mounted after the daemon started. */
export const PROJECT_FOLDER_WAIT_MS = 120_000;

export type ProjectFolderWait = {
  /** False once the start no longer counts (link replaced, daemon stopping): the wait ends at once. */
  live: () => boolean;
  deadlineMs?: number;
  now?: () => number;
  sleep?: (ms: number, live: () => boolean) => Promise<void>;
  /** Called once, when the first probe finds the folder missing. */
  onWaiting?: () => void;
};

async function probe(path: string): Promise<string | null> {
  try {
    if (!(await stat(path)).isDirectory()) return null;
    await access(path, constants.R_OK | constants.X_OK);
    return null;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code && TRANSIENT.has(code) ? code : null;
  }
}

async function sleepWhile(ms: number, live: () => boolean) {
  for (let left = ms; left > 0 && live(); left -= 250) await delay(Math.min(left, 250));
}

/**
 * Waits, with backoff and for a bounded time, while the project folder is missing or unreadable. It never decides
 * whether the folder is the registered one: the checkout binding still proves that (realpath and dev:ino) once the
 * folder is back, and anything else wrong with it is left for that check. After the wait it fails with the
 * path-free `project_folder_unavailable`. It returns early once `live` turns false: the caller's own check refuses.
 */
export async function awaitProjectFolder(path: string, opts: ProjectFolderWait): Promise<void> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? sleepWhile;
  const deadline = now() + (opts.deadlineMs ?? PROJECT_FOLDER_WAIT_MS);
  let wait = FIRST_DELAY_MS;
  let told = false;
  while (await probe(path)) {
    if (!told) {
      told = true;
      opts.onWaiting?.();
    }
    if (!opts.live()) return;
    if (now() >= deadline) throw new Error(PROJECT_FOLDER_UNAVAILABLE);
    await sleep(wait, opts.live);
    wait = Math.min(wait * 2, MAX_DELAY_MS);
  }
}
