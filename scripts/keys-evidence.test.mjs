import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { keysMatrix, privateBatch } from "./keys-e2e.mjs";
import {
  approvedImages,
  captureJourney,
  caseCounts,
  evidenceBatches,
  evidenceInput,
  requireEvidence,
  validateJourney,
} from "./keys-evidence.mjs";

const stage = "8".repeat(64);
const now = Date.now();
const row = (project, spec, ordinal) => ({
  project,
  spec,
  ordinal,
  line: 4 + ordinal,
  step: 4,
  passed: true,
  assertions: 2,
  permitted: 1,
  refused: 1,
});
const journey = (specs) => {
  const rows = [row("setup", "setup.spec.ts", 1)];
  for (const spec of specs) {
    const [desktop, mobile] = caseCounts(spec);
    for (const [project, count] of [
      ["desktop", desktop],
      ["mobile", mobile],
    ])
      for (let n = 0; n < count; n++) rows.push(row(project, spec, rows.length + 1));
  }
  const images = specs
    .flatMap(approvedImages)
    .sort()
    .map((name, index) => ({
      name,
      sha256: (index + 1).toString(16).padStart(64, "0"),
    }));
  return { specs, rows, images, clean: true, released: true };
};
const valid = () => ({
  input: stage,
  started: now - 1000,
  finished: now,
  issuer: "verified",
  negativeReporter: "verified",
  journeys: evidenceBatches().map(journey),
});
test("all reviewed journeys run on their applicable viewports with positive and denial controls", () => {
  const verified = valid();
  const totals = requireEvidence(verified, stage, now);
  assert.equal(totals.images, 60);
  assert.equal(totals.journeys, 28);
  assert.equal(totals.cases, 194);
  assert.equal(totals.setup, 16);
  assert.ok(totals.refused >= 20 && totals.permitted >= 20);
});
test("rejects missing journeys, stale inputs, skipped assertions and unapproved attachments", () => {
  for (const change of [
    (v) => v.journeys.pop(),
    (v) => v.journeys.push(v.journeys[0]),
    (v) => (v.input = "b".repeat(64)),
    (v) => (v.issuer = "skipped"),
    (v) => (v.negativeReporter = "skipped"),
    (v) => (v.started = now - 86400001),
    (_v, j) => (j.released = false),
    (_v, j) => (j.clean = false),
    (_v, j) => j.rows.pop(),
    (_v, j) => (j.rows[0].passed = false),
    (_v, j) => (j.rows[1].passed = false),
    (_v, j) => (j.rows[1].permitted = 0),
    (_v, j) => (j.rows[1].refused = 0),
    (_v, j) => (j.rows[1].assertions = 0),
    (_v, j) => (j.rows[1].attachment = "unknown.zip"),
    (_v, j) => j.images.shift(),
    (_v, j) => j.images.push({ name: "unapproved.png", sha256: stage }),
    (_v, j) => (j.images[0].name = "../extra.png"),
    (_v, j) => (j.images[0].sha256 = ""),
  ]) {
    const sample = valid();
    change(sample, sample.journeys[0]);
    assert.throws(() => requireEvidence(sample, stage, now));
  }
});
test("refuses a missing applicable project or an unreviewed control", () => {
  assert.throws(() => caseCounts("anything.spec.ts"));
  const item = journey(["work-zone-session-settle.spec.ts"]);
  assert.doesNotThrow(() => validateJourney(item));
  item.rows.at(-1).project = "desktop";
  assert.throws(() => validateJourney(item));
});

test("the diagnostic scan accepts safe outcomes and fails without echoing a synthetic value", async () => {
  const { checkDiagnostics } = await import("./keys-evidence.mjs");
  checkDiagnostics('{"status":"denied","url":"/api/v1/me/external-mcp/callback"}');
  for (const s of [
    "fabricated-private-control",
    "ocw-test-private-example",
    "person@signin.ocw.test",
    "group%40signin.ocw.test",
    "fake-kc-token",
    `Bearer ${"a".repeat(64)}`,
    "/callback?code=synthetic-private-control",
    "/api/v1/me/external-mcp/callback?x=restricted",
  ]) {
    assert.throws(
      () => checkDiagnostics(s),
      (e) => e.message === "Private evidence missing, stale or invalid",
    );
  }
});

test("each batch owns one fresh setup and contains exactly its named compatible journeys", () => {
  const batches = evidenceBatches();
  assert.equal(batches.length, 16);
  assert.deepEqual(
    batches.flat().sort(),
    keysMatrix()
      .map((row) => row.spec)
      .sort(),
  );
  for (const group of batches) {
    const members = privateBatch(group[0]);
    assert.deepEqual(
      members.map((m) => m.spec),
      group,
    );
    if (group.length > 1)
      assert.ok(members.every((m) => !m.mail && !m.sandbox && !m.issuer && !m.spec.startsWith("keys-")));
  }
  for (const other of ["../keychain.spec.ts", "setup.spec.ts", "--grep", "connectors.spec.ts"])
    assert.throws(() => privateBatch(other));
  const proof = valid();
  const grouped = proof.journeys.find((b) => b.specs.length > 1);
  const second = grouped.specs[1];
  const first = grouped.specs[0];
  grouped.rows.find((r) => r.spec === second).spec = first;
  assert.throws(() => requireEvidence(proof, stage, now));
  const duplicate = valid();
  duplicate.journeys[0].rows.push(duplicate.journeys[0].rows[0]);
  assert.throws(() => requireEvidence(duplicate, stage, now));
});

test("a repeated case cannot stand in for another case in the same project", () => {
  const item = journey(["keys-import-chat.spec.ts"]);
  item.rows[2].line = item.rows[1].line;
  assert.throws(() => validateJourney(item));
});

test("the mail journey has no private receipt without both local service diagnostics", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ocw-fixture-logs-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of ["output", "evidence"]) mkdirSync(join(dir, name), { mode: 0o700 });
  const log = (name) => writeFileSync(join(dir, `${name}.log`), "ready", { mode: 0o600 });
  for (const name of ["api", "web", "fake", "tei"]) log(name);
  const item = journey(["keys-signin-mail.spec.ts"]);
  const collect = () => captureJourney(item.specs, item.rows, dir);
  assert.throws(collect);
  log("sandboxd");
  assert.throws(collect);
  log("greenmail");
  assert.deepEqual(collect(), item);
});

test("the evidence fingerprint includes styles, application images and the workspace manifest", () => {
  for (const path of [
    "apps/web/app/globals.css",
    "apps/web/app/icon.svg",
    "apps/web/public/controls.webp",
    "apps/web/public/face.woff2",
    "apps/web/components/chat/composer.tsx",
    "e2e/tests/keys-import-chat.spec.ts",
    "pnpm-workspace.yaml",
  ])
    assert.equal(evidenceInput(path), true);
  for (const path of [
    "apps/web/.env.local",
    "e2e/test-results/output.png",
    "apps/web/components/control.test.tsx",
    "apps/api/README.md",
  ])
    assert.equal(evidenceInput(path), false);
});
