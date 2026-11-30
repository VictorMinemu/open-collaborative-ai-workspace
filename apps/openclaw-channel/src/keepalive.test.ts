import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type AccountPoolKeepAliveEvent,
  AgentChannelEventTypes,
  type AgentChannelPoolHealthReport,
  type CellOAuthHealth,
} from "./agent-channel-protocol.js";
import type { AgentChannelClient } from "./api-client.js";
import { createAgentChannelClient } from "./api-client.js";
import { type BridgeOptions, createBridge } from "./bridge.js";
import { CHATGPT_TOKEN_ORIGIN, createCellKeepAlive, tokenHostReachable } from "./keepalive.js";
import type { OAuthHealthDriver, OAuthProfileState } from "./oauth-health.js";
import { startFakeAgentChannelApi } from "./testing/fake-agent-channel-api.js";

/**
 * 07.13.1.1.1 (D-06): the API's `account_pool.keepalive.v1` reaches the cell's keep-alive, which refreshes each listed
 * ChatGPT pool profile one at a time through OpenClaw's own refresh (the health driver) and answers with one
 * `POST /pool-health`. Ids, states and codes only: the access token a refresh produced never leaves the module.
 */

const SENTINEL = "fake-access-token-SENTINEL-not-a-secret";
const NOW = Date.parse("2026-11-30T12:00:00.000Z");
const LATER = "2026-12-08T12:00:00.000Z";

function event(over: Partial<AccountPoolKeepAliveEvent> = {}): AccountPoolKeepAliveEvent {
  return {
    type: AgentChannelEventTypes.accountPoolKeepAlive,
    organizationId: "0199a000-0000-7000-8000-0000000000o1",
    cellId: "0199a000-0000-7000-8000-0000000000c1",
    seq: 7,
    requestId: "0199a000-0000-7000-8000-0000000000r1",
    startBefore: new Date(NOW + 60 * 60_000).toISOString(),
    profileIds: ["openai:pool-a", "openai:pool-b", "anthropic:pool-x"],
    ...over,
  };
}

type Outcome = Omit<CellOAuthHealth, "profileId"> | (() => Promise<Omit<CellOAuthHealth, "profileId">>);

function harness(
  outcomes: Record<string, Outcome> = {},
  opts: {
    reportFails?: boolean;
    clock?: { t: number };
    stored?: OAuthProfileState[];
    reachable?: () => Promise<boolean>;
    /** The profiles the store holds (a precheck answers missing for the others); absent = no precheck. */
    held?: readonly string[];
  } = {},
) {
  const calls: string[] = [];
  const probes: number[] = [];
  const active = new Set<string>();
  let overlap = false;
  const reports: AgentChannelPoolHealthReport[] = [];
  const lines: string[] = [];
  const cleared: string[] = [];
  const health: OAuthHealthDriver = {
    async profiles() {
      return opts.stored ?? [];
    },
    async refresh(profileId) {
      calls.push(profileId);
      if (active.size > 0) overlap = true;
      active.add(profileId);
      try {
        // The token OpenClaw's refresh produced exists here, in the driver, and must stop here.
        const minted = { apiKey: SENTINEL };
        void minted;
        const o = outcomes[profileId] ?? { state: "ok", expiresAt: LATER, code: null };
        const result = typeof o === "function" ? await o() : o;
        // A sloppy driver could even hand back extra fields: the keep-alive keeps only the contract's four.
        return { profileId, ...result, apiKey: SENTINEL } as CellOAuthHealth;
      } finally {
        active.delete(profileId);
      }
    },
    async clearAuthCooldown(profileId) {
      cleared.push(profileId);
      return true;
    },
    async authFailuresSince() {
      return [];
    },
    ...(opts.held
      ? {
          async precheck(profileId: string) {
            return opts.held?.includes(profileId)
              ? null
              : { profileId, state: "needs_sign_in" as const, expiresAt: null, code: "missing" as const };
          },
        }
      : {}),
  };
  const log = {
    info: (m: string) => lines.push(m),
    warn: (m: string) => lines.push(m),
    error: (m: string) => lines.push(m),
  };
  const reachable = opts.reachable;
  const keepAlive = createCellKeepAlive({
    health,
    report: async (body) => {
      if (opts.reportFails) throw new Error(`POST /pool-health failed ${SENTINEL}`);
      reports.push(structuredClone(body));
    },
    log,
    now: () => opts.clock?.t ?? NOW,
    ...(reachable
      ? {
          reachable: () => {
            probes.push(1);
            return reachable();
          },
        }
      : {}),
  });
  return { keepAlive, calls, reports, lines, cleared, probes, overlap: () => overlap };
}

