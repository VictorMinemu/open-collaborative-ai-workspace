import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { LocalControlCommand } from "@ocw/contracts";
import { describe, expect, it, vi } from "vitest";
import type { OwnerProbe, VerifiedDaemon } from "./pidfile";
import { bindPower, type PowerCommand, PowerStatus } from "./power";
import { DaemonSupervisor } from "./supervisor";

function owner(): VerifiedDaemon {
  return {
    installationId: randomUUID(),
    generation: 1,
    deviceId: randomUUID(),
    deviceGeneration: 2,
    instanceId: randomUUID(),
    pid: 1427,
    appVersion: "1.0.0",
  };
}
function running(verified: VerifiedDaemon): OwnerProbe {
  return {
    state: "running",
    owner: verified,
    report: {
      paired: true,
      connected: true,
      sessions: [{ sessionId: "live" }, { sessionId: "waiting" }],
    },
  };
}
async function setup() {
  const monitor = new EventEmitter();
  const verified = owner();
  let current: OwnerProbe = running(verified);
  const spawn = vi.fn(() => {
    throw new Error("Unexpected launch");
  });
  const requestStop = vi.fn(async () => {});
  const supervisor = new DaemonSupervisor({
    ownership: { probe: async () => current, claim: async () => false, retire: async () => false },
    spawn,
    requestStop,
  });
  await supervisor.start();
  const request = vi.fn(
    async (_command: PowerCommand, _signal: AbortSignal): Promise<unknown> => ({ accepted: true }),
  );
  const enabled = vi.fn(() => true);
  const refresh = vi.fn();
  const recover = vi.fn();
  const attach = () => bindPower(monitor, supervisor, { enabled, request, refresh, recover });
  const close = attach();
  return {
    monitor,
    verified,
    supervisor,
    request,
    enabled,
    refresh,
    recover,
    attach,
    close,
    spawn,
    requestStop,
    change: async (next: OwnerProbe) => {
      current = next;
      await supervisor.poll();
    },
  };
}

