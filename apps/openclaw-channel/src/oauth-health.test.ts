import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  classifyRefreshError,
  createOpenClawOAuthHealth,
  isChatgptProfileId,
  isRefreshFence,
  OPENCLAW_REFRESH_FENCE_PREFIX,
} from "./oauth-health.js";
import type { PluginRuntimeLike } from "./openclaw-port.js";

/**
 * 07.13.1.1.1 (D-05, D-06, D-08): OpenClaw's own forced refresh behind the health driver, the refresh-error codes and
 * the refresh-fence check, pinned to strings read from the pinned 2026.9.7 image (the fixture). The real SDK module is
 * loaded by the pinned-image smoke (scenario keepalive).
 */

type Fixture = {
  fence: {
    prefix: string;
    expiresMarker: number;
    shape: { claimHexChars: number; digestHexChars: number };
    pending: { accessAfterPrefix: string; refreshAfterPrefix: string };
    failed: { accessAfterPrefix: string; refreshAfterPrefix: string };
  };
  exports: Record<string, { names: string[] }>;
  samples: Array<{
    what: string;
    message: string;
    reason?: string;
    status?: number;
    code?: string;
    name?: string;
    expect: { state: string; code: string };
  }>;
};

const fixture = JSON.parse(
  readFileSync(new URL("./testing/fixtures/openclaw-2026.9.7-oauth.json", import.meta.url), "utf8"),
) as Fixture;

const SENTINEL = "fake-access-token-SENTINEL-not-a-secret";
const NOW = Date.parse("2026-11-30T12:00:00.000Z");
const IN_8_DAYS = NOW + 8 * 24 * 3_600_000;
const IN_1_HOUR = NOW + 3_600_000;

function sampleError(s: Fixture["samples"][number]): Error {
  const e = new Error(s.message) as Error & Record<string, unknown>;
  if (s.name) e.name = s.name;
  if (s.reason) e.reason = s.reason;
  if (s.status) e.status = s.status;
  if (s.code) e.code = s.code;
  return e;
}

/** The fence shapes are templates in the fixture (no secret-looking literal); filled with low-entropy hex here. */
const fenceValue = (shape: string) =>
  shape
    .replace("<claim>", "c".repeat(fixture.fence.shape.claimHexChars))
    .replace("<digest>", "d".repeat(fixture.fence.shape.digestHexChars));
const pendingFence = {
  access: fixture.fence.prefix + fenceValue(fixture.fence.pending.accessAfterPrefix),
  refresh: fixture.fence.prefix + fenceValue(fixture.fence.pending.refreshAfterPrefix),
  expires: fixture.fence.expiresMarker,
};
const failedFence = {
  access: fixture.fence.prefix + fenceValue(fixture.fence.failed.accessAfterPrefix),
  refresh: fixture.fence.prefix + fenceValue(fixture.fence.failed.refreshAfterPrefix),
  expires: fixture.fence.expiresMarker,
};

describe("the fixture matches what the plugin relies on", () => {
  it("names the fence prefix the code checks and the SDK exports the driver loads", () => {
    expect(fixture.fence.prefix).toBe(OPENCLAW_REFRESH_FENCE_PREFIX);
    expect(fixture.exports["openclaw/plugin-sdk/agent-runtime"]?.names).toEqual(
      expect.arrayContaining(["resolveApiKeyForProfile", "ensureAuthProfileStore"]),
    );
    expect(fixture.exports["openclaw/plugin-sdk/provider-auth"]?.names).toContain(
      "updateAuthProfileStoreWithLock",
    );
  });
});

