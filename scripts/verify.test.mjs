// node --test scripts/verify.test.mjs
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { stages, verify } from "./verify.mjs";
import { planCachedTests, recordPassedFromVitestReport } from "./verify-cache.mjs";

const names = (plan) => plan.map((steps) => steps.map((s) => s.name));

test("a full verify runs every check, lint first and all the tests last", () => {
  const plan = stages();
  assert.deepEqual(names(plan), [["lint"], ["guard", "typecheck"], ["test"]]);
  assert.deepEqual(plan[2][0].command, ["pnpm", "test"]);
  assert.equal(plan[2][0].cached, true);
  assert.equal(plan[2][0].noCache, false);
});

test("--no-cache passes --no-cache to guard and disables reusing cached tests", () => {
  const plan = stages(["--no-cache"]);
  assert.deepEqual(plan[1][0].command, ["pnpm", "guard", "--no-cache"]);
  assert.equal(plan[2][0].cached, true);
  assert.equal(plan[2][0].noCache, true);
});

test("--changed only narrows the tests", () => {
  assert.deepEqual(names(stages(["--changed"])), names(stages()));
  assert.deepEqual(stages(["--changed"])[2][0].command, ["pnpm", "test", "--changed", "--passWithNoTests"]);
  assert.deepEqual(stages(["--changed", "origin/staging"])[2][0].command, [
    "pnpm",
    "test",
    "--changed",
    "origin/staging",
    "--passWithNoTests",
  ]);
  for (const bad of [["--fast"], ["--changed", "--bail"], ["--changed", "a", "b"]])
    assert.throws(() => stages(bad), /usage/);
});

