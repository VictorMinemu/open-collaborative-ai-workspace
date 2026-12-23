export const REDACTED = "[redacted]";

/** Content types whose body is returned to the model as text. */
export const TEXTUAL =
  /^(text\/|application\/(json|xml|javascript|ecmascript|x-www-form-urlencoded|x-ndjson|yaml|x-yaml|graphql)\b|application\/[a-z0-9.+-]+\+(json|xml)\b)/i;

/** Every occurrence of every secret part replaced (longest first: `secretParts` is sorted). */
export function redact(text: string, parts: readonly string[]): string {
  let out = text;
  for (const part of parts) if (part.length > 0) out = out.split(part).join(REDACTED);
  return out;
}

/** At most `max` UTF-8 bytes, cut on a character boundary. */
export function capUtf8(text: string, max: number): { text: string; cut: boolean } {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= max) return { text, cut: false };
  let end = max;
  // Step back over continuation bytes so the cut never splits a character.
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end -= 1;
  return { text: bytes.subarray(0, end).toString("utf8"), cut: true };
}

/** A Location's host only (never its path or query, which could echo a secret). */
export function redirectHostOf(location: string | null, base: URL): string | null {
  if (!location) return null;
  try {
    const host = new URL(location, base).hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return host.length > 0 && host.length <= 253 ? host : null;
  } catch {
    return null;
  }
}
