import {
  NativeAvailability,
  type NativeBinding,
  NativeRegistration,
  NativeRotation,
  NativeStatus,
  NativeStatusRequest,
} from "../../../packages/contracts/src/native-notices";
import { type Access, MobileError, reason } from "./identity";
import type { SecureInstallation } from "./secure-installation";
import type { Workspace } from "./startup";

export type Permission = "granted" | "ask" | "denied" | "unsupported";
export function devicePermission(status: unknown, allowsAlerts: boolean): Permission {
  if (typeof status !== "object" || status === null || !("granted" in status)) return "denied";
  if (status.granted === true) return allowsAlerts ? "granted" : "denied";
  return status.granted === false && "canAskAgain" in status && status.canAskAgain === true
    ? "ask"
    : "denied";
}
export type AlertState =
  | "on"
  | "off"
  | "denied"
  | "missing-token"
  | "unsupported"
  | "unconfigured"
  | "reconnect"
  | "busy";
export interface DeviceNotifications {
  permission(): Promise<Permission>;
  request(): Promise<Permission>;
  token(): Promise<string | null>;
}
const path = "/me/native-notices";
function proofOf(binding: NativeBinding) {
  const { installationId, generation, revision, proof } = binding;
  return NativeStatusRequest.parse({ installationId, generation, revision, proof });
}
function check(signal: AbortSignal, stamp: number, epoch: number) {
  if (signal.aborted || stamp !== epoch) throw new MobileError("cancelled");
}

export class NotificationConsent {
  private epoch = 0;
  private active = false;
  // The native token is never persisted or returned to a screen. A restart
  // reconciles the protected installation before accepting a new login.
  private last?: { revision: number; token: string };
  constructor(
    private readonly workspace: Workspace,
    private readonly device: DeviceNotifications,
    private readonly installation: SecureInstallation,
  ) {}
  retire = async (signal?: AbortSignal) => {
    this.epoch++;
    this.last = undefined;
    await this.installation.retire(signal);
  };
  beforeLogin = (signal: AbortSignal) => this.retire(signal);
  beforeResume = async (signal: AbortSignal) => {
    const stamp = this.epoch;
    const current = await this.permission();
    check(signal, stamp, this.epoch);
    if (current !== "granted") await this.retire(signal);
  };
  async disable(): Promise<AlertState> {
    try {
      await this.retire();
      return "off";
    } catch {
      return "reconnect";
    }
  }
  refresh = (access: Access, signal: AbortSignal) => this.run(access, signal, false);
  enable = (access: Access, signal: AbortSignal) => this.run(access, signal, true);
  private async permission(): Promise<Permission> {
    try {
      return await this.device.permission();
    } catch {
      return "unsupported";
    }
  }
  private async confirmed(access: Access, binding: NativeBinding) {
    const result = NativeStatus.safeParse(await access.request("POST", path + "/status", proofOf(binding)));
    if (!result.success) return false;
    const data = result.data;
    return (
      data.installationId === binding.installationId &&
      data.generation === binding.generation &&
      data.revision === binding.revision &&
      data.expiresAt === binding.expiresAt &&
      Date.parse(data.expiresAt) > Date.now()
    );
  }
  private async run(access: Access, signal: AbortSignal, explicit: boolean): Promise<AlertState> {
    if (this.active) return "busy";
    this.active = true;
    const stamp = this.epoch;
    const current = () => check(signal, stamp, this.epoch);
    const stop = async (result: AlertState): Promise<AlertState> => {
      current();
      try {
        await this.retire(signal);
        return result;
      } catch {
        return "reconnect";
      }
    };
    try {
      current();
      let permission = await this.permission();
      current();
      if (permission === "unsupported" || permission === "denied") return stop(permission);
      const availability = NativeAvailability.safeParse(await access.request("GET", path));
      current();
      const { platform, environment, appId } = this.workspace;
      if (!availability.success || availability.data[platform] !== environment) return stop("unconfigured");
      const existing = await this.installation.current(signal);
      current();
      if (!existing && !explicit) return "off";
      if (permission === "ask" && explicit) {
        permission = await this.device.request();
        current();
      }
      if (permission !== "granted") return stop(permission === "unsupported" ? "unsupported" : "denied");
      const token = await this.device.token().catch(() => null);
      current();
      const parsed = NativeRegistration.safeParse({
        platform,
        appId,
        environment,
        token,
        consent: { version: 1, permission: "granted" },
      });
      if (!parsed.success) return stop("missing-token");
      const registration = parsed.data;
      const old = existing;
      let binding = old;
      if (!binding || this.last?.revision !== binding.revision || this.last.token !== registration.token) {
        binding = await this.installation.update(signal, async (prior) => {
          current();
          if (prior?.proof !== old?.proof) throw new MobileError("changed");
          return prior
            ? access.request(
                "POST",
                path + "/rotate",
                NativeRotation.parse({ ...proofOf(prior), ...registration }),
              )
            : access.request("POST", path + "/register", registration);
        });
        current();
        if (
          old
            ? old.installationId !== binding.installationId ||
              old.generation !== binding.generation ||
              old.revision + 1 !== binding.revision ||
              old.proof === binding.proof ||
              old.retireProof === binding.retireProof
            : binding.revision !== 1
        )
          return stop("reconnect");
      }
      const valid = await this.confirmed(access, binding);
      current();
      if (!valid) return stop("reconnect");
      const stillAllowed = await this.permission();
      current();
      if (stillAllowed !== "granted") return stop("denied");
      this.last = { revision: binding.revision, token: registration.token };
      return "on";
    } catch (error) {
      current();
      const code = reason(error);
      if (code === "cancelled" || code === "expired") throw error;
      if (code === "missing" || code === "denied" || code === "changed" || code === "invalid")
        return stop("reconnect");
      return "reconnect";
    } finally {
      this.active = false;
    }
  }
}
