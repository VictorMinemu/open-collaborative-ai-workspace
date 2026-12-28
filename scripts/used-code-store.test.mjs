// node --test scripts/used-code-store.test.mjs
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { functionsOf } from "./used-code.mjs";
import { forgetRuns, storeRuns, testsStillPassing } from "./used-code-store.mjs";

const sha = (text) => createHash("sha256").update(text).digest("hex");
const TEST = "apps/api/src/a.int.test.ts";
const SERVICE = "apps/api/src/service.ts";
const HELPER = "apps/api/src/helper.ts";
const SEED = "apps/api/src/seed.ts";
const FILES = {
  [TEST]: 'import { used } from "./service"; used();',
  [SERVICE]:
    'import { help } from "./helper";\nexport function used() { return help(); }\nexport function idle() { return 1; }\n',
  [HELPER]: "export function help() { return 1; }\nexport class Box { open() { return 1; } }\n",
  [SEED]: "export function seed() { return 1; }\nexport function other() { return 1; }\n",
};

/** The present tree: `FILES` with `edits` over them (null: deleted). */
function treeOf(edits = {}) {
  const files = { ...FILES, ...edits };
  const read = (file) => files[file];
  return {
    read,
    hash: (file) => (files[file] == null ? null : sha(files[file])),
    resolve: (_from, spec) => (spec.startsWith("./") ? `apps/api/src/${spec.slice(2)}.ts` : null),
  };
}

/** What the recorder writes for a module of which the named functions ran. */
function recorded(dir, file, ran) {
  const code = FILES[file].replaceAll("export ", "").replace(/^import .*$/m, "");
  const script = `(async (x)=>{{${code}}})`;
  const name = `${sha(file)}.js`;
  writeFileSync(join(dir, "scripts", name), script);
  const at = script.indexOf("=>{{") + 4;
  const ranges = file.includes(".test.")
    ? []
    : functionsOf(code).flatMap((f) => (ran.includes(f.name) ? [`${f.start + at}:${f.end + at}`] : []));
  return { file, hash: sha(FILES[file]), script: name, ran: ranges };
}

function setup(t, { fixtures = [] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ocw-used-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const out = join(dir, "out");
  mkdirSync(join(out, "scripts"), { recursive: true });
  const modules = [
    recorded(out, TEST, []),
    recorded(out, SERVICE, ["used"]),
    recorded(out, HELPER, ["help"]),
  ];
  writeFileSync(join(out, `test-${sha(TEST)}.json`), JSON.stringify({ test: TEST, fixtures, modules }));
  const store = join(dir, "store");
  const passes = async (edits, base = "b1") =>
    (await testsStillPassing(store, new Map([[TEST, base]]), treeOf(edits))).has(TEST);
  return { out, store, passes };
}
const edit = (file, from, to) => {
  assert.ok(FILES[file].includes(from), from);
  return { [file]: FILES[file].replace(from, to) };
};

test("a pass holds while what the test used is unchanged, and only then", async (t) => {
  const { out, store, passes } = setup(t);
  assert.equal(await passes({}), false, "nothing recorded yet");
  assert.deepEqual(await storeRuns(store, out, new Map([[TEST, "b1"]]), treeOf()), [TEST]);
  assert.equal(await passes({}), true);
  assert.equal(await passes({}, "b2"), false, "other migrations, toolchain or fixtures");

  assert.equal(await passes(edit(SERVICE, "function idle() { return 1", "function idle() { return 2")), true);
  assert.equal(await passes(edit(SERVICE, "return help()", "return help() + 1")), false);
  assert.equal(await passes(edit(HELPER, "help() { return 1", "help() { return 2")), false);
  assert.equal(await passes({ [TEST]: `${FILES[TEST]}\n// a test counts as a whole` }), false);
  assert.equal(await passes({ [HELPER]: null }), false);
  assert.equal(await passes({ [SERVICE]: "not ( code" }), false);
});

test("a new import counts only when loading it does something", async (t) => {
  const { out, store, passes } = setup(t);
  await storeRuns(store, out, new Map([[TEST, "b1"]]), treeOf());
  const idle = FILES[SERVICE].replace("idle() { return 1", "idle() { return more");
  const added = { [SERVICE]: `import { more } from "./more";\n${idle}` };
  const more = (text) => ({ ...added, "apps/api/src/more.ts": text });
  assert.equal(await passes(more("export const more = 1;")), true);
  assert.equal(await passes(more("export const more = start();")), false);
  assert.equal(await passes(more('import "./deep";\nexport const more = 1;')), false);
  assert.equal(await passes(added), false, "missing file");
  assert.equal(await passes({ [SERVICE]: `import "left-pad";\n${FILES[SERVICE]}` }), false);
  // `helper` may no longer be loaded at all.
  assert.equal(await passes(edit(SERVICE, 'import { help } from "./helper";', "")), false);
});

test("a new public method counts when something the test used speaks of it", async (t) => {
  const { out, store, passes } = setup(t);
  await storeRuns(store, out, new Map([[TEST, "b1"]]), treeOf());
  assert.equal(await passes(edit(HELPER, "open()", "close() {}\n open()")), true);
  assert.equal(await passes(edit(HELPER, "open()", "used() {}\n open()")), false);
});

test("what a shared fixture's seed ran counts for the tests that clone it", async (t) => {
  const { out, store, passes } = setup(t, { fixtures: ["skills"] });
  const tests = new Map([[TEST, "b1"]]);
  assert.deepEqual(await storeRuns(store, out, tests, treeOf()), [], "seed not recorded: nothing is stored");
  writeFileSync(
    join(out, "fixture-skills-123.json"),
    JSON.stringify({ modules: [recorded(out, SEED, ["seed"])] }),
  );
  assert.deepEqual(await storeRuns(store, out, tests, treeOf()), [TEST]);
  assert.equal(await passes(edit(SEED, "seed() { return 1", "seed() { return 2")), false);
  assert.equal(await passes(edit(SEED, "other() { return 1", "other() { return 2")), true);
});

test("a run is not stored for a file edited meanwhile, and a failure takes back the runs it contradicts", async (t) => {
  const { out, store, passes } = setup(t);
  const tests = new Map([[TEST, "b1"]]);
  const idle = edit(SERVICE, "function idle() { return 1", "function idle() { return 2");
  assert.deepEqual(await storeRuns(store, out, tests, treeOf(idle)), []);
  await storeRuns(store, out, tests, treeOf());
  await forgetRuns(store, tests, treeOf(edit(SERVICE, "return help()", "return 0")));
  assert.equal(await passes(idle), true, "that failure had other code");
  await forgetRuns(store, tests, treeOf(idle));
  assert.equal(await passes({}), false);
});
