import assert from "node:assert/strict";
import { createServer } from "node:net";
import test from "node:test";
import {
  checkPorts,
  handOffMachineSlot,
  keysMatrix,
  keysPlan,
  privateSelection,
  requireOutcomes,
  sandboxStage,
  verifyKeysPlan,
  withOwnedRun,
} from "./keys-e2e.mjs";

test("allows only fixed private broker startup stages", () => {
  for (const stage of ["local-site", "broker-networks", "browser-build", "broker-start", "site-start"]) {
    assert.equal(sandboxStage(`${stage}\n`), stage);
  }
  for (const stage of ["unrecognized", "fake-value", "site-start\nother", "", null]) {
    assert.equal(sandboxStage(stage), "sandbox");
  }
});

test("leaves room for another queued checkout before starting the next locked run", async () => {
  const turns = ["released"];
  await handOffMachineSlot(async (ms) => {
    turns.push(ms);
  });
  turns.push("started");
  assert.deepEqual(turns, ["released", 5000, "started"]);
});

const inputs = {
  COMPOSE_PROJECT_NAME: "ocw-keys-65",
  OCW_POSTGRES_PORT: "6502",
  OCW_REDIS_PORT: "6503",
  REDIS_URL: "redis://localhost:6503",
};
for (const name of ["DATABASE_URL", "AUTH_DATABASE_URL", "MIGRATOR_DATABASE_URL", "MIGRATE_SUPERUSER_URL"])
  inputs[name] = "postgres://fixture@localhost:6502/ocw";
const plan = keysPlan(65, "test-run");
test("includes eight new journeys and twenty named compatible regressions, with no shell or tag passthrough", () => {
  const matrix = keysMatrix();
  assert.equal(matrix.length, 28);
  assert.equal(new Set(matrix.map((row) => row.spec)).size, matrix.length);
  assert.equal(matrix.filter((row) => row.spec.startsWith("keys-")).length, 8);
  for (const item of matrix) {
    assert.deepEqual(privateSelection(`e2e/tests/${item.spec}`), item);
  }
  assert.ok(privateSelection("e2e/tests/keys-signin-mail.spec.ts").mail);
  assert.ok(privateSelection("e2e/tests/keys-signin.spec.ts").sandbox);
  assert.ok(privateSelection("e2e/tests/keys-oauth.spec.ts").issuer);
  assert.ok(privateSelection("e2e/tests/browser-journey.spec.ts").sandbox);
  for (const wrong of [
    "e2e/tests/keys-other.spec.ts",
    "e2e/tests/setup.spec.ts",
    "../e2e/tests/keychain.spec.ts",
    "keys-owner.spec.ts",
  ])
    assert.throws(() => privateSelection(wrong));
});
test("uses only the private block and rejects changed database or project", () => {
  assert.equal(plan.api, 6590);
  assert.equal(plan.web, 6589);
  assert.equal(plan.storageProject, "ocw-keys-65-storage");
  assert.doesNotThrow(() => verifyKeysPlan(plan, inputs, () => false));
  for (const patch of [
    { DATABASE_URL: "postgres://localhost:5432/ocw" },
    { AUTH_DATABASE_URL: "postgres://localhost:6502/other" },
    { REDIS_URL: "redis://db:6503" },
    { COMPOSE_PROJECT_NAME: "other" },
  ]) {
    assert.throws(() => verifyKeysPlan(plan, { ...inputs, ...patch }, () => false));
  }
});
test("refuses existing projects, duplicate namespaces, tags and container names", () => {
  for (const occupied of [plan.project, plan.storageProject, plan.ns, plan.mail, ...plan.images]) {
    assert.throws(() => verifyKeysPlan(plan, inputs, (_, name) => name === occupied));
  }
});
test("an unlabelled resource with a reserved local name also blocks startup", () => {
  for (const existing of [
    `${plan.ns}-sites`,
    `${plan.project}_default`,
    `${plan.storageProject}_default`,
    `${plan.project}_pgdata`,
    `${plan.storageProject}_garage-meta`,
    `${plan.storageProject}_garage-data`,
    `${plan.project}-postgres-1`,
    `${plan.project}-redis-1`,
    `${plan.storageProject}-garage-1`,
  ])
    assert.throws(() => verifyKeysPlan(plan, inputs, (_, name) => name === existing));
});
test("fails before start on a busy port", async () => {
  const s = createServer();
  await new Promise((done) => s.listen(0, "127.0.0.1", done));
  try {
    await assert.rejects(checkPorts([s.address().port]));
  } finally {
    s.close();
  }
});
test("leaves unclaimed resources alone and always tears down a failed owned start", async () => {
  const seen = [];
  const run = (owned) =>
    withOwnedRun(
      async () => owned,
      async () => {
        throw new Error("startup");
      },
      async () => {
        seen.push("released");
      },
    );
  await assert.rejects(run(false));
  assert.deepEqual(seen, []);
  await assert.rejects(run(true));
  assert.deepEqual(seen, ["released"]);
});
test("requires setup and every selected desktop and mobile case without ignored failures", () => {
  const spec = "keys-owner.spec.ts";
  const result = [
    { project: "setup", spec: "setup.spec.ts", passed: true },
    ...["desktop", "mobile"].map((project) => ({ project, spec, passed: true })),
  ];
  assert.doesNotThrow(() => requireOutcomes(result, [spec]));
  for (const invalid of [
    result.slice(1),
    result.slice(0, -1),
    [...result, { ...result[1], passed: false }],
    [],
  ])
    assert.throws(() => requireOutcomes(invalid, [spec]));
});

