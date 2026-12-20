import { HR_IMPORT_LIMITS, HrImportWorkbook } from "@ocw/contracts";
import type { FastifyBaseLogger } from "fastify";
import { z } from "zod";
import { createBoundedReader } from "../../lib/bounded-child";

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

const reader = createBoundedReader({ ...HR_PARSE_CAPS, queue: 0 });
export const hrParsesInFlight = reader.inFlight;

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

  const caps = { ...HR_PARSE_CAPS, ...opts.caps };
  const out = await reader({
    script: opts.workerUrl ?? DEFAULT_WORKER,
    onSpawn: opts.onSpawn,
    input: bytes,
    caps,
    answer: WorkerAnswer,
    args: [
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
    ],
  });
  if (!out.ok) {
    if (out.code === "failed" || out.code === "timeout")
      opts.log?.warn({ code: out.code }, "hr workbook reader refused");
    return out;
  }
  return out.value.ok ? out.value : { ok: false, code: out.value.error };
}