describe("classifyRefreshError", () => {
  for (const s of fixture.samples) {
    it(`${s.what} → ${s.expect.state} / ${s.expect.code}`, () => {
      expect(classifyRefreshError(sampleError(s))).toEqual(s.expect);
    });
  }

  it("reads a terminal reason from the cause chain (OpenClaw wraps the provider error)", () => {
    const inner = Object.assign(new Error("OpenAI Codex token refresh failed (HTTP 401)."), {
      oauthRefreshFailure: { reason: "refresh_token_reused", status: 401 },
    });
    const outer = new Error("OAuth token refresh failed for openai: see cause", { cause: inner });
    expect(classifyRefreshError(outer)).toEqual({ state: "needs_sign_in", code: "refresh_token_reused" });
  });

  it("reads AggregateError members (a refresh failure whose cleanup also failed)", () => {
    const agg = new AggregateError(
      [new Error("OpenAI Codex token refresh error: read ECONNRESET"), new Error("cleanup")],
      "OAuth refresh failed and cleanup could not be completed.",
    );
    expect(classifyRefreshError(agg)).toEqual({ state: "transient", code: "network" });
  });

  it("answers only a state and a code, never the message or a token in it", () => {
    const result = classifyRefreshError(
      new Error(
        `OAuth token refresh failed for openai: bad token ${SENTINEL} (HTTP 401; code=invalid_grant)`,
      ),
    );
    expect(result).toEqual({ state: "needs_sign_in", code: "invalid_grant" });
    expect(Object.keys(result).sort()).toEqual(["code", "state"]);
    expect(JSON.stringify(result)).not.toContain("SENTINEL");
  });

  it("a non-error value is a transient unknown", () => {
    expect(classifyRefreshError(undefined)).toEqual({ state: "transient", code: "unknown" });
    expect(classifyRefreshError("weird")).toEqual({ state: "transient", code: "unknown" });
  });
});

describe("isRefreshFence / isChatgptProfileId", () => {
  it("is true for the pending and the failed fence shapes, on access or refresh", () => {
    expect(isRefreshFence(pendingFence)).toBe(true);
    expect(isRefreshFence(failedFence)).toBe(true);
    expect(isRefreshFence({ access: "a-real-looking-token", refresh: failedFence.refresh })).toBe(true);
    expect(isRefreshFence({ access: pendingFence.access, refresh: "r" })).toBe(true);
    expect(isRefreshFence({ access: "a", refresh: "r", expires: IN_1_HOUR })).toBe(false);
    expect(isRefreshFence({})).toBe(false);
    expect(isRefreshFence(undefined)).toBe(false);
  });

  it("accepts only openai: ids of at most 120 characters", () => {
    expect(isChatgptProfileId("openai:pool-a")).toBe(true);
    expect(isChatgptProfileId("openai:owner@example.test")).toBe(true);
    expect(isChatgptProfileId("openai:")).toBe(false);
    expect(isChatgptProfileId("anthropic:pool-a")).toBe(false);
    expect(isChatgptProfileId(`openai:${"x".repeat(114)}`)).toBe(false);
    expect(isChatgptProfileId(42)).toBe(false);
  });
});

type Store = {
  profiles: Record<string, Record<string, unknown>>;
  usageStats?: Record<string, Record<string, unknown>>;
};

function fakeOpenClaw(store: Store, resolve?: (params: Record<string, unknown>) => Promise<unknown>) {
  const cfg = { agents: { entries: {} } };
  const runtime = {
    config: { current: () => cfg, mutateConfigFile: async () => undefined },
    channel: {} as PluginRuntimeLike["channel"],
    modelAuth: { ensureAuthProfileStore: () => structuredClone(store) },
  } as unknown as PluginRuntimeLike;
  const resolveCalls: Array<Record<string, unknown>> = [];
  const ensureCalls: unknown[][] = [];
  const updates: number[] = [];
  let lockBusy = false;
  const agentRuntime = {
    ensureAuthProfileStore: (...args: unknown[]) => {
      ensureCalls.push(args);
      return structuredClone(store);
    },
    resolveApiKeyForProfile: vi.fn(async (params: Record<string, unknown>) => {
      resolveCalls.push(params);
      if (resolve) return resolve(params);
      // OpenClaw rotates the credential under its own lock and writes the new expiry.
      const id = params.profileId as string;
      const cred = store.profiles[id];
      if (!cred) return null;
      cred.access = SENTINEL;
      cred.expires = IN_8_DAYS;
      return { apiKey: SENTINEL, provider: "openai", email: null };
    }),
  };
  const providerAuth = {
    updateAuthProfileStoreWithLock: async (params: { updater: (s: Store) => boolean }) => {
      if (lockBusy) return null;
      const draft = structuredClone(store);
      const changed = params.updater(draft);
      if (changed) {
        store.usageStats = draft.usageStats;
        store.profiles = draft.profiles;
        updates.push(1);
      }
      return draft;
    },
  };
  const load = async (specifier: string) => {
    if (specifier === "openclaw/plugin-sdk/agent-runtime") return agentRuntime;
    if (specifier === "openclaw/plugin-sdk/provider-auth") return providerAuth;
    throw new Error(`unexpected module ${specifier}`);
  };
  const lines: string[] = [];
  const log = {
    info: (m: string) => lines.push(m),
    warn: (m: string) => lines.push(m),
    error: (m: string) => lines.push(m),
  };
  const health = createOpenClawOAuthHealth({ runtime, load, log });
  return {
    health,
    cfg,
    store,
    resolveCalls,
    ensureCalls,
    agentRuntime,
    updates,
    lines,
    setLockBusy: (v: boolean) => {
      lockBusy = v;
    },
  };
}

