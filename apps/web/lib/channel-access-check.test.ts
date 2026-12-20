import { ChannelSummary } from "@ocw/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { ApiRequestError, api } from "./api";
import { checkChannelAccess } from "./channel-access-check";
import { interruptionGuard } from "./realtime";

const channelId = "70ed3bde-0669-4880-82ec-258fd6230376";
const refused = (status: number) => new ApiRequestError(status, "fixture", "Unavailable");

afterEach(() => vi.restoreAllMocks());

it.each([403, 404])("rechecks the same channel after initial subscription refusal (%i)", async (status) => {
  const get = vi.spyOn(api, "get").mockRejectedValueOnce(refused(status));
  const revoke = vi.fn();
  const controller = new AbortController();
  await checkChannelAccess(channelId, controller.signal, revoke);
  expect(get).toHaveBeenCalledWith(`/api/v1/channels/${channelId}`, {
    signal: controller.signal,
    schema: ChannelSummary,
  });
  expect(revoke).toHaveBeenCalledTimes(1);
});

it("keeps access after a successful recheck, transient outage or interrupted replay", async () => {
  const get = vi
    .spyOn(api, "get")
    .mockResolvedValueOnce({ id: channelId })
    .mockRejectedValueOnce(refused(0))
    .mockRejectedValueOnce(refused(503));
  const revoke = vi.fn();
  const guard = interruptionGuard((signal) => checkChannelAccess(channelId, signal, revoke));
  await guard.check();
  await guard.check();
  await guard.check();
  expect(get).toHaveBeenCalledTimes(3);
  expect(revoke).not.toHaveBeenCalled();
});

it("ignores a late refusal after navigation, a successful subscription or a newer interruption", async () => {
  const first = Promise.withResolvers<never>();
  const next = Promise.withResolvers<never>();
  const get = vi.spyOn(api, "get").mockReturnValueOnce(first.promise).mockReturnValueOnce(next.promise);
  const revoke = vi.fn();
  const guard = interruptionGuard((signal) => checkChannelAccess(channelId, signal, revoke));
  const old = guard.check();
  const current = guard.check();
  expect(get.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  first.reject(refused(403));
  await old;
  expect(revoke).not.toHaveBeenCalled();
  guard.cancel();
  expect(get.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
  next.reject(refused(404));
  await current;
  expect(revoke).not.toHaveBeenCalled();
});
