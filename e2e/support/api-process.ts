import { spawn, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { API_URL } from "../tests/env";

/**
 * The isolated run's own API as a process a spec can lose and get back (ADR-0156): killed like a deploy or a crash, or
 * frozen like a machine that stopped answering with every socket still open. Only `scripts/e2e-isolated.sh` names the
 * pid file, so no other server is ever touched, and its cleanup stops whatever process the file names last.
 */

const pidFile = process.env.OCW_E2E_API_PID_FILE;
export const canRestartApi = Boolean(pidFile);

function named(): { file: string; pid: string } {
  if (!pidFile) throw new Error("Run through scripts/e2e-isolated.sh: this API is not ours to stop");
  return { file: pidFile, pid: readFileSync(pidFile, "utf8").trim() };
}

/** The script's pid is the shell around node, so the signal goes to its children first. */
function signal(name: "KILL" | "STOP" | "CONT"): void {
  const { pid } = named();
  spawnSync("pkill", [`-${name}`, "-P", pid]);
  spawnSync("kill", [`-${name}`, pid]);
}

export const killApi = () => signal("KILL");
export const freezeApi = () => signal("STOP");
export const thawApi = () => signal("CONT");

/** Starts the API again as the script does, with `env` over the run's own, and waits until it answers. */
export async function startApi(env: Record<string, string> = {}): Promise<void> {
  const { file } = named();
  const child = spawn(process.execPath, ["--import", "tsx", "src/main.ts"], {
    cwd: join(import.meta.dirname, "..", "..", "apps", "api"),
    env: { ...process.env, ...env },
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  writeFileSync(file, `${child.pid}\n`);
  for (let i = 0; i < 120; i++) {
    const up = await fetch(`${API_URL}/health`).then(
      (r) => r.ok,
      () => false,
    );
    if (up) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("The API did not come back");
}
