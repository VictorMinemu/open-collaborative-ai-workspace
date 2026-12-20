import assert from "node:assert/strict";
import test from "node:test";
import { runBrokerSmoke } from "./broker-smoke.mjs";
import { proofScope } from "./smoke-env.mjs";

test("two isolated deployed workers, durable identity, stale writer and verified local TLS", {
  timeout: 160000,
  skip: proofScope(process.env),
}, async () => {
  const proof = await runBrokerSmoke();
  assert.equal(proof.accounts, 2);
  assert.equal(proof.controllers, 2);
  assert.equal(proof.scopedNetworks, 2);
  for (const flag of [
    "inspected",
    "productionImage",
    "pinnedOffline",
    "recovered",
    "pendingWriteFenced",
    "localRevocation",
    "orphanCleaned",
    "controllerLost",
    "controlTls",
    "deniedDirect",
    "deniedRedirect",
    "deniedSibling",
    "deniedPlatform",
    "deniedAlternate",
    "noDecisionLog",
    "noWorkers",
  ])
    assert.equal(proof[flag], true, flag);
});