describe("bridge: account_pool.keepalive.v1 reaches the keep-alive", () => {
  function bridgeWith(keepAlive: BridgeOptions["keepAlive"]) {
    const lines: string[] = [];
    const client = { async getCell() {}, async reportStatus() {} } as unknown as AgentChannelClient;
    const port = {
      async dispatchMention() {},
      async reconcile() {
        return { changed: false, results: [] };
      },
    } as unknown as BridgeOptions["port"];
    const bridge = createBridge({
      client,
      port,
      signal: new AbortController().signal,
      log: { info: (m) => lines.push(m), warn: (m) => lines.push(m), error: (m) => lines.push(m) },
      ...(keepAlive ? { keepAlive } : {}),
    });
    return { bridge, lines };
  }

  it("hands the parsed event to the keep-alive", async () => {
    const seen: AccountPoolKeepAliveEvent[] = [];
    const { bridge } = bridgeWith({
      async handle(e) {
        seen.push(e);
      },
    });
    const e = event();
    await bridge.handleFrame({ type: AgentChannelEventTypes.accountPoolKeepAlive, seq: 7, data: e });
    await expect.poll(() => seen.length).toBe(1);
    expect(seen[0]).toEqual(e);
  });

  it("does not hold the frame while the keep-alive runs (background, like a sign-in)", async () => {
    let release: () => void = () => {};
    const { bridge } = bridgeWith({
      handle: () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    });
    await bridge.handleFrame({ type: AgentChannelEventTypes.accountPoolKeepAlive, seq: 7, data: event() });
    release();
  });

  it("skips an invalid payload with a warning naming the seq and the field path only", async () => {
    const seen: unknown[] = [];
    const { bridge, lines } = bridgeWith({
      async handle(e) {
        seen.push(e);
      },
    });
    const bad = { ...event(), profileIds: [`openai:${"x".repeat(200)}${SENTINEL}`] };
    await bridge.handleFrame({ type: AgentChannelEventTypes.accountPoolKeepAlive, seq: 9, data: bad });
    expect(seen).toEqual([]);
    const warning = lines.find((l) => l.includes("seq=9"));
    expect(warning).toContain("profileIds.0");
    expect(lines.join("\n")).not.toContain(SENTINEL);
  });

  it("never throws out of handleFrame when the keep-alive fails, synchronously or not", async () => {
    const sync = bridgeWith({
      handle() {
        throw new Error(SENTINEL);
      },
    });
    await expect(
      sync.bridge.handleFrame({ type: AgentChannelEventTypes.accountPoolKeepAlive, seq: 7, data: event() }),
    ).resolves.toBeUndefined();
    const rejecting = bridgeWith({ handle: () => Promise.reject(new Error(SENTINEL)) });
    await expect(
      rejecting.bridge.handleFrame({
        type: AgentChannelEventTypes.accountPoolKeepAlive,
        seq: 7,
        data: event(),
      }),
    ).resolves.toBeUndefined();
    await new Promise((r) => setTimeout(r, 0));
    expect([...sync.lines, ...rejecting.lines].join("\n")).not.toContain(SENTINEL);
  });

  it("ignores the frame (logged) when the cell has no keep-alive", async () => {
    const { bridge, lines } = bridgeWith(undefined);
    await bridge.handleFrame({ type: AgentChannelEventTypes.accountPoolKeepAlive, seq: 7, data: event() });
    expect(lines.some((l) => l.includes("seq=7") && l.includes("ignored"))).toBe(true);
  });
});

