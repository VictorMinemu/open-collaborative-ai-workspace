import type { SignInRequest } from "../../../packages/contracts/src/identity";
import { type Access, type Identity, MobileError, type Principal, reason, sameOwner } from "./identity";

type Guest = { state: "signed-out"; reason?: "expired" | "rejected" | "offline" };
export type Session<Page> =
  | Guest
  | { state: "checking" | "locked" | "offline" | "unavailable" }
  | { state: "ready"; page: Page };
export type Load<Page> = (access: Access, signal: AbortSignal) => Promise<Page>;
export type InstallationHooks = {
  beforeLogin(signal: AbortSignal): Promise<void>;
  beforeResume?(signal: AbortSignal): Promise<void>;
  retire(): Promise<void>;
};

/** Only the current request may publish a page. Visits keep neither a view stack nor a mutation queue. */
export class SessionGate<Page> {
  private owner?: Principal;
  private value: Session<Page> = { state: "signed-out" };
  private listeners = new Set<() => void>();
  private epoch = 0;
  private controller?: AbortController;
  private timer?: ReturnType<typeof setTimeout>;
  private foreground = true;
  private closing = false;
  private disposed = false;

  constructor(
    private readonly identity: Identity,
    private readonly home: Load<Page>,
    private readonly hooks: InstallationHooks,
  ) {}
  snapshot = () => this.value;
  signedIn = () => !!this.owner && !this.disposed;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  private publish(value: Session<Page>) {
    if (this.disposed) return;
    this.value = value;
    for (const notify of this.listeners) notify();
  }
  private clear() {
    this.epoch++;
    clearTimeout(this.timer);
    this.controller?.abort();
    this.identity.invalidate();
  }
  private begin() {
    this.clear();
    const stamp = this.epoch;
    const controller = new AbortController();
    this.controller = controller;
    this.publish({ state: "checking" });
    return {
      signal: controller.signal,
      current: () => this.epoch === stamp && this.foreground && !this.disposed,
    };
  }

  private async navigate(load: Load<Page>, login?: SignInRequest, resuming = false) {
    if (this.disposed || !this.foreground || this.closing) return;
    const previous = this.owner;
    if (login ? previous || this.value.state !== "signed-out" : !previous) return;
    const { signal, current } = this.begin();
    try {
      if (login) await this.hooks.beforeLogin(signal);
      if (resuming && this.hooks.beforeResume) await this.hooks.beforeResume(signal);
      if (!current()) return;
      const access = login
        ? await this.identity.signIn(login, signal)
        : await this.identity.refresh(previous!, signal);
      if (!current()) return;
      if (previous && !sameOwner(previous, access.owner)) throw new MobileError("expired");
      this.owner = access.owner;
      const page = await load(access, signal);
      if (!current()) return;
      const remaining = access.expiresAt - Date.now();
      if (!Number.isFinite(remaining) || remaining <= 0) throw new MobileError("expired");
      this.timer = setTimeout(() => {
        if (current()) {
          this.clear();
          this.publish({ state: "locked" });
        }
      }, remaining);
      this.publish({ state: "ready", page });
    } catch (error) {
      if (!current()) return;
      const code = reason(error);
      this.clear();
      if (!this.owner) {
        this.publish({
          state: "signed-out",
          reason: code === "offline" || code === "busy" ? "offline" : "rejected",
        });
      } else if (code === "expired") {
        await this.close(true);
      } else this.publish({ state: code === "offline" || code === "busy" ? "offline" : "unavailable" });
    }
  }

  signIn = (input: SignInRequest) => this.navigate(this.home, input);
  visit = (load: Load<Page>) => this.navigate(load);
  pause = () => {
    if (this.disposed) return;
    this.foreground = false;
    this.clear();
    this.publish({ state: "locked" });
    if (!this.owner && !this.closing) void this.identity.discard().catch(() => {});
  };
  wake = async () => {
    if (this.disposed) return;
    this.foreground = true;
    if (this.closing) return;
    if (!this.owner) {
      this.publish({ state: "signed-out" });
      return;
    }
    await this.navigate(this.home, undefined, true);
  };
  private async close(expired: boolean) {
    if (this.closing || this.disposed) return;
    this.closing = true;
    this.owner = undefined;
    this.clear();
    this.publish({ state: "checking" });
    // Clearing the native cookie jar cancels every in-flight call, including
    // revoke-only delivery. Let that finish or persist its retry before clearing.
    let interrupted = false;
    try {
      await this.hooks.retire();
    } catch {
      // The next login must reconcile the protected retirement record.
      interrupted = true;
    }
    try {
      if (!expired && !(await this.identity.signOut())) interrupted = true;
    } catch {
      interrupted = true;
    }
    try {
      await this.identity.discard();
    } catch {
      interrupted = true;
    }
    this.closing = false;
    const result: Guest = {
      state: "signed-out",
      ...(expired ? { reason: "expired" } : interrupted ? { reason: "offline" } : {}),
    };
    this.publish(this.foreground ? result : { state: "locked" });
  }
  signOut = () => this.close(false);
  dispose = () => {
    this.disposed = true;
    this.owner = undefined;
    this.clear();
    this.value = { state: "locked" };
    this.listeners.clear();
  };
}
