import { afterEach, describe, expect, it } from "vitest";
import { CODEX_APP_SERVER_ARGS, codexChildEnv } from "./codex-runtime.js";
import {
  CODEX_PROXY_PROVIDER_ID,
  CODEX_PROXY_TOKEN_VAR,
  codexProxyArgs,
  codexProxyEnv,
} from "./proxy-args.js";

// A proxy-credential-shaped value joined at runtime, so no credential literal lives in the repo.
const PROXY_TOKEN = ["eyJhbGciOiJFZERTQSJ9", "eyJ0eXAiOiJtb2RlbF9wcm94eSJ9", "c2lnbmF0dXJl"].join(".");
const BASE = "https://ocw.example.com/api/v1/model-proxy/openai/v1";

const saved = { ...process.env };
afterEach(() => {
  process.env = { ...saved };
});

describe("codexProxyArgs (07.18.1 D-07)", () => {
  it("is the app-server arguments plus the SIWC provider overrides with only the base URL changed", () => {
    expect(CODEX_PROXY_PROVIDER_ID).toBe("ocw_pool");
    expect(CODEX_PROXY_TOKEN_VAR).toBe("CODEX_OCW_PROXY_TOKEN");
    expect(codexProxyArgs(BASE)).toEqual([
      ...CODEX_APP_SERVER_ARGS,
      "-c",
      'model_provider="ocw_pool"',
      "-c",
      'model_providers.ocw_pool.name="OCW account pool"',
      "-c",
      `model_providers.ocw_pool.base_url="${BASE}"`,
      "-c",
      'model_providers.ocw_pool.env_key="CODEX_OCW_PROXY_TOKEN"',
      "-c",
      'model_providers.ocw_pool.wire_api="responses"',
      "-c",
      "model_providers.ocw_pool.requires_openai_auth=false",
      "-c",
      "model_providers.ocw_pool.supports_websockets=false",
      "-c",
      'shell_environment_policy.exclude=["CODEX_OCW_PROXY_TOKEN"]',
    ]);
  });

  it("names the credential's variable, never the credential", () => {
    for (const arg of codexProxyArgs(BASE)) expect(arg).not.toContain(PROXY_TOKEN);
  });

  it.each([
    ["a quote", 'https://ocw.example.com/x"y'],
    ["a newline", "https://ocw.example.com/x\ny"],
    ["a backslash", "https://ocw.example.com/x\\y"],
    ["a control character", "https://ocw.example.com/x\u0007y"],
  ])("refuses a base URL with %s", (_what, url) => {
    expect(() => codexProxyArgs(url)).toThrow();
  });
});

describe("codexProxyEnv (07.18.1 D-04, D-07)", () => {
  it("is codexChildEnv without an API key plus the credential; no CODEX_HOME is added", () => {
    delete process.env.CODEX_HOME;
    process.env.OPENAI_API_KEY = "sk-should-not-leak";
    process.env.CODEX_API_KEY = "ck-should-not-leak";
    process.env.OCW_DEVICE_TOKEN = "device-secret";
    const env = codexProxyEnv(process.env, PROXY_TOKEN);
    expect(env).toEqual({ ...codexChildEnv(process.env, false), CODEX_OCW_PROXY_TOKEN: PROXY_TOKEN });
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.CODEX_API_KEY).toBeUndefined();
    expect("CODEX_HOME" in env).toBe(false);
    expect(Object.keys(env).filter((k) => k.startsWith("OCW_"))).toEqual([]);
  });

  it("never mutates the base env", () => {
    const base = { PATH: "/bin", OPENAI_API_KEY: "k" };
    codexProxyEnv(base, PROXY_TOKEN);
    expect(base).toEqual({ PATH: "/bin", OPENAI_API_KEY: "k" });
  });
});
