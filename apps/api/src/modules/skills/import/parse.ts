import { type ChildProcess, execFile, spawn } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { FastifyBaseLogger } from "fastify";
import { z } from "zod";

/**
 * Phase 07.27 (SKL-06; D-02, D-29, D-44, D-52): the reader of a skills import (an uploaded ZIP or a forge archive).
 * The archive is untrusted: it is unzipped only by `skills-worker.mjs` in its own bounded process, built on the 07.26
 * ZIP core (`zip-core.mjs` beside the assistant import's reader) and spawned the way that import spawns its reader. This
 * process never decompresses an import. The child finds skills by where SKILL.md sits (the D-44 layouts) and answers
 * their files or one closed refusal code; the contracts pipeline (frontmatter, paths, scanner; plan 16) runs on that
 * answer here, never in the child.
 */

/**
 * Why an archive was not read (UI-SPEC § 8.3): one fixed code, never the archive's content or the child's output. A
 * subset of the import's refusal codes (plan 01's `SKILL_IMPORT_REFUSAL_CODES`; plan 16 pins the mapping).
 */
export const SKILL_ARCHIVE_REFUSAL_CODES = [
  "no_skills",
  "too_large",
  "zip_bomb",
  "encrypted",
  "unsafe_archive",
  "too_many_skills",
  "timeout",
  "failed",
] as const;
export type SkillArchiveRefusalCode = (typeof SKILL_ARCHIVE_REFUSAL_CODES)[number];

export interface SkillArchiveCaps {
  /** Wall clock, then SIGKILL (`timeout`). */
  ms: number;
  heapMb: number;
  /** Resident memory, polled, then SIGKILL (`failed`). */
  rssMb: number;
  /** Linux only, where `prlimit` exists: the kernel's address-space backstop (V8 alone reserves over 1 GB). */
  addressSpaceMb: number;
  /** The child's one answer on stdout; more is a broken child (`failed`). */
  answerBytes: number;
  /** The most bytes this reader takes at all (D-29's 20 MiB; the caller enforces `OCW_SKILL_IMPORT_MAX_BYTES` first). */
  inputBytes: number;
  /** ZIP entries, counted in the central directory (more is `zip_bomb`). */
  entries: number;
  /** Declared inflated size of one needed entry, and of all needed entries together (`zip_bomb`). */
  entryInflated: number;
  totalInflated: number;
  /** A needed deflated entry declaring at least `bombFloorBytes` at more than `bombRatio` × its compressed size. */
  bombRatio: number;
  bombFloorBytes: number;
  /** Skills in one archive (`too_many_skills`, D-44). */
  skills: number;
  /** Per skill (D-02): files, folder levels, one text file, one binary file, all files (else the skill's problem). */
  filesPerSkill: number;
  depth: number;
  textBytes: number;
  binaryBytes: number;
  skillBytes: number;
  /** Readers running at once in this process; more calls wait in order. */
  concurrency: number;
}

const KIB = 1024;
const MIB = 1024 * KIB;

/** The reader's bounds (D-02, D-29), fixed here; no environment variable or setting tunes them. */
export const SKILL_ARCHIVE_CAPS: Readonly<SkillArchiveCaps> = Object.freeze({
  ms: 30_000,
  heapMb: 256,
  rssMb: 768,
  addressSpaceMb: 4096,
  answerBytes: 96 * MIB,
  inputBytes: 20 * MIB,
  entries: 6_000,
  entryInflated: 5 * MIB,
  totalInflated: 64 * MIB,
  bombRatio: 100,
  bombFloorBytes: MIB,
  skills: 50,
  filesPerSkill: 100,
  depth: 4,
  textBytes: 262_144,
  binaryBytes: 1_048_576,
  skillBytes: 5_242_880,
  concurrency: 2,
});

/** Whether `path` is relative, `/`-separated, without an empty, `.` or `..` segment, in at most `depth` folders. */
function relativePath(path: string, depth: number): boolean {
  if (path.includes("\\") || path.includes("\u0000")) return false;
  const segments = path.split("/");
  if (segments.length - 1 > depth) return false;
  return segments.every((s) => s !== "" && s !== "." && s !== "..");
}

