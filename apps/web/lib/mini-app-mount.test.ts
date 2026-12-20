import { randomUUID } from "node:crypto";
import { EventTypes, type MiniAppMount, miniAppSample, topic } from "@ocw/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { createMiniAppMount, type MountObserver } from "./mini-app-mount";

afterEach(() => vi.useRealTimers());
function setup() {
  vi.useFakeTimers();
  const snapshot = miniAppSample(0),
    mountId = randomUUID();
  const mount: MiniAppMount = {
    mountId,
    handle: "s".repeat(43),
    scope: snapshot.scope,
    snapshot,
    lastSeq: 8,
    expiresAt: new Date(Date.now() + 300000).toISOString(),
  };
  const close = vi.fn(async () => {}),
    off = vi.fn(),
    closed = vi.fn(),
    current = vi.fn(() => true);
  const renew = vi.fn(async () => ({
    lastSeq: 8,
    lastCall: 0,
    expiresAt: new Date(Date.now() + 300000).toISOString(),
  }));
  let observer!: MountObserver;
  const connect = vi.fn((_name: string, _after: number, events: MountObserver) => {
    observer = events;
    return off;
  });
  const live = createMiniAppMount({
    mount,
    current,
    connect,
    closed,
    close,
    renew,
    send: vi.fn(),
    confirm: vi.fn(),
    retry: vi.fn(),
  });
  const name = topic("map", mountId);
  const change = (seq: number) =>
    observer.frame({
      op: "ev",
      seq,
      topic: name,
      type: EventTypes.miniAppChanged,
      data: { kind: "refresh" },
    });
  const invalidate = vi.fn();
  return { live, name, connect, observer, change, invalidate, close, closed, off, current, renew };
}
it("waits for the exact cursor and coalesces only declared subscriptions, including updates before frame load", async () => {
  const d = setup();
  expect(d.connect).toHaveBeenCalledWith(d.name, 8, expect.any(Object));
  d.change(8);
  d.change(9);
  d.observer.ready(9);
  await d.live.ready;
  d.live.subscribe(d.invalidate);
  d.change(9);
  d.change(10);
  await vi.advanceTimersByTimeAsync(100);
  expect(d.invalidate).toHaveBeenCalledOnce();
  expect(d.invalidate).toHaveBeenCalledWith(["notes", "visits"]);
  d.live.close();
  d.live.close();
  d.change(11);
  await vi.advanceTimersByTimeAsync(100);
  expect(d.invalidate).toHaveBeenCalledOnce();
  expect(d.close).toHaveBeenCalledOnce();
  expect(d.off).toHaveBeenCalledOnce();
});

it("retires before a rejected subscription, stale cursor, offline or invalidation can deliver data", async () => {
  for (const cause of ["interrupted", "changed", "malformed", "gap", "closed", "expired"]) {
    const d = setup();
    d.observer.ready(8);
    await d.live.ready;
    d.live.subscribe(d.invalidate);
    d.change(9);
    switch (cause) {
      case "interrupted":
        d.observer.lost("offline");
        break;
      case "changed":
        d.current.mockReturnValue(false);
        d.change(10);
        break;
      case "gap":
        d.change(11);
        break;
      case "malformed":
        d.observer.frame({
          op: "ev",
          topic: d.name,
          type: EventTypes.miniAppChanged,
          seq: 10,
          data: { title: "hidden" },
        });
        break;
      case "closed":
        d.observer.frame({
          op: "ev",
          topic: d.name,
          type: EventTypes.miniAppChanged,
          seq: 10,
          data: { kind: "closed" },
        });
        break;
      case "expired":
        vi.setSystemTime(Date.now() + 300001);
        d.change(10);
        break;
    }
    expect(d.live.signal.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(500);
    expect(d.invalidate).not.toHaveBeenCalled();
    expect(d.closed).toHaveBeenCalledOnce();
    expect(d.off).toHaveBeenCalledOnce();
  }
});
it("never starts an unacknowledged or older projection, renews before expiry and closes on an uncertain order", async () => {
  const lost = setup();
  lost.observer.ready(9);
  await expect(lost.live.ready).rejects.toThrow();
  const timeout = setup();
  const rejected = expect(timeout.live.ready).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(5100);
  await rejected;
  const d = setup();
  d.observer.ready(8);
  await d.live.ready;
  d.renew.mockResolvedValueOnce({
    lastSeq: 12,
    lastCall: 0,
    expiresAt: new Date(Date.now() + 301000).toISOString(),
  });
  await vi.advanceTimersByTimeAsync(240000);
  expect(d.renew).toHaveBeenCalled();
  expect(d.live.signal.aborted).toBe(true);
});
