import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { restoreLocalFolders } from "./daemon-launch";
import type { OwnerProbe, StartRefusal, VerifiedDaemon } from "./pidfile";
import { backoffDelay, DaemonSupervisor, type SupervisorDeps } from "./supervisor";

class FakeChild extends EventEmitter {
  constructor(readonly pid: number | undefined) {
    super();
  }
  unref = vi.fn();
  exit(code: number | null = 1) {
    this.emit("exit", code, null);
  }
}
const original: VerifiedDaemon = {
  installationId: randomUUID(),
  generation: 1,
  deviceId: randomUUID(),
  deviceGeneration: 2,
  instanceId: randomUUID(),
  pid: 7123,
  appVersion: "1.0.0",
};
function running(owner = original): OwnerProbe {
  return {
    state: "running",
    owner,
    report: { paired: true, connected: true, sessions: [{ sessionId: "same-turn" }] },
  };
}
function harness(initial: OwnerProbe = { state: "absent" }, more: Partial<SupervisorDeps> = {}) {
  let current = initial;
  let now = 0;
  let nextPid = 100;
  const children: FakeChild[] = [];
  const timers = new Set<{ at: number; fn: () => void }>();
  const probe = vi.fn(async () => current);
  const claim = vi.fn(async (spawn: (id: string) => { pid?: number | undefined }, allowed: () => boolean) => {
    if (!allowed() || current.state !== "absent") return false;
    const instanceId = randomUUID();
    const { pid } = spawn(instanceId);
    if (pid !== undefined) current = running({ ...original, pid, instanceId });
    return true;
  });
  const retire = vi.fn(async () => current.state === "absent");
  const requestStop = vi.fn(async (_owner: VerifiedDaemon) => {
    current = { state: "absent" };
    children.at(-1)?.exit(0);
  });
  const holdIdle = vi.fn(async (_owner: VerifiedDaemon): Promise<string | null> => {
    if (current.state !== "other_version" || current.report.appUpdate?.running) return null;
    const holdId = randomUUID();
    current = { ...current, report: { ...current.report, appUpdate: { state: "held", running: 0, holdId } } };
    return holdId;
  });
  const releaseHold = vi.fn(async (_owner: VerifiedDaemon, _holdId: string) => {
    if (current.state !== "other_version") return;
    current = { ...current, report: { ...current.report, appUpdate: { state: "idle", running: 0 } } };
  });
  const spawn = vi.fn(() => {
    const c = new FakeChild(nextPid++);
    c.once("exit", () => {
      current = { state: "absent" };
    });
    children.push(c);
    return c;
  });
  const ownership = { probe, claim, retire, refusal: null as StartRefusal | null };
  const sup = new DaemonSupervisor(
    {
      ...more,
      ownership,
      requestStop,
      holdIdle,
      releaseHold,
      spawn,
      now: () => now,
      setTimer: (fn, ms) => {
        const t = { fn, at: now + ms };
        timers.add(t);
        return t;
      },
      clearTimer: (h) => {
        for (const t of timers) if (t === h) timers.delete(t);
      },
    },
    { initialMs: 1000, maxMs: 8000, factor: 2, stableMs: 30_000, gracefulStopMs: 250 },
  );
  const advance = async (ms: number) => {
    now += ms;
    for (const t of timers)
      if (t.at <= now) {
        timers.delete(t);
        t.fn();
      }
    await sup.poll();
  };
  return {
    sup,
    ownership,
    spawn,
    children,
    probe,
    claim,
    retire,
    requestStop,
    holdIdle,
    releaseHold,
    advance,
    timers,
    set: (next: OwnerProbe) => {
      current = next;
    },
  };
}

