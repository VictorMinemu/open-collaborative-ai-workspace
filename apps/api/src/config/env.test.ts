import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FX_SOURCE_URLS } from "@ocw/contracts";
import { afterAll, describe, expect, it, vi } from "vitest";
import { platformHostsFromEnv } from "../lib/egress";
import type { OpenBaoConfig, OpenBaoReference } from "../lib/openbao";
import { OpenBaoError } from "../lib/openbao";
import { createEnvFileSecretStore, MissingSecretError, type SecretStore } from "../lib/secret-store";
import { createObjectStorage } from "../modules/artifact/storage";
import { fxSourceUrls } from "../modules/hr/fx";
import {
  EnvError,
  fastifyTrustProxy,
  loadConfig,
  loadEnv,
  OPENBAO_ALLOWED,
  SignInRatePerMinute,
  SKILL_IMPORT_MAX_BYTES,
} from "./env";

describe("OCW_SIGNIN_RATE_LIMIT_PER_MINUTE", () => {
  it("defaults to 30 sign-ins per minute (production brake)", () => {
    expect(SignInRatePerMinute.parse(undefined)).toBe(30);
  });

  it("accepts a raised value for test harnesses and rejects nonsense", () => {
    expect(SignInRatePerMinute.parse("600")).toBe(600);
    expect(SignInRatePerMinute.safeParse("0").success).toBe(false);
    expect(SignInRatePerMinute.safeParse("abc").success).toBe(false);
  });
});

describe("optional native alert configuration", () => {
  const base = {
    DATABASE_URL: "postgres://app:x@localhost:5432/ocw",
    AUTH_DATABASE_URL: "postgres://auth:x@localhost:5432/ocw",
    REDIS_URL: "redis://localhost:6379",
    BETTER_AUTH_SECRET: "b".repeat(32),
    OCW_SETUP_TOKEN: "s".repeat(16),
    OCW_ENCRYPTION_KEY: "a".repeat(64),
  };

  it("leaves both providers off and passes only references supported by the application secret store", () => {
    const env = loadEnv(base);
    expect(env.OCW_NATIVE_APNS).toBeUndefined();
    expect(env.OCW_NATIVE_FCM).toBeUndefined();
    const apns = { provider: "file", path: "/run/secrets/apns" };
    const fcm = { provider: "env", key: "OCW_ANDROID_SIGNER" };
    expect(
      loadEnv({ ...base, OCW_NATIVE_APNS: JSON.stringify(apns), OCW_NATIVE_FCM: JSON.stringify(fcm) }),
    ).toMatchObject({ OCW_NATIVE_APNS: apns, OCW_NATIVE_FCM: fcm });
    for (const value of [
      { provider: "openbao", mount: "secret", path: "ocw/alerts", field: "apple" },
      { provider: "db", secretId: "not-an-operator-reference" },
      { privateKey: "accidental-inline-material" },
      { ...fcm, endpoint: "https://other.invalid" },
    ]) {
      const config = () => loadEnv({ ...base, OCW_NATIVE_APNS: JSON.stringify(value) });
      expect(config).toThrow(/OCW_NATIVE_APNS/);
      expect(config).not.toThrow(/accidental-inline-material/);
    }
  });
});

describe("object storage (OCW_S3_*, P-10)", () => {
  const base = {
    DATABASE_URL: "postgres://app:x@localhost:5432/ocw",
    AUTH_DATABASE_URL: "postgres://auth:x@localhost:5432/ocw",
    REDIS_URL: "redis://localhost:6379",
    BETTER_AUTH_SECRET: "b".repeat(32),
    OCW_SETUP_TOKEN: "s".repeat(16),
    OCW_ENCRYPTION_KEY: "a".repeat(64),
  };

  it("loads without any OCW_S3_* and leaves storage unconfigured", () => {
    const env = loadEnv(base);
    expect(env.OCW_S3_ENDPOINT).toBeNull();
    expect(env.OCW_S3_PUBLIC_URL).toBeNull();
    expect(env.OCW_S3_ACCESS_KEY_ID).toBeNull();
    expect(env.OCW_S3_BUCKET).toBe("ocw-attachments");
    expect(env.OCW_S3_REGION).toBe("garage");
    expect(env.OCW_ATTACHMENT_MAX_BYTES).toBe(26214400);
    expect(createObjectStorage(env, createEnvFileSecretStore({}))).toBeNull();
  });

  it("compose's empty values mean unset", () => {
    const env = loadEnv({
      ...base,
      OCW_S3_ENDPOINT: "",
      OCW_S3_PUBLIC_URL: "",
      OCW_S3_BUCKET: "",
      OCW_S3_REGION: "",
      OCW_S3_ACCESS_KEY_ID: "",
      OCW_ATTACHMENT_MAX_BYTES: "",
    });
    expect(env.OCW_S3_ENDPOINT).toBeNull();
    expect(env.OCW_S3_BUCKET).toBe("ocw-attachments");
    expect(env.OCW_ATTACHMENT_MAX_BYTES).toBe(26214400);
  });

  it("OCW_S3_PUBLIC_URL defaults to OCW_S3_ENDPOINT", () => {
    const env = loadEnv({ ...base, OCW_S3_ENDPOINT: "http://garage:3900" });
    expect(env.OCW_S3_PUBLIC_URL).toBe("http://garage:3900");
    const two = loadEnv({
      ...base,
      OCW_S3_ENDPOINT: "http://garage:3900",
      OCW_S3_PUBLIC_URL: "http://localhost:3900",
    });
    expect(two.OCW_S3_PUBLIC_URL).toBe("http://localhost:3900");
  });

  it("storage is configured only with endpoint, key id and the secret (never part of Env)", () => {
    const env = loadEnv({ ...base, OCW_S3_ENDPOINT: "http://garage:3900", OCW_S3_ACCESS_KEY_ID: "GK0123" });
    expect(createObjectStorage(env, createEnvFileSecretStore({}))).toBeNull();
    const storage = createObjectStorage(
      env,
      createEnvFileSecretStore({ OCW_S3_SECRET_ACCESS_KEY: "x".repeat(64) }),
    );
    expect(storage?.bucket).toBe("ocw-attachments");
    expect(JSON.stringify(env)).not.toContain("x".repeat(64));
  });

  it("OCW_ATTACHMENT_MAX_BYTES above 1 GiB is rejected", () => {
    expect(loadEnv({ ...base, OCW_ATTACHMENT_MAX_BYTES: String(1024 ** 3) }).OCW_ATTACHMENT_MAX_BYTES).toBe(
      1024 ** 3,
    );
    expect(() => loadEnv({ ...base, OCW_ATTACHMENT_MAX_BYTES: String(1024 ** 3 + 1) })).toThrow(EnvError);
    expect(() => loadEnv({ ...base, OCW_S3_ENDPOINT: "not a url" })).toThrow(EnvError);
  });
});

describe("AI chat variables (P-12)", () => {
  const base = {
    DATABASE_URL: "postgres://app:x@localhost:5432/ocw",
    AUTH_DATABASE_URL: "postgres://auth:x@localhost:5432/ocw",
    REDIS_URL: "redis://localhost:6379",
    BETTER_AUTH_SECRET: "b".repeat(32),
    OCW_SETUP_TOKEN: "s".repeat(16),
    OCW_ENCRYPTION_KEY: "a".repeat(64),
  };

  it("defaults: no ChatGPT overrides, AI mock/SearXNG follow the cell-facing values, 30 sends per minute", () => {
    const env = loadEnv(base);
    expect(env.OCW_CHATGPT_API_BASE_URL).toBeNull();
    expect(env.OCW_CHATGPT_AUTH_BASE_URL).toBeNull();
    expect(env.OCW_AI_MOCK_BASE_URL).toBe("http://fake-model:18999/v1");
    expect(env.OCW_AI_SEARXNG_URL).toBeNull();
    expect(env.OCW_AI_SEND_RATE_LIMIT_PER_MINUTE).toBe(30);
    expect(env.OCW_AI_TITLE_TIMEOUT_MS).toBe(20_000);
  });

  it("AI mock and SearXNG fall back to OCW_MOCK_MODEL_BASE_URL and OCW_SEARXNG_URL; empty means unset", () => {
    const env = loadEnv({
      ...base,
      OCW_MOCK_MODEL_BASE_URL: "http://fake:1/v1",
      OCW_SEARXNG_URL: "http://searxng:8080",
      OCW_CHATGPT_API_BASE_URL: "",
      OCW_AI_MOCK_BASE_URL: "",
      OCW_AI_SEARXNG_URL: "",
    });
    expect(env.OCW_AI_MOCK_BASE_URL).toBe("http://fake:1/v1");
    expect(env.OCW_AI_SEARXNG_URL).toBe("http://searxng:8080");
    expect(env.OCW_CHATGPT_API_BASE_URL).toBeNull();
  });

  it("explicit values win over the fallbacks", () => {
    const env = loadEnv({
      ...base,
      OCW_CHATGPT_API_BASE_URL: "http://127.0.0.1:4291/v1",
      OCW_CHATGPT_AUTH_BASE_URL: "http://127.0.0.1:4291",
      OCW_AI_MOCK_BASE_URL: "http://127.0.0.1:4291/v1",
      OCW_AI_SEARXNG_URL: "http://127.0.0.1:4291",
      OCW_AI_SEND_RATE_LIMIT_PER_MINUTE: "600",
      OCW_AI_TITLE_TIMEOUT_MS: "1500",
    });
    expect(env.OCW_CHATGPT_API_BASE_URL).toBe("http://127.0.0.1:4291/v1");
    expect(env.OCW_CHATGPT_AUTH_BASE_URL).toBe("http://127.0.0.1:4291");
    expect(env.OCW_AI_MOCK_BASE_URL).toBe("http://127.0.0.1:4291/v1");
    expect(env.OCW_AI_SEARXNG_URL).toBe("http://127.0.0.1:4291");
    expect(env.OCW_AI_SEND_RATE_LIMIT_PER_MINUTE).toBe(600);
    expect(env.OCW_AI_TITLE_TIMEOUT_MS).toBe(1_500);
  });

  it("rejects a bad URL and an out-of-range send limit", () => {
    expect(() => loadEnv({ ...base, OCW_CHATGPT_API_BASE_URL: "not a url" })).toThrow(EnvError);
    expect(() => loadEnv({ ...base, OCW_AI_SEND_RATE_LIMIT_PER_MINUTE: "0" })).toThrow(EnvError);
    expect(() => loadEnv({ ...base, OCW_AI_SEND_RATE_LIMIT_PER_MINUTE: "10001" })).toThrow(EnvError);
  });

  it("production refuses either ChatGPT override (test-only, T-05-02-07)", () => {
    for (const name of ["OCW_CHATGPT_API_BASE_URL", "OCW_CHATGPT_AUTH_BASE_URL"]) {
      expect(() => loadEnv({ ...base, NODE_ENV: "production", [name]: "http://127.0.0.1:1" })).toThrow(
        new RegExp(name),
      );
      expect(loadEnv({ ...base, NODE_ENV: "development", [name]: "http://127.0.0.1:1" })).toBeTruthy();
    }
    expect(loadEnv({ ...base, NODE_ENV: "production" }).OCW_CHATGPT_API_BASE_URL).toBeNull();
  });
});

