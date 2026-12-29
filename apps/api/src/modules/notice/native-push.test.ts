import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { nativeReference } from "../../config/native-push";
import type { SecretStore } from "../../lib/secret-store";
import { fixedPayload, nativeCapabilities, nativeOutcome } from "./native-push";

const title = "Tandem",
  body = "Open the app to check your inbox.";
it("accepts only an optional operator SecretReference, without platform endpoints or inline key data", () => {
  const ref = { provider: "env", key: "OCW_NATIVE_APNS_SIGNER" };
  expect(nativeReference.parse(undefined)).toBeUndefined();
  expect(nativeReference.parse("")).toBeUndefined();
  expect(nativeReference.parse(JSON.stringify(ref))).toEqual(ref);
  const file = { provider: "file", path: "/run/secrets/apple" };
  expect(nativeReference.parse(JSON.stringify(file))).toEqual(file);
  for (const value of [
    "secret",
    JSON.stringify({ token: "do not inline" }),
    JSON.stringify({ ...ref, key: "../wrong" }),
    JSON.stringify({ ...ref, host: "http://example.invalid" }),
    JSON.stringify({ provider: "db", secretId: "other", organizationId: "other" }),
  ]) {
    expect(nativeReference.safeParse(value).success).toBe(false);
  }
});
it("never includes any event data, actions, badge, resource identifier or URL in either notification", () => {
  const token = "device-" + "a".repeat(80);
  expect(fixedPayload("ios", token)).toEqual({ aps: { alert: { title, body } } });
  expect(fixedPayload("android", token)).toEqual({
    message: {
      token,
      notification: { title, body },
      android: { ttl: "0s", notification: { channel_id: "ocw-inbox" } },
    },
  });
});
it("recognizes only explicit provider rejection and never assumes that an ambiguous request was lost", () => {
  expect(nativeOutcome("ios", 200, "")).toBe("accepted");
  expect(nativeOutcome("android", 200, '{"name":"projects/project-7/messages/123"}')).toBe("accepted");
  expect(nativeOutcome("ios", 410, '{"reason":"Unregistered"}')).toBe("gone");
  expect(nativeOutcome("ios", 400, '{"reason":"BadDeviceToken"}')).toBe("gone");
  expect(nativeOutcome("ios", 403, '{"reason":"ExpiredProviderToken"}')).toBe("failed");
  expect(
    nativeOutcome(
      "android",
      404,
      '{"error":{"details":[{"@type":"type.googleapis.com/google.firebase.fcm.v1.FcmError","errorCode":"UNREGISTERED"}]}}',
    ),
  ).toBe("gone");
  for (const platform of ["ios", "android"] as const) {
    expect(nativeOutcome(platform, 429, "")).toBe("retry");
    expect(nativeOutcome(platform, 503, "")).toBe("retry");
    expect(nativeOutcome(platform, 404, '{"reason":"unverified"}')).toBe("failed");
    expect(nativeOutcome(platform, 307, "")).toBe("failed");
  }
  expect(nativeOutcome("android", 200, "not a provider response")).toBe("unknown");
});

describe("operator capability", () => {
  const privateKey = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
    .privateKey.export({ format: "pem", type: "pkcs8" })
    .toString();
  const apns = {
    teamId: "AAAAAAAAAA",
    keyId: "BBBBBBBBBB",
    environment: "production",
    appId: "dev.ocw.mobile",
    privateKey,
  };
  const reference = { provider: "env" as const, key: "OCW_NATIVE_SIGNER" };
  const env = {
    NODE_ENV: "production" as const,
    OCW_TEST_ROUTES: "off" as const,
    OCW_NATIVE_APNS: reference,
  };
  const store = (value: unknown): SecretStore => ({ resolveSync: () => JSON.stringify(value) });
  it("defaults to disabled, re-reads rotated material and scopes each provider to its intended application", () => {
    const missing = { ios: null, android: null };
    expect(nativeCapabilities({ ...env, OCW_NATIVE_APNS: undefined }, store(apns))).toEqual(missing);
    expect(nativeCapabilities(env, store(apns))).toEqual({ ios: "production", android: null });
    for (const change of [
      { teamId: "1" },
      { keyId: "/" },
      { environment: "sandbox" },
      { appId: "dev.ocw.mobile.synthetic" },
      { privateKey: "not a key" },
      { host: "example.invalid" },
    ])
      expect(nativeCapabilities(env, store({ ...apns, ...change }))).toEqual(missing);
    expect(
      nativeCapabilities(env, {
        resolveSync: () => {
          throw new Error("private error");
        },
      }),
    ).toEqual(missing);
  });
});
