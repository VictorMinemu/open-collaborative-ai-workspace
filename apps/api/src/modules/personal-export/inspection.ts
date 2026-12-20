import { createHash } from "node:crypto";
import { detectSensitive, PERSONAL_EXPORT_LIMITS as limits, portablePath } from "@ocw/contracts";
import { inspectableText } from "../artifact";

const formats = {
  md: ["text/plain", "text/markdown", "text/x-markdown"],
  txt: ["text/plain"],
  csv: ["text/plain", "text/csv"],
  tsv: ["text/plain", "text/tab-separated-values"],
  json: ["text/plain", "application/json"],
} as const;
export type Extension = keyof typeof formats;
export type Inspected =
  | { eligible: true; extension: Extension; digest: string }
  | { eligible: false; reason: "unsupported" | "sensitive" };
export type InspectEntry = {
  name: string;
  type: string;
  bytes: number;
  digest?: string;
  open: (signal: AbortSignal) => AsyncIterable<Uint8Array>;
};
const omitted = (reason: "unsupported" | "sensitive"): Inspected => ({ eligible: false, reason });
const internal =
  /\b(?:secret(?:reference)?|profile\.md|person_context|outside_content|agent_onboarding|system[-_ ](?:prompt|instructions?))\b(?::|\.|\/|\s|$)|\b(?:pf1|px1|fpv1)\.|\b(?:bearer|basic)\s+[\w+/=.-]{8,}|\b(?:authorization|x-ocw-confirmation|secretref)\s*[:=]/iu;
const host =
  /(?:^|[\s("'=])(?:[a-z]:[\\/]|\/(?:Users|home|root|private|var|etc|tmp|opt|srv|Volumes|mnt|run|proc|usr|workspace|app)\/|\\\\|~\/)|(?:file|secret|data|javascript|vbscript):|https?:\/\/[^\s<>]{0,8192}(?:[?#@]|\.localhost\b)|\b(?:X-Amz-(?:Credential|Signature)|access_token|api_key|signature|token)=/iu;
const opaque = /\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/iu;
// This also rejects binary ZIP signatures, which contain non-printable control bytes.
const unsafeControls = /[\p{Cf}\p{Cs}]|[^\P{Cc}\r\n\t]/u;
const active =
  /^\s*(?:%PDF-|#!|<\?xml|<!doctype)|<\s*\/?\s*(?:script|iframe|embed|object|form|html|svg|img|link|meta|style|base|audio|video)\b|(?:^|\s)on[a-z]{3,30}\s*=/iu;

/** No diagnostics carry the matched text, labels, paths, masks or offsets. */
export function privateTextIssue(value: string): "unsupported" | "sensitive" | null {
  if (unsafeControls.test(value) || active.test(value)) return "unsupported";
  let run = 0;
  for (const s of value) {
    if (/\s/u.test(s)) run = 0;
    else if (++run > 8192) return "sensitive";
  }
  if (
    host.test(value) ||
    internal.test(value) ||
    opaque.test(value) ||
    detectSensitive(value).findings.length
  )
    return "sensitive";
  return null;
}
function structured(text: string) {
  // Inspect escaped string values and object keys too. Reject duplicate or
  // ambiguous material by scanning each string token, including overwritten values.
  if (Buffer.byteLength(text) > 1_048_576) return "unsupported" as const;
  try {
    JSON.parse(text);
    for (const [raw] of text.matchAll(/"(?:[^"\\]|\\.)*"/gu)) {
      const token: unknown = JSON.parse(raw);
      if (typeof token !== "string") return "unsupported" as const;
      const issue = privateTextIssue(token);
      if (issue) return issue;
    }
  } catch {
    return "unsupported" as const;
  }
  return null;
}
export function inspectableExtension(name: string, type: string): Extension | null {
  const suffix = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
  if (name.lastIndexOf(".") <= 0 || !Object.hasOwn(formats, suffix) || !portablePath(name)) return null;
  const media = type
    .trim()
    .toLowerCase()
    .replace(/;\s*charset=utf-8$/u, "");
  const extension = suffix as Extension;
  if (media !== "application/octet-stream" && !formats[extension].some((t) => t === media)) return null;
  return extension;
}

/** A short read and a digest mismatch are operational failures. An unsupported
 * document can be counted only while making the original selection. */
export async function inspectExportEntry(
  input: InspectEntry,
  signal: AbortSignal,
  verified?: (bytes: Uint8Array) => void,
): Promise<Inspected> {
  signal.throwIfAborted();
  if (!Number.isSafeInteger(input.bytes) || input.bytes < 0 || input.bytes > limits.itemBytes)
    throw new RangeError("Private document too large");
  const label = privateTextIssue(input.name);
  if (label) return omitted(label);
  const extension = inspectableExtension(input.name, input.type);
  if (!extension) return omitted("unsupported");
  const body = Buffer.allocUnsafe(input.bytes);
  let length = 0;
  const hash = createHash("sha256");
  for await (const chunk of input.open(signal)) {
    signal.throwIfAborted();
    if (!(chunk instanceof Uint8Array) || length + chunk.length > body.length)
      throw new Error("Unexpected document size");
    hash.update(chunk);
    body.set(chunk, length);
    length += chunk.length;
  }
  signal.throwIfAborted();
  const digest = hash.digest("hex");
  if (length !== body.length || (input.digest !== undefined && input.digest !== digest))
    throw new Error("Private document changed");
  const content = inspectableText(input.name, input.type, body);
  if (content === null) return omitted("unsupported");
  const problem = privateTextIssue(content);
  if (problem) return omitted(problem);
  if (extension === "json") {
    const issue = structured(content);
    if (issue) return omitted(issue);
  }
  if ((extension === "csv" || extension === "tsv") && /(?:^|[,\t\r\n])[\x20"]*[=+@-]/u.test(content))
    return omitted("unsupported");
  verified?.(body);
  return { eligible: true, extension, digest };
}
