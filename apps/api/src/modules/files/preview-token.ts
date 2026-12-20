import { createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import { canonicalJson, FileLocator } from "@ocw/contracts";
import { decodeKey } from "../../config/env";

/**
 * 07.25-27 (D-14; ADR-0061): the HTML preview's capability token, `fpv1.<payload>.<mac>`. The payload is the base64url
 * canonical JSON of `[organizationId, userId, ref, version, exp]`; the mac is HMAC-SHA256 over `fpv1.<payload>` under
 * `previewKey`. It binds one user's one file version in one organization and dies `exp` (unix seconds, 120 s after
 * minting). The reference rides in the token itself (ids and a root-relative sandbox path only, never a host path):
 * the fetch route is stateless and re-decides exactly that file as the token's user.
 *
 * Pure and silent: nothing here logs, and every failure is the same `null` (only a token that verified can be
 * `"expired"`, so a forger learns nothing about expiry).
 */

export const PREVIEW_TOKEN_PREFIX = "fpv1";
/** HKDF `info` of the preview key: a key of its own, derived from the server secret, never reused for anything else. */
export const PREVIEW_KEY_INFO = "ocw.file-preview.v1";
/** Characters of the longest token read; anything longer is refused before any work. */
const MAX_TOKEN_CHARS = 4096;

/** What a preview token binds (D-14). `exp` is in unix seconds. */
export interface PreviewClaims {
  organizationId: string;
  userId: string;
  ref: FileLocator;
  version: string;
  exp: number;
}

/**
 * The preview key: HKDF-SHA256 (empty salt, 32 bytes) of `OCW_ENCRYPTION_KEY`, the operator secret the API resolves
 * through the `SecretStore` (`env`, `_FILE` or an `openbao://` reference; principle 8); never stored. Rotating that
 * secret invalidates every outstanding token, which is harmless (they live 120 s). Throws on an invalid key.
 */
export function previewKey(encryptionKey: string): Buffer {
  const master = decodeKey(encryptionKey);
  if (!master) throw new Error("OCW_ENCRYPTION_KEY is invalid");
  return Buffer.from(hkdfSync("sha256", master, Buffer.alloc(0), PREVIEW_KEY_INFO, 32));
}

const macOf = (key: Buffer, payload: string) =>
  createHmac("sha256", key).update(`${PREVIEW_TOKEN_PREFIX}.${payload}`).digest();

export function mintPreviewToken(key: Buffer, claims: PreviewClaims): string {
  const payload = Buffer.from(
    canonicalJson([claims.organizationId, claims.userId, claims.ref, claims.version, claims.exp]),
  ).toString("base64url");
  return `${PREVIEW_TOKEN_PREFIX}.${payload}.${macOf(key, payload).toString("base64url")}`;
}

/**
 * The bytes of a base64url segment, or null unless `segment` is their one canonical spelling: decoding ignores the
 * last character's padding bits (and stray `=` or other characters), so another spelling of the same bytes would
 * otherwise verify (the 07.9-15 gate on review tokens).
 */
function canonicalBytes(segment: string): Buffer | null {
  const bytes = Buffer.from(segment, "base64url");
  return segment.length > 0 && bytes.toString("base64url") === segment ? bytes : null;
}

/** The claims of a token minted under `key`, `"expired"` for one that verified but is past `exp`, else null. */
export function readPreviewToken(key: Buffer, token: string, now: Date): PreviewClaims | "expired" | null {
  if (token.length > MAX_TOKEN_CHARS) return null;
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== PREVIEW_TOKEN_PREFIX) return null;
  const [, payload = "", mac = ""] = parts;
  const given = canonicalBytes(mac);
  const body = canonicalBytes(payload);
  if (!given || !body) return null;
  const want = macOf(key, payload);
  if (given.length !== want.length || !timingSafeEqual(given, want)) return null;

  let fields: unknown;
  try {
    fields = JSON.parse(body.toString("utf8"));
  } catch {
    return null;
  }
  if (!Array.isArray(fields) || fields.length !== 5) return null;
  const [organizationId, userId, rawRef, version, exp] = fields as unknown[];
  if (typeof organizationId !== "string" || typeof userId !== "string" || typeof version !== "string")
    return null;
  if (typeof exp !== "number" || !Number.isSafeInteger(exp)) return null;
  const ref = FileLocator.safeParse(rawRef);
  if (!ref.success) return null;
  if (now.getTime() >= exp * 1000) return "expired";
  return { organizationId, userId, ref: ref.data, version, exp };
}
