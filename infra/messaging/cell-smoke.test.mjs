import assert from "node:assert/strict";
import test from "node:test";
import { runCellSmoke } from "./cell-smoke.mjs";
import { proofScope } from "./smoke-env.mjs";

test("the installed offline cell separates internal and external turns under replay and loss", {
  timeout: 450000,
  skip: proofScope(process.env),
}, async () => {
  const proof = await runCellSmoke();
  assert.equal(proof.internalCanary, true);
  assert.equal(proof.publicLeaks, 0);
  assert.equal(proof.calls, 1);
  assert.equal(proof.usage, 1);
  assert.equal(proof.submissions, 1);
  for (const flag of [
    "isolated",
    "installed",
    "authenticated",
    "replay",
    "stopped",
    "offline",
    "lostResponse",
    "noTools",
    "noSession",
  ])
    assert.equal(proof[flag], true, flag);
});
