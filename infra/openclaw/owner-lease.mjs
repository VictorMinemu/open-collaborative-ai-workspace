// ADR-0192: OpenClaw lets one gateway own its state directory through a 5 minute lease. A gateway that was killed
// cannot give it back, and a new container has another host name, so OpenClaw cannot tell that the owner is dead: it
// exits, and the container restarts over and over until the lease expires. Wait for that moment instead. The row is
// only read: whether the previous owner is dead is never decided here, and a live one keeps renewing it.
import { existsSync } from "node:fs";
import { hostname } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

/** The lease (300 s) and one renewal (30 s): an owner that is still renewing after this is alive. */
export const LEASE_WAIT_MS = 330_000;

/** When the lease of a gateway in another container expires; null = nothing to wait for (or not readable). */
export function foreignLeaseExpiry(stateDir, host = hostname()) {
  const file = path.join(stateDir, "state", "openclaw.sqlite");
  if (!existsSync(file)) return null;
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true, timeout: 2_000 });
    const row = db
      .prepare(
        "SELECT expires_at, payload_json FROM state_leases WHERE scope = 'gateway-owner' AND lease_key = 'global'",
      )
      .get();
    if (!row || typeof row.expires_at !== "number") return null;
    // The same container, restarted: OpenClaw checks that process itself and takes over at once.
    if (JSON.parse(row.payload_json ?? "null")?.owner?.host === host) return null;
    return row.expires_at;
  } catch {
    return null; // OpenClaw decides, and says why, as without this wait
  } finally {
    db?.close();
  }
}

export async function waitForOwnerLease(stateDir, deps = {}) {
  const read = deps.read ?? (() => foreignLeaseExpiry(stateDir));
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const log = deps.log ?? console.log;
  const deadline = now() + LEASE_WAIT_MS;
  let waited = false;
  for (let expiry = read(); expiry !== null && expiry > now(); expiry = read()) {
    if (now() >= deadline) {
      log("[ocw-cell] another gateway still renews its lease on this state directory; OpenClaw decides");
      return;
    }
    if (!waited) {
      const seconds = Math.ceil((expiry - now()) / 1000);
      log(
        `[ocw-cell] the previous gateway did not stop cleanly; its lease on the state ends in ${seconds} s, waiting`,
      );
    }
    waited = true;
    await sleep(Math.min(2_000, expiry - now() + 50));
  }
  if (waited) log("[ocw-cell] the previous gateway's lease is over; starting");
}