describe("createCellKeepAlive: never a refresh it cannot finish", () => {
  it("asks for no refresh while the token host is unreachable and reports every listed profile transient", async () => {
    const h = harness({}, { reachable: async () => false });
    await h.keepAlive.handle(event());
    expect(h.calls).toEqual([]);
    expect(h.reports).toEqual([
      {
        claude: [],
        chatgpt: [
          { profileId: "openai:pool-a", state: "transient", expiresAt: null, code: "unknown" },
          { profileId: "openai:pool-b", state: "transient", expiresAt: null, code: "unknown" },
        ],
      },
    ]);
    expect(h.lines.some((l) => l.includes("token host is unreachable"))).toBe(true);
  });

  // CI cell smoke (no egress): a profile the cell does not hold is answered from the store, never gated by the probe.
  it("an unknown profile is needs_sign_in / missing even with the host unreachable; no probe when nothing is due", async () => {
    const h = harness({}, { reachable: async () => false, held: [] });
    await h.keepAlive.handle(event({ profileIds: ["openai:pool-gone"] }));
    expect(h.probes).toEqual([]);
    expect(h.calls).toEqual([]);
    expect(h.reports).toEqual([
      {
        claude: [],
        chatgpt: [
          { profileId: "openai:pool-gone", state: "needs_sign_in", expiresAt: null, code: "missing" },
        ],
      },
    ]);
    expect(h.lines).toContain(
      "account pool keep-alive 0199a000-0000-7000-8000-0000000000r1: 0 ok, 1 needs sign-in, 0 transient",
    );
  });

  it("a held due profile with the host unreachable is transient with no refresh; an unknown one beside it is missing", async () => {
    const h = harness({}, { reachable: async () => false, held: ["openai:pool-a"] });
    await h.keepAlive.handle(event({ profileIds: ["openai:pool-gone", "openai:pool-a"] }));
    expect(h.probes).toEqual([1]);
    expect(h.calls).toEqual([]);
    expect(h.reports[0]?.chatgpt).toEqual([
      { profileId: "openai:pool-gone", state: "needs_sign_in", expiresAt: null, code: "missing" },
      { profileId: "openai:pool-a", state: "transient", expiresAt: null, code: "unknown" },
    ]);
  });

  it("a probe that throws counts as unreachable; a reachable host refreshes as usual", async () => {
    const down = harness({}, { reachable: async () => Promise.reject(new Error("dns")) });
    await down.keepAlive.handle(event());
    expect(down.calls).toEqual([]);
    const up = harness({}, { reachable: async () => true });
    await up.keepAlive.handle(event());
    expect(up.calls).toEqual(["openai:pool-a", "openai:pool-b"]);
  });

  it("tokenHostReachable: any HTTP answer is reachable, a network error is not; a bare HEAD with no credential", async () => {
    const seen: { url: string; init: RequestInit | undefined }[] = [];
    const answers = (async (url: string, init?: RequestInit) => {
      seen.push({ url, init });
      return new Response(null, { status: 403 });
    }) as unknown as typeof fetch;
    expect(await tokenHostReachable(answers)).toBe(true);
    expect(seen[0]?.url).toBe(CHATGPT_TOKEN_ORIGIN);
    expect(seen[0]?.init?.method).toBe("HEAD");
    expect(seen[0]?.init?.headers).toBeUndefined();
    const fails = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    expect(await tokenHostReachable(fails)).toBe(false);
  });
});

describe("createCellKeepAlive: handle", () => {
  it("refreshes the ChatGPT ids one at a time and reports them once, never the anthropic id", async () => {
    const h = harness({
      "openai:pool-b": { state: "needs_sign_in", expiresAt: null, code: "refresh_token_reused" },
    });
    await h.keepAlive.handle(event());
    expect(h.calls).toEqual(["openai:pool-a", "openai:pool-b"]);
    expect(h.overlap()).toBe(false);
    expect(h.reports).toEqual([
      {
        claude: [],
        chatgpt: [
          { profileId: "openai:pool-a", state: "ok", expiresAt: LATER, code: null },
          {
            profileId: "openai:pool-b",
            state: "needs_sign_in",
            expiresAt: null,
            code: "refresh_token_reused",
          },
        ],
      },
    ]);
    expect(h.lines).toContain(
      "account pool keep-alive 0199a000-0000-7000-8000-0000000000r1: 1 ok, 1 needs sign-in, 0 transient",
    );
  });

  it("never refreshes more than 20 profiles, nor an id twice", async () => {
    const ids = Array.from({ length: 25 }, (_, i) => `openai:pool-${i}`);
    const h = harness();
    await h.keepAlive.handle({ ...event(), profileIds: ["openai:pool-0", ...ids] });
    expect(h.calls).toEqual(ids.slice(0, 20));
    expect(h.reports[0]?.chatgpt).toHaveLength(20);
  });

  it("sends no report when no ChatGPT profile was listed", async () => {
    const h = harness();
    await h.keepAlive.handle({ ...event(), profileIds: ["anthropic:pool-x", "openai:"] });
    expect(h.calls).toEqual([]);
    expect(h.reports).toEqual([]);
  });

  it("a driver that throws yields transient / unknown; a failed report is logged and swallowed", async () => {
    const h = harness(
      {
        "openai:pool-a": () => Promise.reject(new Error(`refresh blew up with ${SENTINEL}`)),
      },
      { reportFails: true },
    );
    await expect(h.keepAlive.handle(event())).resolves.toBeUndefined();
    // The circuit breaker (review CR-01): a transient result ends the run.
    expect(h.calls).toEqual(["openai:pool-a"]);
    expect(h.lines.some((l) => l.includes("not reported"))).toBe(true);
    expect(h.lines.join("\n")).not.toContain(SENTINEL);
  });

  it("reports a throwing driver's profile as transient / unknown", async () => {
    const h = harness({ "openai:pool-a": () => Promise.reject(new Error(SENTINEL)) });
    await h.keepAlive.handle(event({ profileIds: ["openai:pool-a"] }));
    expect(h.reports[0]?.chatgpt).toEqual([
      { profileId: "openai:pool-a", state: "transient", expiresAt: null, code: "unknown" },
    ]);
  });

  it("a driver answer outside the contract (bad code, bad date) is reported as transient / unknown", async () => {
    const h = harness({
      "openai:pool-a": { state: "ok", expiresAt: "tomorrow", code: null },
      "openai:pool-b": { state: "needs_sign_in", expiresAt: null, code: "made_up" as never },
    });
    await h.keepAlive.handle(event());
    expect(h.reports[0]?.chatgpt).toEqual([
      { profileId: "openai:pool-a", state: "transient", expiresAt: null, code: "unknown" },
      { profileId: "openai:pool-b", state: "transient", expiresAt: null, code: "unknown" },
    ]);
  });

  it("ignores a command seen after its startBefore (a replay after downtime): one log line, no report", async () => {
    const h = harness();
    await h.keepAlive.handle(event({ startBefore: new Date(NOW - 1).toISOString() }));
    expect(h.calls).toEqual([]);
    expect(h.reports).toEqual([]);
    expect(h.lines).toEqual([
      "account pool keep-alive 0199a000-0000-7000-8000-0000000000r1: ignored (seen after startBefore)",
    ]);
  });

  it("no log line, report or error carries the access token the refresh produced", async () => {
    const h = harness({
      "openai:pool-b": () => Promise.reject(Object.assign(new Error(SENTINEL), { access: SENTINEL })),
    });
    await h.keepAlive.handle(event());
    const everything = JSON.stringify({ reports: h.reports, lines: h.lines });
    expect(everything).not.toContain(SENTINEL);
    expect(everything).not.toContain("apiKey");
  });
});

