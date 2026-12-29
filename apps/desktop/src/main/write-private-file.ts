import { chmodSync, renameSync, rmSync, writeFileSync } from "node:fs";

/** Replaces a small file only its owner can read, in one rename. Synchronous for the quit event; never throws. */
export function writePrivateFileSync(file: string, text: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, text, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  } catch {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // nothing more to do
    }
  }
}
