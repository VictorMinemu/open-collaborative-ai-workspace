// Outbound sanitisation: every string that leaves the device passes through `contain()` (absolute
// host paths -> repo-relative or `~/...`) and `redact()` (credentials). AGENTS.md principles 7 and 8.

import { homedir } from "node:os";
import { redactSecrets } from "@ocw/contracts";

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Characters that may continue a path segment; a root only matches at a segment boundary. */
const SEGMENT_CHAR = "[A-Za-z0-9._@+~-]";

function stripTrailingSlash(p: string): string {
  return p.length > 1 && p.endsWith("/") ? p.slice(0, -1) : p;
}

/**
 * Replace absolute paths with safe forms.
 * - Paths under one of `roots` (project path, worktree path, their realpaths) become repo-relative
 *   (`<root>/src/a.ts` -> `src/a.ts`, `<root>` alone -> `.`).
 * - Any other path under the user's home becomes `~/...`.
 * - Other users' home directories (`/Users/<name>`, `/home/<name>`) are collapsed to `~`.
 */
export function contain(text: string, roots: readonly string[], home: string = homedir()): string {
  if (!text) return text;
  let out = text;
  const sorted = [...new Set(roots.filter((r) => r?.startsWith("/")).map(stripTrailingSlash))].sort(
    (a, b) => b.length - a.length,
  );
  for (const root of sorted) {
    if (root === "/") continue;
    const re = new RegExp(`${escapeRegExp(root)}(?!${SEGMENT_CHAR})(/)?`, "g");
    out = out.replace(re, (_m, slash: string | undefined) => (slash ? "" : "."));
  }
  const h = stripTrailingSlash(home);
  if (h && h !== "/") out = out.replace(new RegExp(`${escapeRegExp(h)}(?!${SEGMENT_CHAR})`, "g"), "~");
  out = out.replace(/\/(?:Users|home)\/[A-Za-z0-9._-]+(?![A-Za-z0-9._-])/g, "~");
  return out;
}

/** Redact API keys, tokens and private key material. Idempotent. */
export function redact(text: string): string {
  // The rules live once in @ocw/contracts (07.2-04, D-08); redact-parity.test.ts pins the output byte for byte.
  return redactSecrets(text);
}

/** contain() then redact() one string. */
export function sanitizeString(text: string, roots: readonly string[], home?: string): string {
  return redact(contain(text, roots, home));
}

/** Deep-map every string (values only, not keys) of a JSON-like value. */
export function sanitizeValue<T>(value: T, roots: readonly string[], home?: string): T {
  const walk = (v: unknown, depth: number): unknown => {
    if (typeof v === "string") return sanitizeString(v, roots, home);
    if (v === null || typeof v !== "object") return v;
    // Never return an unvisited object. A deeply nested raw event could
    // otherwise carry unsanitised strings out of the runtime verbatim.
    if (depth > 32) return null;
    if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = walk(x, depth + 1);
    return out;
  };
  return walk(value, 0) as T;
}

/**
 * The single choke point for runtime events leaving the device. Applies contain() and redact() to
 * every string field, including nested `runtime.raw` data. Review WR-04: a thought's text and a tool's output are
 * bounded here, after redaction (a rule needs the whole token), never before it.
 */
export function sanitizeEvent<E extends { type: string }>(
  event: E,
  roots: readonly string[],
  home?: string,
): E {
  const out = sanitizeValue(event, roots, home);
  const e = out as { type: string; text?: unknown; output?: unknown };
  if (e.type === "assistant.thinking" && typeof e.text === "string") {
    return { ...out, text: truncateAtBoundary(e.text, THINKING_MAX_BYTES).text };
  }
  if (e.type === "tool.completed") {
    const t = out as { summary?: unknown; output?: unknown };
    const cut: Record<string, string> = {};
    if (typeof t.summary === "string" && t.summary.length > TOOL_SUMMARY_MAX_CHARS) {
      cut.summary = `${t.summary.slice(0, TOOL_SUMMARY_MAX_CHARS - 1)}…`;
    }
    if (typeof t.output === "string") cut.output = truncateAtBoundary(t.output, TOOL_OUTPUT_MAX_BYTES).text;
    return { ...out, ...cut };
  }
  return out;
}

/**
 * 07.13.1.1.6 (D-03): one thought's bound on the device, applied by `sanitizeEvent` after redaction (review WR-04).
 * The contract's `ASSISTANT_THINKING_MAX_CHARS` is wider, so a cut thought (marker included) always passes it.
 */
export const THINKING_MAX_BYTES = 8 * 1024;

/** A tool's output bound on the device, applied by `sanitizeEvent` after redaction (review WR-04). */
export const TOOL_OUTPUT_MAX_BYTES = 4 * 1024;

/**
 * A failed tool's summary line bound, applied by `sanitizeEvent` after redaction (review WR-04): the mapper keeps a
 * longer first line so a token that crosses this bound is redacted whole before the cut.
 */
export const TOOL_SUMMARY_MAX_CHARS = 240;

/**
 * What a mapper keeps of a tool's output before the daemon sanitizes it: a memory guard only, far above
 * `TOOL_OUTPUT_MAX_BYTES`, so the final cut (after redaction) always drops the region where this one fell.
 */
export const TOOL_OUTPUT_READ_MAX_BYTES = 64 * 1024;

/** How far back from the byte bound a cut looks for whitespace, so it does not split a word or a token. */
const BOUNDARY_WINDOW = 256;

/**
 * Review WR-04: `truncateBytes` that cuts at the last whitespace within `BOUNDARY_WINDOW` bytes of the bound (else at
 * the bound), so the kept text never ends inside a word. The marker counts every dropped byte.
 */
export function truncateAtBoundary(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) return { text, truncated: false };
  let kept = buf.subarray(0, maxBytes).toString("utf8").replace(/�$/, "");
  const space = kept.search(/\s\S*$/);
  if (space > 0 && Buffer.byteLength(kept.slice(space), "utf8") <= BOUNDARY_WINDOW)
    kept = kept.slice(0, space);
  const dropped = buf.byteLength - Buffer.byteLength(kept, "utf8");
  return { text: `${kept}\n…[truncated ${dropped} bytes]`, truncated: true };
}

/** Truncate to a UTF-8 byte budget, appending a marker with the number of dropped bytes. */
export function truncateBytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) return { text, truncated: false };
  const kept = buf.subarray(0, maxBytes).toString("utf8").replace(/�$/, "");
  return { text: `${kept}\n…[truncated ${buf.byteLength - maxBytes} bytes]`, truncated: true };
}

/** Private workspace calls are rejected as a whole if containment or redaction
 * would change a field. Never silently alter an approved operation. */
export function unchangedBySanitizer(value: unknown, roots: readonly string[]): boolean {
  return JSON.stringify(value) === JSON.stringify(sanitizeValue(value, roots));
}
