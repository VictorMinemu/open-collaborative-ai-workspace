import { describe, expect, it } from "vitest";
import {
  CLAUDE_POOL_PINNED_EMPTY_VARS,
  CLAUDE_POOL_PINNED_NETWORK_VARS,
  CLAUDE_POOL_STRIPPED_VARS,
} from "./pool-env.js";
import { CLAUDE_PROXY_CHILD_VARS, proxyChildEnv, proxyFlagEnv } from "./proxy-env.js";

// A proxy-credential-shaped value joined at runtime, so no credential literal lives in the repo.
const PROXY_TOKEN = ["eyJhbGciOiJFZERTQSJ9", "eyJ0eXAiOiJtb2RlbF9wcm94eSJ9", "c2lnbmF0dXJl"].join(".");
const BASE = "https://ocw.example.com/api/v1/model-proxy/anthropic";

describe("proxyChildEnv (07.18.1 D-04, D-06)", () => {
  it("strips every competing credential and the inherited OAuth token, then adds the proxy credential and the pins", () => {
    const base: Record<string, string | undefined> = { PATH: "/usr/bin", HOME: "/home/a" };
    for (const k of CLAUDE_POOL_STRIPPED_VARS) base[k] = "inherited";
    const env = proxyChildEnv(base, PROXY_TOKEN);
    for (const k of CLAUDE_POOL_STRIPPED_VARS) {
      if (k === "ANTHROPIC_AUTH_TOKEN") continue;
      expect(env[k], k).toBeUndefined();
    }
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe(PROXY_TOKEN);
    expect(env).toMatchObject({
      PATH: "/usr/bin",
      HOME: "/home/a",
      CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      CLAUDE_CODE_DISABLE_FAST_MODE: "1",
    });
  });

  it("never mutates the base env", () => {
    const base = { ANTHROPIC_API_KEY: "k", PATH: "/bin" };
    proxyChildEnv(base, PROXY_TOKEN);
    expect(base).toEqual({ ANTHROPIC_API_KEY: "k", PATH: "/bin" });
  });
});

describe("proxyFlagEnv (07.18.1 D-04, A-06 reuse)", () => {
  it("pins the proxy base URL, the empty credential and provider variables and the daemon's network variables", () => {
    const env = proxyFlagEnv(
      { HTTPS_PROXY: "http://proxy.corp.example:3128", NODE_EXTRA_CA_CERTS: "/ca.pem" },
      BASE,
    );
    expect(env.ANTHROPIC_BASE_URL).toBe(BASE);
    for (const k of CLAUDE_POOL_PINNED_EMPTY_VARS) {
      if (k === "ANTHROPIC_AUTH_TOKEN") continue;
      expect(env[k], k).toBe("");
    }
    expect(env.HTTPS_PROXY).toBe("http://proxy.corp.example:3128");
    expect(env.NODE_EXTRA_CA_CERTS).toBe("/ca.pem");
    for (const k of CLAUDE_POOL_PINNED_NETWORK_VARS.filter(
      (v) => v !== "HTTPS_PROXY" && v !== "NODE_EXTRA_CA_CERTS",
    )) {
      expect(env[k], k).toBe("");
    }
  });

  it("never carries the credential: no ANTHROPIC_AUTH_TOKEN key (it would replace the child's)", () => {
    const env = proxyFlagEnv({ ANTHROPIC_AUTH_TOKEN: PROXY_TOKEN }, BASE);
    expect("ANTHROPIC_AUTH_TOKEN" in env).toBe(false);
    expect(Object.values(env)).not.toContain(PROXY_TOKEN);
  });

  it("pins the scrub, nonessential-traffic and fast-mode switches so a project cannot turn them off", () => {
    expect(proxyFlagEnv({}, BASE)).toMatchObject(CLAUDE_PROXY_CHILD_VARS);
  });
});
