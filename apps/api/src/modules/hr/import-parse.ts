import { type ChildProcess, execFile, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { HR_IMPORT_LIMITS, HrImportWorkbook } from "@ocw/contracts";
import type { FastifyBaseLogger } from "fastify";
import { z } from "zod";

/**
 * Phase 07.21 (D-25, PD-01, PD-12, ASVS V12): the Excel import's reader. An uploaded workbook is untrusted: it is
 * unzipped and parsed by exceljs (in-memory `xlsx.load`, never its streaming reader) only inside a child process, the
 * way the 07.15 PDF extractor (`artifact/extract/pdf.ts`) bounds hostile PDFs. jszip inflates every entry fully in
 * memory, so a small zip can expand far past its size; the process bound is what makes that safe.
 */

/** Why a workbook was not read: one fixed code, never a cell's text or the child's output. */
export const HR_PARSE_CODES = [
  "too_large",
  "too_many_rows",
  "too_many_columns",
  "too_many_sheets",
  "not_xlsx",
  "timeout",
  "busy",
  "failed",
] as const;
export type HrParseCode = (typeof HR_PARSE_CODES)[number];

export type HrParseOutcome = { ok: true; workbook: HrImportWorkbook } | { ok: false; code: HrParseCode };

/**
 * The reader's bounds (fixed here; no environment variable or setting tunes them). `inflatedBytes` is the most the
 * archive's entries may declare uncompressed together (a lying header is still stopped by the heap and RSS bounds).
 */
export const HR_PARSE_CAPS = Object.freeze({
  ms: 10_000,
  heapMb: 256,
  rssMb: 512,
  /** Linux only, where `prlimit` exists: the kernel's address-space backstop (V8 alone reserves over 1 GB). */
  addressSpaceMb: 4096,
  answerBytes: 8 * 1024 * 1024,
  inflatedBytes: 128 * 1024 * 1024,
  concurrency: 2,
});

export interface HrParseCaps {
  ms: number;
  heapMb: number;
  rssMb: number;
  answerBytes: number;
  inflatedBytes: number;
}

export interface HrParseOptions {
  /** The reader script; tests point it at hostile workers. Defaults to `import-worker.mjs` next to this file. */
  workerUrl?: URL;
  caps?: Partial<HrParseCaps>;
  log?: Pick<FastifyBaseLogger, "warn">;
  /** Called with the child's process id once it is spawned (tests check the process is gone afterwards). */
  onSpawn?: (pid: number) => void;
}

/** The child's one message, parsed strictly: anything else (forged, broken, over a limit) is `failed`. */
const WorkerAnswer = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), workbook: HrImportWorkbook }),
  z.strictObject({
    ok: z.literal(false),
    error: z.enum([
      "too_large",
      "too_many_rows",
      "too_many_columns",
      "too_many_sheets",
      "not_xlsx",
      "failed",
    ]),
  }),
]);

const DEFAULT_WORKER = new URL("./import-worker.mjs", import.meta.url);
const SEMI_SPACE_MB = 16;
const MIB = 1024 * 1024;
const RSS_POLL_MS = process.platform === "linux" ? 20 : 50;

let inFlight = 0;

/** Reader processes this process is running now (tests check every path gives its slot back). */
export function hrParsesInFlight(): number {
  return inFlight;
}

const PRLIMIT =
  process.platform === "linux" ? ["/usr/bin/prlimit", "/bin/prlimit"].find((p) => existsSync(p)) : undefined;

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

let excelLocation: { url: string; readable: string[] } | undefined;
/**
 * Where exceljs is (resolved here: the child may read only its script and the folders of exceljs and its dependency
 * closure, so it cannot walk `node_modules` itself): its entry as a file URL and the `node_modules` folders that hold
 * every package it requires (with pnpm, each package's own folder of links).
 */
function excel(): { url: string; readable: string[] } {
  if (!excelLocation) {
    const entry = realpathSync(createRequire(import.meta.url).resolve("exceljs"));
    let root = dirname(entry);
    while (!existsSync(join(root, "package.json"))) root = dirname(root);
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
    excelLocation = { url: pathToFileURL(entry).href, readable: [...new Set([...seen].map(container))] };
  }
  return excelLocation;
}

let scratch: string | undefined;
/** An empty directory of this process's own, the child's working directory (it may not even read it). */
function workDir(): string {
  if (!scratch || !existsSync(scratch)) scratch = mkdtempSync(join(realpathSync(tmpdir()), "ocw-xlsx-"));
  return scratch;
}

const execFileAsync = promisify(execFile);

/** A process's resident memory in bytes (`/proc` on Linux, `ps` on macOS); null when unknown or gone. */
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

type Settled =
  | { kind: "answer"; value: unknown }
  | { kind: "aborted" }
  | { kind: "failed" }
  | { kind: "timeout" }
  | { kind: "memory" };

