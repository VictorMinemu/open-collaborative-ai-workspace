import { POOL_KEEPALIVE } from "@ocw/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Logger } from "../logger.js";
import {
  CodexSlotKeepAlive,
  type KeepAliveRefresh,
  type KeepAliveSlot,
  slotRefreshDue,
} from "./codex-keepalive.js";
import type { SlotRefresh } from "./codex-login.js";
import type { CodexSlotAuth } from "./codex-slots.js";

const NOW = Date.parse("2026-11-30T12:00:00.000Z");
const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();

const S1 = "11111111-1111-4111-8111-111111111111";
const S2 = "22222222-2222-4222-8222-222222222222";
const S3 = "33333333-3333-4333-8333-333333333333";
const S4 = "44444444-4444-4444-8444-444444444444";
const S5 = "55555555-5555-4555-8555-555555555555";
const S6 = "66666666-6666-4666-8666-666666666666";

/** An in-memory slot store with the two methods the keep-alive uses. */
class FakeSlots {
  readonly health: Array<{ slotId: string; auth: CodexSlotAuth; at: Date; planType?: string | null }> = [];
  constructor(public slots: KeepAliveSlot[]) {}
  async report(): Promise<KeepAliveSlot[]> {
    return this.slots.map((s) => ({ ...s }));
  }
  async setHealth(
    slotId: string,
    h: { auth: CodexSlotAuth; at: Date; planType?: string | null },
  ): Promise<void> {
    this.health.push({ slotId, ...h });
    const s = this.slots.find((x) => x.slotId === slotId);
    if (!s) return;
    s.auth = h.auth;
    if (h.auth === "ok") s.lastRefreshAt = h.at.toISOString();
  }
}