const oauth = (over: Record<string, unknown> = {}) => ({
  type: "oauth",
  provider: "openai",
  access: "old-access",
  refresh: "old-refresh",
  expires: IN_1_HOUR,
  ...over,
});

describe("createOpenClawOAuthHealth: refresh", () => {
  it("calls OpenClaw's resolveApiKeyForProfile with forceRefresh and answers ok with the re-read expiry", async () => {
    const oc = fakeOpenClaw({ profiles: { "openai:pool-a": oauth() } });
    const result = await oc.health.refresh("openai:pool-a");
    expect(result).toEqual({
      profileId: "openai:pool-a",
      state: "ok",
      expiresAt: new Date(IN_8_DAYS).toISOString(),
      code: null,
    });
    expect(oc.resolveCalls).toHaveLength(1);
    const call = oc.resolveCalls[0] as Record<string, unknown>;
    expect(call.forceRefresh).toBe(true);
    expect(call.profileId).toBe("openai:pool-a");
    expect(call.cfg).toBe(oc.cfg);
    // Review HI-06: never an abort signal, so nothing can cut OpenClaw's refresh mid-exchange.
    expect("signal" in call).toBe(false);
    expect((call.store as Store).profiles["openai:pool-a"]).toBeDefined();
    expect(oc.ensureCalls[0]).toEqual([undefined, { allowKeychainPrompt: false }]);
    expect(JSON.stringify({ result, lines: oc.lines })).not.toContain("SENTINEL");
  });

  it("a null answer (profile gone or incompatible) is needs_sign_in / missing", async () => {
    const oc = fakeOpenClaw({ profiles: { "openai:pool-a": oauth() } }, async () => null);
    expect(await oc.health.refresh("openai:pool-a")).toEqual({
      profileId: "openai:pool-a",
      state: "needs_sign_in",
      expiresAt: null,
      code: "missing",
    });
  });

  it("a profile the store does not hold (or not a ChatGPT OAuth one) is missing, without calling the SDK", async () => {
    const oc = fakeOpenClaw({
      profiles: { "openai:key": { type: "api_key", provider: "openai", key: "k" } },
    });
    for (const id of ["openai:pool-gone", "openai:key"]) {
      expect(await oc.health.refresh(id)).toEqual({
        profileId: id,
        state: "needs_sign_in",
        expiresAt: null,
        code: "missing",
      });
    }
    expect(oc.resolveCalls).toEqual([]);
  });

  it("a failed fence is needs_sign_in / fenced and a pending one transient / fenced, without calling the SDK", async () => {
    const oc = fakeOpenClaw({
      profiles: { "openai:pool-f": oauth(failedFence), "openai:pool-p": oauth(pendingFence) },
    });
    expect(await oc.health.refresh("openai:pool-f")).toEqual({
      profileId: "openai:pool-f",
      state: "needs_sign_in",
      expiresAt: null,
      code: "fenced",
    });
    expect(await oc.health.refresh("openai:pool-p")).toEqual({
      profileId: "openai:pool-p",
      state: "transient",
      expiresAt: null,
      code: "fenced",
    });
    expect(oc.resolveCalls).toEqual([]);
  });

  it("precheck answers from the store with no refresh: missing, fenced, or null for a profile to refresh", async () => {
    const oc = fakeOpenClaw({
      profiles: { "openai:pool-a": oauth(), "openai:pool-f": oauth(failedFence) },
    });
    const precheck = oc.health.precheck;
    expect(precheck).toBeDefined();
    expect(await precheck?.("openai:pool-gone")).toEqual({
      profileId: "openai:pool-gone",
      state: "needs_sign_in",
      expiresAt: null,
      code: "missing",
    });
    expect((await precheck?.("openai:pool-f"))?.code).toBe("fenced");
    expect(await precheck?.("openai:pool-a")).toBeNull();
    expect(oc.resolveCalls).toEqual([]);
  });

  it("a thrown refresh error is classified; a transient one keeps the stored expiry, a terminal one none", async () => {
    const reused = fixture.samples.find((s) => s.expect.code === "refresh_token_reused")!;
    const reset = fixture.samples.find((s) => s.expect.code === "network")!;
    let next: Error = sampleError(reused);
    const oc = fakeOpenClaw({ profiles: { "openai:pool-a": oauth() } }, async () => {
      throw Object.assign(next, { access: SENTINEL });
    });
    expect(await oc.health.refresh("openai:pool-a")).toEqual({
      profileId: "openai:pool-a",
      state: "needs_sign_in",
      expiresAt: null,
      code: "refresh_token_reused",
    });
    next = sampleError(reset);
    expect(await oc.health.refresh("openai:pool-a")).toEqual({
      profileId: "openai:pool-a",
      state: "transient",
      expiresAt: new Date(IN_1_HOUR).toISOString(),
      code: "network",
    });
    expect(oc.lines.join("\n")).not.toContain("SENTINEL");
  });

  it("a transient error that left OpenClaw's failed fence behind is needs_sign_in / fenced (seen in the pinned image)", async () => {
    const dns = fixture.samples.find((s) => s.message.includes("EAI_AGAIN"))!;
    const store: Store = { profiles: { "openai:pool-a": oauth() } };
    const oc = fakeOpenClaw(store, async () => {
      // What 2026.9.7 does when its refresh throws: the claimed generation stays fenced, terminally.
      store.profiles["openai:pool-a"] = oauth(failedFence);
      throw sampleError(dns);
    });
    expect(await oc.health.refresh("openai:pool-a")).toEqual({
      profileId: "openai:pool-a",
      state: "needs_sign_in",
      expiresAt: null,
      code: "fenced",
    });
  });

  it("a refresh OpenClaw reports timed out is transient / timeout", async () => {
    const oc = fakeOpenClaw({ profiles: { "openai:pool-a": oauth() } }, async () => {
      throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
    });
    expect((await oc.health.refresh("openai:pool-a")).code).toBe("timeout");
  });

  it("a module that cannot be loaded is a transient unknown", async () => {
    const runtime = {
      config: { current: () => ({}) },
      modelAuth: { ensureAuthProfileStore: () => ({ profiles: {} }) },
    } as unknown as PluginRuntimeLike;
    const health = createOpenClawOAuthHealth({
      runtime,
      load: async () => {
        throw new Error("Cannot find module");
      },
    });
    expect(await health.refresh("openai:pool-a")).toEqual({
      profileId: "openai:pool-a",
      state: "transient",
      expiresAt: null,
      code: "unknown",
    });
  });
});