describe("DaemonSupervisor", () => {
  it("adopts an active turn after shell loss and detaches without retiring the installation", async () => {
    const h = harness(running());
    await h.sup.start();
    expect(h.spawn).not.toHaveBeenCalled();
    expect(h.sup.state).toBe("running");
    expect(h.sup.pid).toBe(original.pid);
    expect(h.sup.report?.sessions).toEqual([{ sessionId: "same-turn" }]);
    h.sup.detach();
    await h.advance(60_000);
    expect(h.requestStop).not.toHaveBeenCalled();
    expect(h.retire).not.toHaveBeenCalled();
    expect(h.timers.size).toBe(0);
  });
  it("detaches a launched child once and never relaunches from its late exit", async () => {
    const h = harness();
    await Promise.all([h.sup.start(), h.sup.start()]);
    expect(h.children).toHaveLength(1);
    await h.sup.poll();
    expect(h.sup.state).toBe("running");
    const child = h.children[0]!;
    h.sup.detach();
    h.sup.detach();
    expect(child.unref).toHaveBeenCalledTimes(1);
    child.exit();
    await h.advance(60_000);
    expect(h.spawn).toHaveBeenCalledTimes(1);
    expect(h.requestStop).not.toHaveBeenCalled();
  });
  it.each(["starting", "locked", "external", "unavailable"] as const)(
    "blocks a losing launcher while %s and clears live status on loss",
    async (state) => {
      const h = harness({ state });
      await h.sup.start();
      await h.sup.poll();
      expect(h.sup.state).toBe(state);
      h.set(running());
      await h.sup.poll();
      expect(h.sup.report?.connected).toBe(true);
      h.set({ state });
      await h.sup.poll();
      expect(h.sup.report).toBeNull();
      expect(h.claim).not.toHaveBeenCalled();
      expect(h.requestStop).not.toHaveBeenCalled();
      expect(h.retire).not.toHaveBeenCalled();
    },
  );
  it("asks a refused start again by itself, with growing pauses, and says why once (ADR-0199)", async () => {
    const h = harness();
    const said = vi.fn();
    h.sup.on("refused", said);
    const launch = h.claim.getMockImplementation()!;
    h.claim.mockResolvedValue(false);
    h.ownership.refusal = "installation_lock_refused";
    await h.sup.start();
    expect(h.sup.refusal).toBe("installation_lock_refused");
    // Polled every second: asked after 1, 2, 4 and then every 8 seconds.
    const asked: number[] = [];
    for (let second = 1; second <= 24; second++) {
      const before = h.claim.mock.calls.length;
      await h.advance(1000);
      if (h.claim.mock.calls.length > before) asked.push(second);
    }
    expect(asked).toEqual([1, 3, 7, 15, 23]);
    expect(said).toHaveBeenCalledExactlyOnceWith("installation_lock_refused");
    expect(h.sup.refusedMs).toBe(24_000);
    // The person never has to ask, but may: at once.
    await h.sup.retry();
    expect(h.claim).toHaveBeenCalledTimes(7);
    h.claim.mockImplementation(launch);
    h.ownership.refusal = null;
    await h.advance(1000);
    await h.advance(1000);
    expect(h.sup.state).toBe("running");
    expect(h.sup.refusal).toBeNull();
    expect(said).toHaveBeenLastCalledWith(null);
  });
  it("says that a live process of another start does not answer, and keeps its veto (ADR-0199)", async () => {
    const h = harness({ state: "starting" });
    await h.sup.start();
    for (let second = 0; second < 29; second++) await h.advance(1000);
    expect(h.sup.refusal).toBeNull();
    await h.advance(1000);
    expect(h.sup.refusal).toBe("process_not_answering");
    const asked = h.probe.mock.calls.length;
    for (let second = 0; second < 7; second++) await h.advance(1000);
    expect(h.probe.mock.calls.length - asked).toBe(3);
    expect(h.claim).not.toHaveBeenCalled();
    h.set({ state: "absent" });
    await h.advance(8000);
    expect(h.spawn).toHaveBeenCalledOnce();
    expect(h.sup.refusal).toBeNull();
  });
  it("does not launch when the installation lease is held between probe and startup", async () => {
    const h = harness();
    h.claim.mockResolvedValue(false);
    await h.sup.start();
    expect(h.sup.state).toBe("unavailable");
    expect(h.spawn).not.toHaveBeenCalled();
  });
  it("cancels a late startup result when the shell has already gone away", async () => {
    const h = harness();
    const result = Promise.withResolvers<OwnerProbe>();
    h.probe.mockReturnValueOnce(result.promise);
    const startup = h.sup.start();
    h.sup.detach();
    result.resolve({ state: "absent" });
    await startup;
    expect(h.spawn).not.toHaveBeenCalled();
    expect(h.sup.report).toBeNull();
  });
  it("backs off after verified survivor death, caps crash retries and resets after a stable run", async () => {
    const h = harness(running());
    const delays: number[] = [];
    h.sup.on("restart-scheduled", (ms: number) => delays.push(ms));
    await h.sup.start();
    h.set({ state: "absent" });
    await h.sup.poll();
    expect(h.sup.state).toBe("restarting");
    for (let i = 0; i < 5; i++) {
      await h.advance(delays.at(-1)! - 1);
      expect(h.children).toHaveLength(i);
      await h.advance(1);
      expect(h.children).toHaveLength(i + 1);
      if (i === 4) await h.advance(31_000);
      h.children.at(-1)!.exit(1);
    }
    expect(delays).toEqual([1000, 2000, 4000, 8000, 8000, 1000]);
    expect(h.sup.restarts).toBe(6);
    expect(backoffDelay(100, { initialMs: 1000, maxMs: 30_000, factor: 2 })).toBe(30_000);
  });
  it("cancels a pending crash retry on explicit stop", async () => {
    const h = harness();
    await h.sup.start();
    h.children[0]!.exit();
    expect(h.timers.size).toBe(1);
    expect(await h.sup.stop()).toBe(true);
    expect(h.timers.size).toBe(0);
    await h.advance(60_000);
    expect(h.children).toHaveLength(1);
  });
  it("backs off on a failed spawn without a pid", async () => {
    const h = harness();
    h.spawn.mockImplementationOnce(() => {
      const c = new FakeChild(undefined);
      queueMicrotask(() => c.emit("error", new Error("ENOENT")));
      return c;
    });
    const errors: unknown[] = [];
    h.sup.on("spawn-error", (e) => errors.push(e));
    await h.sup.start();
    expect(errors).toHaveLength(1);
    expect(h.sup.state).toBe("restarting");
    await h.advance(1000);
    expect(h.spawn).toHaveBeenCalledTimes(2);
  });
  it("restarts only after the previous verified instance has stopped", async () => {
    const h = harness(running());
    await h.sup.start();
    await h.sup.restart();
    expect(h.requestStop).toHaveBeenCalledExactlyOnceWith(original);
    expect(h.spawn).toHaveBeenCalledTimes(1);
    expect(h.sup.nextDelayMs).toBe(1000);
  });
});

