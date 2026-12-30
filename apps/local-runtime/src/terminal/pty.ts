// The one place that loads the terminal component (ADR-0203): `@lydell/node-pty`, prebuilt per platform, installed beside
// the bundle. Loaded only in the terminal host, never in the daemon, so a build that does not load leaves it as it was.

import { chmodSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

export interface Pty {
  readonly pid: number;
  /** Unix only: the tty's device path. */
  readonly ptsName?: string;
  onData(listener: (data: string) => void): unknown;
  onExit(listener: (e: { exitCode: number; signal?: number }) => void): unknown;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  pause(): void;
  resume(): void;
  kill(signal?: string): void;
}
export type PtySpawn = (
  file: string,
  args: string[],
  options: { name: string; cols: number; rows: number; cwd: string; env: Record<string, string> },
) => Pty;

const PACKAGE = "@lydell/node-pty";

export async function loadPty(): Promise<PtySpawn> {
  const require = createRequire(import.meta.url);
  if (process.platform !== "win32") {
    // An unpacker that drops the executable bit would break every spawn, with no word about why.
    const entry = createRequire(require.resolve(PACKAGE));
    const binary = dirname(entry.resolve(`${PACKAGE}-${process.platform}-${process.arch}/pty.node`));
    const helper = join(binary, "spawn-helper");
    try {
      if ((statSync(helper).mode & 0o111) === 0) chmodSync(helper, 0o755);
    } catch {
      // Linux needs none; a folder nobody may write is found out by the spawn.
    }
  }
  const module = (await import(PACKAGE)) as { spawn?: PtySpawn; default?: { spawn?: PtySpawn } };
  const spawn = module.spawn ?? module.default?.spawn;
  if (typeof spawn !== "function") throw new Error("the terminal component has no spawn");
  return spawn;
}
