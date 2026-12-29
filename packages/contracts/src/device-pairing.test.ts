import { describe, expect, it } from "vitest";
import { EnrollDeviceRequest, EnrollDeviceResponse } from "./device";
import {
  ApprovePairingRequest,
  DEVICE_CODE_GRANT_TYPE,
  DenyPairingRequest,
  formatUserCode,
  normalizeUserCode,
  PAIRING_INTERVAL_SECONDS,
  PAIRING_SLOW_DOWN_STEP_SECONDS,
  PAIRING_TTL_SECONDS,
  PairingErrorCode,
  PairingLookupRequest,
  PairingRequestView,
  PairingTokenRequest,
  PairingTokenResponse,
  StartPairingRequest,
  StartPairingResponse,
  USER_CODE_ALPHABET,
  USER_CODE_LENGTH,
} from "./device-pairing";
import { enrollment } from "./device-proof-vectors.test-fixture";

const DEVICE_ID = "0199f0a0-0000-7000-8000-000000000001";
const ORG_ID = "0199f0a0-0000-7000-8000-000000000002";
const DEVICE_CODE = "x".repeat(43);

describe("user codes (07.12, D-03)", () => {
  it("are 8 Crockford base32 symbols: 32 distinct, none of I, L, O, U, exactly 40 bits", () => {
    expect(USER_CODE_ALPHABET).toHaveLength(32);
    expect(new Set(USER_CODE_ALPHABET).size).toBe(32);
    for (const ambiguous of ["I", "L", "O", "U"]) expect(USER_CODE_ALPHABET).not.toContain(ambiguous);
    expect(Math.log2(USER_CODE_ALPHABET.length) * USER_CODE_LENGTH).toBe(40);
  });

  it.each([
    ["abcd-efgh", "ABCDEFGH"],
    ["ABCD EFGH", "ABCDEFGH"],
    [" ABCDEFGH ", "ABCDEFGH"],
    ["0OIL-1234", "00111234"],
    ["oil0 1234", "01101234"],
    ["  abcd - efgh\u00a0", "ABCDEFGH"],
    ["ABCD\u2013EFGH", "ABCDEFGH"],
    ["ABCD\u2011EFGH", "ABCDEFGH"],
  ])("normalizes %j to %j", (typed, canonical) => {
    expect(normalizeUserCode(typed)).toBe(canonical);
  });

  it.each(["ABCU-EFGH", "ABC-DEF", "ABCDEFGHJ", "ABCD_EFGH!", "", "ABCD-ÉFGH"])("refuses %j", (typed) => {
    expect(normalizeUserCode(typed)).toBeNull();
  });

  it("formats a canonical code as XXXX-XXXX", () => {
    expect(formatUserCode("ABCDEFGH")).toBe("ABCD-EFGH");
  });

  it("times pending requests: 10 minutes, poll every 5 s, slow down by 5 s", () => {
    expect([PAIRING_TTL_SECONDS, PAIRING_INTERVAL_SECONDS, PAIRING_SLOW_DOWN_STEP_SECONDS]).toEqual([
      600, 5, 5,
    ]);
  });
});