describe("a daemon another version of this app launched", () => {
  const previous: VerifiedDaemon = { ...original, appVersion: "0.9.0" };
  function otherVersion(running = 0): Extract<OwnerProbe, { state: "other_version" }> {
    return {
      state: "other_version",
      owner: previous,
      report: {
        paired: true,
        connected: true,
        appUpdate: { state: "idle", running },
      },
    };
  }
  it("retires the idle survivor through an idle hold and the authenticated shutdown, then starts its own", async () => {
    const h = harness(otherVersion());
    await h.sup.start();
    expect(h.holdIdle).toHaveBeenCalledExactlyOnceWith(previous);
    const holdId = h.holdIdle.mock.results[0]!.value as Promise<string>;
    expect(h.requestStop).toHaveBeenCalledExactlyOnceWith(previous, await holdId);
    expect(h.retire).toHaveBeenCalledWith(previous);
    expect(h.releaseHold).not.toHaveBeenCalled();
    expect(h.spawn).toHaveBeenCalledTimes(1);
    await h.sup.poll();
    expect(h.sup.state).toBe("running");
    expect(h.sup.pid).toBe(100);
    expect(h.sup.instanceId).not.toBe(previous.instanceId);
  });
  it("never cuts a running turn: waits as restarting and asks again on the next poll", async () => {
    const h = harness(otherVersion(1));
    await h.sup.start();
    expect(h.sup.state).toBe("restarting");
    expect(h.sup.instanceId).toBeUndefined();
    await h.sup.poll();
    expect(h.holdIdle).toHaveBeenCalledTimes(2);
    expect(h.requestStop).not.toHaveBeenCalled();
    expect(h.spawn).not.toHaveBeenCalled();
    h.set(otherVersion(0));
    await h.sup.poll();
    expect(h.requestStop).toHaveBeenCalledTimes(1);
    expect(h.spawn).toHaveBeenCalledTimes(1);
  });
  it("releases the hold and orders nothing when the fresh proof no longer names the same held daemon", async () => {
    for (const change of [
      (p: VerifiedDaemon) => ({ ...p, pid: p.pid + 1 }),
      (p: VerifiedDaemon) => ({ ...p, instanceId: randomUUID() }),
    ]) {
      const h = harness(otherVersion());
      h.holdIdle.mockImplementationOnce(async () => {
        h.set({ ...otherVersion(), owner: change(previous) });
        return randomUUID();
      });
      await h.sup.start();
      expect(h.releaseHold).toHaveBeenCalledTimes(1);
      expect(h.requestStop).not.toHaveBeenCalled();
      expect(h.spawn).not.toHaveBeenCalled();
    }
    const h = harness(otherVersion());
    // A hold that is not this request's own (another id, or a turn started meanwhile).
    h.holdIdle.mockImplementationOnce(async () => {
      h.set({
        ...otherVersion(),
        report: {
          paired: true,
          connected: true,
          appUpdate: { state: "held", running: 0, holdId: randomUUID() },
        },
      });
      return randomUUID();
    });
    await h.sup.start();
    expect(h.releaseHold).toHaveBeenCalledTimes(1);
    expect(h.requestStop).not.toHaveBeenCalled();
  });
  it("releases the hold when the shell detaches before shutdown is ordered", async () => {
    const h = harness(otherVersion());
    h.holdIdle.mockImplementationOnce(async () => {
      h.sup.detach();
      return randomUUID();
    });
    await h.sup.start();
    expect(h.releaseHold).toHaveBeenCalledTimes(1);
    expect(h.requestStop).not.toHaveBeenCalled();
    expect(h.spawn).not.toHaveBeenCalled();
  });
  it("starts nothing until the stopped survivor's exit is verified", async () => {
    const h = harness(otherVersion());
    h.requestStop.mockImplementationOnce(async () => {});
    const starting = h.sup.start();
    await vi.waitFor(() => expect(h.timers.size).toBe(1));
    await h.advance(300);
    await starting;
    expect(h.requestStop).toHaveBeenCalledTimes(1);
    expect(h.spawn).not.toHaveBeenCalled();
    expect(h.sup.state).toBe("restarting");
    h.set({ state: "absent" });
    await h.sup.poll();
    expect(h.spawn).toHaveBeenCalledTimes(1);
  });
  it("stays unavailable when this shell supervises its own child or bound owner", async () => {
    const h = harness(running());
    await h.sup.start();
    h.set(otherVersion());
    await h.sup.poll();
    expect(h.sup.state).toBe("unavailable");
    expect(h.holdIdle).not.toHaveBeenCalled();
  });
});