describe("Presidio variables (MEM-05, D-06)", () => {
  const base = {
    DATABASE_URL: "postgres://app:x@localhost:5432/ocw",
    AUTH_DATABASE_URL: "postgres://auth:x@localhost:5432/ocw",
    REDIS_URL: "redis://localhost:6379",
    BETTER_AUTH_SECRET: "b".repeat(32),
    OCW_SETUP_TOKEN: "s".repeat(16),
    OCW_ENCRYPTION_KEY: "a".repeat(64),
  };

  it("defaults: off (no URL), Spanish and English, a 2 s deadline", () => {
    const env = loadEnv(base);
    expect(env.OCW_PRESIDIO_URL).toBeNull();
    expect(env.OCW_PRESIDIO_LANGUAGES).toEqual(["es", "en"]);
    expect(env.OCW_PRESIDIO_TIMEOUT_MS).toBe(2000);
  });

  it("compose's empty values mean the defaults", () => {
    const env = loadEnv({
      ...base,
      OCW_PRESIDIO_URL: "",
      OCW_PRESIDIO_LANGUAGES: "",
      OCW_PRESIDIO_TIMEOUT_MS: "",
    });
    expect(env.OCW_PRESIDIO_URL).toBeNull();
    expect(env.OCW_PRESIDIO_LANGUAGES).toEqual(["es", "en"]);
    expect(env.OCW_PRESIDIO_TIMEOUT_MS).toBe(2000);
  });

  it("accepts a URL with a path, one language, a custom deadline", () => {
    const env = loadEnv({
      ...base,
      OCW_PRESIDIO_URL: "http://presidio:3000/analyzer/",
      OCW_PRESIDIO_LANGUAGES: " EN ",
      OCW_PRESIDIO_TIMEOUT_MS: "500",
    });
    expect(env.OCW_PRESIDIO_URL).toBe("http://presidio:3000/analyzer/");
    expect(env.OCW_PRESIDIO_LANGUAGES).toEqual(["en"]);
    expect(env.OCW_PRESIDIO_TIMEOUT_MS).toBe(500);
  });

  it("refuses an unsupported language, a bad URL and an out-of-range deadline, naming the variable", () => {
    expect(() => loadEnv({ ...base, OCW_PRESIDIO_LANGUAGES: "fr" })).toThrow(/OCW_PRESIDIO_LANGUAGES/);
    expect(() => loadEnv({ ...base, OCW_PRESIDIO_LANGUAGES: "es,fr" })).toThrow(EnvError);
    expect(() => loadEnv({ ...base, OCW_PRESIDIO_URL: "not a url" })).toThrow(/OCW_PRESIDIO_URL/);
    expect(() => loadEnv({ ...base, OCW_PRESIDIO_TIMEOUT_MS: "50" })).toThrow(/OCW_PRESIDIO_TIMEOUT_MS/);
    expect(() => loadEnv({ ...base, OCW_PRESIDIO_TIMEOUT_MS: "10001" })).toThrow(EnvError);
  });
});

describe("dictation variables (07.13.1.1.5, D-01, D-05)", () => {
  const base = {
    DATABASE_URL: "postgres://app:x@localhost:5432/ocw",
    AUTH_DATABASE_URL: "postgres://auth:x@localhost:5432/ocw",
    REDIS_URL: "redis://localhost:6379",
    BETTER_AUTH_SECRET: "b".repeat(32),
    OCW_SETUP_TOKEN: "s".repeat(16),
    OCW_ENCRYPTION_KEY: "a".repeat(64),
  };

  it("defaults: no self-hosted engine, the default multilingual model, 20 dictations a minute, no test override", () => {
    const env = loadEnv(base);
    expect(env.OCW_WHISPER_URL).toBeNull();
    expect(env.OCW_WHISPER_MODEL).toBe("deepdml/faster-whisper-large-v3-turbo-ct2");
    expect(env.OCW_DICTATION_RATE_LIMIT_PER_MINUTE).toBe(20);
    expect(env.OCW_DICTATION_API_BASE_URL).toBeNull();
  });

  it("compose's empty values mean the defaults", () => {
    const env = loadEnv({
      ...base,
      OCW_WHISPER_URL: "",
      OCW_WHISPER_MODEL: "",
      OCW_DICTATION_RATE_LIMIT_PER_MINUTE: "",
      OCW_DICTATION_API_BASE_URL: "",
    });
    expect(env.OCW_WHISPER_URL).toBeNull();
    expect(env.OCW_WHISPER_MODEL).toBe("deepdml/faster-whisper-large-v3-turbo-ct2");
    expect(env.OCW_DICTATION_RATE_LIMIT_PER_MINUTE).toBe(20);
    expect(env.OCW_DICTATION_API_BASE_URL).toBeNull();
  });

  it("accepts the operator's engine URL, another multilingual model and a raised limit", () => {
    const env = loadEnv({
      ...base,
      OCW_WHISPER_URL: "http://whisper:8000",
      OCW_WHISPER_MODEL: "Systran/faster-whisper-large-v3",
      OCW_DICTATION_RATE_LIMIT_PER_MINUTE: "600",
    });
    expect(env.OCW_WHISPER_URL).toBe("http://whisper:8000");
    expect(env.OCW_WHISPER_MODEL).toBe("Systran/faster-whisper-large-v3");
    expect(env.OCW_DICTATION_RATE_LIMIT_PER_MINUTE).toBe(600);
  });

  it("an English-only model fails the boot naming the variable", () => {
    for (const model of ["Systran/faster-whisper-small.en", "Systran/faster-distil-whisper-large-v3"]) {
      expect(() => loadEnv({ ...base, OCW_WHISPER_MODEL: model })).toThrow(
        /OCW_WHISPER_MODEL: must be a multilingual Whisper model \(no \.en, -en, distil, parakeet or moonshine\)/,
      );
    }
  });

  it("OCW_DICTATION_MAX_CONCURRENT: 8 dictations at once per API instance unless the operator says otherwise", () => {
    expect(loadEnv(base).OCW_DICTATION_MAX_CONCURRENT).toBe(8);
    expect(loadEnv({ ...base, OCW_DICTATION_MAX_CONCURRENT: "" }).OCW_DICTATION_MAX_CONCURRENT).toBe(8);
    expect(loadEnv({ ...base, OCW_DICTATION_MAX_CONCURRENT: "2" }).OCW_DICTATION_MAX_CONCURRENT).toBe(2);
    expect(() => loadEnv({ ...base, OCW_DICTATION_MAX_CONCURRENT: "0" })).toThrow(
      /OCW_DICTATION_MAX_CONCURRENT/,
    );
    expect(() => loadEnv({ ...base, OCW_DICTATION_MAX_CONCURRENT: "257" })).toThrow(EnvError);
  });

  it("refuses a bad URL and an out-of-range limit", () => {
    expect(() => loadEnv({ ...base, OCW_WHISPER_URL: "not a url" })).toThrow(/OCW_WHISPER_URL/);
    expect(() => loadEnv({ ...base, OCW_DICTATION_RATE_LIMIT_PER_MINUTE: "0" })).toThrow(EnvError);
    expect(() => loadEnv({ ...base, OCW_DICTATION_RATE_LIMIT_PER_MINUTE: "10001" })).toThrow(EnvError);
  });

  it("OCW_DICTATION_API_BASE_URL is test-only: allowed in development, refused in production", () => {
    const fake = "http://127.0.0.1:4291/v1";
    expect(loadEnv({ ...base, OCW_DICTATION_API_BASE_URL: fake }).OCW_DICTATION_API_BASE_URL).toBe(fake);
    expect(() => loadEnv({ ...base, NODE_ENV: "production", OCW_DICTATION_API_BASE_URL: fake })).toThrow(
      /OCW_DICTATION_API_BASE_URL: is test-only and refused when NODE_ENV is production/,
    );
  });

  it("the self-hosted engine's host is a platform host the egress guard refuses", () => {
    expect(platformHostsFromEnv(loadEnv({ ...base, OCW_WHISPER_URL: "http://whisper:8000" }))).toContain(
      "whisper:8000",
    );
    expect(platformHostsFromEnv(loadEnv(base))).not.toContain("whisper:8000");
  });
});

