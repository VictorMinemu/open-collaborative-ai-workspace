import { FILES_CHUNK_BYTES } from "@ocw/contracts";
/** Only one bytes range, at most 2 MiB per response. Clamp suffix and open ranges to the current length. */
export function mediaRange(header: string | undefined, size: number) {
  if (!size) return null;
  const range = /^bytes=(\d*)-(\d*)$/u.exec(header ?? "bytes=0-");
  if (!range || (!range[1] && !range[2])) return null;
  const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
  const end = range[1] && range[2] ? Number(range[2]) : size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= size || end < start) return null;
  return { offset: start, length: Math.min(end + 1 - start, size - start, FILES_CHUNK_BYTES) };
}
