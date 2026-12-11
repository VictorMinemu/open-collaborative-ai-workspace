import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { canonicalJson, type FileRef } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { itemKeySecret } from "../automation/fan-out";
import {
  mintPreviewToken,
  PREVIEW_KEY_INFO,
  PREVIEW_TOKEN_PREFIX,
  type PreviewClaims,
  previewKey,
  readPreviewToken,
} from "./preview-token";

/**
 * 07.25-27 Task 2 (D-14): the preview capability token. `fpv1.<payload>.<mac>`, HMAC-SHA256 under a key of its own
 * (HKDF of `OCW_ENCRYPTION_KEY`, info `ocw.file-preview.v1`), binding organization, user, the file reference and its
 * version, dead at `exp`. Anything that is not exactly what the server minted reads null.
 */

const RAW = randomBytes(32);
const KEY_B64 = RAW.toString("base64");
const KEY_HEX = RAW.toString("hex");
const key = previewKey(KEY_B64);
const EXP = 2_000_000_000;
const justBefore = new Date(EXP * 1000 - 1000);

const refs: FileRef[] = [
  { root: "attachment", attachmentId: randomUUID() },
  { root: "saved", savedFileId: randomUUID() },
  { root: "memory", fileId: randomUUID() },
  { root: "sandbox", agentId: randomUUID(), path: "site/report.html" },
];
const claimsOf = (ref: FileRef): PreviewClaims => ({
  organizationId: randomUUID(),
  userId: randomUUID(),
  ref,
  version: "a".repeat(64),
  exp: EXP,
});
const claims = claimsOf(refs[0] as FileRef);
const token = mintPreviewToken(key, claims);
const partsOf = (t: string) => t.split(".") as [string, string, string];

/** Flip one bit of the decoded bytes of a base64url segment and re-encode it. */
function flip(segment: string, at = 0): string {
  const bytes = Buffer.from(segment, "base64url");
  bytes[at] = (bytes[at] ?? 0) ^ 0x01;
  return bytes.toString("base64url");
}

/**
 * Another spelling of the same bytes: the last character carries padding bits base64url decoding ignores. Null when
 * the segment's length leaves no padding bits (a multiple of 3 bytes).
 */
function respell(segment: string): string | null {
  const bits = (segment.length * 6) % 8;
  if (bits === 0) return null;
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const last = alphabet.indexOf(segment.at(-1) ?? "A");
  const other = alphabet[last ^ 0x01] as string;
  const spelled = segment.slice(0, -1) + other;
  expect(Buffer.from(spelled, "base64url").equals(Buffer.from(segment, "base64url"))).toBe(true);
  return spelled;
}

/** A token whose payload is `fields` (canonical JSON), signed under `key` the way the server signs. */
function signed(fields: unknown): string {
  return signedText(canonicalJson(fields));
}
function signedText(text: string): string {
  const payload = Buffer.from(text).toString("base64url");
  const mac = createHmac("sha256", key).update(`${PREVIEW_TOKEN_PREFIX}.${payload}`).digest("base64url");
  return `${PREVIEW_TOKEN_PREFIX}.${payload}.${mac}`;
}

