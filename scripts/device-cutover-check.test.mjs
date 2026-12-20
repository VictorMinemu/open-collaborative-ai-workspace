import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { candidateDigest, checkResults, parseMode, plannedSuites } from "./device-cutover-check.mjs";

function example(t) {
  const root = mkdtempSync(join(tmpdir(), "device-check-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const paths = [
    "apps/api/src/fixture.int.test.ts",
    "packages/db/drizzle/001/migration.sql",
    "scripts/cli.mjs",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "package.json",
    "vitest.config.ts",
    ".nvmrc",
  ];
  for (const path of paths) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), path);
  }
  const source = candidateDigest(root);
  const report = {
    success: true,
    startTime: 100,
    numTotalTestSuites: 2,
    numPassedTestSuites: 2,
    numFailedTestSuites: 0,
    numPendingTestSuites: 0,
    numTotalTests: 2,
    numPassedTests: 2,
    numFailedTests: 0,
    numPendingTests: 0,
    numTodoTests: 0,
    testResults: [
      {
        name: join(root, paths[0]),
        status: "passed",
        message: "",
        startTime: 103,
        endTime: 108,
        assertionResults: ["preserves history", "requires review"].map((title) => ({
          title,
          fullName: `device ${title}`,
          ancestorTitles: ["device"],
          status: "passed",
          failureMessages: [],
          duration: 1,
        })),
      },
    ],
  };
  const run = {
    root,
    before: source,
    after: source,
    mode: "rehearsal",
    started: 98,
    finished: 109,
    code: 0,
    signal: null,
  };
  return { root, report, run, paths };
}

const cases = {
  "apps/api/src/fixture.int.test.ts": [2, "9330462d5071d6df20b85f50419e483d42c75886fb6f1a4495f9e3728dbd4b96"],
};
test("checks a complete fresh result and returns only counts, mode and source identity", (t) => {
  const { report, run } = example(t);
  const accepted = checkResults(report, run, cases);
  assert.deepEqual(accepted, { mode: "rehearsal", digest: run.before, files: 1, tests: 2 });
});

test("refuses incomplete, stale, substituted, repeated and uncounted results", (t) => {
  const { root, report, run } = example(t);
  const invalid = [
    (r) => {
      r.success = false;
    },
    (r) => {
      r.startTime = 90;
    },
    (r) => {
      r.testResults[0].endTime = 120;
    },
    (r) => {
      r.numTotalTestSuites = 3;
    },
    (r) => {
      r.numPendingTests = 1;
    },
    (r) => {
      r.numTodoTests = 1;
    },
    (r) => {
      r.testResults[0].status = "failed";
    },
    (r) => {
      r.testResults[0].message = "teardown";
    },
    (r) => {
      r.testResults[0].name = join(root, "neighbor.int.test.ts");
    },
    (r) => {
      r.testResults[0].assertionResults[1].fullName = "device preserves history";
    },
    (r) => {
      r.testResults[0].assertionResults[0].status = "skipped";
    },
    (r) => {
      r.testResults[0].assertionResults[0].failureMessages = ["failure"];
    },
    (r) => {
      r.testResults[0].assertionResults[0].fullName = "device other";
    },
    (r) => {
      r.testResults[0].assertionResults.pop();
    },
    (r) => {
      r.testResults.push(r.testResults[0]);
    },
    (r) => {
      r.testResults = [];
    },
  ];
  for (const change of invalid) {
    const copy = structuredClone(report);
    change(copy);
    assert.throws(() => checkResults(copy, run, cases));
  }
  for (const change of [{ code: 1 }, { signal: "SIGTERM" }, { before: "" }, { after: "0".repeat(64) }]) {
    assert.throws(() => checkResults(report, { ...run, ...change }, cases));
  }
  for (const bad of [null, {}, [], { ...report, success: 1 }, undefined])
    assert.throws(() => checkResults(bad, run, cases));
});

test("hashes new files, migration contents, manifests and workspace pins on disk even outside Git", (t) => {
  const { root, run, paths } = example(t);
  for (const path of paths) {
    writeFileSync(join(root, path), `${path}-changed`);
    assert.notEqual(candidateDigest(root), run.before);
    writeFileSync(join(root, path), path);
    assert.equal(candidateDigest(root), run.before);
  }
  writeFileSync(join(root, "apps/api/src/added.ts"), "new");
  assert.notEqual(candidateDigest(root), run.before);
});

test("rejects unrecognized selectors, caller reports, operator databases and skipped coverage", () => {
  assert.equal(parseMode([], {}), "rehearsal");
  assert.equal(parseMode(["--post-retirement"], { VITEST_MAX_WORKERS: "1" }), "post-retirement");
  for (const args of [
    ["--post-retirement", "--post-retirement"],
    ["--skip"],
    ["--file=existing"],
    ["--url=other"],
    ["--help"],
  ]) {
    assert.throws(() => parseMode(args, {}));
  }
  for (const key of [
    "VITEST_SKIP",
    "VITEST_MAX_WORKERS",
    "OCW_DATABASE_URL",
    "DATABASE_URL",
    "TEST_NAME_PATTERN",
    "OCW_SKIP_DOCKER",
  ]) {
    assert.throws(() => parseMode([], { [key]: "unexpected" }));
  }
});

test("requires separate inventories for rehearsal and post-retirement on the same planned scope", (t) => {
  const { report, run } = example(t);
  const prior = plannedSuites("rehearsal");
  const current = plannedSuites("post-retirement");
  const file = "apps/api/src/modules/device/cutover.int.test.ts";
  assert.deepEqual(Object.keys(prior).sort(), Object.keys(current).sort());
  assert.equal(Object.keys(prior).length, 16);
  assert.equal(prior[file][0], 9);
  assert.equal(current[file][0], 27);
  const changed = Object.keys(current).filter((name) => current[name][1] !== prior[name][1]);
  assert.deepEqual(changed.sort(), [
    "apps/api/src/device-link-auth.int.test.ts",
    "apps/api/src/modules/device/cutover.int.test.ts",
    "apps/api/src/modules/device/device-grant.int.test.ts",
    "apps/api/src/modules/device/pairing.int.test.ts",
    "apps/api/src/modules/device/signed-exchange.int.test.ts",
    "apps/api/src/modules/device/socket-proof.int.test.ts",
    "apps/api/src/upgrade.int.test.ts",
  ]);
  const device = "apps/api/src/modules/device/";
  for (const [name, count] of [
    ["device-grant", 23],
    ["device-transports", 26],
    ["signed-exchange", 11],
    ["socket-proof", 18],
  ]) {
    assert.equal(current[`${device}${name}.int.test.ts`][0], count);
  }
  assert.equal(current["apps/api/src/upgrade.int.test.ts"][0], 55);
  assert.equal(
    Object.values(prior).reduce((n, [size]) => n + size, 0),
    279,
  );
  assert.equal(
    Object.values(current).reduce((n, [size]) => n + size, 0),
    316,
  );
  assert.notEqual(prior[file][1], current[file][1]);
  assert.throws(() => plannedSuites("other"));
  assert.throws(() => checkResults(report, run, prior));
  assert.throws(() => checkResults(report, { ...run, mode: "post-retirement" }, current));
  assert.throws(() =>
    checkResults(report, { ...run, started: run.finished + 1, finished: run.finished + 10 }, cases),
  );
});
