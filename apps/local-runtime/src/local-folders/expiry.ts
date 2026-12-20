import { FOLDER_LIMITS } from "@ocw/contracts";

interface AuthorityClock {
  remaining: () => number;
  refresh: () => Promise<boolean>;
  notify: () => Promise<unknown> | undefined;
  expired: () => void;
}

/** The expiration timer is independent of the transport. A slow renewal
 * cannot hold the lease open, even if the device clock moves backwards. */
export function watchAuthority(clock: AuthorityClock) {
  let stopped = false;
  let expiry: NodeJS.Timeout | undefined, renewal: NodeJS.Timeout | undefined;
  function cancel() {
    stopped = true;
    clearTimeout(expiry);
    clearTimeout(renewal);
  }
  function fail() {
    if (stopped) return;
    cancel();
    clock.expired();
  }
  function schedule() {
    if (stopped) return;
    const remaining = clock.remaining();
    if (!(remaining > 0)) return fail();
    clearTimeout(expiry);
    expiry = setTimeout(fail, Math.ceil(remaining));
    expiry.unref();
    renewal = setTimeout(
      () => {
        void tick();
      },
      Math.min(FOLDER_LIMITS.renewMs, Math.ceil(remaining)),
    );
    renewal.unref();
  }
  async function tick() {
    if (stopped) return;
    try {
      const accepted = await clock.refresh();
      if (stopped) return;
      if (accepted) await clock.notify();
      schedule();
    } catch {
      fail();
    }
  }
  schedule();
  return cancel;
}