describe("pairing requests and answers (07.12, D-03, RFC 8628)", () => {
  it("StartPairingRequest takes a name, a platform and an optional runtime version, nothing else", () => {
    expect(StartPairingRequest.parse({ name: " build-01 ", platform: "linux" })).toEqual({
      name: "build-01",
      platform: "linux",
    });
    expect(
      StartPairingRequest.safeParse({ name: "build-01", platform: "linux", runtimeVersion: "0.1.0" }).success,
    ).toBe(true);
    expect(StartPairingRequest.safeParse({ name: "build-01", platform: "linux", extra: 1 }).success).toBe(
      false,
    );
    expect(StartPairingRequest.safeParse({ name: "n".repeat(81), platform: "linux" }).success).toBe(false);
    expect(StartPairingRequest.safeParse({ name: "build-01", platform: "freebsd" }).success).toBe(false);
  });

  it("StartPairingResponse carries the formatted code and both verification links", () => {
    const answer = {
      deviceCode: DEVICE_CODE,
      userCode: "ABCD-EFGH",
      verificationUri: "https://ocw.example.com/settings/devices?add=server",
      verificationUriComplete: "https://ocw.example.com/settings/devices?pair=ABCD-EFGH",
      expiresIn: 600,
      interval: 5,
    };
    expect(StartPairingResponse.parse(answer)).toEqual(answer);
    expect(StartPairingResponse.safeParse({ ...answer, userCode: "ABCDEFGH" }).success).toBe(false);
    expect(StartPairingResponse.safeParse({ ...answer, userCode: "ABCU-EFGH" }).success).toBe(false);
  });

  it("accepts only the three RFC 8628 token fields and a canonical device code", () => {
    const form = {
      client_id: enrollment.clientId,
      device_code: enrollment.nonce,
      grant_type: DEVICE_CODE_GRANT_TYPE,
    };
    expect(PairingTokenRequest.parse(form)).toEqual(form);
    for (const invalid of [
      { deviceCode: DEVICE_CODE },
      { ...form, device_code: "x".repeat(31) },
      { ...form, userCode: "ABCD-EFGH" },
      { ...form, grant_type: "device_code" },
      { ...form, client_id: "" },
    ])
      expect(PairingTokenRequest.safeParse(invalid).success).toBe(false);
  });

  it("lookup, approve and deny take a typed code; a U is refused", () => {
    expect(PairingLookupRequest.safeParse({ userCode: "abcd efgh" }).success).toBe(true);
    expect(ApprovePairingRequest.safeParse({ userCode: "ABCD-EFGH", name: "build-01" }).success).toBe(true);
    expect(ApprovePairingRequest.safeParse({ userCode: "ABCU-EFGH", name: "build-01" }).success).toBe(false);
    expect(ApprovePairingRequest.safeParse({ userCode: "ABCD-EFGH", name: "" }).success).toBe(false);
    expect(DenyPairingRequest.safeParse({ userCode: "ABCD-EFGH", name: "x" }).success).toBe(false);
  });

  it("PairingErrorCode accepts the four RFC 8628 names only", () => {
    expect(PairingErrorCode.options).toEqual([
      "authorization_pending",
      "slow_down",
      "access_denied",
      "expired_token",
    ]);
    expect(PairingErrorCode.safeParse("invalid_grant").success).toBe(false);
  });

  it("PairingRequestView never needs the device code", () => {
    const view = {
      userCode: "ABCD-EFGH",
      name: "build-01",
      platform: "linux",
      runtimeVersion: "0.1.0",
      requestIp: "203.0.113.7",
      requestedAt: "2026-10-29T10:00:00.000Z",
      expiresAt: "2026-10-29T10:10:00.000Z",
    };
    expect(PairingRequestView.parse(view)).toEqual(view);
    expect(PairingRequestView.safeParse({ ...view, runtimeVersion: null, requestIp: null }).success).toBe(
      true,
    );
  });
});

describe("signed enrollment responses", () => {
  const today = { deviceId: DEVICE_ID, organizationId: ORG_ID, deviceToken: "ocwd_token" };

  it("accepts an owner code only for a new public key and one client", () => {
    const input = {
      code: "abcd efgh",
      client_id: enrollment.clientId,
      public_key: enrollment.nonce,
      intent: "new",
      name: "build-01",
      platform: "linux",
    };
    expect(EnrollDeviceRequest.parse(input)).toEqual(input);
    for (const changed of [
      { public_key: undefined },
      { intent: "upgrade" },
      { code: "INVALID" },
      { device_id: DEVICE_ID },
      { client_id: "" },
      { public_key: "short" },
    ])
      expect(EnrollDeviceRequest.safeParse({ ...input, ...changed }).success).toBe(false);
  });

  it("starts review without a device credential or an unverified owner name", () => {
    const pending = {
      device_code: enrollment.nonce,
      user_code: "ABCD-EFGH",
      verification_uri: "https://ocw.example.com/settings/devices?add=server",
      expires_in: 600,
      interval: 5,
    };
    expect(EnrollDeviceResponse.parse(pending)).toEqual(pending);
    for (const invalid of [
      today,
      {
        ...today,
        name: "build-01",
        webUrl: "https://ocw.example.com",
        organizationName: "Acme",
        ownerName: "Ada",
      },
      { ...pending, deviceToken: today.deviceToken },
      { ...pending, verification_uri: "not a url" },
      { ...pending, ownerName: "Ada" },
    ])
      expect(EnrollDeviceResponse.safeParse(invalid).success).toBe(false);
  });

  it("limits a successful poll to a short-lived grant and a signing challenge", () => {
    const answer = {
      access_token: `ocwb_${enrollment.nonce}`,
      token_type: "Bearer",
      expires_in: 30,
      device_id: DEVICE_ID,
      challenge: enrollment,
    };
    expect(PairingTokenResponse.parse(answer)).toEqual(answer);
    for (const invalid of [
      today,
      { ...answer, deviceToken: today.deviceToken },
      { ...answer, access_token: today.deviceToken },
      { ...answer, expires_in: 61 },
      { ...answer, expires_in: 0 },
      { ...answer, challenge: undefined },
    ])
      expect(PairingTokenResponse.safeParse(invalid).success).toBe(false);
  });
});
