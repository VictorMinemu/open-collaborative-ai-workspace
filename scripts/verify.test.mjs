// node --test scripts/verify.test.mjs
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { stages, verify } from "./verify.mjs";

const names = (plan) => plan.map((steps) => steps.map((s) => s.name));

test("a full verify runs every check, lint first and all the tests last", () => {
  const plan = stages();
  assert.deepEqual(names(plan), [["lint"], ["guard", "typecheck"], ["test"]]);
  assert.deepEqual(plan[2][0].command, ["pnpm", "test"]);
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
