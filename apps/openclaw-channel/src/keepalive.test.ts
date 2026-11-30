import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type AccountPoolKeepAliveEvent,
  AgentChannelEventTypes,
  type AgentChannelPoolHealthReport,
  type CellOAuthHealth,
} from "./agent-channel-protocol.js";
import type { AgentChannelClient } from "./api-client.js";
import { type BridgeOptions, createBridge } from "./bridge.js";
import { createCellKeepAlive } from "./keepalive.js";
import type { OAuthHealthDriver } from "./oauth-health.js";

/**
 * 07.13.1.1.1 (D-06): the API's `account_pool.keepalive.v1` reaches the cell's keep-alive, which refreshes each listed
 * ChatGPT pool profile one at a time through OpenClaw's own refresh (the health driver) and answers with one
 * `POST /pool-health`. Ids, states and codes only: the access token a refresh produced never leaves the module.
 */

const SENTINEL = "sk-access-SENTINEL-0123456789abcdefghijklmnopqrstuvwxyz";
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

function harness(outcomes: Record<string, Outcome> = {}, opts: { reportFails?: boolean } = {}) {
  const calls: string[] = [];
  const active = new Set<string>();
  let overlap = false;
  const reports: AgentChannelPoolHealthReport[] = [];
  const lines: string[] = [];
  const cleared: string[] = [];
  const health: OAuthHealthDriver = {
    async profiles() {
      return [];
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
  };
  const log = {
    info: (m: string) => lines.push(m),
    warn: (m: string) => lines.push(m),
    error: (m: string) => lines.push(m),
  };
  const keepAlive = createCellKeepAlive({
    health,
    report: async (body) => {
      if (opts.reportFails) throw new Error(`POST /pool-health failed ${SENTINEL}`);
      reports.push(structuredClone(body));
    },
    log,
    now: () => NOW,
  });
  return { keepAlive, calls, reports, lines, cleared, overlap: () => overlap };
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
    expect(h.calls).toEqual(["openai:pool-a", "openai:pool-b"]);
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
    const two = h.keepAlive.handle(event({ requestId: "r-2", profileIds: ["openai:pool-a"] }));
    const three = h.keepAlive.handle(event({ requestId: "r-3", profileIds: ["openai:pool-a"] }));
    await three;
    expect(h.lines.some((l) => l.includes("r-3") && l.includes("dropped"))).toBe(true);
    expect(h.calls).toEqual(["openai:pool-a"]);
    release();
    await Promise.all([one, two]);
    expect(h.calls).toEqual(["openai:pool-a", "openai:pool-a"]);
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

  it("cuts a refresh that never settles at 60 s and reports it transient / timeout, then goes on", async () => {
    let signalSeen: AbortSignal | undefined;
    const reports: AgentChannelPoolHealthReport[] = [];
    const calls: string[] = [];
    const keepAlive = createCellKeepAlive({
      health: {
        async profiles() {
          return [];
        },
        refresh(profileId, signal) {
          calls.push(profileId);
          if (profileId === "openai:pool-a") {
            signalSeen = signal;
            return new Promise(() => {});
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
        reports.push(body);
      },
      now: () => NOW,
    });
    const run = keepAlive.handle(event());
    await vi.advanceTimersByTimeAsync(59_999);
    expect(calls).toEqual(["openai:pool-a"]);
    await vi.advanceTimersByTimeAsync(1);
    await run;
    expect(signalSeen?.aborted).toBe(true);
    expect(reports[0]?.chatgpt).toEqual([
      { profileId: "openai:pool-a", state: "transient", expiresAt: null, code: "timeout" },
      { profileId: "openai:pool-b", state: "ok", expiresAt: LATER, code: null },
    ]);
  });
});