describe("sandboxd variables (07.8-05, D-11)", () => {
  const base = {
    DATABASE_URL: "postgres://app:x@localhost:5432/ocw",
    AUTH_DATABASE_URL: "postgres://auth:x@localhost:5432/ocw",
    REDIS_URL: "redis://localhost:6379",
    BETTER_AUTH_SECRET: "b".repeat(32),
    OCW_SETUP_TOKEN: "s".repeat(16),
    OCW_ENCRYPTION_KEY: "a".repeat(64),
  };
  const token = "t".repeat(32);

  it("unset or compose-empty: the service is not configured", () => {
    for (const env of [loadEnv(base), loadEnv({ ...base, OCW_SANDBOX_URL: "", OCW_SANDBOX_TOKEN: "" })]) {
      expect(env.OCW_SANDBOX_URL).toBeNull();
      expect(env.OCW_SANDBOX_TOKEN).toBeNull();
    }
  });

  it("both set: the URL and the token (also from a _FILE)", () => {
    const env = loadEnv({ ...base, OCW_SANDBOX_URL: "http://sandboxd:8090", OCW_SANDBOX_TOKEN: token });
    expect(env.OCW_SANDBOX_URL).toBe("http://sandboxd:8090");
    expect(env.OCW_SANDBOX_TOKEN).toBe(token);
    const dir = mkdtempSync(join(tmpdir(), "ocw-sbx-"));
    try {
      writeFileSync(join(dir, "token"), `${token}\n`);
      const fromFile = loadEnv({
        ...base,
        OCW_SANDBOX_URL: "http://sandboxd:8090",
        OCW_SANDBOX_TOKEN_FILE: join(dir, "token"),
      });
      expect(fromFile.OCW_SANDBOX_TOKEN).toBe(token);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a token without a URL is an install with the `sandbox` profile off: not configured, boots (07.8-24)", () => {
    // `pnpm ocw setup` writes the token for every install; the URL is set only when the profile is enabled.
    const env = loadEnv({ ...base, OCW_SANDBOX_URL: "", OCW_SANDBOX_TOKEN: token });
    expect(env.OCW_SANDBOX_URL).toBeNull();
    expect(env.OCW_SANDBOX_TOKEN).toBe(token);
  });

  it("a URL needs a token of at least 32 characters, never the value in the message", () => {
    expect(() => loadEnv({ ...base, OCW_SANDBOX_URL: "http://sandboxd:8090" })).toThrow(/OCW_SANDBOX_TOKEN/);
    const short = "short-sandbox-token";
    let message = "";
    try {
      loadEnv({ ...base, OCW_SANDBOX_URL: "http://sandboxd:8090", OCW_SANDBOX_TOKEN: short });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/OCW_SANDBOX_TOKEN/);
    expect(message).not.toContain(short);
    expect(() => loadEnv({ ...base, OCW_SANDBOX_URL: "not a url", OCW_SANDBOX_TOKEN: token })).toThrow(
      /OCW_SANDBOX_URL/,
    );
  });
});

describe("OCW_TRUST_PROXY (SELF-05, D-18)", () => {
  const base = {
    DATABASE_URL: "postgres://app:x@localhost:5432/ocw",
    AUTH_DATABASE_URL: "postgres://auth:x@localhost:5432/ocw",
    REDIS_URL: "redis://localhost:6379",
    BETTER_AUTH_SECRET: "b".repeat(32),
    OCW_SETUP_TOKEN: "s".repeat(16),
    OCW_ENCRYPTION_KEY: "a".repeat(64),
  };
  const trust = (value?: string) =>
    loadEnv(value === undefined ? base : { ...base, OCW_TRUST_PROXY: value }).OCW_TRUST_PROXY;

  it("defaults to false: X-Forwarded-For is ignored unless configured", () => {
    expect(trust()).toBe(false);
    expect(trust("")).toBe(false);
    expect(trust("false")).toBe(false);
  });

  it("accepts true, a hop count and a list of proxy IPs/CIDRs", () => {
    expect(trust("true")).toBe(true);
    expect(trust("1")).toBe(1);
    expect(trust("2")).toBe(2);
    expect(trust("10.0.0.0/8,127.0.0.1")).toEqual(["10.0.0.0/8", "127.0.0.1"]);
    expect(trust(" 172.16.0.0/12 , ::1 ")).toEqual(["172.16.0.0/12", "::1"]);
  });

  it("rejects anything else, naming the variable", () => {
    for (const bad of ["maybe", "10.0.0.0/33", "300.1.1.1", "-1", "1.5"]) {
      expect(() => trust(bad)).toThrow(EnvError);
      expect(() => trust(bad)).toThrow(/OCW_TRUST_PROXY/);
    }
  });

  it("hands Fastify a hop count as the equivalent trust function (Fastify fails closed on a bare number)", () => {
    const one = fastifyTrustProxy(1);
    expect(typeof one).toBe("function");
    if (typeof one !== "function") throw new Error("unreachable");
    expect(one("10.0.0.5", 0)).toBe(true);
    expect(one("203.0.113.77", 1)).toBe(false);
    expect(fastifyTrustProxy(false)).toBe(false);
    expect(fastifyTrustProxy(true)).toBe(true);
    expect(fastifyTrustProxy(["10.0.0.0/8"])).toEqual(["10.0.0.0/8"]);
  });
});

describe("loadConfig: openbao:// references for the API-only secrets (SELF-02, D-04, D-16)", () => {
  const KEY = Buffer.alloc(32, 7).toString("base64");
  const base = {
    DATABASE_URL: "postgres://app:x@localhost:5432/ocw",
    AUTH_DATABASE_URL: "postgres://auth:x@localhost:5432/ocw",
    REDIS_URL: "redis://localhost:6379",
    BETTER_AUTH_SECRET: "b".repeat(32),
    OCW_SETUP_TOKEN: "s".repeat(16),
    OCW_ENCRYPTION_KEY: "a".repeat(64),
  };
  const bao = {
    OCW_OPENBAO_ADDR: "http://openbao:8200",
    OCW_OPENBAO_ROLE_ID: "role-id",
    OCW_OPENBAO_SECRET_ID: "secret-id",
  };
  const ref = (field: string) => `openbao://secret/ocw/api#${field}`;
  const dir = mkdtempSync(join(tmpdir(), "ocw-load-config-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  /** A stand-in for createOpenBaoSecretStore that serves `values` by field and records how it was called. */
  function stub(values: Record<string, string>) {
    const calls: Array<{ cfg: OpenBaoConfig; refs: OpenBaoReference[] }> = [];
    const create = vi.fn(async (cfg: OpenBaoConfig, refs: OpenBaoReference[]): Promise<SecretStore> => {
      calls.push({ cfg, refs });
      return {
        resolveSync(r) {
          if (r.provider !== "openbao") throw new MissingSecretError("openbao only");
          const v = values[r.field];
          if (v === undefined) throw new MissingSecretError(`${ref(r.field)} not found`);
          return v;
        },
      };
    });
    return { create, calls };
  }

  it("allows exactly the four API-only secrets", () => {
    expect([...OPENBAO_ALLOWED].sort()).toEqual(
      ["BETTER_AUTH_SECRET", "OCW_ENCRYPTION_KEY", "OCW_SETUP_TOKEN", "OCW_SMTP_URL"].sort(),
    );
  });

  it("resolves a reference through OpenBao before validation", async () => {
    const { create, calls } = stub({ OCW_ENCRYPTION_KEY: KEY });
    const env = await loadConfig(
      { ...base, ...bao, OCW_ENCRYPTION_KEY: ref("OCW_ENCRYPTION_KEY") },
      { createOpenBaoStore: create },
    );
    expect(env.OCW_ENCRYPTION_KEY).toBe(KEY);
    expect(env.BETTER_AUTH_SECRET).toBe(base.BETTER_AUTH_SECRET);
    expect(create).toHaveBeenCalledTimes(1);
    expect(calls[0]?.cfg).toEqual({
      addr: "http://openbao:8200",
      roleId: "role-id",
      secretId: "secret-id",
      token: undefined,
    });
    expect(calls[0]?.refs).toEqual([
      { provider: "openbao", mount: "secret", path: "ocw/api", field: "OCW_ENCRYPTION_KEY" },
    ]);
  });

  it("resolves all four, a reference given through NAME_FILE, and the OpenBao secret id from a file", async () => {
    const refFile = join(dir, "auth-ref");
    writeFileSync(refFile, `${ref("BETTER_AUTH_SECRET")}\n`);
    const idFile = join(dir, "secret-id");
    writeFileSync(idFile, "secret-id-from-file\n");
    const { create, calls } = stub({
      BETTER_AUTH_SECRET: "B".repeat(40),
      OCW_ENCRYPTION_KEY: KEY,
      OCW_SETUP_TOKEN: "T".repeat(20),
      OCW_SMTP_URL: "smtp://mail.example.com:587",
    });
    const { BETTER_AUTH_SECRET: _drop, ...rest } = base;
    const env = await loadConfig(
      {
        ...rest,
        OCW_OPENBAO_ADDR: "http://openbao:8200",
        OCW_OPENBAO_ROLE_ID: "role-id",
        OCW_OPENBAO_SECRET_ID_FILE: idFile,
        BETTER_AUTH_SECRET_FILE: refFile,
        OCW_ENCRYPTION_KEY: ref("OCW_ENCRYPTION_KEY"),
        OCW_SETUP_TOKEN: ref("OCW_SETUP_TOKEN"),
        OCW_SMTP_URL: ref("OCW_SMTP_URL"),
      },
      { createOpenBaoStore: create },
    );
    expect(env.BETTER_AUTH_SECRET).toBe("B".repeat(40));
    expect(env.OCW_SETUP_TOKEN).toBe("T".repeat(20));
    expect(env.OCW_SMTP_URL).toBe("smtp://mail.example.com:587");
    expect(calls[0]?.cfg.secretId).toBe("secret-id-from-file");
    expect(calls[0]?.refs).toHaveLength(4);
  });

  it("a token instead of AppRole is passed through (NAME or NAME_FILE)", async () => {
    const { create, calls } = stub({ OCW_SETUP_TOKEN: "T".repeat(20) });
    await loadConfig(
      {
        ...base,
        OCW_OPENBAO_ADDR: "http://openbao:8200",
        OCW_OPENBAO_TOKEN: "tok",
        OCW_SETUP_TOKEN: ref("OCW_SETUP_TOKEN"),
      },
      { createOpenBaoStore: create },
    );
    expect(calls[0]?.cfg).toEqual({
      addr: "http://openbao:8200",
      roleId: undefined,
      secretId: undefined,
      token: "tok",
    });
  });

  it("never contacts OpenBao when no reference is present", async () => {
    const { create } = stub({});
    const env = await loadConfig({ ...base, ...bao }, { createOpenBaoStore: create });
    expect(env.OCW_ENCRYPTION_KEY).toBe(base.OCW_ENCRYPTION_KEY);
    expect(create).not.toHaveBeenCalled();
  });

  it("refuses a reference in any other variable: it must stay env/file", async () => {
    const { create } = stub({});
    for (const name of [
      "DATABASE_URL",
      "AUTH_DATABASE_URL",
      "REDIS_URL",
      "OCW_CELL_TOKEN",
      "OCW_S3_SECRET_ACCESS_KEY",
      "OCW_PUBLIC_WEB_URL",
    ]) {
      const run = loadConfig({ ...base, ...bao, [name]: ref(name) }, { createOpenBaoStore: create });
      await expect(run).rejects.toThrow(EnvError);
      await expect(
        loadConfig({ ...base, ...bao, [name]: ref(name) }, { createOpenBaoStore: create }),
      ).rejects.toThrow(new RegExp(`${name}: .*must stay env/file`));
    }
    expect(create).not.toHaveBeenCalled();
  });

  it("a malformed reference or a missing OCW_OPENBAO_ADDR fails naming the variable", async () => {
    const { create } = stub({});
    await expect(
      loadConfig(
        { ...base, ...bao, OCW_ENCRYPTION_KEY: "openbao://secret#KEY" },
        { createOpenBaoStore: create },
      ),
    ).rejects.toThrow(/OCW_ENCRYPTION_KEY: .*openbao:\/\/<mount>\/<path>#<field>/);
    await expect(
      loadConfig({ ...base, OCW_ENCRYPTION_KEY: ref("OCW_ENCRYPTION_KEY") }, { createOpenBaoStore: create }),
    ).rejects.toThrow(/OCW_OPENBAO_ADDR/);
    await expect(
      loadConfig(
        { ...base, OCW_OPENBAO_ADDR: "http://openbao:8200", OCW_ENCRYPTION_KEY: ref("OCW_ENCRYPTION_KEY") },
        { createOpenBaoStore: create },
      ),
    ).rejects.toThrow(/OCW_OPENBAO_ROLE_ID.*OCW_OPENBAO_TOKEN/);
    expect(create).not.toHaveBeenCalled();
  });

  it("OpenBao failures become an EnvError naming the variable and reference, never a value", async () => {
    const failing = vi.fn(async () => {
      throw new OpenBaoError("OpenBao is unreachable at http://openbao:8200");
    });
    const run = loadConfig(
      { ...base, ...bao, OCW_ENCRYPTION_KEY: ref("OCW_ENCRYPTION_KEY") },
      { createOpenBaoStore: failing },
    );
    await expect(run).rejects.toThrow(EnvError);
    await expect(
      loadConfig(
        { ...base, ...bao, OCW_ENCRYPTION_KEY: ref("OCW_ENCRYPTION_KEY") },
        { createOpenBaoStore: failing },
      ),
    ).rejects.toThrow(/unreachable at http:\/\/openbao:8200/);

    const { create } = stub({ OCW_ENCRYPTION_KEY: KEY });
    const err = await loadConfig(
      {
        ...base,
        ...bao,
        OCW_ENCRYPTION_KEY: ref("OCW_ENCRYPTION_KEY"),
        OCW_SETUP_TOKEN: ref("OCW_SETUP_TOKEN"),
      },
      { createOpenBaoStore: create },
    ).then(
      () => new Error("expected a rejection"),
      (e: unknown) => e as Error,
    );
    expect(err).toBeInstanceOf(EnvError);
    expect(err.message).toContain("OCW_SETUP_TOKEN");
    expect(err.message).toContain(ref("OCW_SETUP_TOKEN"));
    expect(err.message).not.toContain(KEY);
    expect(err.message).not.toContain("secret-id");
  });

  it("a value from OpenBao is still validated, and the message never contains it", async () => {
    const { create } = stub({ OCW_ENCRYPTION_KEY: "too-short-canary" });
    const err = await loadConfig(
      { ...base, ...bao, OCW_ENCRYPTION_KEY: ref("OCW_ENCRYPTION_KEY") },
      { createOpenBaoStore: create },
    ).then(
      () => new Error("expected a rejection"),
      (e: unknown) => e as Error,
    );
    expect(err).toBeInstanceOf(EnvError);
    expect(err.message).toMatch(/OCW_ENCRYPTION_KEY: must be 32 bytes/);
    expect(err.message).not.toContain("too-short-canary");
  });

  it('a missing variable still fails fast with "set NAME or NAME_FILE"', async () => {
    const { OCW_ENCRYPTION_KEY: _drop, ...rest } = base;
    await expect(loadConfig(rest)).rejects.toThrow(
      /OCW_ENCRYPTION_KEY: .*\(set OCW_ENCRYPTION_KEY or OCW_ENCRYPTION_KEY_FILE\)/,
    );
  });
});

describe("egress variables (D-07)", () => {
  const base = {
    DATABASE_URL: "postgres://app:x@localhost:5432/ocw",
    AUTH_DATABASE_URL: "postgres://auth:x@localhost:5432/ocw",
    REDIS_URL: "redis://localhost:6379",
    BETTER_AUTH_SECRET: "b".repeat(32),
    OCW_SETUP_TOKEN: "s".repeat(16),
    OCW_ENCRYPTION_KEY: "a".repeat(64),
  };

  it("OCW_EGRESS_TEST_HOSTS unset or empty is an empty map", () => {
    expect(loadEnv(base).OCW_EGRESS_TEST_HOSTS).toEqual(new Map());
    expect(loadEnv({ ...base, OCW_EGRESS_TEST_HOSTS: "" }).OCW_EGRESS_TEST_HOSTS).toEqual(new Map());
  });

  it("OCW_EGRESS_TEST_HOSTS maps test host names to loopback addresses", () => {
    const env = loadEnv({ ...base, OCW_EGRESS_TEST_HOSTS: "fake-mcp=127.0.0.1, Other.Test=::1" });
    expect(env.OCW_EGRESS_TEST_HOSTS).toEqual(
      new Map([
        ["fake-mcp", "127.0.0.1"],
        ["other.test", "::1"],
      ]),
    );
  });

  it("a malformed entry or a non-loopback address fails naming the variable", () => {
    for (const value of ["bad", "fake-mcp=", "=127.0.0.1", "fake-mcp=10.0.0.1", "fake-mcp=example.com"]) {
      expect(() => loadEnv({ ...base, OCW_EGRESS_TEST_HOSTS: value })).toThrow(/OCW_EGRESS_TEST_HOSTS/);
    }
  });

  it("production refuses OCW_EGRESS_TEST_HOSTS (test-only)", () => {
    expect(() =>
      loadEnv({ ...base, NODE_ENV: "production", OCW_EGRESS_TEST_HOSTS: "fake-mcp=127.0.0.1" }),
    ).toThrow(/OCW_EGRESS_TEST_HOSTS: is test-only/);
    expect(loadEnv({ ...base, NODE_ENV: "production" }).OCW_EGRESS_TEST_HOSTS).toEqual(new Map());
  });

  it("OCW_CLAUDE_OAUTH_TOKEN_URL is test-only: unset means Anthropic's own endpoint, refused in production", () => {
    expect(loadEnv(base).OCW_CLAUDE_OAUTH_TOKEN_URL).toBeNull();
    const fake = "http://fake-anthropic:4100/v1/oauth/token";
    expect(loadEnv({ ...base, OCW_CLAUDE_OAUTH_TOKEN_URL: fake }).OCW_CLAUDE_OAUTH_TOKEN_URL).toBe(fake);
    expect(() => loadEnv({ ...base, NODE_ENV: "production", OCW_CLAUDE_OAUTH_TOKEN_URL: fake })).toThrow(
      /OCW_CLAUDE_OAUTH_TOKEN_URL: is test-only/,
    );
  });

  it("OCW_OPENBAO_ADDR is part of the configuration (the egress platform list), empty means unset", () => {
    expect(loadEnv(base).OCW_OPENBAO_ADDR).toBeNull();
    expect(loadEnv({ ...base, OCW_OPENBAO_ADDR: "" }).OCW_OPENBAO_ADDR).toBeNull();
    expect(loadEnv({ ...base, OCW_OPENBAO_ADDR: "http://openbao:8200" }).OCW_OPENBAO_ADDR).toBe(
      "http://openbao:8200",
    );
  });
});

describe("OCW_JOBS_WORKER (07.6-03, AUTO-01)", () => {
  const base = {
    DATABASE_URL: "postgres://app:x@localhost:5432/ocw",
    AUTH_DATABASE_URL: "postgres://auth:x@localhost:5432/ocw",
    REDIS_URL: "redis://localhost:6379",
    BETTER_AUTH_SECRET: "b".repeat(32),
    OCW_SETUP_TOKEN: "s".repeat(16),
    OCW_ENCRYPTION_KEY: "a".repeat(64),
  };

  it("defaults to on, and to off when NODE_ENV is test (test stacks drain jobs themselves)", () => {
    expect(loadEnv(base).OCW_JOBS_WORKER).toBe("on");
    expect(loadEnv({ ...base, NODE_ENV: "production" }).OCW_JOBS_WORKER).toBe("on");
    expect(loadEnv({ ...base, OCW_JOBS_WORKER: "" }).OCW_JOBS_WORKER).toBe("on");
    expect(loadEnv({ ...base, NODE_ENV: "test" }).OCW_JOBS_WORKER).toBe("off");
  });

  it("accepts on and off, explicitly in any environment, and rejects anything else naming the variable", () => {
    expect(loadEnv({ ...base, OCW_JOBS_WORKER: "off" }).OCW_JOBS_WORKER).toBe("off");
    expect(loadEnv({ ...base, NODE_ENV: "test", OCW_JOBS_WORKER: "on" }).OCW_JOBS_WORKER).toBe("on");
    expect(() => loadEnv({ ...base, OCW_JOBS_WORKER: "yes" })).toThrow(/OCW_JOBS_WORKER/);
  });
});

describe("OCW_TEST_ROUTES (07.24-40: the e2e stack's test-only routes)", () => {
  const base = {
    DATABASE_URL: "postgres://app:x@localhost:5432/ocw",
    AUTH_DATABASE_URL: "postgres://auth:x@localhost:5432/ocw",
    REDIS_URL: "redis://localhost:6379",
    BETTER_AUTH_SECRET: "b".repeat(32),
    OCW_SETUP_TOKEN: "s".repeat(16),
    OCW_ENCRYPTION_KEY: "a".repeat(64),
  };

  it("defaults to off, and to on when NODE_ENV is test", () => {
    expect(loadEnv(base).OCW_TEST_ROUTES).toBe("off");
    expect(loadEnv({ ...base, OCW_TEST_ROUTES: "" }).OCW_TEST_ROUTES).toBe("off");
    expect(loadEnv({ ...base, NODE_ENV: "production" }).OCW_TEST_ROUTES).toBe("off");
    expect(loadEnv({ ...base, NODE_ENV: "test" }).OCW_TEST_ROUTES).toBe("on");
  });

  it("is on only when asked outside tests, never in production, and rejects anything else", () => {
    expect(loadEnv({ ...base, OCW_TEST_ROUTES: "on" }).OCW_TEST_ROUTES).toBe("on");
    expect(() => loadEnv({ ...base, NODE_ENV: "production", OCW_TEST_ROUTES: "on" })).toThrow(
      /OCW_TEST_ROUTES: is test-only and refused when NODE_ENV is production/,
    );
    expect(loadEnv({ ...base, NODE_ENV: "production", OCW_TEST_ROUTES: "off" }).OCW_TEST_ROUTES).toBe("off");
    expect(() => loadEnv({ ...base, OCW_TEST_ROUTES: "yes" })).toThrow(/OCW_TEST_ROUTES/);
  });
});

describe("OCW_BUNDLED_PLUGINS (D-06, D-09)", () => {
  const base = {
    DATABASE_URL: "postgres://app:x@localhost:5432/ocw",
    AUTH_DATABASE_URL: "postgres://auth:x@localhost:5432/ocw",
    REDIS_URL: "redis://localhost:6379",
    BETTER_AUTH_SECRET: "b".repeat(32),
    OCW_SETUP_TOKEN: "s".repeat(16),
    OCW_ENCRYPTION_KEY: "a".repeat(64),
  };
  const bundled = (value?: string) =>
    loadEnv(value === undefined ? base : { ...base, OCW_BUNDLED_PLUGINS: value }).OCW_BUNDLED_PLUGINS;

  it("unset means every bundled search plugin", () => {
    expect(bundled()).toEqual(["duckduckgo", "searxng"]);
  });

  it("compose's empty value (and whitespace) means unset, as in the cell", () => {
    expect(bundled("")).toEqual(["duckduckgo", "searxng"]);
    expect(bundled("   ")).toEqual(["duckduckgo", "searxng"]);
  });

  it("`none` bundles nothing and a comma list picks plugins (trimmed, lower-cased)", () => {
    expect(bundled("none")).toEqual([]);
    expect(bundled(" None ")).toEqual([]);
    expect(bundled("duckduckgo")).toEqual(["duckduckgo"]);
    expect(bundled(" SearXNG , ")).toEqual(["searxng"]);
  });
});

describe("HR FX source URLs (07.19-09, D-07)", () => {
  const base = {
    DATABASE_URL: "postgres://app:x@localhost:5432/ocw",
    AUTH_DATABASE_URL: "postgres://auth:x@localhost:5432/ocw",
    REDIS_URL: "redis://localhost:6379",
    BETTER_AUTH_SECRET: "b".repeat(32),
    OCW_SETUP_TOKEN: "s".repeat(16),
    OCW_ENCRYPTION_KEY: "a".repeat(64),
  };
  const fake = {
    OCW_HR_FX_AIRWALLEX_URL: "http://fake-fx:4291/fx/airwallex/liveRate",
    OCW_HR_FX_ECB_URL: "http://fake-fx:4291/fx/ecb/eurofxref-daily.xml",
  };

  it("unset or empty: null, and the module reads the real public sources", () => {
    for (const env of [
      loadEnv(base),
      loadEnv({ ...base, OCW_HR_FX_AIRWALLEX_URL: "", OCW_HR_FX_ECB_URL: "" }),
    ]) {
      expect(env.OCW_HR_FX_AIRWALLEX_URL).toBeNull();
      expect(env.OCW_HR_FX_ECB_URL).toBeNull();
      expect(fxSourceUrls(env)).toEqual(FX_SOURCE_URLS);
    }
  });

  it("test overrides parse as URLs and replace the sources", () => {
    const env = loadEnv({ ...base, ...fake });
    expect(fxSourceUrls(env)).toEqual({
      airwallex: fake.OCW_HR_FX_AIRWALLEX_URL,
      ecb: fake.OCW_HR_FX_ECB_URL,
    });
    expect(() => loadEnv({ ...base, OCW_HR_FX_ECB_URL: "not a url" })).toThrow(/OCW_HR_FX_ECB_URL/);
  });

  it.each(["OCW_HR_FX_AIRWALLEX_URL", "OCW_HR_FX_ECB_URL"] as const)(
    "%s is test-only: refused when NODE_ENV is production",
    (name) => {
      expect(() => loadEnv({ ...base, NODE_ENV: "production", [name]: fake[name] })).toThrow(
        new RegExp(`${name}: is test-only and refused when NODE_ENV is production`),
      );
    },
  );
});

describe("model proxy upstream overrides (07.18.1-02, D-01)", () => {
  const base = {
    DATABASE_URL: "postgres://app:x@localhost:5432/ocw",
    AUTH_DATABASE_URL: "postgres://auth:x@localhost:5432/ocw",
    REDIS_URL: "redis://localhost:6379",
    BETTER_AUTH_SECRET: "b".repeat(32),
    OCW_SETUP_TOKEN: "s".repeat(16),
    OCW_ENCRYPTION_KEY: "a".repeat(64),
  };
  const fake = {
    OCW_MODEL_PROXY_ANTHROPIC_BASE_URL: "http://fake-anthropic:1234",
    OCW_MODEL_PROXY_OPENAI_BASE_URL: "http://fake-openai:1234/v1",
  } as const;

  it("unset or empty means the fixed provider hosts (null)", () => {
    const env = loadEnv(base);
    expect(env.OCW_MODEL_PROXY_ANTHROPIC_BASE_URL).toBeNull();
    expect(env.OCW_MODEL_PROXY_OPENAI_BASE_URL).toBeNull();
    const empty = loadEnv({
      ...base,
      OCW_MODEL_PROXY_ANTHROPIC_BASE_URL: "",
      OCW_MODEL_PROXY_OPENAI_BASE_URL: "",
    });
    expect(empty.OCW_MODEL_PROXY_ANTHROPIC_BASE_URL).toBeNull();
    expect(empty.OCW_MODEL_PROXY_OPENAI_BASE_URL).toBeNull();
  });

  it("a test may point both upstreams at the fake", () => {
    const env = loadEnv({ ...base, NODE_ENV: "test", ...fake });
    expect(env.OCW_MODEL_PROXY_ANTHROPIC_BASE_URL).toBe(fake.OCW_MODEL_PROXY_ANTHROPIC_BASE_URL);
    expect(env.OCW_MODEL_PROXY_OPENAI_BASE_URL).toBe(fake.OCW_MODEL_PROXY_OPENAI_BASE_URL);
    expect(() => loadEnv({ ...base, OCW_MODEL_PROXY_OPENAI_BASE_URL: "not a url" })).toThrow(
      /OCW_MODEL_PROXY_OPENAI_BASE_URL/,
    );
  });

  it.each(["OCW_MODEL_PROXY_ANTHROPIC_BASE_URL", "OCW_MODEL_PROXY_OPENAI_BASE_URL"] as const)(
    "%s is test-only: refused when NODE_ENV is production",
    (name) => {
      expect(() => loadEnv({ ...base, NODE_ENV: "production", [name]: fake[name] })).toThrow(
        new RegExp(`${name}: is test-only and refused when NODE_ENV is production`),
      );
    },
  );
});

describe("OCW_MODEL_PROXY_RATE_PER_MINUTE (07.18.1-10)", () => {
  const base = {
    DATABASE_URL: "postgres://app:x@localhost:5432/ocw",
    AUTH_DATABASE_URL: "postgres://auth:x@localhost:5432/ocw",
    REDIS_URL: "redis://localhost:6379",
    BETTER_AUTH_SECRET: "b".repeat(32),
    OCW_SETUP_TOKEN: "s".repeat(16),
    OCW_ENCRYPTION_KEY: "a".repeat(64),
  };

  it("600 a minute per proxy credential unless the operator says otherwise; empty means the default", () => {
    expect(loadEnv(base).OCW_MODEL_PROXY_RATE_PER_MINUTE).toBe(600);
    expect(loadEnv({ ...base, OCW_MODEL_PROXY_RATE_PER_MINUTE: "" }).OCW_MODEL_PROXY_RATE_PER_MINUTE).toBe(
      600,
    );
    expect(loadEnv({ ...base, OCW_MODEL_PROXY_RATE_PER_MINUTE: "5" }).OCW_MODEL_PROXY_RATE_PER_MINUTE).toBe(
      5,
    );
  });

  it("refuses a value outside 1..10000 or not an integer", () => {
    for (const value of ["0", "10001", "2.5", "many"]) {
      expect(() => loadEnv({ ...base, OCW_MODEL_PROXY_RATE_PER_MINUTE: value }), value).toThrow(
        /OCW_MODEL_PROXY_RATE_PER_MINUTE/,
      );
    }
  });
});

describe("Files variables (07.25-06, D-07, D-15, D-34)", () => {
  const base = {
    DATABASE_URL: "postgres://app:x@localhost:5432/ocw",
    AUTH_DATABASE_URL: "postgres://auth:x@localhost:5432/ocw",
    REDIS_URL: "redis://localhost:6379",
    BETTER_AUTH_SECRET: "b".repeat(32),
    OCW_SETUP_TOKEN: "s".repeat(16),
    OCW_ENCRYPTION_KEY: "a".repeat(64),
  };

  it("OCW_FILE_PREVIEW_ORIGIN unset or empty is null", () => {
    expect(loadEnv(base).OCW_FILE_PREVIEW_ORIGIN).toBeNull();
    expect(loadEnv({ ...base, OCW_FILE_PREVIEW_ORIGIN: "" }).OCW_FILE_PREVIEW_ORIGIN).toBeNull();
  });

  it("an https origin is kept and normalised (lower-cased host, trailing slash and default port dropped)", () => {
    const origin = (value: string) =>
      loadEnv({ ...base, OCW_FILE_PREVIEW_ORIGIN: value }).OCW_FILE_PREVIEW_ORIGIN;
    expect(origin("https://Preview.Example.com/")).toBe("https://preview.example.com");
    expect(origin("https://preview.example.com")).toBe("https://preview.example.com");
    expect(origin("https://preview.example.com:443")).toBe("https://preview.example.com");
    expect(origin("http://preview.localhost:4998")).toBe("http://preview.localhost:4998");
  });

  it("a path, query, fragment, credentials or a non-http scheme is refused naming OCW_FILE_PREVIEW_ORIGIN", () => {
    for (const value of [
      "https://preview.example.com/files",
      "https://preview.example.com/?a=1",
      "https://preview.example.com/?",
      "https://preview.example.com/#top",
      "https://user:pass@preview.example.com",
      "https://user@preview.example.com",
      "ftp://preview.example.com",
      "javascript:alert(1)",
      "preview.example.com",
      "not a url",
    ]) {
      expect(() => loadEnv({ ...base, OCW_FILE_PREVIEW_ORIGIN: value }), value).toThrow(EnvError);
      expect(() => loadEnv({ ...base, OCW_FILE_PREVIEW_ORIGIN: value }), value).toThrow(
        /OCW_FILE_PREVIEW_ORIGIN/,
      );
    }
  });

  it("an origin equal to OCW_PUBLIC_WEB_URL's or OCW_PUBLIC_API_URL's origin is refused", () => {
    const urls = {
      ...base,
      OCW_PUBLIC_WEB_URL: "https://app.example.com/",
      OCW_PUBLIC_API_URL: "https://api.example.com/base",
    };
    for (const value of ["https://APP.example.com", "https://api.example.com:443/"]) {
      expect(() => loadEnv({ ...urls, OCW_FILE_PREVIEW_ORIGIN: value }), value).toThrow(
        /OCW_FILE_PREVIEW_ORIGIN: must be a separate origin from the web and API URLs/,
      );
    }
    // The defaults count too (http://localhost:3000 and http://localhost:4000).
    expect(() => loadEnv({ ...base, OCW_FILE_PREVIEW_ORIGIN: "http://localhost:3000" })).toThrow(
      /OCW_FILE_PREVIEW_ORIGIN/,
    );
    // A trusted browser origin serves the app too (07.25-06 deviation, Rule 2).
    expect(() =>
      loadEnv({
        ...urls,
        OCW_TRUSTED_ORIGINS: "http://192.168.1.10:3000, https://lan.example.com",
        OCW_FILE_PREVIEW_ORIGIN: "https://lan.example.com",
      }),
    ).toThrow(/OCW_FILE_PREVIEW_ORIGIN/);
    // Another host, or the same host on another port, is a separate origin.
    expect(
      loadEnv({ ...urls, OCW_FILE_PREVIEW_ORIGIN: "https://preview.example.com" }).OCW_FILE_PREVIEW_ORIGIN,
    ).toBe("https://preview.example.com");
    expect(
      loadEnv({ ...urls, OCW_FILE_PREVIEW_ORIGIN: "https://app.example.com:8443" }).OCW_FILE_PREVIEW_ORIGIN,
    ).toBe("https://app.example.com:8443");
  });

  it("OCW_SAVED_FILES_MAX_BYTES unset or empty is null; a positive safe integer is a number; anything else is refused", () => {
    expect(loadEnv(base).OCW_SAVED_FILES_MAX_BYTES).toBeNull();
    expect(loadEnv({ ...base, OCW_SAVED_FILES_MAX_BYTES: "" }).OCW_SAVED_FILES_MAX_BYTES).toBeNull();
    expect(loadEnv({ ...base, OCW_SAVED_FILES_MAX_BYTES: "5368709120" }).OCW_SAVED_FILES_MAX_BYTES).toBe(
      5368709120,
    );
    for (const value of ["0", "-1", "1.5", "abc", "9007199254740993"]) {
      expect(() => loadEnv({ ...base, OCW_SAVED_FILES_MAX_BYTES: value }), value).toThrow(
        /OCW_SAVED_FILES_MAX_BYTES/,
      );
    }
  });
});

describe("MCP registry and import size (07.26, D-25, D-50, D-51)", () => {
  const base = {
    DATABASE_URL: "postgres://app:x@localhost:5432/ocw",
    AUTH_DATABASE_URL: "postgres://auth:x@localhost:5432/ocw",
    REDIS_URL: "redis://localhost:6379",
    BETTER_AUTH_SECRET: "b".repeat(32),
    OCW_SETUP_TOKEN: "s".repeat(16),
    OCW_ENCRYPTION_KEY: "a".repeat(64),
  };
  const MiB = 1024 * 1024;

  it("OCW_COMPOSIO_BASE_URL defaults to the company service and can be disabled", () => {
    expect(loadEnv(base).composioBaseUrl).toBe("https://backend.composio.dev");
    for (const value of ["", "  ", " OFF ", "off"]) {
      expect(loadEnv({ ...base, OCW_COMPOSIO_BASE_URL: value }).composioBaseUrl).toBeNull();
    }
    expect(loadEnv({ ...base, OCW_COMPOSIO_BASE_URL: "https://EXAMPLE.org/prefix/" }).composioBaseUrl).toBe(
      "https://example.org/prefix",
    );
  });

  it("OCW_COMPOSIO_BASE_URL requires clean https except on explicit test hosts", () => {
    for (const value of [
      "http://example.org",
      "https://me@example.org",
      "https://example.org/?",
      "https://example.org/#",
      "file:///path",
    ]) {
      expect(() => loadEnv({ ...base, OCW_COMPOSIO_BASE_URL: value })).toThrow(/OCW_COMPOSIO_BASE_URL/);
    }
    const testHost = {
      ...base,
      OCW_COMPOSIO_BASE_URL: "http://fake-mcp:4291/composio",
      OCW_EGRESS_TEST_HOSTS: "fake-mcp=127.0.0.1",
    };
    expect(loadEnv(testHost).composioBaseUrl).toBe(testHost.OCW_COMPOSIO_BASE_URL);
    expect(() => loadEnv({ ...testHost, NODE_ENV: "production" })).toThrow(/OCW_COMPOSIO_BASE_URL/);
    expect(() => loadEnv({ ...testHost, OCW_EGRESS_TEST_HOSTS: "other=127.0.0.1" })).toThrow(
      /OCW_COMPOSIO_BASE_URL/,
    );
  });

  it("OCW_MCP_REGISTRY_URL defaults to https://registry.modelcontextprotocol.io", () => {
    expect(loadEnv(base).mcpRegistryUrl).toBe("https://registry.modelcontextprotocol.io");
    expect(loadEnv({ ...base, OCW_MCP_REGISTRY_URL: undefined }).mcpRegistryUrl).toBe(
      "https://registry.modelcontextprotocol.io",
    );
  });

  it("'' and 'off' disable it", () => {
    for (const value of ["", "  ", "off", "OFF", " Off "]) {
      expect(loadEnv({ ...base, OCW_MCP_REGISTRY_URL: value }).mcpRegistryUrl, value).toBeNull();
    }
  });

  it("a trailing slash is dropped and a path is kept", () => {
    expect(loadEnv({ ...base, OCW_MCP_REGISTRY_URL: "https://registry.example.org/" }).mcpRegistryUrl).toBe(
      "https://registry.example.org",
    );
    expect(loadEnv({ ...base, OCW_MCP_REGISTRY_URL: "https://r.example.org/registry" }).mcpRegistryUrl).toBe(
      "https://r.example.org/registry",
    );
    expect(
      loadEnv({ ...base, OCW_MCP_REGISTRY_URL: "https://R.Example.org:8443/registry/" }).mcpRegistryUrl,
    ).toBe("https://r.example.org:8443/registry");
  });

  it("a non-https value outside the test hosts fails", () => {
    for (const value of [
      "http://registry.example.org",
      "ftp://registry.example.org",
      "https://user:pass@registry.example.org",
      "https://registry.example.org/?q=1",
      "https://registry.example.org/#top",
      "https://registry.example.org/?",
      "not a url",
    ]) {
      expect(() => loadEnv({ ...base, OCW_MCP_REGISTRY_URL: value }), value).toThrow(/OCW_MCP_REGISTRY_URL/);
    }
    // http to a declared test host is accepted outside production only (D-51).
    const testHost = {
      ...base,
      OCW_MCP_REGISTRY_URL: "http://fake-registry:4291/registry",
      OCW_EGRESS_TEST_HOSTS: "fake-mcp=127.0.0.1,fake-registry=127.0.0.1",
    };
    expect(loadEnv(testHost).mcpRegistryUrl).toBe("http://fake-registry:4291/registry");
    expect(loadEnv({ ...testHost, NODE_ENV: "test" }).mcpRegistryUrl).toBe(
      "http://fake-registry:4291/registry",
    );
    expect(() => loadEnv({ ...testHost, NODE_ENV: "production" })).toThrow(/OCW_MCP_REGISTRY_URL/);
    // A test host that is not the registry's host does not make http acceptable.
    expect(() => loadEnv({ ...testHost, OCW_EGRESS_TEST_HOSTS: "fake-mcp=127.0.0.1" })).toThrow(
      /OCW_MCP_REGISTRY_URL: must be https \(http only for a test host outside production\)/,
    );
  });

  it("the public model catalogue is on by default, 'off' or '' stops it, and http is for test hosts (ADR-0187)", () => {
    expect(loadEnv(base).OCW_MODEL_CATALOG_URL).toBe("https://openrouter.ai/api/v1/models");
    for (const value of ["", "off", "OFF"]) {
      expect(loadEnv({ ...base, OCW_MODEL_CATALOG_URL: value }).OCW_MODEL_CATALOG_URL, value).toBeNull();
    }
    const http = { ...base, OCW_MODEL_CATALOG_URL: "http://fake-models:4291/catalogue/models" };
    expect(() => loadEnv(http)).toThrow(/OCW_MODEL_CATALOG_URL/);
    const testHost = { ...http, OCW_EGRESS_TEST_HOSTS: "fake-models=127.0.0.1" };
    expect(loadEnv(testHost).OCW_MODEL_CATALOG_URL).toBe("http://fake-models:4291/catalogue/models");
    expect(() => loadEnv({ ...testHost, NODE_ENV: "production" })).toThrow(/OCW_MODEL_CATALOG_URL/);
  });

  it("OCW_IMPORT_MAX_BYTES unset with OCW_ATTACHMENT_MAX_BYTES 10 MiB is clamped to 40 MiB (D-50)", () => {
    expect(loadEnv({ ...base, OCW_ATTACHMENT_MAX_BYTES: String(10 * MiB) }).importMaxBytes).toBe(41943040);
    expect(loadEnv(base).importMaxBytes).toBe(67108864);
    expect(loadEnv({ ...base, OCW_IMPORT_MAX_BYTES: "" }).importMaxBytes).toBe(67108864);
    expect(loadEnv({ ...base, OCW_ATTACHMENT_MAX_BYTES: String(1024 ** 3) }).importMaxBytes).toBe(64 * MiB);
    expect(loadEnv(base).OCW_IMPORT_MAX_BYTES).toBeNull();
  });

  it("an explicit OCW_IMPORT_MAX_BYTES above attachment × 4 or 256 MiB fails validation (D-50)", () => {
    expect(() =>
      loadEnv({
        ...base,
        OCW_ATTACHMENT_MAX_BYTES: String(10 * MiB),
        OCW_IMPORT_MAX_BYTES: String(50 * MiB),
      }),
    ).toThrow(/OCW_IMPORT_MAX_BYTES: .*41943040/);
    expect(() =>
      loadEnv({
        ...base,
        OCW_ATTACHMENT_MAX_BYTES: String(1024 ** 3),
        OCW_IMPORT_MAX_BYTES: String(300 * MiB),
      }),
    ).toThrow(/OCW_IMPORT_MAX_BYTES: .*268435456/);
    expect(
      loadEnv({
        ...base,
        OCW_ATTACHMENT_MAX_BYTES: String(10 * MiB),
        OCW_IMPORT_MAX_BYTES: String(30 * MiB),
      }).importMaxBytes,
    ).toBe(30 * MiB);
    // Above the 64 MiB default is allowed when both caps permit it.
    expect(
      loadEnv({
        ...base,
        OCW_ATTACHMENT_MAX_BYTES: String(1024 ** 3),
        OCW_IMPORT_MAX_BYTES: String(256 * MiB),
      }).importMaxBytes,
    ).toBe(256 * MiB);
    for (const value of ["0", "-1", "abc", "1.5"]) {
      expect(() => loadEnv({ ...base, OCW_IMPORT_MAX_BYTES: value }), value).toThrow(/OCW_IMPORT_MAX_BYTES/);
    }
  });
});

describe("skills import variables (07.27, D-29, D-50)", () => {
  const base = {
    DATABASE_URL: "postgres://app:x@localhost:5432/ocw",
    AUTH_DATABASE_URL: "postgres://auth:x@localhost:5432/ocw",
    REDIS_URL: "redis://localhost:6379",
    BETTER_AUTH_SECRET: "b".repeat(32),
    OCW_SETUP_TOKEN: "s".repeat(16),
    OCW_ENCRYPTION_KEY: "a".repeat(64),
  };
  const testHost = { ...base, OCW_EGRESS_TEST_HOSTS: "fake-forge=127.0.0.1" };
  const MiB = 1024 * 1024;

  it("OCW_SKILL_FORGE_TEST_ORIGINS is refused in production like OCW_EGRESS_TEST_HOSTS", () => {
    expect(() =>
      loadEnv({
        ...base,
        NODE_ENV: "production",
        OCW_SKILL_FORGE_TEST_ORIGINS: "fake-forge=http://fake-forge:4291",
      }),
    ).toThrow(/OCW_SKILL_FORGE_TEST_ORIGINS: is test-only and refused when NODE_ENV is production/);
    expect(loadEnv({ ...base, NODE_ENV: "production" }).skillForgeTestOrigins).toEqual(new Map());
    expect(
      loadEnv({ ...base, NODE_ENV: "production", OCW_SKILL_FORGE_TEST_ORIGINS: "" }).skillForgeTestOrigins,
    ).toEqual(new Map());
  });

  it("a test origin must name an egress test host", () => {
    const env = loadEnv({ ...testHost, OCW_SKILL_FORGE_TEST_ORIGINS: "fake-forge=http://fake-forge:4291" });
    expect(env.skillForgeTestOrigins.get("fake-forge")).toBe("http://fake-forge:4291");
    expect(env.skillForgeTestOrigins.size).toBe(1);
    // NODE_ENV test behaves like development; host names are case-insensitive, a trailing slash is dropped.
    expect(
      loadEnv({
        ...testHost,
        NODE_ENV: "test",
        OCW_SKILL_FORGE_TEST_ORIGINS: "Fake-Forge=http://FAKE-FORGE:4291/",
      }).skillForgeTestOrigins,
    ).toEqual(new Map([["fake-forge", "http://fake-forge:4291"]]));
    // Unset and empty are an empty map.
    expect(loadEnv(testHost).skillForgeTestOrigins).toEqual(new Map());
    expect(loadEnv({ ...testHost, OCW_SKILL_FORGE_TEST_ORIGINS: " " }).skillForgeTestOrigins).toEqual(
      new Map(),
    );

    for (const value of [
      // A literal loopback address: egress refuses it, only test host names map to loopback.
      "fake-forge=http://127.0.0.1:4291",
      "fake-forge=http://[::1]:4291",
      // A host that is not an OCW_EGRESS_TEST_HOSTS name.
      "fake-forge=http://other:4291",
      // Not an origin.
      "fake-forge=http://fake-forge:4291/archive",
      "fake-forge=http://fake-forge:4291?x=1",
      "fake-forge=http://fake-forge:4291#x",
      "fake-forge=http://user:pass@fake-forge:4291",
      "fake-forge=ftp://fake-forge:4291",
      // Malformed items.
      "fake-forge",
      "fake-forge=",
      "=http://fake-forge:4291",
      "fake forge=http://fake-forge:4291",
      "127.0.0.1=http://fake-forge:4291",
      "fake-forge=http://fake-forge:4291=x",
      "fake-forge=http://fake-forge:4291,fake-forge=http://fake-forge:4292",
    ]) {
      expect(() => loadEnv({ ...testHost, OCW_SKILL_FORGE_TEST_ORIGINS: value }), value).toThrow(
        /OCW_SKILL_FORGE_TEST_ORIGINS/,
      );
    }
    // Without the egress test host the same origin is refused.
    expect(() =>
      loadEnv({ ...base, OCW_SKILL_FORGE_TEST_ORIGINS: "fake-forge=http://fake-forge:4291" }),
    ).toThrow(/OCW_SKILL_FORGE_TEST_ORIGINS: .*OCW_EGRESS_TEST_HOSTS/);
  });

  it("OCW_SKILL_IMPORT_MAX_BYTES defaults to 20 MiB and is capped at 20 MiB", () => {
    expect(SKILL_IMPORT_MAX_BYTES).toBe(20971520);
    expect(loadEnv(base).skillImportMaxBytes).toBe(20971520);
    expect(loadEnv({ ...base, OCW_SKILL_IMPORT_MAX_BYTES: "" }).skillImportMaxBytes).toBe(20971520);
    expect(loadEnv({ ...base, OCW_SKILL_IMPORT_MAX_BYTES: "1048576" }).skillImportMaxBytes).toBe(MiB);
    expect(loadEnv({ ...base, OCW_SKILL_IMPORT_MAX_BYTES: String(20 * MiB) }).skillImportMaxBytes).toBe(
      20 * MiB,
    );
    expect(() => loadEnv({ ...base, OCW_SKILL_IMPORT_MAX_BYTES: "20971521" })).toThrow(
      /OCW_SKILL_IMPORT_MAX_BYTES: must be at most 20971520 bytes/,
    );
    for (const value of ["0", "-1", "abc", "1.5"]) {
      expect(() => loadEnv({ ...base, OCW_SKILL_IMPORT_MAX_BYTES: value }), value).toThrow(
        /OCW_SKILL_IMPORT_MAX_BYTES/,
      );
    }
  });
});

describe("07.28 search and web research configuration", () => {
  const base = {
    DATABASE_URL: "postgres://app:x@localhost:5432/ocw",
    AUTH_DATABASE_URL: "postgres://auth:x@localhost:5432/ocw",
    REDIS_URL: "redis://localhost:6379",
    BETTER_AUTH_SECRET: "b".repeat(32),
    OCW_SETUP_TOKEN: "s".repeat(16),
    OCW_ENCRYPTION_KEY: "a".repeat(64),
  };
  it.each(["OCW_WEB_RESEARCH", "OCW_WEB_DIRECT_SOURCES"] as const)(
    "%s defaults to on and accepts off",
    (name) => {
      expect(loadEnv(base)[name]).toBe("on");
      expect(loadEnv({ ...base, [name]: "" })[name]).toBe("on");
      expect(loadEnv({ ...base, [name]: "off" })[name]).toBe("off");
      expect(() => loadEnv({ ...base, [name]: "yes" })).toThrow(name);
    },
  );
  it("OCW_EMBEDDINGS_URL and OCW_RERANKER_URL are optional http(s) URLs", () => {
    for (const key of ["OCW_EMBEDDINGS_URL", "OCW_RERANKER_URL"] as const) {
      expect(loadEnv(base)[key]).toBeNull();
      expect(loadEnv({ ...base, [key]: "" })[key]).toBeNull();
      for (const host of ["http://embeddings", "https://host.test:9443/prefix"]) {
        expect(loadEnv({ ...base, [key]: `${host}/`, NODE_ENV: "production" })[key]).toBe(host);
      }
      for (const invalid of [
        "file:///tmp/x",
        "//localhost",
        "bad",
        "http://user@host",
        "http://host?",
        "http://host#x",
      ]) {
        expect(() => loadEnv({ ...base, [key]: invalid })).toThrow(key);
      }
    }
    expect(loadEnv(base)).toMatchObject({
      OCW_EMBEDDINGS_MODEL: "intfloat/multilingual-e5-small",
      OCW_RERANKER_MODEL: "cross-encoder/mmarco-mMiniLMv2-L12-H384-v1",
    });
    for (const key of ["OCW_EMBEDDINGS_MODEL", "OCW_RERANKER_MODEL"] as const) {
      expect(loadEnv({ ...base, [key]: "org/model-v2" })[key]).toBe("org/model-v2");
      expect(() => loadEnv({ ...base, [key]: "https://private.test" })).toThrow(key);
    }
  });
  const fake = {
    OCW_EGRESS_TEST_HOSTS: "127.0.0.1=127.0.0.1,fake-web=127.0.0.1",
    OCW_WEB_TEST_ORIGINS:
      "github_raw=http://127.0.0.1:4291/src/github_raw/,wikipedia=http://fake-web:4291/src/wikipedia",
    OCW_WEB_TEST_HTTP_HOSTS: "127.0.0.1, FAKE-WEB",
  };
  it("OCW_WEB_TEST_ORIGINS and OCW_WEB_TEST_HTTP_HOSTS are refused in production", () => {
    const prod = loadEnv({ ...base, NODE_ENV: "production" });
    expect(prod.OCW_WEB_TEST_ORIGINS).toEqual(new Map());
    expect(prod.OCW_WEB_TEST_HTTP_HOSTS).toEqual(new Set());
    for (const key of ["OCW_WEB_TEST_ORIGINS", "OCW_WEB_TEST_HTTP_HOSTS"]) {
      expect(() => loadEnv({ ...base, ...fake, NODE_ENV: "production" })).toThrow(key);
    }
  });
  it("permits only declared test hosts and known provider and special ids, with a path prefix", () => {
    const v = loadEnv({ ...base, ...fake });
    expect(v.OCW_WEB_TEST_HTTP_HOSTS).toEqual(new Set(["127.0.0.1", "fake-web"]));
    expect(v.OCW_WEB_TEST_ORIGINS).toEqual(
      new Map([
        ["github_raw", "http://127.0.0.1:4291/src/github_raw"],
        ["wikipedia", "http://fake-web:4291/src/wikipedia"],
      ]),
    );
    for (const origin of [
      "bogus=http://fake-web",
      "github=http://unmapped",
      "github=http://fake-web,github=http://fake-web",
      "wayback=http://fake-web?x",
      "npm=http://x@fake-web",
      "arxiv=ftp://fake-web",
    ]) {
      expect(() => loadEnv({ ...base, ...fake, OCW_WEB_TEST_ORIGINS: origin })).toThrow(
        /OCW_WEB_TEST_ORIGINS/,
      );
    }
    for (const host of ["fake-web:80", "https://fake-web", "unmapped"]) {
      expect(() => loadEnv({ ...base, ...fake, OCW_WEB_TEST_HTTP_HOSTS: host })).toThrow(
        /OCW_WEB_TEST_HTTP_HOSTS/,
      );
    }
  });
});

describe("independent messaging broker", () => {
  const base = {
    DATABASE_URL: "postgres://app:x@localhost:5432/ocw",
    AUTH_DATABASE_URL: "postgres://auth:x@localhost:5432/ocw",
    REDIS_URL: "redis://localhost:6379",
    BETTER_AUTH_SECRET: "b".repeat(32),
    OCW_SETUP_TOKEN: "s".repeat(16),
    OCW_ENCRYPTION_KEY: "a".repeat(64),
  };
  it("enables only the internal address with a separate env/file secret", () => {
    const OCW_MESSAGING_URL = "http://sandboxd:8090",
      OCW_MESSAGING_TOKEN = "m".repeat(48);
    expect(loadEnv(base).OCW_MESSAGING_URL).toBeNull();
    expect(loadEnv({ ...base, OCW_MESSAGING_URL, OCW_MESSAGING_TOKEN }).OCW_SANDBOX_URL).toBeNull();
    expect(() => loadEnv({ ...base, OCW_MESSAGING_URL })).toThrow(/OCW_MESSAGING_TOKEN/);
    expect(() =>
      loadEnv({ ...base, OCW_MESSAGING_URL, OCW_MESSAGING_TOKEN, OCW_SANDBOX_TOKEN: OCW_MESSAGING_TOKEN }),
    ).toThrow(/OCW_MESSAGING_TOKEN/);
    for (const v of ["http://sandboxd:8090/other", "https://example.org", "http://localhost:8090"])
      expect(() => loadEnv({ ...base, OCW_MESSAGING_URL: v, OCW_MESSAGING_TOKEN })).toThrow(
        /OCW_MESSAGING_URL/,
      );
  });

  it("caps the personal WhatsApp workers running at once (Phase 34, default 50, 1-1000)", () => {
    expect(loadEnv(base).OCW_MESSAGING_PERSONAL_MAX_LIVE).toBe(50);
    for (const [v, want] of [
      ["1", 1],
      ["200", 200],
      ["1000", 1000],
    ] as const)
      expect(loadEnv({ ...base, OCW_MESSAGING_PERSONAL_MAX_LIVE: v }).OCW_MESSAGING_PERSONAL_MAX_LIVE).toBe(
        want,
      );
    for (const v of ["0", "1001", "2.5", "many", "-3"])
      expect(() => loadEnv({ ...base, OCW_MESSAGING_PERSONAL_MAX_LIVE: v }), v).toThrow(
        /OCW_MESSAGING_PERSONAL_MAX_LIVE/,
      );
  });

  it("keeps asking the member's phone again off unless the operator turns it on (ADR-0193)", () => {
    expect(loadEnv(base).OCW_MESSAGING_WHATSAPP_PHONE_RETRY).toBe("off");
    expect(
      loadEnv({ ...base, OCW_MESSAGING_WHATSAPP_PHONE_RETRY: "on" }).OCW_MESSAGING_WHATSAPP_PHONE_RETRY,
    ).toBe("on");
    for (const v of ["yes", "true", "1"])
      expect(() => loadEnv({ ...base, OCW_MESSAGING_WHATSAPP_PHONE_RETRY: v }), v).toThrow(
        /OCW_MESSAGING_WHATSAPP_PHONE_RETRY/,
      );
  });
});

describe("mini app deployment", () => {
  const base = {
    DATABASE_URL: "postgres://app:x@localhost:5432/ocw",
    AUTH_DATABASE_URL: "postgres://auth:x@localhost:5432/ocw",
    REDIS_URL: "redis://localhost:6379",
    BETTER_AUTH_SECRET: "b".repeat(32),
    OCW_SETUP_TOKEN: "s".repeat(16),
    OCW_ENCRYPTION_KEY: "a".repeat(64),
    OCW_PUBLIC_WEB_URL: "https://web.test",
    OCW_PUBLIC_API_URL: "https://api.test",
  };
  it("requires a distinct, normalized viewer and optional public host", () => {
    expect(loadEnv(base)).toMatchObject({
      miniAppViewerOrigin: null,
      miniAppPublicOrigin: null,
      miniAppPublicEnabled: false,
    });
    const configured = {
      ...base,
      OCW_APP_VIEWER_ORIGIN: "https://VIEWER.test:443/",
      OCW_APP_PUBLIC_ORIGIN: "https://public.test",
      OCW_APP_PUBLIC_ENABLED: "on",
    };
    expect(loadEnv(configured)).toMatchObject({
      miniAppViewerOrigin: "https://viewer.test",
      miniAppPublicOrigin: "https://public.test",
      miniAppPublicEnabled: true,
    });
    for (const name of [
      "OCW_PUBLIC_WEB_URL",
      "OCW_PUBLIC_API_URL",
      "OCW_S3_PUBLIC_URL",
      "OCW_S3_ENDPOINT",
      "OCW_TRUSTED_ORIGINS",
      "OCW_FILE_PREVIEW_ORIGIN",
      "OCW_APP_PUBLIC_ORIGIN",
    ]) {
      expect(() => loadEnv({ ...configured, [name]: "https://viewer.test:9000" })).toThrow(/OCW_APP_/);
    }
    expect(() =>
      loadEnv({ ...configured, NODE_ENV: "production", OCW_APP_VIEWER_ORIGIN: "http://viewer.localhost" }),
    ).toThrow(/OCW_APP_VIEWER_ORIGIN/);
    expect(() =>
      loadEnv({ ...configured, OCW_APP_VIEWER_ORIGIN: "https://viewer.test?secret=hidden" }),
    ).not.toThrow(/hidden/);
  });
});

describe("operator private processing declarations", () => {
  const required = {
    DATABASE_URL: "postgres://app:x@localhost:5432/ocw",
    AUTH_DATABASE_URL: "postgres://auth:x@localhost:5432/ocw",
    REDIS_URL: "redis://localhost:6379",
    BETTER_AUTH_SECRET: "b".repeat(32),
    OCW_SETUP_TOKEN: "s".repeat(16),
    OCW_ENCRYPTION_KEY: "a".repeat(64),
  };
  const review = {
    endpoint: "https://models.example.test/v1",
    provider: "openai-compatible",
    modelId: "m1",
    location: "self_hosted",
    processor: "Internal inference",
    retention: "No content retained at the provider or proxy.",
    basis: "Operator record 120",
    validUntil: "2027-02-01T00:00:00Z",
    providerStoresContent: false,
    proxyStoresContent: false,
    tracing: false,
  };
  const load = (extra: Record<string, unknown>) =>
    loadEnv({ ...required, OCW_INCOGNITO_REVIEWS: JSON.stringify([{ ...review, ...extra }]) });
  it("defaults off and rejects unsafe or incomplete evidence", () => {
    expect(loadEnv(required).OCW_INCOGNITO_REVIEWS).toEqual([]);
    expect(load({}).OCW_INCOGNITO_REVIEWS).toEqual([review]);
    for (const x of [
      { endpoint: "https://name:pass@example.test" },
      { endpoint: "https://example.test/v1?key=bad" },
      { endpoint: "http://remote.test" },
      { retention: "" },
      { basis: "" },
      { providerStoresContent: true },
      { proxyStoresContent: true },
      { tracing: true },
      { provider: "openrouter" },
      { provider: "openai-codex" },
      { validUntil: "soon" },
    ])
      expect(() => load(x)).toThrow(EnvError);
  });
});

it("external workspace access is disabled by default and enabled startup rejects incomplete metadata without reflecting it", () => {
  const base = {
    DATABASE_URL: "postgres://app:x@localhost:5432/ocw",
    AUTH_DATABASE_URL: "postgres://auth:x@localhost:5432/ocw",
    REDIS_URL: "redis://localhost:6379",
    BETTER_AUTH_SECRET: "b".repeat(32),
    OCW_SETUP_TOKEN: "s".repeat(16),
    OCW_ENCRYPTION_KEY: "a".repeat(64),
  };
  expect(loadEnv(base).OCW_MCP_EXTERNAL).toBe("off");
  expect(loadEnv(base).mcpOAuth.enabled).toBe(false);
  expect(() => loadEnv({ ...base, OCW_MCP_EXTERNAL: "on" })).toThrow(EnvError);
  expect(() => loadEnv({ ...base, OCW_MCP_EXTERNAL: "true" })).toThrow(EnvError);
  const marker = "synthetic-do-not-print";
  let safe = false;
  try {
    loadEnv({ ...base, OCW_MCP_EXTERNAL: "on", OCW_MCP_PROFILE: marker });
  } catch (error) {
    safe = error instanceof EnvError && !error.message.includes(marker);
  }
  expect(safe).toBe(true);
});

describe("the recording transcriber (ADR-0164)", () => {
  const base = {
    DATABASE_URL: "postgres://app:x@localhost:5432/ocw",
    AUTH_DATABASE_URL: "postgres://auth:x@localhost:5432/ocw",
    REDIS_URL: "redis://localhost:6379",
    BETTER_AUTH_SECRET: "b".repeat(32),
    OCW_SETUP_TOKEN: "s".repeat(16),
    OCW_ENCRYPTION_KEY: "a".repeat(64),
  };

  it("is off by default and with compose's empty values, with an hour as the longest recording", () => {
    for (const env of [
      loadEnv(base),
      loadEnv({ ...base, OCW_TRANSCRIBE_URL: "", OCW_TRANSCRIBE_MAX_MINUTES: "" }),
    ]) {
      expect(env.OCW_TRANSCRIBE_URL).toBeNull();
      expect(env.OCW_TRANSCRIBE_MAX_MINUTES).toBe(60);
    }
  });

  it("refuses a bad URL and a limit out of range; its host is a platform host", () => {
    expect(() => loadEnv({ ...base, OCW_TRANSCRIBE_URL: "not a url" })).toThrow(/OCW_TRANSCRIBE_URL/);
    for (const minutes of ["0", "91", "1.5"])
      expect(() => loadEnv({ ...base, OCW_TRANSCRIBE_MAX_MINUTES: minutes })).toThrow(EnvError);
    expect(
      platformHostsFromEnv(loadEnv({ ...base, OCW_TRANSCRIBE_URL: "http://stt.internal:8000" })),
    ).toContain("stt.internal:8000");
  });
});