describe("createOpenClawOAuthHealth: profiles", () => {
  it("lists the ChatGPT OAuth profiles with their expiry; a failed fence is not usable, a pending one is", async () => {
    const oc = fakeOpenClaw({
      profiles: {
        "openai:pool-a": oauth(),
        "openai:pool-f": oauth(failedFence),
        "openai:pool-p": oauth(pendingFence),
        "openai:pool-n": oauth({ expires: undefined }),
        "anthropic:pool-x": { type: "token", provider: "anthropic", tokenRef: {} },
      },
    });
    expect(await oc.health.profiles()).toEqual([
      { profileId: "openai:pool-a", expiresAt: new Date(IN_1_HOUR).toISOString(), usable: true },
      { profileId: "openai:pool-f", expiresAt: null, usable: false },
      { profileId: "openai:pool-p", expiresAt: null, usable: true },
      { profileId: "openai:pool-n", expiresAt: null, usable: true },
    ]);
  });
});

describe("createOpenClawOAuthHealth: clearAuthCooldown", () => {
  it("removes an auth cooldown and an auth_permanent disable window of that profile only, under the lock", async () => {
    const oc = fakeOpenClaw({
      profiles: { "openai:pool-a": oauth(), "openai:pool-b": oauth() },
      usageStats: {
        "openai:pool-a": {
          cooldownUntil: NOW + 60_000,
          cooldownReason: "auth",
          disabledUntil: NOW + 600_000,
          disabledReason: "auth_permanent",
          lastFailureAt: NOW - 1_000,
          errorCount: 2,
        },
        "openai:pool-b": { cooldownUntil: NOW + 60_000, cooldownReason: "auth" },
      },
    });
    expect(await oc.health.clearAuthCooldown("openai:pool-a")).toBe(true);
    expect(oc.updates).toHaveLength(1);
    expect(oc.store.usageStats?.["openai:pool-a"]).toEqual({ lastFailureAt: NOW - 1_000, errorCount: 2 });
    expect(oc.store.usageStats?.["openai:pool-b"]).toEqual({
      cooldownUntil: NOW + 60_000,
      cooldownReason: "auth",
    });
  });

  it("leaves rate-limit cooldowns and billing windows alone, and writes nothing when there is nothing to clear", async () => {
    const stats = {
      cooldownUntil: NOW + 60_000,
      cooldownReason: "rate_limit",
      disabledUntil: NOW + 600_000,
      disabledReason: "billing",
    };
    const oc = fakeOpenClaw({
      profiles: { "openai:pool-a": oauth() },
      usageStats: { "openai:pool-a": { ...stats } },
    });
    expect(await oc.health.clearAuthCooldown("openai:pool-a")).toBe(false);
    expect(await oc.health.clearAuthCooldown("openai:pool-none")).toBe(false);
    expect(oc.updates).toEqual([]);
    expect(oc.store.usageStats?.["openai:pool-a"]).toEqual(stats);
  });

  it("answers false (logged) when OpenClaw's lock is busy", async () => {
    const oc = fakeOpenClaw({
      profiles: { "openai:pool-a": oauth() },
      usageStats: { "openai:pool-a": { cooldownUntil: NOW + 60_000, cooldownReason: "auth" } },
    });
    oc.setLockBusy(true);
    expect(await oc.health.clearAuthCooldown("openai:pool-a")).toBe(false);
    expect(oc.lines.some((l) => l.includes("openai:pool-a"))).toBe(true);
  });
});

