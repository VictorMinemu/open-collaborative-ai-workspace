import assert from "node:assert/strict";
import { test } from "node:test";
import { captureAction, challenge } from "./chmu-native-observe.mjs";
import { reviewedRows, verifiedRuns } from "./chmu-native-review.mjs";
import { recordRun, scenarioSteps } from "./chmu-native-run.mjs";

const revision = "a".repeat(64);
const scenarios = ["startup", "identity", "decisions", "notifications"];
const build = "b".repeat(64);
function cases(platform) {
  const runtime = platform === "ios" ? "17.5" : "34";
  const binary = platform === "ios" ? build : "c".repeat(64);
  return scenarios.map((scenario, i) => {
    const binding = { revision, build: binary, scenario, platform, run: String(i + 1).repeat(32) };
    const rows = scenarioSteps(scenario).map((step, index) => ({ ...step, sequence: index + 1 }));
    const captures = [];
    for (const { sequence } of rows) {
      const action = captureAction(challenge(binding, sequence));
      if (action)
        captures.push({
          action,
          build: binary,
          platform,
          revision,
          file: "A/" + platform + "-" + action + ".png",
          sha256: (sequence * 10 + i + (platform === "ios" ? 0 : 500)).toString(16).padStart(64, "0"),
        });
    }
    const record = recordRun({ ...binding, runtime, rows });
    return { binding, runtime, rows, captures, record };
  });
}
test("review requires independent, complete, same-runtime and same-binary runs on all four scenarios", () => {
  const records = cases("ios");
  const verified = verifiedRuns(records, "ios", revision, build);
  assert.equal(verified.runs.length, 4);
  assert.equal(verified.captures.length, 7);
  for (const edit of [
    (rows) => rows.pop(),
    (rows) => rows.push(rows[0]),
    (rows) => (rows[1].binding.run = rows[0].binding.run),
    (rows) => (rows[1].runtime = "18.1"),
    (rows) => rows[2].rows.pop(),
    (rows) => rows[3].captures.pop(),
    (rows) => (rows[0].record.outcome = "skipped"),
    (rows) => (rows[2].rows[0].api = "none"),
    (rows) => (rows[2].record.build = revision),
    (rows) => (rows[2].binding.revision = build),
  ]) {
    const changed = structuredClone(records);
    edit(changed);
    assert.throws(() => verifiedRuns(changed, "ios", revision, build));
  }
  assert.throws(() => verifiedRuns(records, "android", revision, build));
});
test("the native review can't derive approval from a measurement, duplicate hashes, or a subset of reviewed screens", () => {
  const images = [...cases("ios"), ...cases("android")].flatMap((s) => s.captures);
  const hashes = images.map((i) => i.sha256);
  const accepted = reviewedRows(images, hashes, revision);
  assert.equal(accepted.length, 14);
  assert.ok(
    accepted.every((r) => r.reviewed === true && r.viewport === r.file.slice(2, r.file.indexOf("-"))),
  );
  for (const review of [[], hashes.slice(1), [...hashes, hashes[0]], [hashes[1], ...hashes.slice(1)]]) {
    assert.throws(() => reviewedRows(images, review, revision));
  }
  assert.throws(() => reviewedRows(images.slice(1), hashes, revision));
  assert.throws(() => reviewedRows(images, hashes, build));
});
