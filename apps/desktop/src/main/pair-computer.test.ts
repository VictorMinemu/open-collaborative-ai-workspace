import { describe, expect, it, vi } from "vitest";
import type { EnrollArgs, EnrollResult } from "../shared/ipc";
import { type PairComputerDeps, pairComputer } from "./pair-computer";

const ready = { state: "ready", intent: "new", recovery: false } as const;
const fingerprint = "a".repeat(64);
const waiting: EnrollResult = {
  state: "waiting",
  intent: "new",
  deviceName: "Laptop",
  userCode: "ABCD-1234",
  fingerprint,
  expiresAt: 1,
};

/** One enrollment that reaches its review on the second look and ends once approved. */
function fixture(first: EnrollResult = ready, over: Partial<PairComputerDeps> = {}) {
  let view: EnrollResult = first;
  const seen: EnrollArgs["action"][] = [];
  const handle = vi.fn((args: EnrollArgs): EnrollResult => {
    seen.push(args.action);
    if (args.action === "start") view = { state: "working" };
    else if (args.action === "cancel") view = ready;
    else if (view.state === "working") {
      view = waiting;
      return { state: "working" };
    }
    return view;
  });
  const deps = {
    active: () => true,
    running: () => true,
    removed: () => false,
    enrollment: () => ({ handle, settled: async () => {} }),
    deviceName: "Laptop",
    confirm: vi.fn(async () => true),
    approve: vi.fn(async () => {
      view = { state: "complete" };
      return true;
    }),
    openWindow: vi.fn(),
    pause: async () => {},
    ...over,
  };
  return { deps, handle, seen, set: (next: EnrollResult) => (view = next) };
}

describe("pairComputer (ADR-0185)", () => {
  it("asks natively, then approves exactly its own request, and never answers with the code", async () => {
    const f = fixture();
    const result = await pairComputer(f.deps);
    expect(result).toEqual({ state: "connecting" });
    expect(f.deps.confirm).toHaveBeenCalledOnce();
    expect(f.handle).toHaveBeenCalledWith({ action: "start", intent: "new", deviceName: "Laptop" });
    expect(f.deps.approve).toHaveBeenCalledExactlyOnceWith({
      userCode: "ABCD-1234",
      fingerprint,
      name: "Laptop",
    });
    expect(JSON.stringify(result)).not.toContain("ABCD");
  });

  it("starts nothing when the person says no or the page is gone", async () => {
    const no = fixture(ready, { confirm: async () => false });
    expect(await pairComputer(no.deps)).toEqual({ state: "canceled" });
    expect(no.seen).not.toContain("start");
    let here = true;
    const gone = fixture(ready, {
      active: () => here,
      confirm: async () => {
        here = false;
        return true;
      },
    });
    expect(await pairComputer(gone.deps)).toEqual({ state: "canceled" });
    expect(gone.seen).not.toContain("start");
  });

  it("leaves a stopped runtime stopped", async () => {
    const f = fixture(ready, { running: () => false });
    expect(await pairComputer(f.deps)).toEqual({ state: "stopped" });
    expect(f.deps.confirm).not.toHaveBeenCalled();
  });

  it("asks nothing when this computer is linked already", async () => {
    const f = fixture({
      state: "ready",
      intent: "reconnect",
      recovery: false,
      targetId: "0190b000-0000-7000-8000-000000000001",
    });
    expect(await pairComputer(f.deps)).toEqual({ state: "connecting" });
    expect(f.deps.confirm).not.toHaveBeenCalled();
  });

  it("opens the native window for a changed key, a locked store, a removed computer or a request in progress", async () => {
    const targetId = "0190b000-0000-7000-8000-000000000001";
    for (const view of [
      { state: "ready", intent: "replace_lost_key", recovery: false, targetId },
      { state: "ready", intent: "new", recovery: true },
      { state: "ready", intent: "reconnect", recovery: true, targetId },
      { state: "locked" },
      waiting,
    ] as EnrollResult[]) {
      const f = fixture(view);
      expect(await pairComputer(f.deps), JSON.stringify(view)).toEqual({ state: "window" });
      expect(f.deps.openWindow).toHaveBeenCalledOnce();
      expect(f.deps.approve).not.toHaveBeenCalled();
    }
    const removed = fixture(ready, { removed: () => true });
    expect(await pairComputer(removed.deps)).toEqual({ state: "window" });
  });

  it("cancels its request when the approval is refused or the start never answers", async () => {
    const refused = fixture(ready, { approve: async () => false });
    expect(await pairComputer(refused.deps)).toEqual({ state: "failed" });
    expect(refused.seen).toContain("cancel");
    const silent = fixture();
    silent.handle.mockImplementation((args) =>
      args.action === "status" && !silent.seen.length ? ready : ready,
    );
    expect(await pairComputer(silent.deps)).toEqual({ state: "failed" });
    expect(silent.deps.approve).not.toHaveBeenCalled();
  });
});
