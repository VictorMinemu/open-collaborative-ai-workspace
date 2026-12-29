// node --test scripts/used-code-store.test.mjs
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { functionsOf } from "./used-code.mjs";
import { forgetRuns, storeRuns, testsStillPassing, unknownDatabaseUse } from "./used-code-store.mjs";

const sha = (text) => createHash("sha256").update(text).digest("hex");
const TEST = "apps/api/src/a.int.test.ts";
const SERVICE = "apps/api/src/service.ts";
const HELPER = "apps/api/src/helper.ts";
const SEED = "apps/api/src/seed.ts";
const SCHEMA = "packages/db/src/schema/app.ts";
const FILES = {
  [TEST]: 'import { used } from "./service"; used();',
  [SERVICE]:
    'import { help } from "./helper";\nexport function used() { return help(); }\nexport function idle() { return 1; }\n',
  [HELPER]: "export function help() { return 1; }\nexport class Box { open() { return 1; } }\n",
  [SEED]: "export function seed() { return 1; }\nexport function other() { return 1; }\n",
  [SCHEMA]: `import { z } from "./columns";
const kinds = ["a", "b"];
export const notes = appSchema.table("notes", { kind: z.text(kinds), size: z.text({ enum: ["s", "m"] }) }, () => [z.check(people.id)]);
export const people = appSchema.table("people", { id: z.id() });
`,
};

const relation = (name, columns) => ({
  name,
  kind: "r",
  columns: columns.map((c) => ({ name: c, type: "text" })),
});
const DATABASE = {
  relations: [relation("app.notes", ["kind"]), relation("app.people", ["id"])],
  functions: [],
  everywhere: {},
};
const usedOf = (named) => ({ named, checked: [], failed: [], called: [], touched: [], definitions: false });

/** The present tree: `FILES` with `edits` over them (null: deleted), and the migrations `databaseKey`. */
function treeOf(edits = {}, { databaseKey = "m1", readDatabase } = {}) {
  const files = { ...FILES, ...edits };
  const read = (file) => files[file];
  return {
    read,
    databaseKey,
    readDatabase,
    list: (folder) => Object.keys(files).filter((f) => f.startsWith(`${folder}/`)),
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

function setup(t, { fixtures = [], database = usedOf(["app.people"]) } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ocw-used-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const out = join(dir, "out");
  mkdirSync(join(out, "scripts"), { recursive: true });
  const modules = [
    recorded(out, TEST, []),
    recorded(out, SERVICE, ["used"]),
    recorded(out, HELPER, ["help"]),
  ];
  writeFileSync(
    join(out, `test-${sha(TEST)}.json`),
    JSON.stringify({ test: TEST, fixtures, modules, database }),
  );
  writeFileSync(join(out, "database.json"), JSON.stringify(DATABASE));
  const store = join(dir, "store");
  const passes = async (edits, base = "b1", migrations) =>
    (await testsStillPassing(store, new Map([[TEST, base]]), treeOf(edits, migrations))).has(TEST);
  return { out, store, passes };
}
/** Migrations that add a column to `table`. */
function migrated(table, databaseKey = `m2 ${table}`) {
  const database = structuredClone(DATABASE);
  database.relations.find((r) => r.name === table).columns.push({ name: "extra", type: "text" });
  return { databaseKey, readDatabase: async () => database };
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
  assert.equal(await passes({}, "b2"), false, "other toolchain or test servers");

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
    JSON.stringify({ modules: [recorded(out, SEED, ["seed"])], database: usedOf(["app.notes"]) }),
  );
  assert.deepEqual(await storeRuns(store, out, tests, treeOf()), [TEST]);
  assert.equal(await passes(edit(SEED, "seed() { return 1", "seed() { return 2")), false);
  assert.equal(await passes(edit(SEED, "other() { return 1", "other() { return 2")), true);
  assert.equal(await passes({}, "b1", migrated("app.notes")), false, "the seed used that table");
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

test("new migrations count for the tests that use what they change", async (t) => {
  const { out, store, passes } = setup(t);
  await storeRuns(store, out, new Map([[TEST, "b1"]]), treeOf());
  assert.equal(await passes({}, "b1", migrated("app.people")), false);
  assert.equal(await passes({}, "b1", { databaseKey: "m3" }), false, "nobody can say what they do");
  assert.equal(await passes({}, "b1", migrated("app.notes")), true);
  const once = { databaseKey: "m2 app.notes", readDatabase: () => assert.fail("read already") };
  assert.equal(await passes({}, "b1", once), true);
  // The definition of a table in the code counts with the table, helpers included.
  assert.equal(await passes(edit(SCHEMA, '["a", "b"]', '["a"]'), "b1", migrated("app.notes", "m4")), true);
  assert.equal(await passes(edit(SCHEMA, "z.id()", "z.id(1)"), "b1", migrated("app.notes", "m5")), false);
  const gone = edit(SCHEMA, 'appSchema.table("notes"', 'appSchema.table("others"');
  await assert.rejects(passes(gone, "b1", migrated("app.notes", "m6")), /app.others is not in the database/);
});

test("without a record of its database a pass needs the same migrations", async (t) => {
  const { out, store, passes } = setup(t, { database: null });
  await storeRuns(store, out, new Map([[TEST, "b1"]]), treeOf());
  assert.equal(await passes({}), true);
  assert.equal(await passes({}, "b1", migrated("app.notes")), false);
});

test("says which tests rerun with every migration, and why", () => {
  const out = mkdtempSync(join(tmpdir(), "ocw-used-unknown-"));
  try {
    const put = (name, record) => writeFileSync(join(out, name), JSON.stringify(record));
    put("test-1.json", { test: "a.int.test.ts", database: {} });
    put("test-2.json", { test: "b.int.test.ts", database: null, missed: "search_path" });
    put("fixture-skills-9.json", { database: null, missed: "search_path" });
    assert.deepEqual(
      [...unknownDatabaseUse(out)],
      [
        ["search_path, in the fixture skills and every test on it", ["fixture-skills-9.json"]],
        ["search_path", ["b.int.test.ts"]],
      ],
    );
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
