import { type ChildProcess, execFile, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type { FastifyBaseLogger } from "fastify";
import type { z } from "zod";

export interface BoundedChildOptions {
  ms: number;
  /** Disable core files and overwrite pipe buffers for a private, single-use parse. */
  sensitive?: boolean;
  heapMb: number;
  rssMb: number;
  addressSpaceMb: number;
  answerMaxBytes?: number;
  /** Workbook readers classify an empty heap abort as over budget. Other parsers report a failed extraction. */
  emptyAbortIsTooLarge?: boolean;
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
    args: [
      ...(caps.sensitive ? ["--core=0"] : []),
      `--as=${caps.addressSpaceMb * MIB}`,
      "--",
      process.execPath,
      ...node,
    ],
  };
}

/** Pass untrusted input exclusively on stdin. Only trusted worker paths and fixed arguments may go in opts.
 * Reply once after process exit. Discard stderr and never report parser messages or input on failure. */
export async function runBoundedChild(
  worker: URL,
  bytes: Uint8Array,
  opts: BoundedChildOptions,
): Promise<ChildResult> {
  const chunks: Buffer[] = [];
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
      c.once("close", (code, signal) => {
        // A V8 allocation failure aborts the process without an answer.
        if (opts.emptyAbortIsTooLarge && signal === "SIGABRT" && size === 0)
          return resolve({ kind: "too_large" });
        if (code !== 0) return resolve({ kind: "failed" });
        try {
          const buffer = Buffer.concat(chunks);
          try {
            const json = opts.sensitive
              ? new TextDecoder("utf-8", { fatal: true }).decode(buffer)
              : buffer.toString("utf8");
            resolve({ kind: "answer", value: JSON.parse(json) });
          } finally {
            if (opts.sensitive) buffer.fill(0);
          }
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
    if (opts.sensitive) for (const chunk of chunks) chunk.fill(0);
  }
}

/** The `node_modules` folder holding a package directory (for a scoped package, two levels up). */
function container(dir: string): string {
  let at = dir;
  while (basename(at) !== "node_modules") {
    const up = dirname(at);
    if (up === at) return dir;
    at = up;
  }
  return at;
}

/** Node's lookup of `name` from `from`: the first `node_modules/<name>` up the tree, as a real path. */
function findPackage(from: string, name: string): string | undefined {
  let dir = from;
  for (;;) {
    const candidate = join(dir, "node_modules", name);
    if (existsSync(join(candidate, "package.json"))) return realpathSync(candidate);
    const up = dirname(dir);
    if (up === dir) return undefined;
    dir = up;
  }
}

type ClosedPackage = "exceljs" | "pdfkit" | "yaml";
const locations = new Map<ClosedPackage, { url: string; readable: string[] }>();
/**
 * Where an approved library is (resolved here: the child may read only its script and the folders of its dependency
 * closure, so it cannot walk `node_modules` itself): its entry as a file URL and the `node_modules` folders that hold
 * every package it requires (with pnpm, each package's own folder of links).
 */
export function boundedDependency(library: ClosedPackage): { url: string; readable: string[] } {
  let location = locations.get(library);
  if (!location) {
    const entry = realpathSync(
      library === "pdfkit"
        ? fileURLToPath(import.meta.resolve("pdfkit"))
        : createRequire(import.meta.url).resolve(library),
    );
    let root = dirname(entry);
    while (!existsSync(join(root, "package.json"))) {
      const parent = dirname(root);
      if (root === parent) throw new Error("Missing bounded package metadata");
      root = parent;
    }
    const seen = new Set([root]);
    const queue = [root];
    for (let dir = queue.shift(); dir !== undefined; dir = queue.shift()) {
      const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
        dependencies?: Record<string, string>;
        optionalDependencies?: Record<string, string>;
      };
      for (const name of Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies })) {
        const found = findPackage(dir, name);
        if (found && !seen.has(found)) {
          seen.add(found);
          queue.push(found);
        }
      }
    }
    location = { url: pathToFileURL(entry).href, readable: [...new Set([...seen].map(container))] };
    locations.set(library, location);
  }
  return location;
}

type Bounds = { ms: number; heapMb: number; rssMb: number; addressSpaceMb: number; answerBytes: number };
type Options<T> = {
  script: URL;
  args: string[];
  input: Uint8Array;
  answer: z.ZodType<T>;
  caps?: Partial<Bounds>;
  onSpawn?: ((pid: number) => void) | undefined;
};
type Outcome<T> = { ok: true; value: T } | { ok: false; code: "failed" | "timeout" | "too_large" | "busy" };

/** Each parser owns a small FIFO. Transfer the slot directly to its next waiter, even on failure. */
export function createBoundedReader(
  limits: Bounds & { concurrency: number; queue: number; library?: ClosedPackage; guard?: URL | null },
) {
  let running = 0;
  const waiters: Array<() => void> = [];
  async function read<T>(opts: Options<T>): Promise<Outcome<T>> {
    if (running < limits.concurrency) running++;
    else if (waiters.length >= limits.queue) return { ok: false, code: "busy" };
    else await new Promise<void>((resolve) => waiters.push(resolve));
    try {
      const lib = boundedDependency(limits.library ?? "exceljs");
      const guard =
        limits.guard === undefined ? new URL("./workbook-guard.mjs", import.meta.url) : limits.guard;
      const caps = { ...limits, ...opts.caps };
      const result = await runBoundedChild(opts.script, opts.input, {
        ...caps,
        answerMaxBytes: caps.answerBytes,
        emptyAbortIsTooLarge: true,
        args: [lib.url, ...opts.args],
        allowRead: [...(guard ? [fileURLToPath(guard)] : []), ...lib.readable],
        ...(opts.onSpawn ? { onSpawn: opts.onSpawn } : {}),
      });
      if (result.kind !== "answer") return { ok: false, code: result.kind };
      const parsed = opts.answer.safeParse(result.value);
      return parsed.success ? { ok: true, value: parsed.data } : { ok: false, code: "failed" };
    } catch {
      return { ok: false, code: "failed" };
    } finally {
      const next = waiters.shift();
      if (next) next();
      else running--;
    }
  }
  read.inFlight = () => running;
  return read;
}