import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

test("a forced failure after protected input creates only the private numeric report", () => {
  const dir = mkdtempSync(join(tmpdir(), "ocw-keys-failure-"));
  try {
    const results = join(dir, "out.json");
    const p = spawnSync("pnpm", ["e2e"], {
      encoding: "utf8",
      timeout: 90000,
      env: {
        ...process.env,
        OCW_KEYS_PRIVATE: "1",
        OCW_KEYS_NEGATIVE: "1",
        OCW_KEYS_RESULTS: results,
        OCW_KEYS_RUN_DIR: dir,
        PLAYWRIGHT_NO_COPY_PROMPT: "1",
      },
    });
    assert.equal(p.status, 1);
    assert.equal(readFileSync(join(dir, "armed"), "utf8"), "1");
    const rows = JSON.parse(readFileSync(results, "utf8"));
    assert.equal(rows.length, 4);
    assert.ok(rows.every((r) => r.passed === false));
    const source = readFileSync("e2e/private/failure.spec.ts", "utf8").split("\n");
    for (const [index, assertion] of [
      [1, "expect.soft(1).toBe(2)"],
      [2, "expect(8).toBe(9)"],
      [3, "expect(10).toBe(11)"],
    ]) {
      const line = source.findIndex((text) => text.includes(assertion)) + 1;
      assert.ok(line > 0);
      assert.equal(rows[index].step, line);
    }
    const samples = [p.stdout, p.stderr];
    for (const file of readdirSync(dir, { recursive: true })) {
      if (!statSync(join(dir, file)).isFile()) continue;
      assert.ok(
        ["armed", "out.json", ".last-run.json"].includes(basename(file)),
        "Unexpected private artifact",
      );
      samples.push(readFileSync(join(dir, file), "utf8"));
    }
    assert.ok(
      samples.every((s) => !s.includes("fabricated-private-control")),
      "Protected text escaped the private fixture",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a private UI build may be reused only in its block with unchanged sources and deployment mode", async () => {
  const { keysWebInputs } = await import("./keys-e2e.mjs");
  const env = { OCW_KEYS_BLOCK: "65", OCW_KEYS_ISSUER: "off" };
  const source = [
    ["proxy.ts", "base"],
    ["app/page.tsx", "one"],
  ];
  const id = keysWebInputs(env, source);
  assert.match(id, /^[a-f0-9]{64}$/);
  assert.equal(id, keysWebInputs(env, source));
  assert.notEqual(id, keysWebInputs({ ...env, OCW_KEYS_BLOCK: "66" }, source));
  assert.notEqual(id, keysWebInputs({ ...env, OCW_KEYS_ISSUER: "verify" }, source));
  assert.notEqual(id, keysWebInputs(env, [...source, ["lib/changed.ts", ""]]));
  assert.notEqual(id, keysWebInputs(env, [["proxy.ts", "changed"], source[1]]));
});

test("every private suite hook explicitly protects its errors", () => {
  for (const spec of ["setup.spec.ts", ...keysMatrix().map((row) => row.spec)]) {
    const source = readFileSync(join("e2e/tests", spec), "utf8");
    assert.ok(source.includes('from "../support/keys-test"'), spec);
    const hooks = source.matchAll(/test\.(?:beforeAll|afterAll)\(([^=]*)=>/gu);
    for (const hook of hooks) assert.ok(hook[1].includes("privateOutput"), spec);
  }
});
