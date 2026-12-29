// node --test scripts/verify.test.mjs
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { planTestBatch, readPassLog, selectTests, stages, verify } from "./verify.mjs";
import { planCachedTests, readVitestReport, recordResults, verifyCachePath } from "./verify-cache.mjs";
import PassLog from "./vitest/pass-log.mjs";
import { parseRequestedProjects, resolveProjectSplitMode } from "./vitest/project-split.mjs";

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
  const [step] = stages(["--changed"])[2];
  assert.equal(step.changed, true);
  assert.equal(step.cached, true);
  assert.equal(step.ref, undefined);
  assert.equal(stages(["--changed", "origin/staging"])[2][0].ref, "origin/staging");
  assert.equal(stages(["--changed", "--no-cache"])[2][0].noCache, true);
  for (const bad of [["--fast"], ["--changed", "--bail"], ["--changed", "a", "b"], ["--project", "unit"]])
    assert.throws(() => stages(bad), /usage/);
});

test("--warm runs only a bounded test cache-fill batch", () => {
  const plan = stages(["--warm", "50", "--project", "integration"]);
  assert.deepEqual(names(plan), [["test"]]);
  assert.equal(plan[0][0].warmLimit, 50);
  assert.equal(plan[0][0].project, "integration");
  assert.equal(plan[0][0].noCache, false);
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
    put(
      "packages/contracts/package.json",
      JSON.stringify({
        name: "@ocw/contracts",
        exports: {
          ".": "./src/index.ts",
          "./local-control-proof": {
            node: "./src/local-control-proof.ts",
            types: "./src/local-control-proof.ts",
          },
        },
      }),
    );
    put("packages/contracts/src/index.ts", "export const contractV = 1;\n");
    put("packages/contracts/src/local-control-proof.ts", "export const proofV = 1;\n");
    put("packages/db/package.json", '{"name":"@ocw/db","exports":{".":"./src/index.ts"}}\n');
    put(
      "packages/db/src/index.ts",
      'export { proofV } from "@ocw/contracts/local-control-proof";\nexport const db = 1;\n',
    );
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
    recordResults(root, readVitestReport(report1), cold.entries, cold.meta);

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
    recordResults(root, readVitestReport(report2), afterFail.entries, afterFail.meta);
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

    // Restore migration, then edit a cross-package transitive dependency (`packages/contracts` -> `packages/db` -> `apps/api/src/db.int.test.ts`).
    put("packages/db/drizzle/0001_init/migration.sql", "create table t(id int);\n");
    put("packages/contracts/src/local-control-proof.ts", "export const proofV = 2;\n");
    const afterCrossPkg = planCachedTests(root);
    assert.ok(afterCrossPkg.toRun.includes("apps/api/src/db.int.test.ts"));
    assert.ok(afterCrossPkg.reused.includes("apps/api/src/unit.test.ts"));
    assert.ok(afterCrossPkg.reused.includes("apps/web/components/a.test.tsx"));

    // Unrelated root package.json scripts change does NOT invalidate cached passes; devDependencies change DOES.
    put("packages/contracts/src/local-control-proof.ts", "export const proofV = 1;\n");
    put("package.json", '{"name":"test","scripts":{"demo":"echo hi"}}\n');
    const afterScriptEdit = planCachedTests(root);
    assert.equal(afterScriptEdit.reused.length, 3);
    put("package.json", '{"name":"test","devDependencies":{"vitest":"5.0.3"}}\n');
    const afterDepEdit = planCachedTests(root);
    assert.equal(afterDepEdit.reused.length, 0);
    assert.ok(afterDepEdit.reasons.some((r) => r.includes("package.json")));

    // Global config change reports the exact changed file in `reasons`.
    put("package.json", '{"name":"test"}\n');
    put("vitest.config.ts", "export default { changed: true };\n");
    const afterGlobal = planCachedTests(root);
    assert.equal(afterGlobal.reused.length, 0);
    assert.ok(afterGlobal.reasons.some((r) => r.includes("vitest.config.ts")));

    // --no-cache forces every file to run regardless of cache hits.
    const noCache = planCachedTests(root, { noCache: true });
    assert.equal(noCache.reused.length, 0);
    assert.equal(noCache.toRun.length, 4);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("verify cache never persists or prints OCW_ env values, writes mode 0600, and removes legacy cache files", () => {
  const root = mkdtempSync(join(tmpdir(), "ocw-vcache-sec-"));
  const prev = process.env.OCW_CANARY_SECRET;
  const canary1 = "canary-secret-never-on-disk-998877";
  const canary2 = "canary-secret-rotated-value-112233";
  const put = (rel, content) => {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  };
  try {
    put("vitest.config.ts", "export default {};\n");
    put("package.json", '{"name":"test"}\n');
    put("pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
    put("apps/api/package.json", '{"name":"@ocw/api"}\n');
    put("apps/api/src/a.test.ts", "export const a = 1;\n");
    put(".cache/ocw-verify/results-v1.json", '{"version":1,"passed":{}}\n');
    put(".cache/ocw-verify/results-v2.json", '{"version":2,"passed":{}}\n');

    process.env.OCW_CANARY_SECRET = canary1;
    const cold = planCachedTests(root);
    const reportPath = join(root, "report.json");
    writeFileSync(
      reportPath,
      JSON.stringify({
        testResults: [
          {
            name: join(root, "apps/api/src/a.test.ts"),
            status: "passed",
            assertionResults: [{ status: "passed" }],
          },
        ],
      }),
    );
    recordResults(root, readVitestReport(reportPath), cold.entries, cold.meta);

    // Legacy v1/v2 cache files were cleaned up.
    assert.equal(existsSync(join(root, ".cache/ocw-verify/results-v1.json")), false);
    assert.equal(existsSync(join(root, ".cache/ocw-verify/results-v2.json")), false);

    // Cache file exists with mode 0600 and never contains the secret value.
    const cacheFile = verifyCachePath(root);
    const raw = readFileSync(cacheFile, "utf8");
    assert.equal(raw.includes(canary1), false);
    if (process.platform !== "win32") {
      assert.equal(statSync(cacheFile).mode & 0o777, 0o600);
    }

    // Same env value reuses the pass.
    const warm = planCachedTests(root);
    assert.deepEqual(warm.reused, ["apps/api/src/a.test.ts"]);

    // Rotating the secret invalidates the cache and prints only the env var name, never its value.
    process.env.OCW_CANARY_SECRET = canary2;
    const rotated = planCachedTests(root);
    assert.deepEqual(rotated.reused, []);
    assert.deepEqual(rotated.toRun, ["apps/api/src/a.test.ts"]);
    const joinedReasons = rotated.reasons.join(" ");
    assert.match(joinedReasons, /env:OCW_CANARY_SECRET/);
    assert.equal(joinedReasons.includes(canary1), false);
    assert.equal(joinedReasons.includes(canary2), false);
  } finally {
    if (prev === undefined) delete process.env.OCW_CANARY_SECRET;
    else process.env.OCW_CANARY_SECRET = prev;
    rmSync(root, { recursive: true, force: true });
  }
});

test("resolveProjectSplitMode keeps isolated files in the base project on focused --project runs", () => {
  assert.deepEqual(parseRequestedProjects(["run", "--project", "unit", "foo.test.ts"]), ["unit"]);
  assert.deepEqual(parseRequestedProjects(["run", "-p=web", "--project=integration"]), [
    "web",
    "integration",
  ]);

  // Default (no --project) and paired --project flags keep the fast isolate:false split for unit and web.
  assert.deepEqual(resolveProjectSplitMode(["run"], {}), { unit: true, web: true });
  assert.deepEqual(resolveProjectSplitMode(["run", "--project", "unit", "--project", "unit-isolated"], {}), {
    unit: true,
    web: true,
  });
  assert.deepEqual(resolveProjectSplitMode(["run", "--project", "unit"], { OCW_VITEST_SPLIT: "1" }), {
    unit: true,
    web: true,
  });

  // Focused `--project unit <file>` merges unit-isolated into unit (with isolate: true) so nothing is silently skipped.
  assert.deepEqual(resolveProjectSplitMode(["run", "--project", "unit", "a.test.ts"], {}), {
    unit: false,
    web: true,
  });
  assert.deepEqual(resolveProjectSplitMode(["run", "--project=web", "b.test.tsx"], {}), {
    unit: true,
    web: false,
  });
});

test("overlapping batches share an empty cache, keep passes and drop a later failure", async () => {
  const lang = process.env.LANG;
  const root = mkdtempSync(join(tmpdir(), "ocw-overlap-"));
  try {
    mkdirSync(join(root, "apps/api/src"), { recursive: true });
    const files = ["a", "b", "c"].map((name) => `apps/api/src/${name}.test.ts`);
    for (const file of files) writeFileSync(join(root, file), "export const x = 1;");
    const record = (plan, file, status = "passed") => {
      const path = join(root, "report.json");
      const result = { name: join(root, file), status, assertionResults: [{ status }] };
      writeFileSync(path, JSON.stringify({ testResults: [result] }));
      recordResults(root, readVitestReport(path), plan.entries, plan.meta);
    };
    process.env.LANG = "es_ES.UTF-8";
    const [slow, fast] = await Promise.all([planTestBatch(root), planTestBatch(root)]);
    assert.equal(slow.meta.envSalt, fast.meta.envSalt);
    record(fast, files[0]);
    record(fast, files[1]);
    record(slow, files[2]);
    assert.deepEqual(planCachedTests(root).reused, files);
    record(slow, files[1], "failed");
    assert.deepEqual(planCachedTests(root).toRun, [files[1]]);
  } finally {
    if (lang === undefined) delete process.env.LANG;
    else process.env.LANG = lang;
    rmSync(root, { recursive: true, force: true });
  }
});

test("Playwright output does not invalidate E2E helpers but a changed fixture does", () => {
  const root = mkdtempSync(join(tmpdir(), "ocw-playwright-cache-"));
  try {
    const file = "e2e/support/device.test.ts";
    for (const dir of ["support", "fixtures", "playwright-report/data", "test-results"]) {
      mkdirSync(join(root, "e2e", dir), { recursive: true });
    }
    writeFileSync(join(root, "e2e/device.ts"), "export const x = 1;");
    writeFileSync(join(root, file), 'import { x } from "../device";');
    const fixture = join(root, "e2e/fixtures/device.json");
    writeFileSync(fixture, "{}");
    const plan = planCachedTests(root);
    const report = join(root, "report.json");
    const result = { name: join(root, file), status: "passed", assertionResults: [{ status: "passed" }] };
    writeFileSync(report, JSON.stringify({ testResults: [result] }));
    recordResults(root, readVitestReport(report), plan.entries, plan.meta);
    assert.deepEqual(planCachedTests(root).reused, [file]);
    writeFileSync(join(root, "e2e/playwright-report/index.html"), "report");
    writeFileSync(join(root, "e2e/playwright-report/data/screenshot.png"), "screenshot");
    writeFileSync(join(root, "e2e/test-results/.last-run.json"), "{}");
    assert.deepEqual(planCachedTests(root).reused, [file]);
    writeFileSync(fixture, '{"online":true}');
    assert.deepEqual(planCachedTests(root).toRun, [file]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a changed run skips affected files that already passed; a warm run only fills the cache", () => {
  const entries = new Map([
    ["a.test.ts", { project: "unit", key: "1" }],
    ["b.int.test.ts", { project: "integration", key: "2" }],
    ["c.test.ts", { project: "unit-isolated", key: "3" }],
    ["d.test.ts", { project: "unit", key: null }],
  ]);
  const plan = { entries, toRun: ["b.int.test.ts", "c.test.ts", "d.test.ts"], reused: ["a.test.ts"] };
  assert.deepEqual(selectTests(plan, {}), plan.toRun);
  assert.deepEqual(selectTests(plan, { affected: new Set(["a.test.ts", "b.int.test.ts"]) }), [
    "b.int.test.ts",
  ]);
  // A file Vitest knows and the plan does not is never skipped in silence.
  assert.deepEqual(selectTests(plan, { affected: new Set(["new.test.ts"]) }), ["new.test.ts"]);
  assert.deepEqual(selectTests(plan, { warmLimit: 5 }), ["c.test.ts", "b.int.test.ts"]);
  assert.deepEqual(selectTests(plan, { warmLimit: 5, project: "integration" }), ["b.int.test.ts"]);
});

test("the pass log keeps finished files and the run's own servers, even when cut mid-line", () => {
  const dir = mkdtempSync(join(tmpdir(), "ocw-pass-log-"));
  const file = join(dir, "passes.jsonl");
  const before = process.env.OCW_VERIFY_PASS_LOG;
  process.env.OCW_VERIFY_PASS_LOG = file;
  const servers = (...ports) => JSON.stringify({ leases: "/x", servers: ports.map((port) => ({ port })) });
  const module = (name, state, tests) => ({
    moduleId: name,
    state: () => state,
    children: { allTests: () => tests.map((s) => ({ result: () => ({ state: s }) })) },
    project: {
      getProvidedContext: () => ({
        ocwTestPgServers: servers(55001, 55002),
        ocwTestRedisServers: servers(55003),
        other: "not json",
      }),
    },
  });
  try {
    const log = new PassLog();
    const good = module("/r/a.test.ts", "passed", ["passed", "skipped"]);
    const bad = module("/r/b.test.ts", "failed", ["passed", "failed"]);
    for (const m of [good, bad]) log.onTestModuleQueued(m);
    for (const m of [good, bad]) log.onTestModuleEnd(m);
    writeFileSync(file, `${readFileSync(file, "utf8")}{"name":"/r/c.te`);
    const read = readPassLog(file);
    assert.deepEqual(
      read.results.map((r) => [r.name, r.status]),
      [
        ["/r/a.test.ts", "passed"],
        ["/r/b.test.ts", "failed"],
      ],
    );
    assert.deepEqual([...read.servers].sort(), [55001, 55002, 55003]);
    assert.equal(readPassLog(join(dir, "missing")).results.length, 0);
  } finally {
    if (before === undefined) delete process.env.OCW_VERIFY_PASS_LOG;
    else process.env.OCW_VERIFY_PASS_LOG = before;
    rmSync(dir, { recursive: true, force: true });
  }
});
