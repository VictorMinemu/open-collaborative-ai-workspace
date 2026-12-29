import { type ChildProcess, execFile, spawn } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { FastifyBaseLogger } from "fastify";
import { z } from "zod";
import { prepareZipWorker } from "../../lib/zip-worker";

/**
 * Phase 07.26 (AGS4-02, D-14, D-15, D-59): the reader of an export from another assistant (ChatGPT, Claude, IDEM).
 * An uploaded export is untrusted: it is unzipped and parsed only by `import-worker.mjs` in its own bounded process,
 * the way the HR workbook reader (`hr/import-parse.ts`) bounds hostile workbooks. This process never decompresses or
 * parses an export, and the format is detected from the archive's entry names and content, never from the uploaded
 * file's name (there is no name parameter).
 */

/** The sources the reader recognizes by their entry names and content shape (D-14). */
export const ARCHIVE_SOURCES = ["chatgpt", "claude", "idem"] as const;
export type ArchiveSource = (typeof ARCHIVE_SOURCES)[number];

/**
 * What an item becomes in the person's memory (plan 11's `kindOf` maps every kind). ChatGPT yields `instructions`,
 * `about` and `conversation`; Claude `memory`, `topic` (project memories), `project` and `conversation`; IDEM
 * `memory`, `topic`, `skill`, `routine` (jobs and active loops) and `project` (missions).
 */
export const PARSED_ITEM_KINDS = [
  "memory",
  "topic",
  "instructions",
  "about",
  "project",
  "skill",
  "routine",
  "conversation",
] as const;
export type ParsedItemKind = (typeof PARSED_ITEM_KINDS)[number];

/** Why an export was not read (UI-SPEC § 4.7): one fixed code, never the export's text or the child's output. */
export const PARSE_REFUSAL_CODES = [
  "unknown_archive",
  "too_large",
  "zip_bomb",
  "encrypted",
  "too_many_entries",
  "unsafe_archive",
  "nothing_found",
  "timeout",
  "failed",
] as const;
export type ParseRefusalCode = (typeof PARSE_REFUSAL_CODES)[number];

export interface AssistantImportCaps {
  /** Wall clock, then SIGKILL (`timeout`). */
  ms: number;
  heapMb: number;
  /** Resident memory, polled, then SIGKILL (`failed`). */
  rssMb: number;
  /** Linux only, where `prlimit` exists: the kernel's address-space backstop (V8 alone reserves over 1 GB). */
  addressSpaceMb: number;
  /** The child's one answer on stdout; more is a broken child (`failed`). */
  answerBytes: number;
  /** The most bytes this reader takes at all (D-15's ceiling; the caller enforces `OCW_IMPORT_MAX_BYTES` first). */
  inputBytes: number;
  /** ZIP entries, counted in the central directory (`too_many_entries`). */
  entries: number;
  /** Declared inflated size of one needed entry, and of all needed entries together (`zip_bomb`). */
  entryInflated: number;
  totalInflated: number;
  /** A needed deflated entry declaring at least `bombFloorBytes` at more than `bombRatio` × its compressed size. */
  bombRatio: number;
  bombFloorBytes: number;
  /** One element of a top-level JSON array, and its nesting (`failed`). */
  jsonElementBytes: number;
  jsonDepth: number;
  /**
   * Whole-parse cap for small JSON files: Claude's `memories.json` (its `projects.json` carries document contents, so
   * it goes through the splitter like `conversations.json`).
   */
  smallJsonBytes: number;
  /** The most recent conversations kept. */
  conversations: number;
  /** A conversation's text and any other item's text in UTF-8 bytes (twice D-15's stored cuts). */
  conversationTextBytes: number;
  itemTextBytes: number;
  /** An IDEM file's text: longer than a stored item, because the parent splits it instead of cutting it. */
  fileTextBytes: number;
  /** Items in one answer, and their encoded size (so a genuine answer always fits `answerBytes`). */
  items: number;
  answerBudgetBytes: number;
  /** Readers running at once in this process; more calls wait in order. */
  concurrency: number;
}

const KIB = 1024;
const MIB = 1024 * KIB;

