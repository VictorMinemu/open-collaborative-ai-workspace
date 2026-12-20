import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { FastifyBaseLogger } from "fastify";
import { z } from "zod";
import { type ChildResult, runBoundedChild } from "../../../lib/bounded-child";
import { EXTRACT_LIMITS } from "./limits";
import { cutChars } from "./text";

/** A PDF read's outcome (07.15 Cross-plan contracts): its text, or one fixed code the bot can relay. */
export type PdfOutcome =
  | { ok: true; text: string; pages: number; totalPages: number; truncated: boolean }
  | {
      ok: false;
      code: "encrypted" | "extraction_failed" | "timeout" | "busy" | "no_text_layer" | "too_large";
    };

export interface PdfCaps {
  /** Pages read, from the first (`EXTRACT_LIMITS.pdfPages`). */
  pages: number;
  /** UTF-16 code units returned at most. */
  chars: number;
  /** Wall clock before the extractor process is killed. */
  ms: number;
  /** The extractor's JavaScript heap (`--max-old-space-size`). */
  heapMb: number;
  /** The extractor's resident memory before it is killed (`EXTRACT_LIMITS.pdfRssMb` when absent). */
  rssMb?: number;
}

export interface PdfOptions {
  /** The extractor script; tests point it at hostile fixtures. Defaults to `pdf-worker.mjs` next to this file. */
  workerUrl?: URL;
  log?: Pick<FastifyBaseLogger, "warn">;
  /** Called with the extractor's process id once it is spawned (tests check the process is gone afterwards). */
  onSpawn?: (pid: number) => void;
}

/** The extractor's one message, parsed: anything else (a forged or broken message) is `extraction_failed`. */
const ExtractorAnswer = z.discriminatedUnion("ok", [
  z
    .object({
      ok: z.literal(true),
      totalPages: z.number().int().nonnegative(),
      pages: z.number().int().nonnegative(),
      text: z.string(),
      truncated: z.boolean(),
      /** A non-space character was seen on the pages read (IN-03), even past the character cut. */
      hasText: z.boolean(),
    })
    .strict(),
  z.object({ ok: z.literal(false), error: z.enum(["encrypted", "invalid", "failed"]) }).strict(),
]);

const DEFAULT_EXTRACTOR = new URL("./pdf-worker.mjs", import.meta.url);
/** Extractor processes running for this process; at `EXTRACT_LIMITS.pdfConcurrency` a new read answers `busy`. */
let inFlight = 0;

/** Extractor processes this process is running now (tests check every path gives its slot back). */
export function pdfWorkersInFlight(): number {
  return inFlight;
}

let unpdfLocation: { url: string; dir: string } | undefined;
/**
 * Where unpdf is, resolved here (the extractor may read only its own file and this package directory, so it cannot
 * walk `node_modules` itself): the real path of the package, its ESM entry as a file URL.
 */
function unpdf(): { url: string; dir: string } {
  if (!unpdfLocation) {
    const dist = dirname(realpathSync(createRequire(import.meta.url).resolve("unpdf")));
    unpdfLocation = { url: pathToFileURL(join(dist, "index.mjs")).href, dir: dirname(dist) };
  }
  return unpdfLocation;
}

/**
 * A PDF's text (07.15 D-05, D-12, PD-07; CR-01), parsed by unpdf (PDF.js, eval off, nothing rendered) only inside a
 * child process, never in the API process: a worker thread's limits cover only its JavaScript heap, so a small PDF
 * whose stream inflates to gigabytes would grow the API itself. The process is bounded in time (`caps.ms`, then
 * SIGKILL), resident memory (`caps.rssMb`, polled; then SIGKILL and `too_large`), heap (`caps.heapMb`), address space
 * (Linux, `prlimit`), pages (`caps.pages`) and output (`caps.chars`, cut again here). It gets no environment (no
 * secret, no `_FILE` path, no NODE_OPTIONS), none of the API's flags, a fresh temporary working directory, the
 * permission model (read access to its script and unpdf only), no code generation from strings, the bytes on stdin,
 * no IPC channel, stderr discarded and one JSON answer on stdout, read up to `ANSWER_MAX_BYTES` and Zod-parsed (the
 * extractor silences its console, so stray PDF.js output only breaks the parse: `extraction_failed`). At most
 * `EXTRACT_LIMITS.pdfConcurrency` run per API process (`busy` otherwise, no queue). The promise settles only once the
 * process has exited. Nothing from PDF.js reaches a log or the answer except the text: failures are fixed codes and
 * only an error's name is logged.
 */
export async function pdfText(bytes: Uint8Array, caps: PdfCaps, opts: PdfOptions = {}): Promise<PdfOutcome> {
  if (inFlight >= EXTRACT_LIMITS.pdfConcurrency) return { ok: false, code: "busy" };
  inFlight++;
  try {
    const lib = unpdf();
    const result = await runBoundedChild(opts.workerUrl ?? DEFAULT_EXTRACTOR, bytes, {
      ...caps,
      rssMb: caps.rssMb ?? EXTRACT_LIMITS.pdfRssMb,
      addressSpaceMb: EXTRACT_LIMITS.pdfAddressSpaceMb,
      allowRead: [lib.dir],
      args: [lib.url, String(caps.pages), String(caps.chars), String(bytes.byteLength)],
      log: opts.log,
      onSpawn: opts.onSpawn,
    });
    return outcome(result, caps);
  } catch (err) {
    opts.log?.warn({ err: { name: (err as Error)?.name } }, "pdf text extractor failed");
    return { ok: false, code: "extraction_failed" };
  } finally {
    inFlight--;
  }
}

function outcome(settled: ChildResult, caps: PdfCaps): PdfOutcome {
  if (settled.kind === "timeout") return { ok: false, code: "timeout" };
  if (settled.kind === "too_large") return { ok: false, code: "too_large" };
  if (settled.kind === "failed") return { ok: false, code: "extraction_failed" };
  const parsed = ExtractorAnswer.safeParse(settled.value);
  if (!parsed.success) return { ok: false, code: "extraction_failed" };
  const answer = parsed.data;
  if (!answer.ok)
    return { ok: false, code: answer.error === "encrypted" ? "encrypted" : "extraction_failed" };
  // IN-03: decided from every page read, never from the cut prefix (a short cut of blank lines is not a scan).
  if (!answer.hasText) return { ok: false, code: "no_text_layer" };
  const cut = cutChars(answer.text, caps.chars);
  return {
    ok: true,
    text: cut.text,
    pages: answer.pages,
    totalPages: answer.totalPages,
    truncated: answer.truncated || cut.truncated || answer.pages < answer.totalPages,
  };
}