// Review CR-01: in OpenClaw 2026.9.7 any failed refresh kills the credential, so one provider or network failure must
// never cost every due profile of the run.
describe("createCellKeepAlive: circuit breaker", () => {
  const three = () => event({ profileIds: ["openai:pool-a", "openai:pool-b", "openai:pool-c"] });

  it("stops the run at the first result that is not ok; the rest are reported transient, untouched", async () => {
    const h = harness({ "openai:pool-a": { state: "transient", expiresAt: LATER, code: "server_error" } });
    await h.keepAlive.handle(three());
    expect(h.calls).toEqual(["openai:pool-a"]);
    expect(h.reports).toEqual([
      {
        claude: [],
        chatgpt: [
          { profileId: "openai:pool-a", state: "transient", expiresAt: LATER, code: "server_error" },
          { profileId: "openai:pool-b", state: "transient", expiresAt: null, code: "unknown" },
          { profileId: "openai:pool-c", state: "transient", expiresAt: null, code: "unknown" },
        ],
      },
    ]);
    expect(h.lines.some((l) => l.includes("stopped after openai:pool-a") && l.includes("2 left"))).toBe(true);
  });

  it("a terminal result stops the run too (ok ones before it are kept)", async () => {
    const h = harness({ "openai:pool-b": { state: "needs_sign_in", expiresAt: null, code: "fenced" } });
    await h.keepAlive.handle(three());
    expect(h.calls).toEqual(["openai:pool-a", "openai:pool-b"]);
    expect(h.reports[0]?.chatgpt?.map((x) => [x.profileId, x.state])).toEqual([
      ["openai:pool-a", "ok"],
      ["openai:pool-b", "needs_sign_in"],
      ["openai:pool-c", "transient"],
    ]);
  });

  it("after a transient result no forced refresh starts for 30 minutes, keep-alive or refusal", async () => {
    const clock = { t: NOW };
    let down = true;
    const h = harness(
      {
        "openai:pool-a": async () =>
          down
            ? { state: "transient", expiresAt: null, code: "network" }
            : { state: "ok", expiresAt: LATER, code: null },
      },
      { clock },
    );
    await h.keepAlive.handle(three());
    expect(h.calls).toEqual(["openai:pool-a"]);
    down = false;
    clock.t = NOW + 29 * 60_000;
    await h.keepAlive.handle({ ...three(), requestId: "0199a000-0000-7000-8000-0000000000r2" });
    expect(h.calls).toEqual(["openai:pool-a"]);
    expect(h.reports[1]?.chatgpt?.every((x) => x.state === "transient" && x.code === "unknown")).toBe(true);
    expect(await h.keepAlive.refreshAfterRefusal(["openai:pool-b"])).toEqual({ refreshed: [], failed: [] });
    expect(h.calls).toEqual(["openai:pool-a"]);
    clock.t = NOW + 30 * 60_000;
    await h.keepAlive.handle({ ...three(), requestId: "0199a000-0000-7000-8000-0000000000r3" });
    expect(h.calls).toEqual(["openai:pool-a", "openai:pool-a", "openai:pool-b", "openai:pool-c"]);
  });

  it("an unreachable token host also holds every forced refresh for 30 minutes", async () => {
    const clock = { t: NOW };
    const h = harness({}, { clock, reachable: async () => false });
    await h.keepAlive.handle(three());
    expect(await h.keepAlive.refreshAfterRefusal(["openai:pool-a"])).toEqual({ refreshed: [], failed: [] });
    expect(h.calls).toEqual([]);
  });

  it("refreshAfterRefusal stops at the first result that is not ok; the rest stay refreshable later", async () => {
    const clock = { t: NOW };
    let down = true;
    const h = harness(
      {
        "openai:pool-a": async () =>
          down
            ? { state: "transient", expiresAt: null, code: "timeout" }
            : { state: "ok", expiresAt: LATER, code: null },
      },
      { clock },
    );
    const first = await h.keepAlive.refreshAfterRefusal(["openai:pool-a", "openai:pool-b"]);
    expect(first).toEqual({
      refreshed: [],
      failed: [{ profileId: "openai:pool-a", state: "transient", expiresAt: null, code: "timeout" }],
    });
    expect(h.calls).toEqual(["openai:pool-a"]);
    expect(h.reports).toEqual([{ claude: [], chatgpt: first.failed }]);
    down = false;
    clock.t = NOW + 30 * 60_000;
    // pool-b was never refreshed: it is not held by the once-per-10-minutes window.
    expect(await h.keepAlive.refreshAfterRefusal(["openai:pool-b"])).toEqual({
      refreshed: ["openai:pool-b"],
      failed: [],
    });
  });
});