/** The reader's bounds (D-15), fixed here; no environment variable or setting tunes them. */
export const ASSISTANT_IMPORT_CAPS: Readonly<AssistantImportCaps> = Object.freeze({
  ms: 30_000,
  heapMb: 256,
  rssMb: 768,
  addressSpaceMb: 4096,
  answerBytes: 5 * MIB,
  inputBytes: 256 * MIB,
  entries: 5_000,
  entryInflated: 96 * MIB,
  totalInflated: 192 * MIB,
  bombRatio: 100,
  bombFloorBytes: MIB,
  jsonElementBytes: 16 * MIB,
  jsonDepth: 64,
  smallJsonBytes: 4 * MIB,
  conversations: 30,
  conversationTextBytes: 32 * KIB,
  itemTextBytes: 128 * KIB,
  fileTextBytes: MIB,
  items: 300,
  answerBudgetBytes: 4 * MIB,
  concurrency: 2,
});

/**
 * A routine found in an export (IDEM `jobs/*.md`, `loops/active/*.md`): exactly what the child answers. `cron` is a
 * five-field expression of digits, `*`, `/`, `,` and `-`; `scheduleText` the plain sentence the child writes when there
 * is no valid cron or an end date beside it; `instructions` the file's body. `auto-approve` never leaves the child.
 */
const ROUTINE = z.strictObject({
  cron: z
    .string()
    .max(120)
    .regex(/^[0-9*/,-]+( [0-9*/,-]+){4}$/u)
    .optional(),
  scheduleText: z.string().min(1).max(200).optional(),
  instructions: z.string().min(1).max(4_000),
});

/** One thing found in an export, as plain data (titles are never paths; plan 11 builds every path itself). */
export const ParsedItem = z
  .strictObject({
    kind: z.enum(PARSED_ITEM_KINDS),
    title: z.string().min(1).max(200),
    text: z.string().min(1).max(ASSISTANT_IMPORT_CAPS.fileTextBytes),
    /** The file was longer than `fileTextBytes`: its end is missing. */
    cut: z.literal(true).optional(),
    date: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/u)
      .nullable(),
    routine: ROUTINE.optional(),
  })
  .refine((item) => item.routine === undefined || item.kind === "routine", {
    message: "routine is only for routine items",
  });
export type ParsedItem = z.infer<typeof ParsedItem>;

export type ParsedExport =
  | {
      ok: true;
      source: ArchiveSource;
      items: ParsedItem[];
      services: string[];
      /** How many files or items did not fit; absent when all did. */
      leftOut?: number | undefined;
    }
  | { ok: false; code: ParseRefusalCode };

export interface ParseExportOptions {
  /** The reader script; tests point it at hostile workers. Defaults to `import-worker.mjs` next to this file. */
  workerUrl?: URL;
  /**
   * The shared ZIP reader the worker imports (07.27, D-52); defaults to the standalone contracts core. The child
   * may read exactly the worker and this file, nothing else.
   */
  coreUrl?: URL;
  log?: Pick<FastifyBaseLogger, "warn">;
  /** Called with the child's process id once it is spawned (tests check the process is gone afterwards). */
  onSpawn?: (pid: number) => void;
}

/** The child's one message, parsed strictly: anything else (forged, broken, over a limit) is `failed`. */
const WorkerAnswer = z.discriminatedUnion("ok", [
  z.strictObject({
    ok: z.literal(true),
    source: z.enum(ARCHIVE_SOURCES),
    items: z.array(ParsedItem).min(1).max(ASSISTANT_IMPORT_CAPS.items),
    services: z.array(z.string().min(1).max(80)).max(50),
    leftOut: z.int().min(1).max(ASSISTANT_IMPORT_CAPS.entries).optional(),
  }),
  z.strictObject({
    ok: z.literal(false),
    error: z.enum([
      "unknown_archive",
      "zip_bomb",
      "encrypted",
      "too_many_entries",
      "unsafe_archive",
      "nothing_found",
      "failed",
    ]),
  }),
]);

const DEFAULT_WORKER = new URL("./import-worker.mjs", import.meta.url);
const SEMI_SPACE_MB = 16;
const RSS_POLL_MS = process.platform === "linux" ? 20 : 50;

let inFlight = 0;
/** Calls waiting for a slot, first come first served (the caller is a queued job, so it waits rather than refuse). */
const waiting: (() => void)[] = [];

/** Reader processes this process is running now (tests check every path gives its slot back). */
export function importParsesInFlight(): number {
  return inFlight;
}

async function acquire(limit: number): Promise<void> {
  if (inFlight < Math.max(1, limit)) {
    inFlight++;
    return;
  }
  // The slot is handed over by `release` without being given back in between.
  await new Promise<void>((resolve) => waiting.push(resolve));
}