function logger() {
  const lines: Array<{ level: string; msg: string; fields?: Record<string, unknown> }> = [];
  const at =
    (level: string) =>
    (msg: string, fields?: Record<string, unknown>): void => {
      lines.push({ level, msg, ...(fields ? { fields } : {}) });
    };
  const log = { debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error") } as Logger;
  return { log, lines };
}

/** The five slots of the plan: never refreshed, 4 days ago, yesterday, needs sign-in, in use. */
function fiveSlots(): FakeSlots {
  return new FakeSlots([
    { slotId: S1, signedIn: true, auth: "unknown", lastRefreshAt: null },
    { slotId: S2, signedIn: true, auth: "ok", lastRefreshAt: iso(NOW - 4 * DAY) },
    { slotId: S3, signedIn: true, auth: "ok", lastRefreshAt: iso(NOW - DAY) },
    { slotId: S4, signedIn: true, auth: "needs_sign_in", lastRefreshAt: iso(NOW - 10 * DAY) },
    { slotId: S5, signedIn: true, auth: "ok", lastRefreshAt: iso(NOW - 5 * DAY) },
  ]);
}

afterEach(() => {
  vi.useRealTimers();
});

describe("slotRefreshDue (07.13.1.1.1 D-07)", () => {
  it("is due when signed in, not needs_sign_in, and never refreshed or idle for 3 days", () => {
    const due = (s: Partial<KeepAliveSlot>) =>
      slotRefreshDue({ slotId: S1, signedIn: true, auth: "unknown", lastRefreshAt: null, ...s }, NOW);
    expect(POOL_KEEPALIVE.idleRefreshMs).toBe(3 * DAY);
    expect(due({})).toBe(true);
    expect(due({ auth: undefined, lastRefreshAt: undefined })).toBe(true); // an older report shape
    expect(due({ lastRefreshAt: iso(NOW - 3 * DAY) })).toBe(true);
    expect(due({ lastRefreshAt: iso(NOW - 3 * DAY + 1000) })).toBe(false);
    // Review MD-04: a local needs_sign_in is retried at most once a day (Codex has no fence: a retry is harmless, and a
    // misclassified answer must not strand the slot until someone signs in again).
    expect(due({ auth: "needs_sign_in" })).toBe(false);
    const retry = (checkedAgo: number) =>
      slotRefreshDue(
        { slotId: S1, signedIn: true, auth: "needs_sign_in", lastRefreshAt: null },
        NOW,
        NOW - checkedAgo,
      );
    expect(retry(DAY - 1000)).toBe(false);
    expect(retry(DAY)).toBe(true);
    // A slot without its credentials file has nothing to keep alive (a sign-in may be running on it).
    expect(due({ signedIn: false })).toBe(false);
    expect(due({ lastRefreshAt: "not a time" })).toBe(true);
  });
});

describe("CodexSlotKeepAlive (07.13.1.1.1 D-07)", () => {
  it("one run refreshes S1 then S2 one at a time, skips S3, S4 and the in-use S5, then reports once", async () => {
    const slots = fiveSlots();
    let running = 0;
    let maxRunning = 0;
    const order: string[] = [];
    const refresh = vi.fn(async (slotId: string): Promise<KeepAliveRefresh> => {
      order.push(slotId);
      running++;
      maxRunning = Math.max(maxRunning, running);
      await new Promise((r) => setTimeout(r, 5));
      running--;
      if (slotId === S5) return "busy";
      return { auth: "ok", planType: "plus" } satisfies SlotRefresh;
    });
    const onChange = vi.fn();
    const { log, lines } = logger();
    const keep = new CodexSlotKeepAlive({ slots, refresh, onChange, log, now: () => NOW });
    const out = await keep.runOnce();
    expect(order).toEqual([S1, S2, S5]);
    expect(maxRunning).toBe(1);
    expect(slots.health.map((h) => [h.slotId, h.auth])).toEqual([
      [S1, "ok"],
      [S2, "ok"],
    ]);
    expect(slots.health.every((h) => h.at.getTime() === NOW)).toBe(true);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(out).toEqual({ refreshed: 2, busy: 1, changed: true });
    // Logs carry slot ids and counts only.
    expect(JSON.stringify(lines)).not.toMatch(/accounts\/codex|auth\.json|@/);
  });

  it("an unchanged needs_sign_in or an unknown result keeps quiet only when nothing changed", async () => {
    const slots = new FakeSlots([{ slotId: S1, signedIn: true, auth: "unknown", lastRefreshAt: null }]);
    const onChange = vi.fn();
    const keep = new CodexSlotKeepAlive({
      slots,
      refresh: async () => ({ auth: "unknown", planType: null }),
      onChange,
      now: () => NOW,
    });
    await keep.runOnce();
    expect(slots.health.map((h) => h.auth)).toEqual(["unknown"]);
    expect(onChange).not.toHaveBeenCalled();
    // A refused refresh is a change and is reported; the slot is not tried again.
    const refused = vi.fn(async (): Promise<KeepAliveRefresh> => ({ auth: "needs_sign_in", planType: null }));
    let t = NOW;
    const k2 = new CodexSlotKeepAlive({ slots, refresh: refused, onChange, now: () => t });
    await k2.runOnce();
    expect(onChange).toHaveBeenCalledTimes(1);
    await k2.runOnce();
    expect(refused).toHaveBeenCalledTimes(1);
    // Review MD-04: a day later it is asked once more (a misclassified answer never strands the slot for good).
    t = NOW + DAY - 1000;
    await k2.runOnce();
    expect(refused).toHaveBeenCalledTimes(1);
    t = NOW + DAY;
    await k2.runOnce();
    expect(refused).toHaveBeenCalledTimes(2);
  });

  it("a refresh that throws is logged by slot id and the run goes on", async () => {
    const slots = new FakeSlots([
      { slotId: S1, signedIn: true, auth: "unknown", lastRefreshAt: null },
      { slotId: S6, signedIn: true, auth: "unknown", lastRefreshAt: null },
    ]);
    const { log, lines } = logger();
    const keep = new CodexSlotKeepAlive({
      slots,
      refresh: async (slotId) => {
        if (slotId === S1) throw new Error("boom at /Users/someone/.ocw/accounts/codex/x");
        return { auth: "ok", planType: null };
      },
      onChange: () => undefined,
      log,
      now: () => NOW,
    });
    await keep.runOnce();
    expect(slots.health.map((h) => h.slotId)).toEqual([S6]);
    const warn = lines.find((l) => l.level === "warn");
    expect(warn?.fields).toEqual({ slotId: S1 });
    expect(JSON.stringify(lines)).not.toContain("/Users/");
  });

  it("a slot file that cannot be read ends the run quietly; no slots means no refresh", async () => {
    const refresh = vi.fn();
    const keep = new CodexSlotKeepAlive({
      slots: {
        report: async () => {
          throw new Error("EACCES");
        },
        setHealth: async () => undefined,
      },
      refresh,
      onChange: () => undefined,
      now: () => NOW,
    });
    await expect(keep.runOnce()).resolves.toEqual({ refreshed: 0, busy: 0, changed: false });
    const empty = new CodexSlotKeepAlive({ slots: new FakeSlots([]), refresh, onChange: () => undefined });
    await empty.runOnce();
    expect(refresh).not.toHaveBeenCalled();
  });

  it("first run 2-10 minutes after start, then every 6 h ± 45 min; stop cancels the timer", async () => {
    vi.useFakeTimers({ now: NOW });
    const slots = new FakeSlots([{ slotId: S1, signedIn: true, auth: "unknown", lastRefreshAt: null }]);
    const refresh = vi.fn(async (): Promise<KeepAliveRefresh> => ({ auth: "unknown", planType: null }));
    // random() = 0: the earliest first run and the shortest interval; 1: the latest and the longest.
    for (const [random, first, next] of [
      [0, 120_000, POOL_KEEPALIVE.intervalMs - POOL_KEEPALIVE.jitterMs],
      [0.999_999, 600_000, POOL_KEEPALIVE.intervalMs + POOL_KEEPALIVE.jitterMs],
    ] as const) {
      refresh.mockClear();
      const keep = new CodexSlotKeepAlive({
        slots,
        refresh,
        onChange: () => undefined,
        random: () => random,
      });
      keep.start();
      await vi.advanceTimersByTimeAsync(first - 1_000);
      expect(refresh).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(refresh).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(next - 1_000);
      expect(refresh).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(refresh).toHaveBeenCalledTimes(2);
      await keep.stop();
      await vi.advanceTimersByTimeAsync(POOL_KEEPALIVE.intervalMs * 2);
      expect(refresh).toHaveBeenCalledTimes(2);
    }
  });

  it("stop lets a running refresh finish, then no other slot starts", async () => {
    const slots = new FakeSlots([
      { slotId: S1, signedIn: true, auth: "unknown", lastRefreshAt: null },
      { slotId: S2, signedIn: true, auth: "unknown", lastRefreshAt: null },
    ]);
    let finish: (r: KeepAliveRefresh) => void = () => undefined;
    const refresh = vi.fn(
      () =>
        new Promise<KeepAliveRefresh>((r) => {
          finish = r;
        }),
    );
    const keep = new CodexSlotKeepAlive({ slots, refresh, onChange: () => undefined, now: () => NOW });
    const run = keep.runOnce();
    await new Promise((r) => setTimeout(r, 5));
    let stopped = false;
    const stopping = keep.stop().then(() => {
      stopped = true;
    });
    await new Promise((r) => setTimeout(r, 5));
    expect(stopped).toBe(false);
    finish({ auth: "ok", planType: null });
    await stopping;
    await run;
    expect(refresh).toHaveBeenCalledTimes(1);
    // The finished refresh is still recorded.
    expect(slots.health.map((h) => h.slotId)).toEqual([S1]);
  });

  it("a second runOnce while one runs joins it (never two refreshes at once)", async () => {
    const slots = new FakeSlots([{ slotId: S1, signedIn: true, auth: "unknown", lastRefreshAt: null }]);
    const refresh = vi.fn(async (): Promise<KeepAliveRefresh> => {
      await new Promise((r) => setTimeout(r, 5));
      return { auth: "ok", planType: null };
    });
    const keep = new CodexSlotKeepAlive({ slots, refresh, onChange: () => undefined, now: () => NOW });
    await Promise.all([keep.runOnce(), keep.runOnce()]);
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});
