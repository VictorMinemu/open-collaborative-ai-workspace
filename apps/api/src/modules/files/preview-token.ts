import { createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import { canonicalJson, type FileRef } from "@ocw/contracts";
import { decodeKey } from "../../config/env";

/** The token's version prefix. */
export const PREVIEW_TOKEN_PREFIX = "fpv1";
/** HKDF `info` of the preview key: a key of its own, never reused for anything else. */
export const PREVIEW_KEY_INFO = "ocw.file-preview.v1";

/** What a preview token binds (D-14). `exp` is in unix seconds. */
export interface PreviewClaims {
  organizationId: string;
  userId: string;
  ref: FileRef;
  version: string;
  exp: number;
}

/** The preview key, derived (HKDF-SHA256) from `OCW_ENCRYPTION_KEY`. */
export function previewKey(encryptionKey: string): Buffer {
  const master = decodeKey(encryptionKey);
  if (!master) throw new Error("OCW_ENCRYPTION_KEY is invalid");
  return Buffer.from(hkdfSync("sha256", master, Buffer.alloc(0), PREVIEW_KEY_INFO, 32));
}

const macOf = (key: Buffer, payload: string) =>
  createHmac("sha256", key).update(`${PREVIEW_TOKEN_PREFIX}.${payload}`).digest();

/** `fpv1.<payload>.<mac>`. */
export function mintPreviewToken(key: Buffer, claims: PreviewClaims): string {
  const payload = Buffer.from(
    canonicalJson([claims.organizationId, claims.userId, claims.ref, claims.version, claims.exp]),
  ).toString("base64url");
  return `${PREVIEW_TOKEN_PREFIX}.${payload}.${macOf(key, payload).toString("base64url")}`;
}

/** The claims of a token that verifies, or null. */
export function readPreviewToken(key: Buffer, token: string, now: Date): PreviewClaims | "expired" | null {
  const [prefix, payload = "", mac = "", ...rest] = token.split(".");
  if (prefix !== PREVIEW_TOKEN_PREFIX || rest.length > 0) return null;
  const want = macOf(key, payload);
  const given = Buffer.from(mac, "base64url");
  if (given.length !== want.length || !timingSafeEqual(given, want)) return null;
  const [organizationId, userId, ref, version, exp] = JSON.parse(
    Buffer.from(payload, "base64url").toString("utf8"),
  ) as [string, string, FileRef, string, number];
  if (now.getTime() >= exp * 1000) return "expired";
  return { organizationId, userId, ref, version, exp };
}