// Review CR-02: the gateway self-heal must never stop the process while OpenClaw is refreshing a token.
describe("createCellKeepAlive: pause for the gateway heal", () => {
  it("pause resolves only once the refresh in flight settled; while paused no refresh starts; resume restores", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const h = harness({
      "openai:pool-a": async () => {
        await gate;
        return { state: "ok", expiresAt: LATER, code: null };
      },
    });
    const forced = h.keepAlive.refreshAfterRefusal(["openai:pool-a"]);
    await expect.poll(() => h.calls.length).toBe(1);
    let paused = false;
    const pausing = h.keepAlive.pause().then(() => {
      paused = true;
    });
    await new Promise((r) => setTimeout(r, 5));
    expect(paused).toBe(false);
    release();
    await pausing;
    await forced;
    // Paused: a keep-alive and a refusal ask OpenClaw for nothing.
    await h.keepAlive.handle(event({ profileIds: ["openai:pool-b"] }));
    expect(await h.keepAlive.refreshAfterRefusal(["openai:pool-c"])).toEqual({ refreshed: [], failed: [] });
    expect(h.calls).toEqual(["openai:pool-a"]);
    expect(h.reports.at(-1)?.chatgpt).toEqual([
      { profileId: "openai:pool-b", state: "transient", expiresAt: null, code: "unknown" },
    ]);
    h.keepAlive.resume();
    expect(await h.keepAlive.refreshAfterRefusal(["openai:pool-c"])).toEqual({
      refreshed: ["openai:pool-c"],
      failed: [],
    });
  });

  it("pause resolves at once when nothing is refreshing", async () => {
    const h = harness();
    await expect(h.keepAlive.pause()).resolves.toBeUndefined();
  });
});

describe("createCellKeepAlive: one run at a time", () => {
  it("a command arriving during a run runs once after it; a third one during the same run is dropped", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let first = true;
    const h = harness({
      "openai:pool-a": async () => {
        if (first) {
          first = false;
          await gate;
        }
        return { state: "ok", expiresAt: LATER, code: null };
      },
    });
    const one = h.keepAlive.handle(event({ requestId: "r-1", profileIds: ["openai:pool-a"] }));
    await expect.poll(() => h.calls.length).toBe(1);
    const two = h.keepAlive.handle(event({ requestId: "r-2", profileIds: ["openai:pool-b"] }));
    const three = h.keepAlive.handle(event({ requestId: "r-3", profileIds: ["openai:pool-a"] }));
    await three;
    expect(h.lines.some((l) => l.includes("r-3") && l.includes("dropped"))).toBe(true);
    expect(h.calls).toEqual(["openai:pool-a"]);
    release();
    await Promise.all([one, two]);
    expect(h.calls).toEqual(["openai:pool-a", "openai:pool-b"]);
    expect(h.reports).toHaveLength(2);
    expect(h.overlap()).toBe(false);
  });
});

