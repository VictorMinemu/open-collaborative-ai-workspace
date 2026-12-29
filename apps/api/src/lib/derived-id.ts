import { createHash } from "node:crypto";

const bytesOf = (uuid: string) => Buffer.from(uuid.replaceAll("-", ""), "hex");

/** RFC 9562 v5 over an id of ours (and a suffix): repeating the same step always names the same thing. */
export function derivedId(namespace: string, id: string, suffix = ""): string {
  const bytes = createHash("sha1").update(bytesOf(namespace)).update(bytesOf(id)).update(suffix).digest();
  bytes[6] = ((bytes[6] ?? 0) & 15) | 80;
  bytes[8] = ((bytes[8] ?? 0) & 63) | 128;
  const x = bytes.subarray(0, 16).toString("hex");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}
