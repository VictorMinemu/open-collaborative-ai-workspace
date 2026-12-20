import { Id } from "../../../packages/contracts/src/common";
import {
  NativeBinding,
  type NativeRetirement,
  ProtectedInstallation,
} from "../../../packages/contracts/src/native-notices";
import { MobileError } from "./identity";
import type { Workspace } from "./startup";

export interface PrivateStorage {
  /** A non-secret, backup-excluded sandbox file, not a keychain entry. */
  generation(): Promise<string>;
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  clear(key: string): Promise<void>;
}
type Retiring = Extract<ProtectedInstallation, { kind: "retiring" }>;
type Retire = (input: NativeRetirement, signal: AbortSignal) => Promise<void>;
const retryWindow = 24 * 60 * 60 * 1000;
function retirement(binding: NativeBinding): Retiring {
  const { installationId, generation, revision, retireProof } = binding;
  return {
    kind: "retiring",
    deadline: new Date(Math.min(Date.parse(binding.expiresAt), Date.now() + retryWindow)).toISOString(),
    request: { installationId, generation, revision, retireProof },
  };
}

export class SecureInstallation {
  private readonly key: string;
  private queue = Promise.resolve();
  private epoch = 0;
  constructor(
    workspace: Workspace,
    private readonly storage: PrivateStorage,
    private readonly send: Retire,
  ) {
    // Origins are canonical ASCII including the protocol and any non-default port.
    const scope = [...workspace.origin].map((c) => c.charCodeAt(0).toString(16).padStart(2, "0")).join("");
    this.key = workspace.appId + ".binding.v1." + scope;
  }
  private serialize<T>(task: () => Promise<T>) {
    const next = this.queue.then(task);
    this.queue = next.then(
      () => {},
      () => {},
    );
    return next;
  }
  private async read() {
    const raw = await this.storage.get(this.key);
    if (raw === null) return null;
    try {
      if (raw.length > 2048) throw new MobileError("invalid");
      const value = ProtectedInstallation.parse(JSON.parse(raw));
      if (value.kind === "retiring" && Date.parse(value.deadline) > Date.now() + retryWindow)
        throw new MobileError("invalid");
      return value;
    } catch {
      await this.storage.clear(this.key);
      throw new MobileError("invalid");
    }
  }
  private async reconcile(record: ProtectedInstallation, signal: AbortSignal) {
    const pending = record.kind === "retiring" ? record : retirement(record.binding);
    if (Date.parse(pending.deadline) <= Date.now()) {
      await this.storage.clear(this.key);
      return;
    }
    if (record.kind === "active") {
      try {
        await this.storage.set(this.key, JSON.stringify(pending));
      } catch {
        // A locked store may reject deletion too. Attempt server retirement
        // even then, and keep login fenced if either operation fails.
        try {
          await this.storage.clear(this.key);
        } finally {
          await this.send(pending.request, signal);
        }
        return;
      }
    }
    await this.send(pending.request, signal);
    await this.storage.clear(this.key);
  }
  private async active(installation: string, signal: AbortSignal) {
    const data = await this.read();
    if (!data) return null;
    if (
      data.kind === "active" &&
      data.installation === installation &&
      Date.parse(data.binding.expiresAt) > Date.now()
    )
      return data.binding;
    await this.reconcile(data, signal);
    return null;
  }
  current(signal: AbortSignal) {
    const stamp = this.epoch;
    return this.serialize(async () => {
      const result = await this.active(Id.parse(await this.storage.generation()), signal);
      if (stamp !== this.epoch || signal.aborted) throw new MobileError("cancelled");
      return result;
    });
  }
  update(signal: AbortSignal, issue: (previous: NativeBinding | null) => Promise<unknown>) {
    const stamp = this.epoch;
    return this.serialize(async () => {
      const installation = Id.parse(await this.storage.generation());
      const old = await this.active(installation, signal);
      if (signal.aborted || stamp !== this.epoch) throw new MobileError("cancelled");
      const input = NativeBinding.safeParse(await issue(old));
      if (!input.success || Date.parse(input.data.expiresAt) <= Date.now()) throw new MobileError("invalid");
      const binding = input.data;
      const record = { kind: "active", installation, binding } as const;
      // A server-side registration already exists. Storage and generation
      // reads can fail independently, even after the API has rotated the token.
      const current = () => !signal.aborted && stamp === this.epoch;
      let failure: "cancelled" | "offline" = "cancelled";
      try {
        const marker = current() ? await this.storage.generation() : null;
        if (marker === installation && current()) {
          await this.storage.set(this.key, JSON.stringify(record));
          if (current()) return binding;
        }
      } catch {
        failure = "offline";
      }
      await this.reconcile(record, new AbortController().signal);
      throw new MobileError(failure);
    });
  }
  // Advance synchronously before joining any in-flight registration or rotation.
  retire = (signal = new AbortController().signal) => {
    this.epoch++;
    return this.serialize(async () => {
      const value = await this.read();
      if (value) await this.reconcile(value, signal);
    });
  };
  beforeLogin = (signal: AbortSignal) => this.retire(signal);
}