test("a failed step fails the run, its stage still finishes and no later stage starts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ocw-verify-"));
  const log = join(dir, "log");
  const step = (name, code, wait = 0) => ({
    name,
    command: [
      process.execPath,
      "-e",
      `setTimeout(() => { require("fs").appendFileSync(${JSON.stringify(log)}, "${name} "); process.exit(${code}); }, ${wait})`,
    ],
  });
  try {
    assert.equal(await verify([[step("a", 0)], [step("b", 1), step("c", 0, 300)], [step("d", 0)]]), false);
    assert.equal(readFileSync(log, "utf8"), "a b c ");
    assert.equal(await verify([[step("e", 0)], [step("f", 0)]]), true);
    assert.equal(
      await verify([[{ name: "missing", command: ["ocw-no-such-command"] }], [step("g", 0)]]),
      false,
    );
    assert.doesNotMatch(readFileSync(log, "utf8"), /g/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fail-closed test cache invalidates on transitive imports, migrations, fixtures, dynamic imports and never stores failures", () => {
  const root = mkdtempSync(join(tmpdir(), "ocw-vcache-"));
  const put = (rel, content) => {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  };
  const writeReport = (results) => {
    const file = join(root, "report.json");
    writeFileSync(file, JSON.stringify({ testResults: results }));
    return file;
  };
  try {
    put("vitest.config.ts", "export default {};\n");
    put("package.json", '{"name":"test"}\n');
    put("pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
    put("packages/db/package.json", '{"name":"@ocw/db","exports":{".":"./src/index.ts"}}\n');
    put("packages/db/src/index.ts", "export const db = 1;\n");
    put("packages/db/drizzle/0001_init/migration.sql", "create table t(id int);\n");
    put("apps/api/package.json", '{"name":"@ocw/api"}\n');
    put("apps/api/src/leaf.ts", "export const leaf = 1;\n");
    put("apps/api/src/mid.ts", 'export { leaf } from "./leaf";\n');
    put("apps/api/src/__fixtures__/sample.json", '{"ok":true}\n');
    put("apps/api/src/unit.test.ts", 'import { leaf } from "./mid";\nexport const x = leaf;\n');
    put("apps/api/src/db.int.test.ts", 'import { db } from "@ocw/db";\nexport const y = db;\n');
    put("apps/api/src/dyn.test.ts", "export const load = (p: string) => import(p);\n");
    put("apps/web/package.json", '{"name":"@ocw/web"}\n');
    put("apps/web/components/a.test.tsx", "export const a = 1;\n");

    // Initial cold plan: everything runs; dyn.test.ts is explicitly uncacheable.
    const cold = planCachedTests(root);
    assert.deepEqual(cold.reused, []);
    assert.equal(cold.toRun.length, 4);
    assert.deepEqual(
      cold.uncacheable.map((u) => u.file),
      ["apps/api/src/dyn.test.ts"],
    );

    // Record passes for unit, db.int, web, and a FAILURE for nothing (simulate unit failing first!).
    const report1 = writeReport([
      {
        name: join(root, "apps/api/src/unit.test.ts"),
        status: "failed",
        assertionResults: [{ status: "failed" }],
      },
      {
        name: join(root, "apps/api/src/db.int.test.ts"),
        status: "passed",
        assertionResults: [{ status: "passed" }],
      },
      {
        name: join(root, "apps/api/src/dyn.test.ts"),
        status: "passed",
        assertionResults: [{ status: "passed" }],
      },
      {
        name: join(root, "apps/web/components/a.test.tsx"),
        status: "passed",
        assertionResults: [{ status: "passed" }],
      },
    ]);
    recordPassedFromVitestReport(root, report1, cold.entries, cold.cached);

    // Failed unit.test.ts and uncacheable dyn.test.ts must still run; db.int + web are reused.
    const afterFail = planCachedTests(root);
    assert.deepEqual(afterFail.reused, ["apps/api/src/db.int.test.ts", "apps/web/components/a.test.tsx"]);
    assert.deepEqual(afterFail.toRun, ["apps/api/src/dyn.test.ts", "apps/api/src/unit.test.ts"]);

    // Now unit.test.ts passes.
    const report2 = writeReport([
      {
        name: join(root, "apps/api/src/unit.test.ts"),
        status: "passed",
        assertionResults: [{ status: "passed" }],
      },
    ]);
    recordPassedFromVitestReport(root, report2, afterFail.entries, afterFail.cached);
    const warm = planCachedTests(root);
    assert.deepEqual(warm.reused, [
      "apps/api/src/db.int.test.ts",
      "apps/api/src/unit.test.ts",
      "apps/web/components/a.test.tsx",
    ]);
    assert.deepEqual(warm.toRun, ["apps/api/src/dyn.test.ts"]);

    // 1. Transitive import edit (`leaf.ts` -> `mid.ts` -> `unit.test.ts`) invalidates only unit.test.ts.
    put("apps/api/src/leaf.ts", "export const leaf = 2;\n");
    const afterTransitive = planCachedTests(root);
    assert.ok(afterTransitive.toRun.includes("apps/api/src/unit.test.ts"));
    assert.ok(afterTransitive.reused.includes("apps/api/src/db.int.test.ts"));
    assert.ok(afterTransitive.reused.includes("apps/web/components/a.test.tsx"));

    // Restore leaf.ts so unit.test.ts matches again, then edit a fixture in apps/api.
    put("apps/api/src/leaf.ts", "export const leaf = 1;\n");
    put("apps/api/src/__fixtures__/sample.json", '{"ok":false}\n');
    const afterFixture = planCachedTests(root);
    assert.ok(afterFixture.toRun.includes("apps/api/src/unit.test.ts"));
    assert.ok(afterFixture.toRun.includes("apps/api/src/db.int.test.ts"));
    assert.ok(afterFixture.reused.includes("apps/web/components/a.test.tsx"));

    // Restore fixture, then edit a DB migration: must invalidate integration test, not unit/web.
    put("apps/api/src/__fixtures__/sample.json", '{"ok":true}\n');
    put("packages/db/drizzle/0001_init/migration.sql", "create table t(id bigint);\n");
    const afterMigration = planCachedTests(root);
    assert.ok(afterMigration.toRun.includes("apps/api/src/db.int.test.ts"));
    assert.ok(afterMigration.reused.includes("apps/api/src/unit.test.ts"));
    assert.ok(afterMigration.reused.includes("apps/web/components/a.test.tsx"));

    // --no-cache forces every file to run regardless of cache hits.
    const noCache = planCachedTests(root, { noCache: true });
    assert.equal(noCache.reused.length, 0);
    assert.equal(noCache.toRun.length, 4);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
