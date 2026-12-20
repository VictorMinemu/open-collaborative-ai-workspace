import { PRIVATE_AUTHORITY_MS, type PrivateLease } from "@ocw/contracts";

export function remainingMs(l: PrivateLease, issued: number, now: number) {
  return Math.max(0, Date.parse(l.expiresAt) - Date.parse(l.serverNow) - Math.max(0, now - issued));
}

/** Status contains no text. Both the monotonic timer and the wall clock must be fresh.
 * A delayed fetch, a sleeping timer or a late answer can only shorten the lease. */
export function monitorLease(
  initial: PrivateLease,
  issued: number,
  status: (signal: AbortSignal) => Promise<PrivateLease>,
  erase: () => void,
  display: (ms: number) => void,
) {
  const began = performance.now();
  const wall = Date.now();
  let deadline = issued + remainingMs(initial, issued, issued),
    authorized = issued + PRIVATE_AUTHORITY_MS;
  let active = true,
    inFlight = false,
    next = issued + 2000;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  const controller = new AbortController();
  const now = () => Math.max(performance.now(), began + Math.max(0, Date.now() - wall));
  const expired = () => now() >= Math.min(deadline, authorized);
  const cancel = () => {
    active = false;
    clearInterval(timer);
    clearTimeout(expiry);
    controller.abort();
  };
  const end = () => {
    if (!active) return;
    cancel();
    erase();
  };
  const arm = () => {
    clearTimeout(expiry);
    expiry = setTimeout(end, Math.max(0, Math.min(deadline, authorized) - now()));
  };
  const tick = () => {
    if (!active) return;
    if (expired()) return end();
    const at = now();
    display(Math.max(0, deadline - at));
    if (inFlight || at < next) return;
    inFlight = true;
    void status(controller.signal).then((l) => {
      if (!active) return;
      if (
        expired() ||
        l.state !== "open" ||
        l.leaseId !== initial.leaseId ||
        l.expiresAt !== initial.expiresAt ||
        l.openedAt !== initial.openedAt
      )
        return end();
      deadline = Math.min(deadline, at + remainingMs(l, at, at));
      authorized = at + PRIVATE_AUTHORITY_MS;
      next = at + 2000;
      inFlight = false;
      if (expired()) end();
      else arm();
    }, end);
  };
  const timer = setInterval(tick, 100);
  arm();
  tick();
  return cancel;
}