/** One file of a skill: text as UTF-8 exactly as stored, or a binary as base64; `bytes` is its size. */
const SkillArchiveFileSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    path: z
      .string()
      .min(1)
      .max(2_048)
      .refine((p) => relativePath(p, SKILL_ARCHIVE_CAPS.depth)),
    kind: z.literal("text"),
    text: z.string().max(SKILL_ARCHIVE_CAPS.textBytes),
    bytes: z.number().int().min(0).max(SKILL_ARCHIVE_CAPS.textBytes),
  }),
  z.strictObject({
    path: z
      .string()
      .min(1)
      .max(2_048)
      .refine((p) => relativePath(p, SKILL_ARCHIVE_CAPS.depth)),
    kind: z.literal("binary"),
    base64: z
      .string()
      .max(Math.ceil(SKILL_ARCHIVE_CAPS.binaryBytes / 3) * 4)
      .regex(/^[A-Za-z0-9+/]*={0,2}$/u),
    bytes: z.number().int().min(0).max(SKILL_ARCHIVE_CAPS.binaryBytes),
  }),
]);

/** Where a skill was found (D-44): the archive root, `skills/**`, `.agents/skills/`, `.claude/skills/` or `<name>/`. */
export const SKILL_ARCHIVE_LAYOUTS = ["root", "skills", "agents", "claude", "folder"] as const;
export type SkillArchiveLayout = (typeof SKILL_ARCHIVE_LAYOUTS)[number];

/** Why a skill's files are withheld (D-02): over 100 files, over 4 folders, one file or the whole over its cap. */
export const SKILL_ARCHIVE_PROBLEMS = ["files", "bytes", "depth", "entry"] as const;
export type SkillArchiveProblem = (typeof SKILL_ARCHIVE_PROBLEMS)[number];

const SkillArchiveSkillSchema = z
  .strictObject({
    /** The skill's folder in the archive after a forge wrapper is stripped; "" for a root skill. */
    folder: z
      .string()
      .max(2_048)
      .refine((f) => f === "" || relativePath(f, 4)),
    /** The folder's own name (the wrapper's for a root skill; null when the archive had none). */
    dirName: z
      .string()
      .min(1)
      .max(255)
      .refine((n) => relativePath(n, 0))
      .nullable(),
    layout: z.enum(SKILL_ARCHIVE_LAYOUTS),
    problem: z.enum(SKILL_ARCHIVE_PROBLEMS).nullable(),
    files: z.array(SkillArchiveFileSchema).max(SKILL_ARCHIVE_CAPS.filesPerSkill),
  })
  .refine((s) => (s.problem === null ? s.files.some((f) => f.path === "SKILL.md") : s.files.length === 0), {
    message: "a skill without a problem holds its SKILL.md; a skill with one holds no files",
  })
  .refine((s) => (s.layout === "root") === (s.folder === ""), { message: "only a root skill has no folder" });

export type SkillArchiveFile = z.infer<typeof SkillArchiveFileSchema>;
export type SkillArchiveSkill = z.infer<typeof SkillArchiveSkillSchema>;

export type SkillArchiveResult =
  | { ok: true; skills: SkillArchiveSkill[] }
  | { ok: false; code: SkillArchiveRefusalCode };

export interface ParseSkillArchiveOptions {
  /** The reader script; tests may point it elsewhere. Defaults to `skills-worker.mjs` next to this file. */
  workerUrl?: URL;
  /** The shared ZIP reader the worker imports (D-52); defaults to the assistant import's `zip-core.mjs`. */
  coreUrl?: URL;
  log?: Pick<FastifyBaseLogger, "warn">;
  /** Called with the child's process id once it is spawned (tests check the process is gone afterwards). */
  onSpawn?: (pid: number) => void;
}

