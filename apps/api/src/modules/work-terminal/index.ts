import { EventTypes, type TerminalOp, WORK_TERMINAL_LIMITS } from "@ocw/contracts";
import { workTerminals } from "@ocw/db";
import { eq } from "drizzle-orm";
import type { ApiModule, Core } from "../../core";
import {
  assertCurrentDeviceAuthority,
  type DeviceHub,
  type DeviceTerminalHandler,
  type VerifiedDeviceSocket,
} from "../device";
import { createPermissionService } from "../organization";
import { TERMINAL_POLICY_CHANNEL } from "../work-session";
import { endsBecause, ownDevices, terminalRefusal } from "./access";
import { registerTerminalLive, type TerminalLiveHub } from "./live";
import { registerTerminalRoutes } from "./routes";
import {
  announce,
  deviceTopic,
  endTerminal,
  ownTerminals,
  reaches,
  TERMINAL_CHANGED_CHANNEL,
  type TerminalRow,
} from "./store";

/**
 * Terminals in the Work Zone (ADR-0203): a shell on the person's own computer. This module decides who (`access.ts`),
 * keeps the list (`store.ts`, `routes.ts`) and passes the bytes (`live.ts`). The shell lives on the device, which decides
 * again with its own switch.
 */
export interface WorkTerminalModule {
  module: ApiModule;
  deviceHandler: DeviceTerminalHandler;
  live(): TerminalLiveHub | null;
}