function release(): void {
  const next = waiting.shift();
  if (next) next();
  else inFlight--;
}

const PRLIMIT =
  process.platform === "linux" ? ["/usr/bin/prlimit", "/bin/prlimit"].find((p) => existsSync(p)) : undefined;

let scratch: string | undefined;
/** An empty directory of this process's own, the child's working directory (it may not even read it). */
function workDir(): string {
  if (!scratch || !existsSync(scratch)) scratch = mkdtempSync(join(realpathSync(tmpdir()), "ocw-import-"));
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

/**
 * The child's command line: node with every bound, under `prlimit --as` where it exists. `script` runs; `loaded` are
 * the real paths of every file it may read (itself and the ZIP core, D-52), one grant per file, never a folder.
 */
function commandLine(
  script: string,
  loaded: readonly string[],
  caps: AssistantImportCaps,
  inputBytes: number,
): { command: string; args: string[] } {
  const node = [
    `--max-old-space-size=${caps.heapMb}`,
    `--max-semi-space-size=${SEMI_SPACE_MB}`,
    // The permission model: read only the files the child loads; no writes, child processes, workers or addons.
    "--permission",
    ...loaded.map((file) => `--allow-fs-read=${file}`),
    "--disallow-code-generation-from-strings",
    script,
    JSON.stringify({ ...caps, inputBytes }),
  ];
  if (!PRLIMIT) return { command: process.execPath, args: node };
  return { command: PRLIMIT, args: [`--as=${caps.addressSpaceMb * MIB}`, "--", process.execPath, ...node] };
}

/**
 * An export as plain items, or one refusal code (D-14, D-15, UI-SPEC § 4.7). Parsed only in a child process bounded
 * in time (`ms`, then SIGKILL: `timeout`), resident memory (`rssMb`, polled, then SIGKILL: `failed`), heap (`heapMb`;
 * V8's abort is `failed`), address space (Linux, `prlimit`) and answer size (`answerBytes`; more is a broken child:
 * `failed`). The bytes go over stdin, never to a file; the child gets no environment, none of this process's flags, a
 * fresh temporary working directory, the permission model (read access to its own script and the ZIP core only), no
 * code generation from strings, no IPC, and its stderr is discarded. Its one JSON answer is parsed by a strict schema.
 * At most `concurrency` children run per API process; further calls wait in order. The promise settles only once the
 * process is gone and its slot is free. Only a code is ever logged, never the export's text or the child's output.
 *
 * This process never decompresses or parses an export, and detection never uses the uploaded file's name.
 */
export async function parseExport(
  bytes: Uint8Array,
  caps: AssistantImportCaps = ASSISTANT_IMPORT_CAPS,
  opts: ParseExportOptions = {},
): Promise<ParsedExport> {
  if (bytes.byteLength > caps.inputBytes) return { ok: false, code: "too_large" };
  await acquire(caps.concurrency);
  let child: ChildProcess | undefined;
  let gone: Promise<void> = Promise.resolve();
  let timer: NodeJS.Timeout | undefined;
  let poll: NodeJS.Timeout | undefined;
  let worker: ReturnType<typeof prepareZipWorker> | undefined;
  try {
    worker = prepareZipWorker(DEFAULT_WORKER, opts);
    const { script, core } = worker;
    const { command, args } = commandLine(script, [script, core], caps, bytes.byteLength);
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
        // V8 aborts the process when the heap limit is reached.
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
    if (!out.ok && (out.code === "failed" || out.code === "timeout")) {
      opts.log?.warn({ code: out.code }, "assistant import reader refused");
    }
    return out;
  } catch {
    opts.log?.warn({ code: "failed" }, "assistant import reader refused");
    return { ok: false, code: "failed" };
  } finally {
    clearTimeout(timer);
    clearInterval(poll);
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await gone;
    try {
      worker?.close();
    } finally {
      release();
    }
  }
}

function outcome(settled: Settled): ParsedExport {
  if (settled.kind === "timeout") return { ok: false, code: "timeout" };
  // Memory overruns are `failed`: § 4.7's `too_large` sentence states the file's size, which is not the cause here.
  if (settled.kind !== "answer") return { ok: false, code: "failed" };
  const parsed = WorkerAnswer.safeParse(settled.value);
  if (!parsed.success) return { ok: false, code: "failed" };
  if (!parsed.data.ok) return { ok: false, code: parsed.data.error };
  return parsed.data;
}