describe("deliberate shutdown", () => {
  it("sends exactly one matching shutdown and never relaunches after Stop", async () => {
    const h = harness(running());
    await h.sup.start();
    expect(await Promise.all([h.sup.stop(), h.sup.stop()])).toEqual([true, true]);
    expect(h.requestStop).toHaveBeenCalledExactlyOnceWith(original);
    expect(h.retire).toHaveBeenCalledExactlyOnceWith(original);
    expect(h.sup.state).toBe("stopped");
    await h.advance(60_000);
    expect(h.spawn).not.toHaveBeenCalled();
  });
  it("does not stop a replacement or infer a successful stop from a probe failure", async () => {
    for (const later of [
      running({ ...original, instanceId: randomUUID() }),
      { state: "unavailable" } as const,
      { state: "locked" } as const,
    ]) {
      const h = harness(running());
      await h.sup.start();
      h.set(later);
      expect(await h.sup.stop()).toBe(false);
      expect(h.requestStop).not.toHaveBeenCalled();
      expect(h.retire).not.toHaveBeenCalled();
      expect(h.sup.report).toBeNull();
      await h.advance(60_000);
      expect(h.spawn).not.toHaveBeenCalled();
    }
  });
  it("settles a lost Stop response only after verified process retirement", async () => {
    const h = harness(running());
    await h.sup.start();
    h.requestStop.mockImplementationOnce(async () => {
      h.set({ state: "absent" });
      throw Error("lost");
    });
    expect(await h.sup.stop()).toBe(true);
    expect(h.retire).toHaveBeenCalledExactlyOnceWith(original);
  });
  it("times out without a signal or restart when the current process does not exit", async () => {
    const h = harness(running());
    await h.sup.start();
    h.requestStop.mockRejectedValueOnce(Error("lost"));
    const stopping = h.sup.stop();
    await vi.waitFor(() => expect(h.timers.size).toBe(1));
    await h.advance(300);
    expect(await stopping).toBe(false);
    expect(h.sup.state).toBe("unavailable");
    await h.advance(60_000);
    expect(h.requestStop).toHaveBeenCalledTimes(1);
    expect(h.spawn).not.toHaveBeenCalled();
  });
  it.each([
    ["same hold", "held", 0, "mine", true],
    ["someone else's hold", "held", 0, "other", false],
    ["still draining", "draining", 1, "mine", false],
    ["busy", "held", 1, "mine", false],
    ["released", "idle", 0, "mine", false],
  ] as const)(
    "rechecks a fresh idle hold before installation with %s",
    async (_description, state, runningTurns, holdId, allowed) => {
      const h = harness(running());
      await h.sup.start();
      const fresh = running();
      if (fresh.state !== "running") throw Error();
      h.set({ ...fresh, report: { ...fresh.report, appUpdate: { state, running: runningTurns, holdId } } });
      expect(await h.sup.stopForInstall({ instanceId: original.instanceId, holdId: "mine" })).toBe(allowed);
      expect(h.requestStop).toHaveBeenCalledTimes(Number(allowed));
    },
  );
  it.each(["generation", "device", "wake", "enrollment"] as const)(
    "retains supervision without ordering shutdown on a changed %s",
    async (change) => {
      const h = harness(running());
      await h.sup.start();
      const fresh = running();
      if (fresh.state !== "running") throw Error();
      let valid = true;
      h.probe.mockImplementationOnce(async () => {
        if (change === "wake") valid = false;
        return {
          ...fresh,
          owner: {
            ...original,
            ...(change === "generation"
              ? { generation: 2 }
              : change === "device"
                ? { deviceGeneration: 3 }
                : {}),
          },
          ...(change === "enrollment" ? { previousEnrollment: true as const } : {}),
          report: { ...fresh.report, appUpdate: { state: "held", running: 0, holdId: "mine" } },
        };
      });
      expect(
        await h.sup.stopForInstall({ instanceId: original.instanceId, holdId: "mine" }, () => valid),
      ).toBe(false);
      expect(h.requestStop).not.toHaveBeenCalled();
      expect(h.sup.state).toBe("running");
      expect(h.sup.instanceId).toBe(original.instanceId);
      expect(h.spawn).not.toHaveBeenCalled();
    },
  );
  it.each(["automatic", "notify", "off", "unknown"] as const)(
    "requires an automatic level on the final owner proof (%s)",
    async (level) => {
      const h = harness(running());
      await h.sup.start();
      const fresh = running();
      if (fresh.state !== "running") throw Error();
      h.set({
        ...fresh,
        report: {
          ...fresh.report,
          ...(level === "unknown" ? {} : { runtimeUpdates: { effectiveLevel: level } }),
          appUpdate: { state: "held", running: 0, holdId: "mine" },
        },
      });
      expect(
        await h.sup.stopForInstall({ instanceId: original.instanceId, holdId: "mine" }, () => true, true),
      ).toBe(level === "automatic");
      expect(h.requestStop).toHaveBeenCalledTimes(Number(level === "automatic"));
      // ADR-0162: a required update also at `notify`, never at `off` or an unknown level.
      if (level === "automatic") return;
      expect(
        await h.sup.stopForInstall(
          { instanceId: original.instanceId, holdId: "mine" },
          () => true,
          "required",
        ),
      ).toBe(level === "notify");
    },
  );
  it.each([
    ["automatic", undefined, true],
    ["notify", undefined, true],
    ["off", undefined, false],
    [null, undefined, false],
    ["automatic", "off", false],
  ] as const)(
    "a required update on an unpaired computer follows its own level (%s, reported %s)",
    async (own, reported, installs) => {
      const h = harness(running(), { unpairedLevel: () => own });
      await h.sup.start();
      const fresh = running();
      if (fresh.state !== "running") throw Error();
      h.set({
        ...fresh,
        report: {
          ...fresh.report,
          ...(reported ? { runtimeUpdates: { effectiveLevel: reported } } : {}),
          appUpdate: { state: "held", running: 0, holdId: "mine" },
        },
      });
      const hold = { instanceId: original.instanceId, holdId: "mine" };
      // An ordinary automatic install still needs the runtime's own word.
      expect(await h.sup.stopForInstall(hold, () => true, true)).toBe(false);
      expect(await h.sup.stopForInstall(hold, () => true, "required")).toBe(installs);
    },
  );
  it("does not retire a stopped owner when authorization changes during discovery", async () => {
    const h = harness();
    let valid = true;
    h.probe.mockImplementationOnce(async () => {
      valid = false;
      return { state: "absent" };
    });
    expect(await h.sup.stopForInstall(null, () => valid)).toBe(false);
    expect(h.retire).not.toHaveBeenCalled();
  });
  it("lets an update install when the runtime fails on every start", async () => {
    const h = harness();
    await h.sup.start();
    h.children[0]!.exit(1);
    expect(h.sup.waitingToRestart).toBe(true);
    expect(h.sup.failures).toBe(1);
    expect(await h.sup.stopForInstall(null)).toBe(true);
    expect(h.sup.state).toBe("stopped");
    await h.advance(60_000);
    expect(h.spawn).toHaveBeenCalledTimes(1);
  });
  it("never counts a live or starting runtime as failed, and resumes when the proof does not hold", async () => {
    const h = harness();
    await h.sup.start();
    expect(h.sup.waitingToRestart).toBe(false);
    expect(await h.sup.stopForInstall(null)).toBe(false);
    h.children[0]!.exit(1);
    h.set(running());
    expect(await h.sup.stopForInstall(null)).toBe(false);
    expect(h.retire).not.toHaveBeenCalled();
    // Somebody else's live runtime was found: it is supervised, not replaced.
    expect(h.sup.state).toBe("running");
    expect(h.spawn).toHaveBeenCalledTimes(1);
  });
  it("starts again after a refused install of a failing runtime", async () => {
    const h = harness();
    await h.sup.start();
    h.children[0]!.exit(1);
    expect(await h.sup.stopForInstall(null, () => false)).toBe(false);
    expect(h.sup.waitingToRestart).toBe(true);
    let valid = true;
    h.probe.mockImplementationOnce(async () => {
      valid = false;
      return { state: "absent" };
    });
    expect(await h.sup.stopForInstall(null, () => valid)).toBe(false);
    expect(h.retire).not.toHaveBeenCalled();
    expect(h.spawn).toHaveBeenCalledTimes(2);
  });
  it("lets an update install when a runtime that did not answer turns out to be gone", async () => {
    const h = harness({ state: "unavailable" });
    await h.sup.start();
    expect(h.sup.state).toBe("unavailable");
    expect(h.sup.waitingToRestart).toBe(false);
    h.set({ state: "absent" });
    expect(await h.sup.stopForInstall(null)).toBe(true);
    expect(h.sup.state).toBe("stopped");
    await h.advance(60_000);
    expect(h.spawn).not.toHaveBeenCalled();
  });
  it("lets an update install after a pairing left the runtime unavailable and unsupervised", async () => {
    const h = harness({ state: "unavailable" });
    await h.sup.start();
    expect(await h.sup.reconnect()).toBe(false);
    h.set({ state: "absent" });
    await h.advance(60_000);
    // Nothing asks again on its own: without the install the person would stay here.
    expect(h.sup.state).toBe("unavailable");
    expect(await h.sup.stopForInstall(null)).toBe(true);
    expect(h.sup.state).toBe("stopped");
  });
  it("waits for a check in flight before proving that nothing runs", async () => {
    const h = harness({ state: "unavailable" });
    await h.sup.start();
    const late = Promise.withResolvers<OwnerProbe>();
    h.probe.mockImplementationOnce(() => late.promise);
    const poll = h.sup.poll();
    h.set({ state: "absent" });
    const install = h.sup.stopForInstall(null);
    late.resolve({ state: "absent" });
    expect(await install).toBe(true);
    await poll;
    expect(h.claim).not.toHaveBeenCalled();
    expect(h.sup.state).toBe("stopped");
  });
  it.each(["unavailable", "starting", "locked"] as const)(
    "never installs over a runtime that may be alive (%s), and keeps asking for it",
    async (state) => {
      const h = harness({ state: "unavailable" });
      await h.sup.start();
      h.set({ state });
      expect(await h.sup.stopForInstall(null)).toBe(false);
      expect(h.retire).not.toHaveBeenCalled();
      expect(h.requestStop).not.toHaveBeenCalled();
      expect(h.sup.state).toBe(state);
      h.set(running());
      await h.advance(0);
      expect(h.sup.state).toBe("running");
      expect(h.spawn).not.toHaveBeenCalled();
    },
  );
  it("leaves an unanswering process of its own alone", async () => {
    const h = harness();
    await h.sup.start();
    h.set({ state: "unavailable" });
    await h.advance(0);
    expect(h.sup.state).toBe("unavailable");
    expect(await h.sup.stopForInstall(null)).toBe(false);
    expect(h.sup.pid).toBe(h.children[0]!.pid);
    expect(h.retire).not.toHaveBeenCalled();
  });
  it("retries at once and counts from zero, without a second process", async () => {
    const h = harness();
    await h.sup.start();
    h.children[0]!.exit(1);
    await h.advance(1000);
    h.children[1]!.exit(1);
    expect(h.sup.failures).toBe(2);
    await h.sup.retry();
    expect(h.sup.failures).toBe(0);
    expect(h.spawn).toHaveBeenCalledTimes(3);
    expect(h.timers.size).toBe(0);
    await h.sup.retry();
    expect(h.spawn).toHaveBeenCalledTimes(3);
  });
  it("never installs from a stale hold or an unknown owner", async () => {
    const h = harness(running());
    await h.sup.start();
    expect(await h.sup.stopForInstall({ instanceId: randomUUID(), holdId: "mine" })).toBe(false);
    expect(await h.sup.stopForInstall(null)).toBe(false);
    expect(h.requestStop).not.toHaveBeenCalled();
  });
});