describe("preview tokens (07.25-27, D-14)", () => {
  it("a minted token reads back its claims, for every root", () => {
    for (const ref of refs) {
      const c = claimsOf(ref);
      const t = mintPreviewToken(key, c);
      expect(t.startsWith("fpv1.")).toBe(true);
      expect(partsOf(t)).toHaveLength(3);
      expect(readPreviewToken(key, t, new Date(c.exp * 1000 - 1))).toEqual(c);
    }
  });

  it("a flipped mac byte reads null", () => {
    const [p, payload, mac] = partsOf(token);
    for (const at of [0, 16, 31])
      expect(readPreviewToken(key, `${p}.${payload}.${flip(mac, at)}`, justBefore)).toBeNull();
  });

  it("a flipped payload byte reads null", () => {
    const [p, payload, mac] = partsOf(token);
    for (const at of [0, 10, 40])
      expect(readPreviewToken(key, `${p}.${flip(payload, at)}.${mac}`, justBefore)).toBeNull();
  });

  it("non-canonical base64url reads null (the mac and the payload respelled with other padding bits)", () => {
    // Find a token whose mac and payload both have padding bits (the mac always does: 32 bytes = 43 characters).
    let t = token;
    for (let i = 0; respell(partsOf(t)[1]) === null && i < 50; i++)
      t = mintPreviewToken(key, { ...claims, version: "b".repeat(64 + i + 1) });
    const [p, payload, mac] = partsOf(t);
    expect(readPreviewToken(key, t, justBefore)).not.toBeNull();
    const macOther = respell(mac);
    const payloadOther = respell(payload);
    expect(macOther).not.toBeNull();
    expect(payloadOther).not.toBeNull();
    expect(readPreviewToken(key, `${p}.${payload}.${macOther}`, justBefore)).toBeNull();
    expect(readPreviewToken(key, `${p}.${payloadOther}.${mac}`, justBefore)).toBeNull();
    // Standard base64 padding is not the canonical spelling either.
    expect(readPreviewToken(key, `${p}.${payload}.${mac}=`, justBefore)).toBeNull();
  });

  it("another key reads null", () => {
    expect(readPreviewToken(previewKey(randomBytes(32).toString("base64")), token, justBefore)).toBeNull();
  });

  it("another prefix reads null", () => {
    const [, payload, mac] = partsOf(token);
    expect(readPreviewToken(key, `fpv2.${payload}.${mac}`, justBefore)).toBeNull();
    expect(readPreviewToken(key, `.${payload}.${mac}`, justBefore)).toBeNull();
  });

  it("two or four parts read null", () => {
    const [p, payload, mac] = partsOf(token);
    expect(readPreviewToken(key, `${p}.${payload}`, justBefore)).toBeNull();
    expect(readPreviewToken(key, `${p}.${payload}.${mac}.x`, justBefore)).toBeNull();
    expect(readPreviewToken(key, `${p}.${payload}.${mac}.`, justBefore)).toBeNull();
    expect(readPreviewToken(key, "", justBefore)).toBeNull();
  });

  it("a token over 4096 characters reads null, even when it verifies", () => {
    const long = mintPreviewToken(key, { ...claims, version: "v".repeat(3200) });
    expect(long.length).toBeGreaterThan(4096);
    expect(readPreviewToken(key, long, justBefore)).toBeNull();
    const fits = mintPreviewToken(key, { ...claims, version: "v".repeat(2000) });
    expect(fits.length).toBeLessThanOrEqual(4096);
    expect(readPreviewToken(key, fits, justBefore)).not.toBeNull();
  });

  it("a payload that is not the five-field array, or whose ref fails FileRef, reads null", () => {
    const { organizationId: o, userId: u, ref, version: v } = claims;
    const bad: unknown[] = [
      {},
      "x",
      [o, u, ref, v],
      [o, u, ref, v, EXP, "extra"],
      [1, u, ref, v, EXP],
      [o, null, ref, v, EXP],
      [o, u, ref, 7, EXP],
      [o, u, ref, v, String(EXP)],
      [o, u, ref, v, EXP + 0.5],
      [o, u, { root: "attachment" }, v, EXP],
      [o, u, { root: "attachment", attachmentId: "not-a-uuid" }, v, EXP],
      [o, u, { root: "attachment", attachmentId: randomUUID(), extra: 1 }, v, EXP],
      [o, u, { root: "sandbox", agentId: randomUUID(), path: "../etc/passwd" }, v, EXP],
      [o, u, { root: "sandbox", agentId: randomUUID(), path: "/abs.html" }, v, EXP],
      [o, u, { root: "nope", id: randomUUID() }, v, EXP],
    ];
    for (const fields of bad)
      expect(readPreviewToken(key, signed(fields), justBefore), JSON.stringify(fields)).toBeNull();
    // A signed payload that is not JSON at all.
    expect(readPreviewToken(key, signedText("not json"), justBefore)).toBeNull();
    expect(readPreviewToken(key, signedText(""), justBefore)).toBeNull();
    // The well-formed control signs and reads.
    expect(readPreviewToken(key, signed([o, u, ref, v, EXP]), justBefore)).toEqual(claims);
  });

  it("expires at exp exactly and after it; one second before it reads the claims", () => {
    expect(readPreviewToken(key, token, new Date(EXP * 1000))).toBe("expired");
    expect(readPreviewToken(key, token, new Date(EXP * 1000 + 60_000))).toBe("expired");
    expect(readPreviewToken(key, token, justBefore)).toEqual(claims);
    // A forged token past its expiry is still just invalid: expiry is read only after the mac verified.
    const [p, payload, mac] = partsOf(token);
    expect(readPreviewToken(key, `${p}.${payload}.${flip(mac)}`, new Date(EXP * 1000 + 60_000))).toBeNull();
  });

  it("previewKey is HKDF of the encryption key with its own info", () => {
    expect(PREVIEW_KEY_INFO).toBe("ocw.file-preview.v1");
    const a = previewKey(KEY_B64);
    expect(a).toHaveLength(32);
    expect(previewKey(KEY_HEX).equals(a)).toBe(true);
    expect(previewKey(` ${KEY_B64} `).equals(a)).toBe(true);
    expect(a.equals(itemKeySecret(KEY_B64))).toBe(false);
    expect(a.equals(RAW)).toBe(false);
    expect(() => previewKey("too-short")).toThrow();
    expect(() => previewKey(randomBytes(16).toString("base64"))).toThrow();
  });
});