/** The child's command line: node with every bound, under `prlimit --as` where it exists. */
function commandLine(script: string, caps: HrParseCaps): { command: string; args: string[] } {
  const lib = excel();
  const node = [
    `--max-old-space-size=${caps.heapMb}`,
    `--max-semi-space-size=${SEMI_SPACE_MB}`,
    // The permission model: read only the script and exceljs's packages; no writes, child processes, workers, addons.
    "--permission",
    `--allow-fs-read=${script}`,
    ...lib.readable.map((dir) => `--allow-fs-read=${dir}`),
    "--disallow-code-generation-from-strings",
    script,
    lib.url,
    JSON.stringify({
      maxBytes: HR_IMPORT_LIMITS.maxBytes,
      sheets: HR_IMPORT_LIMITS.sheets,
      rows: HR_IMPORT_LIMITS.rowsPerSheet,
      columns: HR_IMPORT_LIMITS.columns,
      cellChars: HR_IMPORT_LIMITS.cellChars,
      cells: HR_IMPORT_LIMITS.cells,
      inflatedBytes: caps.inflatedBytes,
      answerBytes: caps.answerBytes,
    }),
  ];
  if (!PRLIMIT) return { command: process.execPath, args: node };
  return {
    command: PRLIMIT,
    args: [`--as=${HR_PARSE_CAPS.addressSpaceMb * MIB}`, "--", process.execPath, ...node],
  };
}

/**
 * An uploaded workbook as strings (07.21 D-25, PD-01, PD-12, ASVS V12): every cell the text a person sees (dates
 * `YYYY-MM-DD`, numbers in shortest decimal form, a formula's cached result, never an evaluated formula), or one fixed
 * code. Parsed only in a child process bounded in time (`ms`, then SIGKILL: `timeout`), resident memory (`rssMb`,
 * polled, then SIGKILL: `too_large`), heap (`heapMb`; V8's abort is `too_large`), address space (Linux, `prlimit`) and
 * answer size (`answerBytes`; more is a broken child: `failed`). The bytes go over stdin, never to a temporary file;
 * the child gets no environment, none of the API's flags, a fresh temporary working directory, the permission model
 * (read access to its script and exceljs's packages only), no code generation from strings, no IPC and its stderr is
 * discarded. Its one JSON answer is parsed by a strict schema within `HR_IMPORT_LIMITS`. At most two run per API
 * process (`busy` otherwise, no queue). The promise settles only once the process is gone. Only a code is ever
 * logged, never the file's text or the child's output.
 */
export async function parseWorkbook(bytes: Uint8Array, opts: HrParseOptions = {}): Promise<HrParseOutcome> {
  if (bytes.byteLength > HR_IMPORT_LIMITS.maxBytes) return { ok: false, code: "too_large" };
  if (inFlight >= HR_PARSE_CAPS.concurrency) return { ok: false, code: "busy" };
  inFlight++;
  const caps: HrParseCaps = { ...HR_PARSE_CAPS, ...opts.caps };
  let child: ChildProcess | undefined;
  let gone: Promise<void> = Promise.resolve();
  let timer: NodeJS.Timeout | undefined;
  let poll: NodeJS.Timeout | undefined;
  try {
    const script = realpathSync(fileURLToPath(opts.workerUrl ?? DEFAULT_WORKER));
    const { command, args } = commandLine(script, caps);
    const c = spawn(command, args, {
      cwd: workDir(),
      env: {},
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
    });
    child = c;
    gone = new Promise<void>((resolve) => {
      c.once("close", () => resolve());
      c.once("error", () => {
        if (c.pid === undefined) resolve();
      });
    });
    if (c.pid !== undefined) opts.onSpawn?.(c.pid);
    const settled = await new Promise<Settled>((resolve) => {
      timer = setTimeout(() => resolve({ kind: "timeout" }), caps.ms);
      const chunks: Buffer[] = [];
      let size = 0;
      c.stdout?.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > caps.answerBytes) {
          c.kill("SIGKILL");
          c.stdout?.destroy();
          resolve({ kind: "failed" });
          return;
        }
        chunks.push(chunk);
      });
      c.once("error", () => resolve({ kind: "failed" }));
      c.once("close", (_code: number | null, signal: NodeJS.Signals | null) => {
        // V8 aborts the process when the heap limit is reached: the workbook was too large to read.
        if (signal === "SIGABRT" && size === 0) {
          resolve({ kind: "aborted" });
          return;
        }
        try {
          resolve({ kind: "answer", value: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
        } catch {
          resolve({ kind: "failed" });
        }
      });
      const pid = c.pid;
      if (pid !== undefined) {
        const cap = caps.rssMb * MIB;
        let reading = false;
        poll = setInterval(() => {
          if (reading) return;
          reading = true;
          void residentBytes(pid).then((rss) => {
            reading = false;
            if (rss !== null && rss > cap) {
              c.kill("SIGKILL");
              resolve({ kind: "memory" });
            }
          });
        }, RSS_POLL_MS);
      }
      c.stdin?.on("error", () => undefined);
      c.stdin?.end(bytes);
    });
    const out = outcome(settled);
    if (!out.ok && (out.code === "failed" || out.code === "timeout"))
      opts.log?.warn({ code: out.code }, "hr workbook reader refused");
    return out;
  } catch (err) {
    opts.log?.warn({ code: "failed", err: { name: (err as Error)?.name } }, "hr workbook reader refused");
    return { ok: false, code: "failed" };
  } finally {
    clearTimeout(timer);
    clearInterval(poll);
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await gone;
    inFlight--;
  }
}

function outcome(settled: Settled): HrParseOutcome {
  if (settled.kind === "timeout") return { ok: false, code: "timeout" };
  if (settled.kind === "memory" || settled.kind === "aborted") return { ok: false, code: "too_large" };
  if (settled.kind === "failed") return { ok: false, code: "failed" };
  const parsed = WorkerAnswer.safeParse(settled.value);
  if (!parsed.success) return { ok: false, code: "failed" };
  if (!parsed.data.ok) return { ok: false, code: parsed.data.error };
  return { ok: true, workbook: parsed.data.workbook };
}
