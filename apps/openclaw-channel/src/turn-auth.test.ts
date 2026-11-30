/**
 * 07.13.1.1.1 (D-04, D-05, D-08): after a failed or silent attempt, the bridge asks OpenClaw's auth state whether the
 * bot's provider refused a credential since the attempt started; a refused ChatGPT pool profile gets plan 03's one forced
 * refresh. Never from reply text; never throws.
 */
import { describe, expect, it } from "vitest";
import type { CellAgent, CellSnapshot } from "./agent-channel-protocol.js";
import { createTurnAuth, storeProviderFor } from "./turn-auth.js";

const agent = (modelRef: string): CellAgent => ({
  id: "agent-bel",
  handle: "bel",
  displayName: "Bel",
  avatarUrl: null,
  description: null,
  instructions: "",
  status: "ready",
  modelRef,
  model: { provider: "x", providerId: modelRef.split("/")[0] ?? "x", id: "m" },
});

const SNAPSHOT = {
  protocolVersion: 1,
  cellId: "c1",
  organizationId: "o1",
  topic: "cell:o1",
  lastSeq: 1,
  agents: [],
  providers: [],
  subscriptions: [
    { id: "openai-codex", kind: "chatgpt", runtimeProvider: "openai", models: ["gpt-6-astra"] },
  ],
} as unknown as CellSnapshot;

const CHATGPT_BOT = agent("openai-codex/gpt-6-astra");
const CLAUDE_BOT = agent("anthropic/claude-sonnet-5-5");
const KEY_BOT = agent("fake/mock-1");

function harness(
  over: {
    refused?: Record<string, string[]>;
    renewed?: string[];
    failuresSince?: (provider: string, sinceMs: number) => Promise<string[]>;
    refresh?: (ids: readonly string[]) => Promise<{ refreshed: string[] }>;
    timeoutMs?: number;
  } = {},
) {
  const calls = {
    failuresSince: [] as Array<[string, number]>,
    refresh: [] as string[][],
    reported: [] as string[][],
  };
  const turnAuth = createTurnAuth({
    failuresSince:
      over.failuresSince ??
      (async (provider, sinceMs) => {
        calls.failuresSince.push([provider, sinceMs]);
        return over.refused?.[provider] ?? [];
      }),
    refreshAfterRefusal:
      over.refresh ??
      (async (ids) => {
        calls.refresh.push([...ids]);
        return { refreshed: ids.filter((id) => (over.renewed ?? []).includes(id)) };
      }),
    reportAuthFailed: async (ids) => {
      calls.reported.push([...ids]);
    },
    ...(over.timeoutMs !== undefined ? { timeoutMs: over.timeoutMs } : {}),
  });
  return { turnAuth, calls };
}

describe("storeProviderFor", () => {
  it("a subscription bot reads its runtime provider, an anthropic bot anthropic, an API-key bot nothing", () => {
    expect(storeProviderFor(CHATGPT_BOT, SNAPSHOT)).toBe("openai");
    expect(storeProviderFor(CLAUDE_BOT, SNAPSHOT)).toBe("anthropic");
    expect(storeProviderFor(KEY_BOT, SNAPSHOT)).toBeNull();
    expect(storeProviderFor(CHATGPT_BOT, undefined)).toBeNull();
  });
});

