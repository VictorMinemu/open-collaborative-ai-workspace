import { createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { decodeKey } from "../../config/env";

/**
 * What a frame's address proves: one person's session, one app at one version, for two minutes. The route reads no
 * cookie and decides access again as that person.
 */
const PREFIX = "mapp1";
const Claims = z.tuple([z.uuid(), z.uuid(), z.string().length(64), z.uuid(), z.uuid(), z.boolean(), z.int()]);
export interface FrameClaims {
  organizationId: string;
  userId: string;
  /** sha256 of the session id. */
  session: string;
  appId: string;
  versionId: string;
  /** The desktop app's own origin shows it, instead of the web app. */
  installed: boolean;
  /** Unix seconds. */
  exp: number;
}

/** A key of its own, derived from the server secret and used for nothing else. */
export function frameKey(encryptionKey: string): Buffer {
  const master = decodeKey(encryptionKey);
  if (!master) throw new Error("OCW_ENCRYPTION_KEY is invalid");
  return Buffer.from(hkdfSync("sha256", master, Buffer.alloc(0), "ocw.mini-app-frame.v1", 32));
}

const mac = (key: Buffer, payload: string) =>
  createHmac("sha256", key).update(`${PREFIX}.${payload}`).digest();

export function mintFrameToken(key: Buffer, c: FrameClaims): string {
  const payload = Buffer.from(
    JSON.stringify([c.organizationId, c.userId, c.session, c.appId, c.versionId, c.installed, c.exp]),
  ).toString("base64url");
  return `${PREFIX}.${payload}.${mac(key, payload).toString("base64url")}`;
}

export function readFrameToken(key: Buffer, token: string, now: Date): FrameClaims | null {
  if (token.length > 1024) return null;
  const [prefix, payload, given, ...rest] = token.split(".");
  if (prefix !== PREFIX || !payload || !given || rest.length) return null;
  const bytes = Buffer.from(given, "base64url");
  const want = mac(key, payload);
  // One spelling only: decoding ignores padding bits.
  if (bytes.toString("base64url") !== given || bytes.length !== want.length || !timingSafeEqual(bytes, want))
    return null;
  try {
    const [organizationId, userId, session, appId, versionId, installed, exp] = Claims.parse(
      JSON.parse(Buffer.from(payload, "base64url").toString("utf8")),
    );
    if (now.getTime() >= exp * 1000) return null;
    return { organizationId, userId, session, appId, versionId, installed, exp };
  } catch {
    return null;
  }
}