describe("createOpenClawOAuthHealth: authFailuresSince", () => {
  it("answers the provider's profiles with an auth / auth_permanent failure at or after the instant", async () => {
    const t = NOW - 5_000;
    const oc = fakeOpenClaw({
      profiles: {
        "openai:pool-a": oauth(),
        "openai:pool-p": oauth(),
        "openai:pool-r": oauth(),
        "openai:pool-o": oauth(),
        "anthropic:pool-x": { type: "token", provider: "anthropic" },
      },
      usageStats: {
        "openai:pool-a": { cooldownUntil: NOW + 30_000, cooldownReason: "auth", lastFailureAt: t },
        "openai:pool-p": {
          disabledUntil: NOW + 600_000,
          disabledReason: "auth_permanent",
          lastFailureAt: t + 1,
        },
        "openai:pool-r": { cooldownUntil: NOW + 30_000, cooldownReason: "rate_limit", lastFailureAt: t + 2 },
        "openai:pool-o": { cooldownUntil: NOW + 30_000, cooldownReason: "auth", lastFailureAt: t - 1 },
        "anthropic:pool-x": { cooldownUntil: NOW + 30_000, cooldownReason: "auth", lastFailureAt: t + 3 },
      },
    });
    expect(await oc.health.authFailuresSince("openai", t)).toEqual(["openai:pool-a", "openai:pool-p"]);
    expect(await oc.health.authFailuresSince("anthropic", t)).toEqual(["anthropic:pool-x"]);
    expect(await oc.health.authFailuresSince("openai", NOW)).toEqual([]);
  });

  it("answers [] when the store cannot be read", async () => {
    const runtime = { config: { current: () => ({}) } } as unknown as PluginRuntimeLike;
    const health = createOpenClawOAuthHealth({ runtime });
    expect(await health.authFailuresSince("openai", 0)).toEqual([]);
  });
});
