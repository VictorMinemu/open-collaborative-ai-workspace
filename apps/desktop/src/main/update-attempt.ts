// ADR-0162: which version an install was started for. A Windows or Linux installer that does not finish leaves no
// result, so the next start compares: still an older version means the update was not installed, and the title bar
// says so instead of trying again by itself. It also keeps whether a window was open, so that an update which restarts
// the app in the tray leaves it there. A version and a time only, never a path.

import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { UPDATE_VERSION } from "./update-channel";
import { compareVersions } from "./update-check";
import { writePrivateFileSync } from "./write-private-file";

const FILE = "update-attempt.json";
/** The installer opens the app again within this; later it is a person who opens it, and they want the window. */
const RETURN_MS = 10 * 60_000;
const Attempt = z.strictObject({
  version: z.string().regex(UPDATE_VERSION),
  /** When the app was closed for it, if no window was open. */
  windowlessAt: z.number().int().nonnegative().optional(),
});

/** Synchronous because it runs in Electron's quit event, just before the install starts. Never throws. */
export function recordUpdateAttempt(userData: string, version: string, withoutWindow: boolean): void {
  const parsed = Attempt.safeParse({ version, ...(withoutWindow ? { windowlessAt: Date.now() } : {}) });
  if (parsed.success) writePrivateFileSync(join(userData, FILE), `${JSON.stringify(parsed.data)}\n`);
}

/**
 * Read once at the next start. `failed`: the version that was not installed. `withoutWindow`: the update opened the app
 * again and it had no window. After a failed one the window opens, because there is something to read.
 */
export async function readUpdateAttempt(
  userData: string,
  running: string,
  now = Date.now(),
): Promise<{ failed: string | null; withoutWindow: boolean }> {
  const file = join(userData, FILE);
  try {
    const raw = await readFile(file, "utf8");
    await rm(file, { force: true });
    const { version, windowlessAt } = Attempt.parse(JSON.parse(raw));
    if (compareVersions(running, version) < 0) return { failed: version, withoutWindow: false };
    const since = windowlessAt === undefined ? -1 : now - windowlessAt;
    return { failed: null, withoutWindow: since >= 0 && since < RETURN_MS };
  } catch {
    return { failed: null, withoutWindow: false };
  }
}
