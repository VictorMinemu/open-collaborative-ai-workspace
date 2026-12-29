// ADR-0162: which version an install was started for. A Windows or Linux installer that does not finish leaves no
// result, so the next start compares: still an older version means the update was not installed, and the title bar
// says so instead of trying again by itself. A version only, never a path.

import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { UPDATE_VERSION } from "./update-channel";
import { compareVersions } from "./update-check";
import { writePrivateFileSync } from "./write-private-file";

const FILE = "update-attempt.json";
const Attempt = z.strictObject({ version: z.string().regex(UPDATE_VERSION) });

/** Synchronous because it runs in Electron's quit event, just before the install starts. Never throws. */
export function recordUpdateAttempt(userData: string, version: string): void {
  const parsed = Attempt.safeParse({ version });
  if (parsed.success) writePrivateFileSync(join(userData, FILE), `${JSON.stringify(parsed.data)}\n`);
}

/** Read once at the next start: the version that was not installed, or null. */
export async function failedAttempt(userData: string, running: string): Promise<string | null> {
  const file = join(userData, FILE);
  try {
    const raw = await readFile(file, "utf8");
    await rm(file, { force: true });
    const { version } = Attempt.parse(JSON.parse(raw));
    return compareVersions(running, version) < 0 ? version : null;
  } catch {
    return null;
  }
}