describe("desktop power notifications", () => {
  it("delivers one park and one wake to the authenticated survivor without waiting on park", async () => {
    const h = await setup();
    const retired = Promise.withResolvers<unknown>();
    h.request.mockImplementationOnce(() => retired.promise);
    try {
      h.monitor.emit("suspend");
      h.monitor.emit("suspend");
      expect(h.request).toHaveBeenCalledTimes(1);
      const [first, oldSignal] = h.request.mock.calls[0]!;
      expect(first).toEqual({
        cmd: "suspend",
        instanceId: h.verified.instanceId,
        issuedAt: expect.any(Number),
      });
      expect(LocalControlCommand.safeParse(first).success).toBe(true);
      expect(oldSignal.aborted).toBe(false);
      h.monitor.emit("resume");
      h.monitor.emit("resume");
      expect(oldSignal.aborted).toBe(true);
      expect(h.request).toHaveBeenCalledTimes(2);
      expect(h.request.mock.calls[1]![0]).toEqual({
        cmd: "resume",
        instanceId: h.verified.instanceId,
        issuedAt: expect.any(Number),
      });
      retired.resolve({ accepted: true });
      await vi.waitFor(() => expect(h.refresh).toHaveBeenCalledOnce());
      expect(h.refresh).toHaveBeenCalledWith(h.request.mock.calls[1]![0], true);
      expect(h.recover).not.toHaveBeenCalled();
      expect(h.supervisor.pid).toBe(h.verified.pid);
      expect(h.spawn).not.toHaveBeenCalled();
      expect(h.requestStop).not.toHaveBeenCalled();
    } finally {
      retired.resolve(null);
      h.close();
    }
  });

  it("discards a stale listener and a late result when the main process retires and re-adopts", async () => {
    const h = await setup();
    const response = Promise.withResolvers<unknown>();
    h.request.mockImplementationOnce(() => response.promise);
    const retired = h.monitor.listeners("suspend")[0]!;
    h.monitor.emit("suspend");
    h.close();
    h.close();
    expect(h.monitor.listenerCount("suspend")).toBe(0);
    expect(h.monitor.listenerCount("resume")).toBe(0);
    expect(h.supervisor.listenerCount("state")).toBe(0);
    expect(h.request.mock.calls[0]![1].aborted).toBe(true);
    h.supervisor.detach();
    retired();
    response.resolve({ accepted: true });
    await response.promise;
    expect(h.refresh).not.toHaveBeenCalled();
    expect(h.request).toHaveBeenCalledTimes(1);
    await h.supervisor.start();
    const close = h.attach();
    try {
      h.monitor.emit("resume");
      await vi.waitFor(() => expect(h.refresh).toHaveBeenCalledOnce());
      expect(h.request.mock.calls.map(([c]) => [c.instanceId, c.cmd])).toEqual([
        [h.verified.instanceId, "suspend"],
        [h.verified.instanceId, "resume"],
      ]);
      expect(h.spawn).not.toHaveBeenCalled();
      expect(h.requestStop).not.toHaveBeenCalled();
    } finally {
      close();
    }
  });

  it("discards status replies started before a power transition", () => {
    const status = new PowerStatus();
    const instanceId = randomUUID();
    const before = status.beginPoll();
    status.received({ cmd: "suspend", instanceId, issuedAt: Date.now() }, true);
    expect(before(true)).toBe(false);
    expect(status.parkedOwner).toBe(instanceId);
    expect(status.beginPoll()(false)).toBe(true);
    expect(status.parkedOwner).toBe(instanceId);
    const stale = status.beginPoll();
    status.received({ cmd: "resume", instanceId, issuedAt: Date.now() }, true);
    expect(stale(false)).toBe(false);
    expect(status.parkedOwner).toBeUndefined();
    status.received({ cmd: "suspend", instanceId, issuedAt: Date.now() }, true);
    // A fresh report also restores service after a missed resume notification.
    expect(status.beginPoll()(true)).toBe(true);
    expect(status.parkedOwner).toBeUndefined();
    status.received({ cmd: "suspend", instanceId, issuedAt: Date.now() }, false);
    expect(status.parkedOwner).toBeUndefined();
  });

  it("never forwards a delayed command or a result to a different generation", async () => {
    const h = await setup();
    const response = Promise.withResolvers<unknown>();
    h.request.mockImplementationOnce(() => response.promise);
    try {
      h.monitor.emit("resume");
      await h.change(running(owner()));
      expect(h.supervisor.state).toBe("unavailable");
      expect(h.request.mock.calls[0]![1].aborted).toBe(true);
      response.resolve({ accepted: true });
      await response.promise;
      h.monitor.emit("suspend");
      expect(h.request).toHaveBeenCalledOnce();
      expect(h.refresh).not.toHaveBeenCalled();
      expect(h.spawn).not.toHaveBeenCalled();
    } finally {
      response.resolve(null);
      h.close();
    }
  });

  it("does not start or stop a paused, retiring, locked or unverified owner", async () => {
    const h = await setup();
    try {
      h.enabled.mockReturnValue(false);
      h.monitor.emit("suspend");
      h.monitor.emit("resume");
      expect(h.recover).not.toHaveBeenCalled();
      h.enabled.mockReturnValue(true);
      for (const state of ["locked", "external", "unavailable"] as const) {
        await h.change({ state });
        h.monitor.emit("suspend");
        h.monitor.emit("resume");
        h.monitor.emit("resume");
      }
      expect(h.recover).toHaveBeenCalledTimes(3);
      expect(h.request).not.toHaveBeenCalled();
      expect(h.requestStop).not.toHaveBeenCalled();
      expect(h.spawn).not.toHaveBeenCalled();
      await h.change(running(h.verified));
      expect(h.request).not.toHaveBeenCalled();
    } finally {
      h.close();
    }
  });

  it("recovers a missed suspend, reconciles a lost reply and never retries power on status poll", async () => {
    const h = await setup();
    try {
      h.request.mockRejectedValueOnce(new Error("Unavailable"));
      h.monitor.emit("resume");
      await vi.waitFor(() => expect(h.refresh).toHaveBeenCalledOnce());
      expect(h.refresh).toHaveBeenCalledWith(h.request.mock.calls[0]![0], false);
      await h.supervisor.poll();
      h.monitor.emit("resume");
      expect(h.request).toHaveBeenCalledOnce();
      expect(h.recover).not.toHaveBeenCalled();
      h.monitor.emit("suspend");
      h.monitor.emit("resume");
      expect(h.request.mock.calls.map(([command]) => command.cmd)).toEqual(["resume", "suspend", "resume"]);
    } finally {
      h.close();
    }
  });
});