export function createWorkTerminalModule(
  core: Core,
  deps: { hub: DeviceHub; allowedOrigins?: Set<string>; attachEveryMs?: number },
): WorkTerminalModule {
  const { hub } = deps;
  const perms = createPermissionService(core);
  let live: TerminalLiveHub | null = null;
  const stops: Array<() => Promise<void>> = [];
  const deciding = new Map<string, Promise<void>>();
  /** Computers connected here that hold terminals: re-decided on a timer too, for the changes nobody announces. */
  const holding = new Map<string, VerifiedDeviceSocket>();
  /** What each computer was last told, so that its owner's open pages hear a change of the answer, and only that. */
  const told = new WeakMap<VerifiedDeviceSocket, boolean>();
  let timer: NodeJS.Timeout | null = null;
  const send = (deviceId: string, op: TerminalOp) =>
    hub.sendTerminalFrame(deviceId, { type: "terminal", do: op });
  const changed = (ids: readonly string[] | null, owner: { userId: string }) =>
    core.bus.publish(
      TERMINAL_CHANGED_CHANNEL,
      JSON.stringify({ u: owner.userId, ...(ids ? { t: ids } : {}) }),
    );
  /** The Device Link acts as the computer's owner: nobody else's rows can be read. */
  const asOwner = (d: VerifiedDeviceSocket) => ({ organizationId: d.organizationId, userId: d.ownerUserId });

  /**
   * Decides one connected computer again: it hears the organization's rule, and the terminals its owner may no longer
   * have end there and here.
   */
  async function decide(d: VerifiedDeviceSocket): Promise<void> {
    const { allowed, ended, left } = await core.db.withTenant(asOwner(d), async (tx) => {
      const [device] = await ownDevices(tx, d.ownerUserId, d.deviceId);
      const refusal = device ? await terminalRefusal(tx, perms, d.ownerUserId, device) : "denied";
      const reason = endsBecause(refusal);
      const ended: TerminalRow[] = [];
      if (reason)
        for (const row of await ownTerminals(tx, d.ownerUserId, d.deviceId))
          if (await endTerminal(core, tx, row, reason, "system")) ended.push(row);
      const flipped = told.has(d) && told.get(d) !== !reason;
      if (flipped && !ended.length) await announce(core, tx, d.ownerUserId, null);
      const left = reason ? 0 : (await ownTerminals(tx, d.ownerUserId, d.deviceId)).length;
      return { allowed: !reason, ended, left };
    });
    if (left) holding.set(d.deviceId, d);
    else holding.delete(d.deviceId);
    // `allowed` is the whole decision, not only the organization's switch: the device holds nothing that lost any part.
    await send(d.deviceId, { op: "policy", allowed });
    told.set(d, allowed);
    if (ended.length)
      await changed(
        ended.map((r) => r.id),
        { userId: d.ownerUserId },
      );
  }

  /** One decision at a time per computer, each read when its turn comes: an older answer never overtakes a newer. */
  function enforce(d: VerifiedDeviceSocket): Promise<void> {
    const run = (deciding.get(d.deviceId) ?? Promise.resolve())
      .then(() => decide(d))
      .catch((err: unknown) =>
        core.log.warn(
          { deviceId: d.deviceId, error: (err as Error | undefined)?.name },
          "terminal access not re-decided",
        ),
      )
      .finally(() => {
        if (deciding.get(d.deviceId) === run) deciding.delete(d.deviceId);
      });
    deciding.set(d.deviceId, run);
    return run;
  }

  /** The computers connected here that an access change, or the organization's new rule, reaches. */
  async function enforceAll(ev: Parameters<typeof reaches>[0]): Promise<void> {
    for (const d of hub.terminalDevices(ev.organizationId))
      if (reaches(ev, { ...d, userId: d.ownerUserId })) await enforce(d);
  }

  const deviceHandler: DeviceTerminalHandler = {
    async onHello(d, report) {
      const held = new Map((report.open ?? []).map((t) => [t.id.toLowerCase(), t]));
      const orphans = await core.db.withTenant(asOwner(d), async (tx) => {
        await assertCurrentDeviceAuthority(tx, d);
        for (const row of await ownTerminals(tx, d.ownerUserId, d.deviceId)) {
          const t = held.get(row.id);
          held.delete(row.id);
          if (t)
            await tx
              .update(workTerminals)
              .set({ state: t.state, exitCode: t.exitCode, busy: t.busy })
              .where(eq(workTerminals.id, row.id));
          // An opening sent to the link before this one is asked for again by the person, never replayed.
          else await endTerminal(core, tx, row, "device_restarted", "system");
        }
        return [...held.keys()];
      });
      for (const terminalId of orphans) await send(d.deviceId, { op: "close", terminalId });
      await enforce(d);
      await changed(null, { userId: d.ownerUserId });
    },
    async onReport(d, { terminalId, report }) {
      const known = await core.db.withTenant(asOwner(d), async (tx) => {
        await assertCurrentDeviceAuthority(tx, d);
        const row = (await ownTerminals(tx, d.ownerUserId, d.deviceId)).find(
          (r) => r.id === terminalId.toLowerCase(),
        );
        if (!row) return false;
        if (report.state === "ended") return endTerminal(core, tx, row, report.reason, "system");
        await tx
          .update(workTerminals)
          .set(
            report.state === "running"
              ? { state: "running", exitCode: null, busy: report.busy }
              : { state: "exited", exitCode: report.exitCode, busy: false },
          )
          .where(eq(workTerminals.id, row.id));
        await announce(core, tx, d.ownerUserId, row.id);
        return true;
      });
      if (known && report.state !== "ended") holding.set(d.deviceId, d);
      if (known) await changed([terminalId.toLowerCase()], { userId: d.ownerUserId });
      else if (report.state !== "ended") await send(d.deviceId, { op: "close", terminalId });
    },
    onOutput: (d, bytes) => live?.onOutput(d, bytes),
    onChanged: enforce,
  };

  return {
    module: {
      name: "work-terminal",
      register(app) {
        registerTerminalRoutes(app, { core, perms, send, changed });
        live = registerTerminalLive(app, {
          core,
          perms,
          send,
          allowedOrigins: deps.allowedOrigins ?? new Set(),
          attachEveryMs: deps.attachEveryMs ?? WORK_TERMINAL_LIMITS.attachEveryMs,
        });
        core.realtime.registerSubscriptionInvalidator(EventTypes.deviceUpdated, (_topic, payload) => {
          const id = (payload as { deviceId?: unknown } | null)?.deviceId;
          return typeof id === "string" ? { topics: [deviceTopic(id)] } : null;
        });
        timer = setInterval(() => {
          for (const d of holding.values())
            if (hub.terminalDevices(d.organizationId).includes(d)) void enforce(d);
            else if (holding.get(d.deviceId) === d) holding.delete(d.deviceId);
        }, deps.attachEveryMs ?? WORK_TERMINAL_LIMITS.attachEveryMs);
        timer.unref();
        const watch = async () => {
          stops.push(
            await core.realtime.onSubscriptionInvalidation((ev) => void enforceAll(ev)),
            await core.bus.subscribe(
              TERMINAL_POLICY_CHANNEL,
              (organizationId) => void enforceAll({ organizationId }),
            ),
          );
        };
        void watch().catch((err: unknown) =>
          core.log.warn({ error: (err as Error | undefined)?.name }, "terminal access watch failed"),
        );
      },
      async close() {
        if (timer) clearInterval(timer);
        for (const stop of stops) await stop().catch(() => {});
        await live?.close();
      },
    },
    deviceHandler,
    live: () => live,
  };
}