describe("terminal rejection", () => {
  it("permits unpairing only after positive retirement and never signals or starts from a locked store", async () => {
    const h = harness(running());
    await h.sup.start();
    h.set({ state: "locked" });
    expect(await h.sup.retireExited()).toBe(false);
    expect(h.requestStop).not.toHaveBeenCalled();
    h.set({ state: "absent" });
    expect(await h.sup.retireExited()).toBe(true);
    await h.advance(30_000);
    expect(h.spawn).not.toHaveBeenCalled();
    expect(h.retire).toHaveBeenCalledWith(original);
  });
});

describe("enrollment continuation", () => {
  it("reconnects to the same paired owner without interrupting its active turn", async () => {
    const h = harness(running());
    await h.sup.start();
    expect(await h.sup.reconnect()).toBe(true);
    expect(h.sup.report?.sessions).toEqual([{ sessionId: "same-turn" }]);
    expect(h.requestStop).not.toHaveBeenCalled();
    expect(h.spawn).not.toHaveBeenCalled();
  });
  it("does not report successful pairing when retirement is inconclusive", async () => {
    const h = harness(running());
    await h.sup.start();
    h.set({ state: "unavailable" });
    expect(await h.sup.reconnect()).toBe(false);
    expect(h.requestStop).not.toHaveBeenCalled();
    expect(h.spawn).not.toHaveBeenCalled();
  });
});