describe("createTurnAuth().after", () => {
  it("a refused ChatGPT pool profile that the forced refresh renewed → refreshed (tracer)", async () => {
    const h = harness({ refused: { openai: ["openai:pool-a"] }, renewed: ["openai:pool-a"] });
    const v = await h.turnAuth.after({ agent: CHATGPT_BOT, snapshot: SNAPSHOT, sinceMs: 42 });
    expect(v).toEqual({ verdict: "refreshed", profiles: ["openai:pool-a"] });
    expect(h.calls.failuresSince).toEqual([["openai", 42]]);
    expect(h.calls.refresh).toEqual([["openai:pool-a"]]);
  });

  it("a refused ChatGPT profile the refresh did not renew → refused", async () => {
    const h = harness({ refused: { openai: ["openai:pool-a"] }, renewed: [] });
    const v = await h.turnAuth.after({ agent: CHATGPT_BOT, snapshot: SNAPSHOT, sinceMs: 1 });
    expect(v).toEqual({ verdict: "refused", profiles: ["openai:pool-a"] });
  });

  it("only the renewed ones are listed when some were renewed", async () => {
    const h = harness({
      refused: { openai: ["openai:pool-a", "openai:pool-b"] },
      renewed: ["openai:pool-b"],
    });
    const v = await h.turnAuth.after({ agent: CHATGPT_BOT, snapshot: SNAPSHOT, sinceMs: 1 });
    expect(v).toEqual({ verdict: "refreshed", profiles: ["openai:pool-b"] });
  });

  it("a refused Claude profile → refused, never refreshed (setup-tokens cannot be renewed)", async () => {
    const h = harness({ refused: { anthropic: ["anthropic:pool-x"] } });
    const v = await h.turnAuth.after({ agent: CLAUDE_BOT, snapshot: SNAPSHOT, sinceMs: 1 });
    expect(v).toEqual({ verdict: "refused", profiles: ["anthropic:pool-x"] });
    expect(h.calls.refresh).toEqual([]);
  });

  it("nothing refused → none, no refresh; an API-key bot is not checked at all", async () => {
    const h = harness({});
    expect(await h.turnAuth.after({ agent: CHATGPT_BOT, snapshot: SNAPSHOT, sinceMs: 1 })).toEqual({
      verdict: "none",
    });
    expect(await h.turnAuth.after({ agent: KEY_BOT, snapshot: SNAPSHOT, sinceMs: 1 })).toEqual({
      verdict: "none",
    });
    expect(h.calls.failuresSince).toEqual([["openai", 1]]);
    expect(h.calls.refresh).toEqual([]);
  });

  it("refresh: false (after the one auth retry) → refused without a refresh", async () => {
    const h = harness({ refused: { openai: ["openai:pool-a"] }, renewed: ["openai:pool-a"] });
    const v = await h.turnAuth.after({ agent: CHATGPT_BOT, snapshot: SNAPSHOT, sinceMs: 1, refresh: false });
    expect(v).toEqual({ verdict: "refused", profiles: ["openai:pool-a"] });
    expect(h.calls.refresh).toEqual([]);
  });

  it("an auth-state read that throws or hangs past the timeout reads as none", async () => {
    const throwing = harness({
      failuresSince: async () => {
        throw new Error("store busy");
      },
    });
    expect(await throwing.turnAuth.after({ agent: CHATGPT_BOT, snapshot: SNAPSHOT, sinceMs: 1 })).toEqual({
      verdict: "none",
    });
    const hanging = harness({ failuresSince: () => new Promise<string[]>(() => {}), timeoutMs: 20 });
    expect(await hanging.turnAuth.after({ agent: CHATGPT_BOT, snapshot: SNAPSHOT, sinceMs: 1 })).toEqual({
      verdict: "none",
    });
  });

  it("a refresh that throws leaves the refusal: refused", async () => {
    const h = harness({
      refused: { openai: ["openai:pool-a"] },
      refresh: async () => {
        throw new Error("boom");
      },
    });
    expect(await h.turnAuth.after({ agent: CHATGPT_BOT, snapshot: SNAPSHOT, sinceMs: 1 })).toEqual({
      verdict: "refused",
      profiles: ["openai:pool-a"],
    });
  });
});

describe("createTurnAuth().reportAuthFailed", () => {
  it("passes ChatGPT profiles only, and nothing when none is left", async () => {
    const h = harness({});
    await h.turnAuth.reportAuthFailed(["openai:pool-a", "anthropic:pool-x"]);
    await h.turnAuth.reportAuthFailed(["anthropic:pool-x"]);
    expect(h.calls.reported).toEqual([["openai:pool-a"]]);
  });
});

describe("createTurnAuth().refreshLater (review HI-01)", () => {
  it("starts the forced refresh of the ChatGPT ids in the background, never waiting or throwing", async () => {
    let started: string[] = [];
    const h = harness({
      refresh: (ids) => {
        started = [...ids];
        return new Promise(() => {});
      },
    });
    h.turnAuth.refreshLater?.(["openai:pool-b", "anthropic:pool-x"]);
    await new Promise((r) => setTimeout(r, 0));
    expect(started).toEqual(["openai:pool-b"]);
    const rejecting = harness({ refresh: () => Promise.reject(new Error("boom")) });
    expect(() => rejecting.turnAuth.refreshLater?.(["openai:pool-b"])).not.toThrow();
  });
});
