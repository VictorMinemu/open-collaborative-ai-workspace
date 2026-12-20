import { KEY_IMPORT_LIMITS as cap } from "@ocw/contracts";
import { runBoundedChild } from "../../lib/bounded-child";
import { HttpError } from "../../lib/errors";
import { PreviewRows, type SelectedLogin, SelectedLogins, SelectedOrdinals } from "./import-schema";

const worker = new URL("./import-worker.mjs", import.meta.url);
const active = new Set<string>();
const invalid = () => new HttpError(400, "key_import_invalid", "Unable to read this export.");
const busy = () => new HttpError(429, "key_import_busy", "Try again after the current import.");

async function parse(actor: string, bytes: Uint8Array, selected: readonly number[]) {
  if (!bytes.byteLength || bytes.byteLength > cap.inputBytes) throw invalid();
  if (active.size >= cap.concurrency || active.has(actor)) throw busy();
  active.add(actor);
  const packet = Buffer.alloc(2 + 2 * selected.length + bytes.byteLength);
  try {
    packet.writeUInt16BE(selected.length);
    for (const [index, n] of selected.entries()) packet.writeUInt16BE(n, 2 + 2 * index);
    packet.set(bytes, 2 + 2 * selected.length);
    const result = await runBoundedChild(worker, packet, {
      ms: cap.ms,
      heapMb: cap.heapMb,
      rssMb: cap.rssMb,
      addressSpaceMb: 4096,
      answerMaxBytes: selected.length ? cap.confirmationBytes : cap.previewBytes,
      args: [JSON.stringify(cap)],
      sensitive: true,
    });
    if (result.kind !== "answer") throw invalid();
    return result.value;
  } finally {
    packet.fill(0);
    active.delete(actor);
  }
}
export async function previewImport(actor: string, bytes: Uint8Array) {
  const result = PreviewRows.safeParse(await parse(actor, bytes, []));
  if (!result.success) throw invalid();
  return result.data;
}

/** Only the confirmation transaction receives these rows. Never put them in API output,
 * an upload, a callback queue, an error message or the preview receipt. */
export async function withSelectedLogins<T>(
  actor: string,
  bytes: Uint8Array,
  ordinals: number[],
  save: (rows: SelectedLogin[]) => Promise<T>,
): Promise<T> {
  const parsed = SelectedOrdinals.safeParse(ordinals);
  if (!parsed.success) throw invalid();
  const selected = parsed.data.sort((a, b) => a - b);
  const result = SelectedLogins.safeParse(await parse(actor, bytes, selected));
  if (
    !result.success ||
    result.data.length !== selected.length ||
    result.data.some((r, i) => r.ordinal !== selected[i])
  )
    throw invalid();
  try {
    return await save(result.data);
  } finally {
    for (const row of result.data) {
      row.username = "";
      row.password = "";
    }
    result.data.length = 0;
  }
}
