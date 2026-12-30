import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import { foreignLeaseExpiry, LEASE_WAIT_MS, waitForOwnerLease } from "./owner-lease.mjs";

let dir;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "ocw-lease-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** OpenClaw 2026.9.7's own table and payload. */
function lease(host, expiresAt) {
  mkdirSync(path.join(dir, "state"), { recursive: true });
  const db = new DatabaseSync(path.join(dir, "state", "openclaw.sqlite"));
  db.exec(`CREATE TABLE IF NOT EXISTS state_leases (scope TEXT, lease_key TEXT, owner TEXT, expires_at INTEGER,
    heartbeat_at INTEGER, payload_json TEXT, created_at INTEGER, updated_at INTEGER, PRIMARY KEY (scope, lease_key))`);
  db.prepare("INSERT OR REPLACE INTO state_leases VALUES ('gateway-owner','global','o',?,0,?,0,0)").run(
    expiresAt,
    JSON.stringify({
      owner: { pid: 7, host, startedAt: 1 },
      port: 18789,
      mode: "foreground",
      supervisor: null,
    }),
  );
  db.close();
}

function clock(read) {
  const c = { t: 1_000_000, logs: [], slept: 0 };
  c.deps = {
    read: () => read(c.t),
    now: () => c.t,
    sleep: async (ms) => {
      c.t += ms;
      c.slept += ms;
    },
    log: (m) => c.logs.push(m),
  };
  return c;
}

test("only the lease of another container is waited for", () => {
  assert.equal(foreignLeaseExpiry(dir, "new"), null);
  lease("old", 5_000);
  assert.equal(foreignLeaseExpiry(dir, "new"), 5_000);
  assert.equal(foreignLeaseExpiry(dir, "old"), null);
});

test("a database it cannot read is OpenClaw's to judge", () => {
  mkdirSync(path.join(dir, "state"));
  new DatabaseSync(path.join(dir, "state", "openclaw.sqlite")).close();
  assert.equal(foreignLeaseExpiry(dir, "new"), null);
});

test("waits until the lease ends and says so once", async () => {
  const c = clock(() => 1_009_000);
  await waitForOwnerLease(dir, c.deps);
  assert.ok(c.t > 1_009_000 && c.t < 1_012_000);
  assert.equal(c.logs.length, 2);
  assert.match(c.logs[0], /ends in 9 s/);
});

test("no lease, no wait and no line", async () => {
  const c = clock(() => null);
  await waitForOwnerLease(dir, c.deps);
  assert.deepEqual([c.slept, c.logs], [0, []]);
});

test("an owner that keeps renewing is alive: it stops waiting and leaves the lease alone", async () => {
  const c = clock((t) => t + 300_000);
  await waitForOwnerLease(dir, c.deps);
  assert.ok(c.slept >= LEASE_WAIT_MS && c.slept < LEASE_WAIT_MS + 5_000);
  assert.match(c.logs.at(-1), /still renews/);
});
