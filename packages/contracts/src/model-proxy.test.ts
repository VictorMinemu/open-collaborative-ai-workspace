import { describe, expect, it } from "vitest";
import {
  MODEL_PROXY_PATH,
  MODEL_PROXY_PROVIDER_OF_RUNTIME,
  MODEL_PROXY_RENEW_BEFORE_MS,
  MODEL_PROXY_TOKEN_AUDIENCE,
  MODEL_PROXY_TOKEN_TTL_SECONDS,
  ModelProxyCredential,
  ModelProxyProvider,
  ModelProxyTokenClaims,
  ModelProxyUse,
  modelProxyBaseUrl,
} from "./model-proxy";
import { DEVICE_TOKEN_AUDIENCE, DeviceTokenClaims } from "./permissions";

// Token-shaped values are assembled at runtime so no credential-shaped literal sits whole in the repository.
const fake = (...parts: string[]) => parts.join("");
const JWT_LIKE = fake(
  "eyJhbGciOiJFZERTQSJ9",
  ".",
  "eyJ0eXAiOiJtb2RlbF9wcm94eSJ9",
  ".",
  "c2lnbmF0dXJlX2J5dGVz",
);

const SESSION_ID = "0199f0a0-0000-7000-8000-0000000000c3";
const ORG_ID = "0199f0a0-0000-7000-8000-0000000000e5";
const DEVICE_ID = "0199f0a0-0000-7000-8000-0000000000f6";
const JTI = "0199f0a0-0000-4000-8000-000000000a07";
const AT = "2026-12-08T10:00:00.000Z";

const claims = {
  sub: SESSION_ID,
  org: ORG_ID,
  dev: DEVICE_ID,
  rt: "codex",
  use: "session",
  typ: "model_proxy",
  jti: JTI,
  iat: 1_796_000_000,
  exp: 1_796_043_200,
  iss: "https://ocw.example.com",
  aud: MODEL_PROXY_TOKEN_AUDIENCE,
} as const;

describe("model proxy constants", () => {
  it("names a distinct audience, a 12 h TTL and a 4 h renewal window", () => {
    expect(MODEL_PROXY_TOKEN_AUDIENCE).toBe("ocw:model-proxy");
    expect(MODEL_PROXY_TOKEN_AUDIENCE).not.toBe(DEVICE_TOKEN_AUDIENCE);
    expect(MODEL_PROXY_TOKEN_TTL_SECONDS).toBe(43_200);
    expect(MODEL_PROXY_RENEW_BEFORE_MS).toBe(4 * 3_600_000);
    expect(MODEL_PROXY_RENEW_BEFORE_MS).toBeLessThan(MODEL_PROXY_TOKEN_TTL_SECONDS * 1000);
    expect(MODEL_PROXY_PATH).toBe("/api/v1/model-proxy");
  });

  it("maps each runtime to its upstream provider", () => {
    expect(MODEL_PROXY_PROVIDER_OF_RUNTIME["claude-code"]).toBe("anthropic");
    expect(MODEL_PROXY_PROVIDER_OF_RUNTIME.codex).toBe("openai");
    expect(ModelProxyProvider.options).toEqual(["anthropic", "openai"]);
    expect(ModelProxyUse.options).toEqual(["session", "catalog"]);
  });
});

describe("ModelProxyTokenClaims", () => {
  it("parses a session and a catalog credential's claims", () => {
    expect(ModelProxyTokenClaims.parse(claims)).toEqual(claims);
    expect(
      ModelProxyTokenClaims.safeParse({ ...claims, sub: DEVICE_ID, rt: "claude-code", use: "catalog" })
        .success,
    ).toBe(true);
  });

  it("never accepts a device token payload, and a device token never accepts a proxy payload", () => {
    const device = {
      sub: DEVICE_ID,
      org: ORG_ID,
      typ: "device",
      iat: claims.iat,
      exp: claims.exp,
      iss: claims.iss,
      aud: DEVICE_TOKEN_AUDIENCE,
    };
    expect(DeviceTokenClaims.safeParse(device).success).toBe(true);
    expect(ModelProxyTokenClaims.safeParse(device).success).toBe(false);
    expect(ModelProxyTokenClaims.safeParse({ ...claims, typ: "device" }).success).toBe(false);
    expect(ModelProxyTokenClaims.safeParse({ ...claims, aud: DEVICE_TOKEN_AUDIENCE }).success).toBe(false);
    expect(DeviceTokenClaims.safeParse(claims).success).toBe(false);
  });

  it("refuses an unknown use, an unknown runtime and an extra claim", () => {
    expect(ModelProxyTokenClaims.safeParse({ ...claims, use: "admin" }).success).toBe(false);
    expect(ModelProxyTokenClaims.safeParse({ ...claims, rt: "opencode" }).success).toBe(false);
    expect(ModelProxyTokenClaims.safeParse({ ...claims, scope: "all" }).success).toBe(false);
    expect(ModelProxyTokenClaims.safeParse({ ...claims, jti: "not-a-uuid" }).success).toBe(false);
  });
});

describe("modelProxyBaseUrl", () => {
  it("builds the Anthropic and OpenAI base URLs from the server URL", () => {
    expect(modelProxyBaseUrl("https://ocw.example.com", "anthropic")).toBe(
      "https://ocw.example.com/api/v1/model-proxy/anthropic",
    );
    expect(modelProxyBaseUrl("https://ocw.example.com/", "openai")).toBe(
      "https://ocw.example.com/api/v1/model-proxy/openai/v1",
    );
    expect(modelProxyBaseUrl("http://localhost:3001", "anthropic")).toBe(
      "http://localhost:3001/api/v1/model-proxy/anthropic",
    );
  });

  it("keeps a path prefix without a double slash and drops a query or fragment", () => {
    expect(modelProxyBaseUrl("https://h.example/ocw/", "openai")).toBe(
      "https://h.example/ocw/api/v1/model-proxy/openai/v1",
    );
    expect(modelProxyBaseUrl("https://h.example/ocw", "anthropic")).toBe(
      "https://h.example/ocw/api/v1/model-proxy/anthropic",
    );
    expect(modelProxyBaseUrl("https://h.example/ocw/?x=1#y", "anthropic")).toBe(
      "https://h.example/ocw/api/v1/model-proxy/anthropic",
    );
  });

  it("throws on a scheme other than http or https, and on a non-URL", () => {
    expect(() => modelProxyBaseUrl("ftp://h.example", "openai")).toThrow();
    expect(() => modelProxyBaseUrl("file:///etc", "openai")).toThrow();
    expect(() => modelProxyBaseUrl("not a url", "anthropic")).toThrow();
  });
});

describe("ModelProxyCredential", () => {
  it("parses a token and its expiry; refuses a short token, a missing expiry and an extra key", () => {
    expect(ModelProxyCredential.parse({ token: JWT_LIKE, expiresAt: AT })).toEqual({
      token: JWT_LIKE,
      expiresAt: AT,
    });
    expect(ModelProxyCredential.safeParse({ token: "short", expiresAt: AT }).success).toBe(false);
    expect(ModelProxyCredential.safeParse({ token: "x".repeat(4097), expiresAt: AT }).success).toBe(false);
    expect(ModelProxyCredential.safeParse({ token: JWT_LIKE }).success).toBe(false);
    expect(
      ModelProxyCredential.safeParse({ token: JWT_LIKE, expiresAt: AT, accountId: SESSION_ID }).success,
    ).toBe(false);
  });
});