describe("createCellKeepAlive: 60 s per profile", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  // Review HI-06: a failed refresh kills the credential in OpenClaw 2026.9.7, so a slow one is never aborted. The wait
  // stops at 60 s (transient / timeout), the refresh goes on in the background holding the queue (no second refresh
  // starts meanwhile), and its real result is reported once it settles.
  it("stops waiting at 60 s (transient / timeout) but never aborts; the queue stays held; the late result is reported", async () => {
    const extraArgs: unknown[][] = [];
    const reports: AgentChannelPoolHealthReport[] = [];
    const calls: string[] = [];
    let settleA: (v: CellOAuthHealth) => void = () => {};
    const keepAlive = createCellKeepAlive({
      health: {
        async profiles() {
          return [];
        },
        refresh(profileId: string, ...rest: unknown[]) {
          calls.push(profileId);
          extraArgs.push(rest);
          if (profileId === "openai:pool-a") {
            return new Promise<CellOAuthHealth>((r) => {
              settleA = r;
            });
          }
          return Promise.resolve({ profileId, state: "ok", expiresAt: LATER, code: null });
        },
        async clearAuthCooldown() {
          return false;
        },
        async authFailuresSince() {
          return [];
        },
      },
      report: async (body) => {
        reports.push(structuredClone(body));
      },
      now: () => clock,
    });
    let clock = NOW;
    const run = keepAlive.handle(event({ profileIds: ["openai:pool-a"] }));
    await vi.advanceTimersByTimeAsync(59_999);
    expect(reports).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await run;
    // Nothing the driver could abort was ever handed over.
    expect(extraArgs).toEqual([[]]);
    expect(reports).toEqual([
      {
        claude: [],
        chatgpt: [{ profileId: "openai:pool-a", state: "transient", expiresAt: null, code: "timeout" }],
      },
    ]);
    // Still refreshing: a forced refresh of another profile (past the provider back-off) waits behind it.
    clock = NOW + 31 * 60_000;
    const forced = keepAlive.refreshAfterRefusal(["openai:pool-b"]);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(calls).toEqual(["openai:pool-a"]);
    settleA({ profileId: "openai:pool-a", state: "ok", expiresAt: LATER, code: null });
    await vi.advanceTimersByTimeAsync(0);
    await forced;
    expect(calls).toEqual(["openai:pool-a", "openai:pool-b"]);
    expect(reports[1]).toEqual({
      claude: [],
      chatgpt: [{ profileId: "openai:pool-a", state: "ok", expiresAt: LATER, code: null }],
    });
  });
});

