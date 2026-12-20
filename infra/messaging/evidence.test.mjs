import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { load, proofScope } from "./smoke-env.mjs";

const { verifyProof, reviewNames, validateRuns, redactedState } = await load(
  "../../e2e/support/messaging-evidence.ts",
);

test("two fresh independent full runs, both viewports, both themes and no private media", () => {
  assert.equal(reviewNames.length, 32);
  assert.equal(new Set(reviewNames).size, 32);
  for (const name of reviewNames)
    assert.match(name, /^messaging-[a-z-]+-(mobile|desktop)-(light|dark)\.png$/);
  assert.throws(() => redactedState(Buffer.from("not an image")));
  const first = {
    run: "a".repeat(64),
    tests: { desktop: { links: 1, inbox: 1, public: 3 }, mobile: { links: 1, inbox: 1, public: 3 } },
    images: Object.fromEntries(reviewNames.map((n) => [n, "c".repeat(64)])),
  };
  const second = { ...first, run: "b".repeat(64) };
  for (const runs of [
    [],
    [first],
    [first, first],
    [first, { ...second, images: {} }],
    [first, { ...second, tests: { ...second.tests, mobile: { links: 1, inbox: 1, public: 2 } } }],
    [first, { ...second, content: "not allowed" }],
  ])
    assert.throws(() => validateRuns(runs));
  validateRuns([first, second]);
});

test("both independent browser receipts match the reviewed PNGs and the two offline proofs", {
  skip: proofScope(process.env),
}, async () => {
  const dir = process.env.OCW_MESSAGING_EVIDENCE_DIR;
  assert.ok(dir, "Provide the isolated, reviewed evidence folder");
  const proof = await verifyProof(dir);
  assert.equal(proof.runs, 2);
  assert.equal(proof.images, 32);
  assert.equal(proof.tests, 20);
  assert.equal(proof.workers, 2);
  assert.equal(proof.calls, 1);
  assert.equal(proof.settled, 1);
  assert.equal(proof.submissions, 1);
});

test("each decision and validation requirement points to a local proof and the scoped approval", async () => {
  const dir = new URL("../../.planning/phases/07.34-messaging-channels/", import.meta.url);
  const report = await readFile(new URL("07.34-INTEGRATION.md", dir), "utf8");
  for (let i = 1; i <= 6; i++) for (const key of ["D-0", "MSG-0"]) assert.ok(report.includes(key + i));
  for (let i = 1; i <= 45; i++) {
    const plan = "07.34-" + String(i).padStart(2, "0");
    const doc = await readFile(new URL(plan + "-SUMMARY.md", dir), "utf8");
    assert.ok(doc.includes(plan) && doc.includes("Proof") && doc.includes("07.34-03"));
    assert.match(doc, /^status: verified-local$/m);
    if (i === 3) {
      assert.ok(doc.includes("02:21 UTC") && doc.includes("03:35:19 UTC"));
      assert.ok(doc.includes("release.json") && doc.includes("--ignore-scripts"));
      assert.doesNotMatch(doc, /pending/i);
    }
  }
});