it("rejects a late native Stop action after the menu's instance has changed", async () => {
  const h = harness(running());
  await h.sup.start();
  expect(await h.sup.stopInstance(randomUUID())).toBe(false);
  expect(h.requestStop).not.toHaveBeenCalled();
  expect(h.sup.state).toBe("running");
  expect(await h.sup.stopInstance(original.instanceId)).toBe(true);
  expect(await h.sup.stopInstance(original.instanceId)).toBe(false);
  expect(h.requestStop).toHaveBeenCalledTimes(1);
});

describe("restore local folders on the adopted owner", () => {
  function owner(state: "idle" | "held", count = 0, holdId?: string): OwnerProbe {
    return {
      state: "running",
      owner: original,
      report: {
        paired: true,
        connected: true,
        sessions: [{ sessionId: "same-turn" }],
        appUpdate: { state, running: count, ...(holdId ? { holdId } : {}) },
      },
    };
  }
  function fixture(count = 0) {
    const h = harness(owner("idle", count));
    const holdId = randomUUID();
    let wanted = true;
    const hold = vi.fn(async (_drain: false): Promise<unknown> => {
      h.set(owner("held", 0, holdId));
      return { state: "held", running: 0, held: true, holdId };
    });
    const release = vi.fn(async (_id: string) => {
      h.set(owner("idle"));
    });
    const launch = vi.fn(() => h.sup.start());
    const restore = () =>
      restoreLocalFolders({
        instanceId: original.instanceId,
        supervisor: h.sup,
        allowed: () => wanted,
        hold,
        release,
        launch,
      });
    return {
      ...h,
      holdId,
      hold,
      release,
      launch,
      restore,
      cancel: () => {
        wanted = false;
      },
    };
  }
  it("leaves a live turn and its monitor alone, even when a restore was requested", async () => {
    const h = fixture(1);
    await h.sup.start();
    expect(await h.restore()).toBe(false);
    expect(h.hold).not.toHaveBeenCalled();
    expect(h.requestStop).not.toHaveBeenCalled();
    expect(h.spawn).not.toHaveBeenCalled();
    expect(h.sup.report?.sessions).toEqual([{ sessionId: "same-turn" }]);
    expect(h.sup.pid).toBe(original.pid);
  });
  it("uses the original hold at shutdown and starts one fresh verified owner after lease retirement", async () => {
    const h = fixture();
    await h.sup.start();
    expect(await h.restore()).toBe(true);
    expect(h.hold).toHaveBeenCalledExactlyOnceWith(false);
    expect(h.requestStop).toHaveBeenCalledExactlyOnceWith(original, h.holdId);
    expect(h.retire).toHaveBeenCalledBefore(h.launch);
    expect(h.release).not.toHaveBeenCalled();
    expect(h.spawn).toHaveBeenCalledOnce();
    await h.sup.poll();
    expect(h.sup.state).toBe("running");
    expect(h.sup.instanceId).not.toBe(original.instanceId);
    expect(h.sup.pid).not.toBe(original.pid);
    expect(await h.restore()).toBe(false);
    expect(h.requestStop).toHaveBeenCalledOnce();
  });
  it.each(["busy", "someone else", "cancelled", "lost reply"] as const)(
    "does not claim a hold after %s",
    async (mode) => {
      const h = fixture();
      await h.sup.start();
      h.hold.mockImplementationOnce(async () => {
        if (mode === "cancelled") h.cancel();
        if (mode === "lost reply") throw Error("offline");
        if (mode === "busy") return { held: false, state: "idle", running: 1 };
        return {
          held: true,
          state: "held",
          running: 0,
          ...(mode === "cancelled" ? { holdId: h.holdId } : {}),
        };
      });
      expect(await h.restore()).toBe(false);
      expect(h.sup.pid).toBe(original.pid);
      expect(h.release).toHaveBeenCalledTimes(mode === "cancelled" ? 1 : 0);
      expect(h.requestStop).not.toHaveBeenCalled();
      expect(h.spawn).not.toHaveBeenCalled();
    },
  );
  it.each(["cancel", "release", "different hold", "replacement", "late turn"] as const)(
    "rechecks %s while the final owner probe is pending",
    async (mode) => {
      const h = fixture();
      await h.sup.start();
      const probe = Promise.withResolvers<OwnerProbe>();
      const called = Promise.withResolvers<void>();
      h.probe.mockImplementationOnce(() => {
        called.resolve();
        return probe.promise;
      });
      const attempt = h.restore();
      await called.promise;
      if (mode === "cancel") h.cancel();
      probe.resolve(
        mode === "release"
          ? owner("idle")
          : mode === "replacement"
            ? running({ ...original, instanceId: randomUUID() })
            : owner(
                "held",
                mode === "late turn" ? 1 : 0,
                mode === "different hold" ? randomUUID() : h.holdId,
              ),
      );
      expect(await attempt).toBe(false);
      expect(h.release).toHaveBeenCalledExactlyOnceWith(h.holdId);
      expect(h.requestStop).not.toHaveBeenCalled();
      expect(h.spawn).not.toHaveBeenCalled();
    },
  );
  it("does not restart a retired owner after ordinary quit during the drain", async () => {
    const h = fixture();
    await h.sup.start();
    h.requestStop.mockImplementationOnce(async () => {
      h.cancel();
      h.set({ state: "absent" });
    });
    expect(await h.restore()).toBe(false);
    expect(h.sup.state).toBe("stopped");
    expect(h.spawn).not.toHaveBeenCalled();
  });
});