describe("createCellKeepAlive: refreshAfterRefusal (D-05)", () => {
  it("refreshes only the ChatGPT ids, clears the renewed profile's auth cooldown and answers which were refreshed", async () => {
    const h = harness();
    expect(await h.keepAlive.refreshAfterRefusal(["openai:pool-a", "anthropic:pool-x"])).toEqual({
      refreshed: ["openai:pool-a"],
      failed: [],
    });
    expect(h.calls).toEqual(["openai:pool-a"]);
    expect(h.cleared).toEqual(["openai:pool-a"]);
    expect(h.reports).toEqual([]);
  });

  it("forces at most one refresh per profile per 10 minutes (a repeat within it reuses the renewal)", async () => {
    const clock = { t: NOW };
    const h = harness({}, { clock });
    await h.keepAlive.refreshAfterRefusal(["openai:pool-a"]);
    clock.t = NOW + 9 * 60_000;
    expect(await h.keepAlive.refreshAfterRefusal(["openai:pool-a"])).toEqual({
      refreshed: ["openai:pool-a"],
      failed: [],
    });
    expect(h.calls).toEqual(["openai:pool-a"]);
    clock.t = NOW + 10 * 60_000;
    expect(await h.keepAlive.refreshAfterRefusal(["openai:pool-a"])).toEqual({
      refreshed: ["openai:pool-a"],
      failed: [],
    });
    expect(h.calls).toEqual(["openai:pool-a", "openai:pool-a"]);
  });

  it("answers and reports a terminal failure at once, without clearing its cooldown", async () => {
    const h = harness({
      "openai:pool-a": { state: "needs_sign_in", expiresAt: null, code: "invalid_grant" },
    });
    const failed = {
      profileId: "openai:pool-a",
      state: "needs_sign_in",
      expiresAt: null,
      code: "invalid_grant",
    };
    expect(await h.keepAlive.refreshAfterRefusal(["openai:pool-a"])).toEqual({
      refreshed: [],
      failed: [failed],
    });
    expect(h.reports).toEqual([{ claude: [], chatgpt: [failed] }]);
    expect(h.cleared).toEqual([]);
  });

  it("answers and reports a transient failure the same way (and stops there: review CR-01)", async () => {
    const h = harness({
      "openai:pool-a": { state: "transient", expiresAt: LATER, code: "network" },
      "openai:pool-b": { state: "needs_sign_in", expiresAt: null, code: "refresh_token_reused" },
    });
    const result = await h.keepAlive.refreshAfterRefusal(["openai:pool-a", "openai:pool-b"]);
    const chatgpt = [{ profileId: "openai:pool-a", state: "transient", expiresAt: LATER, code: "network" }];
    expect(result).toEqual({ refreshed: [], failed: chatgpt });
    expect(h.reports).toEqual([{ claude: [], chatgpt }]);
    expect(h.calls).toEqual(["openai:pool-a"]);
  });

  it("never refreshes the same profile at the same time as a running keep-alive (one shared queue)", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let first = true;
    const h = harness({
      "openai:pool-a": async () => {
        if (first) {
          first = false;
          await gate;
        }
        return { state: "ok", expiresAt: LATER, code: null };
      },
    });
    const run = h.keepAlive.handle(event({ profileIds: ["openai:pool-a", "openai:pool-b"] }));
    await expect.poll(() => h.calls.length).toBe(1);
    const forced = h.keepAlive.refreshAfterRefusal(["openai:pool-a"]);
    await new Promise((r) => setTimeout(r, 5));
    expect(h.calls).toEqual(["openai:pool-a"]);
    release();
    const [, answer] = await Promise.all([run, forced]);
    expect(h.overlap()).toBe(false);
    // Review MD-02/MD-03: the refusal waits for the keep-alive's renewal of that profile instead of a second one.
    expect(h.calls.filter((c) => c === "openai:pool-a")).toHaveLength(1);
    expect(answer).toEqual({ refreshed: ["openai:pool-a"], failed: [] });
    expect(h.cleared).toEqual(["openai:pool-a"]);
  });

  it("two concurrent refusals of one profile share one refresh; both are answered renewed", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const h = harness({
      "openai:pool-a": async () => {
        await gate;
        return { state: "ok", expiresAt: LATER, code: null };
      },
    });
    const one = h.keepAlive.refreshAfterRefusal(["openai:pool-a"]);
    const two = h.keepAlive.refreshAfterRefusal(["openai:pool-a"]);
    await new Promise((r) => setTimeout(r, 5));
    release();
    expect(await one).toEqual({ refreshed: ["openai:pool-a"], failed: [] });
    expect(await two).toEqual({ refreshed: ["openai:pool-a"], failed: [] });
    expect(h.calls).toEqual(["openai:pool-a"]);
  });

  it("a recent failed forced refresh is neither repeated nor reported again", async () => {
    const clock = { t: NOW };
    const h = harness(
      { "openai:pool-a": { state: "needs_sign_in", expiresAt: null, code: "invalid_grant" } },
      { clock },
    );
    await h.keepAlive.refreshAfterRefusal(["openai:pool-a"]);
    clock.t = NOW + 5 * 60_000;
    expect(await h.keepAlive.refreshAfterRefusal(["openai:pool-a"])).toEqual({ refreshed: [], failed: [] });
    expect(h.calls).toEqual(["openai:pool-a"]);
    expect(h.reports).toHaveLength(1);
  });
});