/** The child's one message, parsed strictly: anything else (forged, broken, over a limit) is `failed`. */
const WorkerAnswer = z.discriminatedUnion("ok", [
  z.strictObject({
    ok: z.literal(true),
    skills: z.array(SkillArchiveSkillSchema).min(1).max(SKILL_ARCHIVE_CAPS.skills),
  }),
  z.strictObject({
    ok: z.literal(false),
    error: z.enum(["no_skills", "zip_bomb", "encrypted", "unsafe_archive", "too_many_skills", "failed"]),
  }),
]);

const DEFAULT_WORKER = new URL("./skills-worker.mjs", import.meta.url);
const DEFAULT_CORE = new URL("../../assistant-import/zip-core.mjs", import.meta.url);
const SEMI_SPACE_MB = 16;
const RSS_POLL_MS = process.platform === "linux" ? 20 : 50;

let inFlight = 0;
/** Calls waiting for a slot, first come first served (the caller is a queued job, so it waits rather than refuse). */
const waiting: (() => void)[] = [];

/** Reader processes this process is running now (tests check every path gives its slot back). */
export function skillArchiveParsesInFlight(): number {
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
  if (!scratch || !existsSync(scratch))
    scratch = mkdtempSync(join(realpathSync(tmpdir()), "ocw-skill-import-"));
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
 * the real paths of every file it may read (itself and the ZIP core, D-52), one grant per file, never a folder, and no
 * write grant.
 */
function commandLine(
  script: string,
  loaded: readonly string[],
  caps: SkillArchiveCaps,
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
 * The skills of an archive, or one refusal code (D-29, D-44, UI-SPEC § 8.3). Read only in a child process bounded in
 * time (`ms`, then SIGKILL: `timeout`), resident memory (`rssMb`, polled, then SIGKILL: `failed`), heap (`heapMb`;
 * V8's abort is `failed`), address space (Linux, `prlimit`) and answer size (`answerBytes`; more is a broken child:
 * `failed`). The bytes go over stdin, never to a file; the child gets no environment, none of this process's flags, a
 * fresh temporary working directory, the permission model (read access to its own script and the ZIP core only), no
 * code generation from strings, no IPC, and its stderr is discarded. Its one JSON answer is parsed by a strict schema.
 * At most `concurrency` children run per API process; further calls wait in order. The promise settles only once the
 * process is gone and its slot is free. Only a code is ever logged, never a name, a path or any content.
 */
export async function parseSkillArchive(
  bytes: Uint8Array,
  caps: SkillArchiveCaps = SKILL_ARCHIVE_CAPS,
  opts: ParseSkillArchiveOptions = {},
): Promise<SkillArchiveResult> {
  if (bytes.byteLength > caps.inputBytes) return { ok: false, code: "too_large" };
  await acquire(caps.concurrency);
  let child: ChildProcess | undefined;
  let gone: Promise<void> = Promise.resolve();
  let timer: NodeJS.Timeout | undefined;
  let poll: NodeJS.Timeout | undefined;
  try {
    const script = realpathSync(fileURLToPath(opts.workerUrl ?? DEFAULT_WORKER));
    const core = realpathSync(fileURLToPath(opts.coreUrl ?? DEFAULT_CORE));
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
      opts.log?.warn({ code: out.code }, "skills import reader refused");
    }
    return out;
  } catch {
    opts.log?.warn({ code: "failed" }, "skills import reader refused");
    return { ok: false, code: "failed" };
  } finally {
    clearTimeout(timer);
    clearInterval(poll);
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await gone;
    release();
  }
}

function outcome(settled: Settled): SkillArchiveResult {
  if (settled.kind === "timeout") return { ok: false, code: "timeout" };
  // Memory overruns are `failed`: § 8.3's `too_large` sentence states the file's size, which is not the cause here.
  if (settled.kind !== "answer") return { ok: false, code: "failed" };
  const parsed = WorkerAnswer.safeParse(settled.value);
  if (!parsed.success) return { ok: false, code: "failed" };
  if (!parsed.data.ok) return { ok: false, code: parsed.data.error };
  return { ok: true, skills: parsed.data.skills };
}
