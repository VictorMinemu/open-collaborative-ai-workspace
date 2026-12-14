import { type ChildProcess, execFile, spawn } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { FastifyBaseLogger } from "fastify";

export interface BoundedChildOptions {
  ms: number;
  heapMb: number;
  rssMb: number;
  addressSpaceMb: number;
  answerMaxBytes?: number;
  allowRead?: readonly string[];
  args?: readonly string[];
  onSpawn?: (pid: number) => void;
  log?: Pick<FastifyBaseLogger, "warn">;
}

const SEMI_SPACE_MB = 16;
const MIB = 1024 * 1024;
const ANSWER_MAX_BYTES = 1024 * 1024;
/** How often the extractor's resident memory is read: `/proc` is cheap; `ps` (macOS, development) is not. */
const RSS_POLL_MS = process.platform === "linux" ? 20 : 50;

/** `prlimit` (util-linux; present in the API's Debian image) by absolute path, never a PATH lookup; Linux only. */
const PRLIMIT =
  process.platform === "linux" ? ["/usr/bin/prlimit", "/bin/prlimit"].find((p) => existsSync(p)) : undefined;

let scratch: string | undefined;
/** An empty directory of this process's own, the extractor's working directory (it may not even read it). */
function workDir(): string {
  // Made again if something cleaned the temporary directory meanwhile (spawn fails on a missing cwd).
  if (!scratch || !existsSync(scratch)) scratch = mkdtempSync(join(realpathSync(tmpdir()), "ocw-extract-"));
  return scratch;
}

const execFileAsync = promisify(execFile);

/** A process's resident memory in bytes: `/proc/<pid>/status` on Linux, `ps` on macOS; null when unknown or gone. */
async function residentBytes(pid: number): Promise<number | null> {
  try {
    if (process.platform === "linux") {
      const kb = /^VmRSS:\s+(\d+)\s+kB/mu.exec(await readFile(`/proc/${pid}/status`, "utf8"))?.[1];
      return kb ? Number(kb) * 1024 : null;
    }
    if (process.platform === "darwin") {
      const { stdout } = await execFileAsync("/bin/ps", ["-o", "rss=", "-p", String(pid)], { env: {} });
      const kb = Number.parseInt(stdout.trim(), 10);
      return Number.isFinite(kb) ? kb * 1024 : null;
    }
  } catch {
    // the process is gone, or `ps` failed: the deadline still holds
  }
  return null;
}

export type ChildResult =
  | { kind: "answer"; value: unknown }
  | { kind: "failed" }
  | { kind: "timeout" }
  | { kind: "too_large" };

/** The command line of one extractor: node with every bound, under `prlimit --as` where it exists. */
function commandLine(script: string, caps: BoundedChildOptions): { command: string; args: string[] } {
  const node = [
    `--max-old-space-size=${caps.heapMb}`,
    `--max-semi-space-size=${SEMI_SPACE_MB}`,
    // The permission model: read only the script and explicit dependencies; no writes, child processes, workers, addons or WASI.
    "--permission",
    `--allow-fs-read=${script}`,
    ...(caps.allowRead ?? []).map((path) => `--allow-fs-read=${path}`),
    "--disallow-code-generation-from-strings",
    script,
    ...(caps.args ?? []),
  ];
  if (!PRLIMIT) return { command: process.execPath, args: node };
  return {
    command: PRLIMIT,
    args: [`--as=${caps.addressSpaceMb * MIB}`, "--", process.execPath, ...node],
  };
}

/** Pass untrusted input exclusively on stdin. Only trusted worker paths and fixed arguments may go in opts.
 * Reply once after process exit. Discard stderr and never report parser messages or input on failure. */
export async function runBoundedChild(
  worker: URL,
  bytes: Uint8Array,
  opts: BoundedChildOptions,
): Promise<ChildResult> {
  let child: ChildProcess | undefined;
  let gone: Promise<void> = Promise.resolve();
  let timer: NodeJS.Timeout | undefined;
  let poll: NodeJS.Timeout | undefined;
  try {
    const script = fileURLToPath(worker);
    const { command, args } = commandLine(script, opts);
    const c = spawn(command, args, {
      cwd: workDir(),
      env: {},
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
    });
    child = c;
    // 'close' comes after the exit and after stdout is drained, so the whole answer is in by then; a spawn that failed
    // has no pid and never closes.
    gone = new Promise<void>((resolve) => {
      c.once("close", () => resolve());
      c.once("error", () => {
        if (c.pid === undefined) resolve();
      });
    });
    if (c.pid !== undefined) opts.onSpawn?.(c.pid);
    return await new Promise<ChildResult>((resolve) => {
      timer = setTimeout(() => resolve({ kind: "timeout" }), opts.ms);
      const chunks: Buffer[] = [];
      let size = 0;
      c.stdout?.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > (opts.answerMaxBytes ?? ANSWER_MAX_BYTES)) {
          c.kill("SIGKILL");
          c.stdout?.destroy();
          resolve({ kind: "failed" });
          return;
        }
        chunks.push(chunk);
      });
      c.once("error", (err: Error) => {
        opts.log?.warn({ err: { name: err?.name } }, "bounded extractor failed");
        resolve({ kind: "failed" });
      });
      c.once("close", (code) => {
        if (code !== 0) return resolve({ kind: "failed" });
        try {
          resolve({ kind: "answer", value: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
        } catch {
          resolve({ kind: "failed" });
        }
      });
      const pid = c.pid;
      if (pid !== undefined) {
        const cap = opts.rssMb * MIB;
        let reading = false;
        poll = setInterval(() => {
          if (reading) return;
          reading = true;
          void residentBytes(pid).then((rss) => {
            reading = false;
            if (rss !== null && rss > cap) {
              c.kill("SIGKILL");
              resolve({ kind: "too_large" });
            }
          });
        }, RSS_POLL_MS);
      }
      // The bytes go to the extractor and nowhere else; an extractor that dies early closes the pipe (EPIPE).
      c.stdin?.on("error", () => undefined);
      c.stdin?.end(bytes);
    });
  } catch (err) {
    opts.log?.warn({ err: { name: (err as Error)?.name } }, "bounded extractor failed");
    return { kind: "failed" };
  } finally {
    clearTimeout(timer);
    clearInterval(poll);
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await gone;
  }
}
