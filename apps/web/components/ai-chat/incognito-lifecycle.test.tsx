import { randomUUID } from "node:crypto";
import { PrivateLease } from "@ocw/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { monitorLease, remainingMs } from "./incognito-lifecycle";

const openedAt = "2026-12-14T10:00:00Z";
const lease = PrivateLease.parse({
  state: "open",
  leaseId: randomUUID(),
  serverNow: openedAt,
  openedAt,
  expiresAt: "2026-12-14T10:30:00Z",
  generationId: null,
});
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});
it("uses monotonic elapsed time including the original network delay, never extends the absolute expiry", () => {
  expect(remainingMs(lease, 0, 1799999)).toBe(1);
  expect(remainingMs(lease, 0, 1800000)).toBe(0);
  expect(remainingMs(lease, 0, 1800001)).toBe(0);
});
it("erases without focus, broadcast or a resolved network call by five seconds and ignores late renewals", async () => {
  const erase = vi.fn();
  const stalled = Promise.withResolvers<typeof lease>();
  const status = vi.fn(() => stalled.promise);
  const stop = monitorLease(lease, performance.now(), status, erase, () => {});
  await vi.advanceTimersByTimeAsync(4999);
  expect(status).toHaveBeenCalledOnce();
  expect(erase).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(erase).toHaveBeenCalledOnce();
  stalled.resolve(lease);
  await vi.advanceTimersByTimeAsync(10000);
  expect(status).toHaveBeenCalledOnce();
  expect(erase).toHaveBeenCalledOnce();
  stop();
});
it("renews even when idle, fails closed on changed identity, terminal status or a revised deadline", async () => {
  for (const state of [
    { leaseId: randomUUID() },
    { state: "ended" },
    { expiresAt: "2026-12-14T11:00:00Z" },
  ]) {
    const erase = vi.fn(),
      status = vi
        .fn()
        .mockResolvedValueOnce(lease)
        .mockResolvedValue({ ...lease, ...state });
    const stop = monitorLease(lease, performance.now(), status, erase, () => {});
    await vi.advanceTimersByTimeAsync(4999);
    expect(status).toHaveBeenCalledTimes(2);
    expect(erase).toHaveBeenCalledOnce();
    stop();
  }
});
