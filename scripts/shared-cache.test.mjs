// node --test scripts/shared-cache.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadSemgrepCache, saveSemgrepCache } from "./guard/semgrep-cache.mjs";
import { sharedCacheDir } from "./shared-cache.mjs";
import {
  computeTestFingerprints,
  dependenciesInstalled,
  planCachedTests,
  recordResults,
} from "./verify-cache.mjs";

const TEST = "apps/api/src/a.test.ts";

/** A repository with one test file and a second worktree of the same commit. */
function twoWorktrees(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "ocw-shared-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const main = join(base, "main");
  const linked = join(base, "linked tree");
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
  const git = (...args) => {
    const res = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], {
      cwd: main,
      env,
      encoding: "utf8",
    });
    assert.equal(res.status, 0, res.stderr);
  };
  mkdirSync(join(main, "apps/api/src"), { recursive: true });
  writeFileSync(join(main, TEST), "export const a = 1;\n");
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "one", "--no-verify");
  git("worktree", "add", "-q", "-b", "linked", linked);
  return { main, linked };
}
const result = (root, status = "passed") => ({
  name: join(root, TEST),
  status,
  assertionResults: [{ status }],
});
const record = (root, plan, status, opts) =>
  recordResults(root, [result(root, status)], plan.entries, plan.meta, opts);

test("every worktree of a repository uses one cache folder; a folder outside Git keeps its own", (t) => {
  const { main, linked } = twoWorktrees(t);
  assert.equal(sharedCacheDir(linked, "ocw-verify"), sharedCacheDir(main, "ocw-verify"));
  assert.equal(sharedCacheDir(main, "ocw-verify"), join(main, ".git/ocw-cache/ocw-verify"));
  const plain = mkdtempSync(join(tmpdir(), "ocw-plain-"));
  t.after(() => rmSync(plain, { recursive: true, force: true }));
  assert.equal(sharedCacheDir(plain, "ocw-verify"), join(plain, ".cache/ocw-verify"));
});

test("a pass in one worktree is reused in another, and two versions of a file keep their own passes", (t) => {
  const { main, linked } = twoWorktrees(t);
  record(main, planCachedTests(main), "passed");
  assert.deepEqual(planCachedTests(linked).reused, [TEST]);

  writeFileSync(join(linked, TEST), "export const a = 2;\n");
  const edited = planCachedTests(linked);
  assert.deepEqual(edited.toRun, [TEST]);
  record(linked, edited, "passed");
  assert.deepEqual(planCachedTests(linked).reused, [TEST]);
  assert.deepEqual(planCachedTests(main).reused, [TEST]);

  // A failure forgets only the version that failed.
  record(linked, planCachedTests(linked), "failed");
  assert.deepEqual(planCachedTests(linked).toRun, [TEST]);
  assert.deepEqual(planCachedTests(main).reused, [TEST]);
});

test("a forced run forgets what it did not pass, for its own versions only", (t) => {
  const { main, linked } = twoWorktrees(t);
  record(main, planCachedTests(main), "passed");
  writeFileSync(join(linked, TEST), "export const a = 2;\n");
  record(linked, planCachedTests(linked), "passed");
  const forced = planCachedTests(linked, { noCache: true });
  recordResults(linked, [], forced.entries, forced.meta, { forced: true });
  assert.deepEqual(planCachedTests(linked).toRun, [TEST]);
  assert.deepEqual(planCachedTests(main).reused, [TEST]);
});

test("a file edited while its test ran is never stored as passed", (t) => {
  const { main } = twoWorktrees(t);
  const plan = planCachedTests(main);
  writeFileSync(join(main, TEST), "export const a = 'edited during the run';\n");
  const current = computeTestFingerprints(main, undefined, plan.meta.envSalt).entries;
  assert.equal(record(main, plan, "passed", { current }), 0);
  assert.deepEqual(planCachedTests(main).toRun, [TEST]);
  writeFileSync(join(main, TEST), "export const a = 1;\n");
  assert.deepEqual(planCachedTests(main).toRun, [TEST]);
});

test("passes are not stored or reused while node_modules does not match the lockfile", (t) => {
  const { main } = twoWorktrees(t);
  writeFileSync(join(main, "pnpm-lock.yaml"), "---\nconfig: 1\n---\nlockfileVersion: '9.0'\n");
  assert.equal(dependenciesInstalled(main), true); // no node_modules: nothing could have run
  mkdirSync(join(main, "node_modules/.pnpm"), { recursive: true });
  writeFileSync(join(main, "node_modules/.pnpm/lock.yaml"), "lockfileVersion: '9.0'\n");
  assert.equal(dependenciesInstalled(main), true);
  record(main, planCachedTests(main), "passed");
  assert.deepEqual(planCachedTests(main).reused, [TEST]);

  writeFileSync(join(main, "node_modules/.pnpm/lock.yaml"), "lockfileVersion: '8.0'\n");
  const stale = planCachedTests(main);
  assert.deepEqual(stale.toRun, [TEST]);
  assert.match(stale.reasons.join(" "), /pnpm install/);
  assert.equal(computeTestFingerprints(main).entries.get(TEST).key, null);
});

test("the Semgrep cache is shared, per rule set and per content", (t) => {
  const { main, linked } = twoWorktrees(t);
  saveSemgrepCache(main, "rules-a", new Map([["x.ts", "1"]]));
  saveSemgrepCache(linked, "rules-a", new Map([["x.ts", "2"]]));
  saveSemgrepCache(linked, "rules-b", new Map([["x.ts", "3"]]));
  const a = loadSemgrepCache(main, "rules-a");
  assert.deepEqual(a.get("x.ts"), ["1", "2"]);
  assert.deepEqual(loadSemgrepCache(main, "rules-b").get("x.ts"), ["3"]);
  assert.equal(loadSemgrepCache(main, "rules-c").size, 0);
});
