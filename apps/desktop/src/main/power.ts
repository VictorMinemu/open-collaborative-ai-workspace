import { LOCAL_CONTROL_PROOF_MS, type LocalControlCommand } from "@ocw/contracts";
import type { DaemonSupervisor } from "./supervisor";

type Notification = "suspend" | "resume";
export type PowerCommand = Extract<LocalControlCommand, { cmd: Notification }>;

/** A status request can outlive both park and wake on the same PID. Only a
 * report requested after the most recent notification may restore online. */
export class PowerStatus {
  private latest?: PowerCommand;
  parkedOwner?: string;

  received(command: PowerCommand, accepted: boolean) {
    this.latest = command;
    this.parkedOwner = accepted && command.cmd === "suspend" ? command.instanceId : undefined;
  }

  beginPoll() {
    const before = this.latest;
    return (connected?: boolean) => {
      if (this.latest !== before) return false;
      if (connected) this.parkedOwner = undefined;
      return true;
    };
  }
}

interface PowerEvents {
  on(event: Notification, listener: () => void): unknown;
  off(event: Notification, listener: () => void): unknown;
}

interface PowerActions {
  enabled: () => boolean;
  request: (command: PowerCommand, signal: AbortSignal) => Promise<unknown>;
  refresh: (command: PowerCommand, accepted: boolean) => void;
  recover: () => void;
}

/** Listen for the lifetime of one shell. The supervisor alone determines
 * whether an authenticated instance is available at notification time. */
export function bindPower(
  events: PowerEvents,
  supervisor: Pick<DaemonSupervisor, "instanceId" | "report" | "on" | "off">,
  actions: PowerActions,
) {
  let retired = false;
  let previous: { cmd: Notification; instanceId: string | undefined; issuedAt: number } | undefined;
  let pending: AbortController | undefined;
  const reset = () => {
    pending?.abort();
    pending = undefined;
    previous = undefined;
  };
  const signal = async (cmd: Notification) => {
    if (retired || !actions.enabled()) return;
    const instanceId = supervisor.report?.paired ? supervisor.instanceId : undefined;
    const issuedAt = Date.now();
    if (
      previous?.cmd === cmd &&
      previous.instanceId === instanceId &&
      issuedAt >= previous.issuedAt &&
      issuedAt - previous.issuedAt < LOCAL_CONTROL_PROOF_MS
    )
      return;
    previous = { cmd, instanceId, issuedAt };
    if (!instanceId) {
      // A wake can trigger ordinary discovery. Never save the notification
      // for a future installation, a replacement process or a later unlock.
      if (cmd === "resume") actions.recover();
      return;
    }
    const command = { cmd, instanceId, issuedAt };
    // A slow park must not hold up wake. An interrupted exchange has an
    // uncertain outcome and may be reconciled only by a fresh status check.
    pending?.abort();
    const active = new AbortController();
    pending = active;
    let accepted = false;
    try {
      const response = await actions.request(command, active.signal);
      accepted =
        !!response && typeof response === "object" && "accepted" in response && response.accepted === true;
    } catch {
      // Do not retry management or expose diagnostics from the local transport.
    }
    if (pending !== active) return;
    pending = undefined;
    if (!retired && actions.enabled() && supervisor.instanceId === instanceId)
      actions.refresh(command, accepted);
  };
  const suspend = () => void signal("suspend");
  const resume = () => void signal("resume");
  supervisor.on("state", reset);
  events.on("suspend", suspend);
  events.on("resume", resume);
  return () => {
    retired = true;
    events.off("suspend", suspend);
    events.off("resume", resume);
    supervisor.off("state", reset);
    reset();
  };
}
