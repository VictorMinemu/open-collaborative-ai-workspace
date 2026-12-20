import { FOLDER_LIMITS as L } from "@ocw/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { watchAuthority } from "./expiry.js";

afterEach(() => vi.useRealTimers());
it("cannot prolong a disconnected writer or use a slow answer after expiry", async () => {
  vi.useFakeTimers();
  const start = Date.now(),
    held = Promise.withResolvers<boolean>(),
    stop = vi.fn(),
    renew = vi.fn();
  watchAuthority({
    remaining: () => L.executionMs - (Date.now() - start),
    refresh: () => held.promise,
    notify: renew,
    expired: stop,
  });
  await vi.advanceTimersByTimeAsync(L.executionMs + 1);
  expect(stop).toHaveBeenCalledTimes(1);
  held.resolve(true);
  await vi.advanceTimersByTimeAsync(L.renewMs);
  expect(renew).not.toHaveBeenCalled();
  expect(stop).toHaveBeenCalledTimes(1);
});
it("moves the deadline only after an accepted renewal and closes on refusal", async () => {
  vi.useFakeTimers();
  let deadline = Date.now() + L.executionMs,
    accepted = 0;
  const stop = vi.fn(),
    notify = vi.fn();
  const cancel = watchAuthority({
    remaining: () => deadline - Date.now(),
    refresh: async () => {
      if (++accepted > 4) throw Error("denied");
      deadline = Date.now() + L.executionMs;
      return true;
    },
    notify,
    expired: stop,
  });
  await vi.advanceTimersByTimeAsync(4 * L.renewMs + 1);
  expect(notify).toHaveBeenCalledTimes(4);
  expect(stop).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(L.renewMs);
  expect(stop).toHaveBeenCalledTimes(1);
  cancel();
  expect(vi.getTimerCount()).toBe(0);
});
