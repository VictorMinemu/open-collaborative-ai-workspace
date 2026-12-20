import { TABLE_LIMITS, TableDocument } from "@ocw/contracts";
import { z } from "zod";
import { createBoundedReader } from "../../lib/bounded-child";

export const TABLE_PARSE_CAPS = Object.freeze({
  ms: 30_000,
  heapMb: 256,
  rssMb: 640,
  addressSpaceMb: 4096,
  answerBytes: TABLE_LIMITS.answerBytes,
  inflatedBytes: 192 * 1024 * 1024,
  concurrency: 1,
  queue: 4,
});
const reader = createBoundedReader(TABLE_PARSE_CAPS);
const worker = new URL("./table-worker.mjs", import.meta.url);
const answer = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), document: TableDocument }),
  z.strictObject({ ok: z.literal(false), error: z.enum(["too_large", "not_xlsx", "failed"]) }),
]);

export type TableResult =
  | { ok: true; document: TableDocument }
  | { ok: false; code: "too_large" | "not_xlsx" | "failed" | "busy" };
export async function parseWorkbook(
  input: Uint8Array,
  { ext }: { ext: "xlsx" | "xlsm" },
): Promise<TableResult> {
  if (input.byteLength > TABLE_LIMITS.inputBytes) return { ok: false, code: "too_large" };
  const result = await reader({
    script: worker,
    input,
    answer,
    args: [
      JSON.stringify({
        ...TABLE_LIMITS,
        maxBytes: TABLE_LIMITS.inputBytes,
        inflatedBytes: TABLE_PARSE_CAPS.inflatedBytes,
        macro: ext === "xlsm",
      }),
    ],
  });
  if (!result.ok) return { ok: false, code: result.code === "timeout" ? "failed" : result.code };
  return result.value.ok ? result.value : { ok: false, code: result.value.error };
}