// Review MD-02: every forced rotation is a risk, so a repeated command never rotates the same token again.
describe("createCellKeepAlive: no needless rotation", () => {
  it("a keep-alive success within 6 h answers ok from it (no refresh); later it refreshes again", async () => {
    const clock = { t: NOW };
    const h = harness({}, { clock });
    await h.keepAlive.handle(event({ profileIds: ["openai:pool-a"] }));
    clock.t = NOW + 5 * 60 * 60_000;
    await h.keepAlive.handle(
      event({
        requestId: "0199a000-0000-7000-8000-0000000000r2",
        profileIds: ["openai:pool-a"],
        startBefore: new Date(clock.t + 60_000).toISOString(),
      }),
    );
    expect(h.calls).toEqual(["openai:pool-a"]);
    expect(h.reports[1]?.chatgpt).toEqual([
      { profileId: "openai:pool-a", state: "ok", expiresAt: LATER, code: null },
    ]);
    clock.t = NOW + 6 * 60 * 60_000;
    await h.keepAlive.handle(
      event({
        requestId: "0199a000-0000-7000-8000-0000000000r3",
        profileIds: ["openai:pool-a"],
        startBefore: new Date(clock.t + 60_000).toISOString(),
      }),
    );
    expect(h.calls).toEqual(["openai:pool-a", "openai:pool-a"]);
  });

  it("a refusal within 10 minutes of a keep-alive success is answered renewed without a refresh", async () => {
    const clock = { t: NOW };
    const h = harness({}, { clock });
    await h.keepAlive.handle(event({ profileIds: ["openai:pool-a"] }));
    clock.t = NOW + 9 * 60_000;
    expect(await h.keepAlive.refreshAfterRefusal(["openai:pool-a"])).toEqual({
      refreshed: ["openai:pool-a"],
      failed: [],
    });
    expect(h.calls).toEqual(["openai:pool-a"]);
    expect(h.cleared).toEqual(["openai:pool-a"]);
  });

  it("a command whose requestId was already handled (a replay) is ignored", async () => {
    const h = harness();
    await h.keepAlive.handle(event({ profileIds: ["openai:pool-a"] }));
    await h.keepAlive.handle(event({ profileIds: ["openai:pool-a"] }));
    expect(h.calls).toEqual(["openai:pool-a"]);
    expect(h.reports).toHaveLength(1);
    expect(h.lines.some((l) => l.includes("already handled"))).toBe(true);
  });

  it("a failed report is logged and swallowed; no token in the answer or the logs", async () => {
    const h = harness({ "openai:pool-a": () => Promise.reject(new Error(SENTINEL)) }, { reportFails: true });
    const result = await h.keepAlive.refreshAfterRefusal(["openai:pool-a"]);
    expect(result.failed).toEqual([
      { profileId: "openai:pool-a", state: "transient", expiresAt: null, code: "unknown" },
    ]);
    expect(JSON.stringify({ result, lines: h.lines })).not.toContain(SENTINEL);
  });
});

describe("createCellKeepAlive: reportAuthFailed (D-05, D-08)", () => {
  it("reports needs_sign_in / auth_failed with the stored expiry once, never refreshing; other ids ignored", async () => {
    const h = harness({}, { stored: [{ profileId: "openai:pool-a", expiresAt: LATER, usable: true }] });
    await h.keepAlive.reportAuthFailed(["openai:pool-a", "anthropic:pool-x", "openai:pool-a"]);
    expect(h.calls).toEqual([]);
    expect(h.reports).toEqual([
      {
        claude: [],
        chatgpt: [
          { profileId: "openai:pool-a", state: "needs_sign_in", expiresAt: LATER, code: "auth_failed" },
        ],
      },
    ]);
  });

  it("reports nothing for no ChatGPT id, and a null expiry for a profile the store no longer lists", async () => {
    const h = harness();
    await h.keepAlive.reportAuthFailed(["anthropic:pool-x"]);
    expect(h.reports).toEqual([]);
    await h.keepAlive.reportAuthFailed(["openai:pool-gone"]);
    expect(h.reports[0]?.chatgpt).toEqual([
      { profileId: "openai:pool-gone", state: "needs_sign_in", expiresAt: null, code: "auth_failed" },
    ]);
  });
});

describe("fake Agent Channel API: POST /pool-health", () => {
  it("validates the body with the mirror's schema and lists every report as poolHealth", async () => {
    const api = await startFakeAgentChannelApi({ agents: [], providers: [] });
    try {
      const client = createAgentChannelClient({ apiUrl: api.url, token: () => api.token });
      const body = {
        claude: [],
        chatgpt: [
          {
            profileId: "openai:pool-a",
            state: "needs_sign_in" as const,
            expiresAt: null,
            code: "missing" as const,
          },
        ],
      };
      await client.reportPoolHealth(body);
      const bad = await fetch(`${api.url}/agent-channel/v1/pool-health`, {
        method: "POST",
        headers: { authorization: `Bearer ${api.token}`, "content-type": "application/json" },
        body: JSON.stringify({ chatgpt: [] }),
      });
      expect(bad.status).toBe(400);
      const state = (await (await fetch(`${api.url}/__test/state`)).json()) as { poolHealth: unknown[] };
      expect(state.poolHealth).toEqual([body]);
      expect(api.poolHealth).toEqual([body]);
    } finally {
      await api.close();
    }
  });
});
