// node --test scripts/used-code.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { analyzeModule, tableDigests, usedFacts } from "./used-code.mjs";

const FILE = "apps/api/src/sample.ts";
const BASE = `
import { z } from "zod";
import { helper, unusedHelper } from "./helper";
import type { Shape } from "./types";
export const TEXT = { hello: "Hello" };
export const OTHER = "other";
const LIMIT = 3;
export const Body = z.object({ name: z.string().max(LIMIT) });
export function used(a: number) { return helper(a) + LIMIT; }
export function unused(a: number) { return unusedHelper(a); }
export class Service {
  count = 0;
  constructor(private readonly dep: Shape) {}
  run() { return this.step([1, 2].map((x) => x + 1)); }
  idle() { return OTHER; }
  private step(list: number[]) { return list.length; }
}
register(() => "side effect");
`;
/** What a test used: function keys and exports read. */
const USE = {
  ran: [
    "/0", // the constructor, the first function outside every part
    "used/0",
    "Service.method run/0",
    "Service.method run/0/0",
    "Service.method step/0",
  ],
  reads: ["Service"],
};
const same = async (edit) => {
  const before = usedFacts(await analyzeModule(FILE, BASE), USE);
  const source = edit(BASE);
  assert.notEqual(source, BASE, "the edit applies");
  const after = usedFacts(await analyzeModule(FILE, source), USE);
  return before.digest === after.digest;
};

test("code a test does not use may change", async () => {
  const edits = {
    "a comment and the layout": (s) => s.replace("count = 0;", "\n  // how many\n  count = 0;"),
    "a type": (s) => s.replace("a: number) { return helper", "a: 1 | 2) { return helper"),
    "a function that did not run": (s) => s.replace("return unusedHelper(a)", "return unusedHelper(a) + 1"),
    "a method that did not run": (s) => s.replace("return OTHER;", "return OTHER + 1;"),
    "a constant nobody read": (s) => s.replace('"Hello"', '"Hi"'),
    "a schema nobody read": (s) => s.replace("z.string()", "z.string().min(1)"),
    "a new function": (s) => `${s}\nexport function added() { return 1; }`,
    "a new function before the others": (s) => s.replace("const LIMIT", "function first() {}\nconst LIMIT"),
    "a new constant": (s) => s.replace("const LIMIT", "const NEW = new Set([TEXT.hello]);\nconst LIMIT"),
    "a new private method": (s) => s.replace("idle()", "private extra() { return 1; }\n  idle()"),
    "a new import": (s) => s.replace('from "./helper"', 'from "./helper";\nimport { more } from "./more"'),
    "the order of functions": (s) =>
      s.replace(/export function used.*\n(export function unused.*\n)/, (m, b) => b + m.replace(b, "")),
  };
  for (const [name, edit] of Object.entries(edits)) assert.equal(await same(edit), true, name);
});

test("anything a test did use may not", async () => {
  const edits = {
    "a function that ran": (s) => s.replace("helper(a) + LIMIT", "helper(a) - LIMIT"),
    "a method that ran": (s) => s.replace("return list.length", "return list.length + 1"),
    "a callback inside it": (s) => s.replace("x + 1", "x + 2"),
    "a constant a used function refers to": (s) => s.replace("LIMIT = 3", "LIMIT = 4"),
    "where a used import comes from": (s) => s.replace('"./helper"', '"./helper2"'),
    "a class field": (s) => s.replace("count = 0", "count = 1"),
    "a constructor": (s) => s.replace("dep: Shape) {}", "dep: Shape) { log(); }"),
    "a statement that runs on load": (s) => s.replace("register(", "register(1, "),
    "a new statement that runs on load": (s) => `${s}\nboot();`,
    "a parent class": (s) => s.replace("class Service", "class Service extends Object"),
    "a function that ran and is gone": (s) => s.replace(/export function used.*\n/, ""),
    "a method that now hides a global": (s) => `${s}\nfunction fetch() {}`,
  };
  for (const [name, edit] of Object.entries(edits)) assert.equal(await same(edit), false, name);
});

test("an exported constant counts when it was read, also under another name", async () => {
  const digest = async (source, reads) =>
    usedFacts(await analyzeModule(FILE, source), { ran: [], reads }).digest;
  const edited = BASE.replace('"Hello"', '"Hi"');
  assert.notEqual(await digest(BASE, ["TEXT"]), await digest(edited, ["TEXT"]));
  assert.equal(await digest(BASE, ["OTHER"]), await digest(edited, ["OTHER"]));
  const alias = (s) => `${s}\nconst inner = [1];\nexport { inner as outer };`;
  assert.notEqual(
    await digest(alias(BASE), ["outer"]),
    await digest(alias(BASE).replace("[1]", "[2]"), ["outer"]),
  );
  assert.equal(await digest(alias(BASE), []), await digest(alias(BASE).replace("[1]", "[2]"), []));
});

test("public method names and imports are reported apart, so the caller can judge an added one", async () => {
  const a = await analyzeModule(FILE, BASE);
  assert.deepEqual(a.methods, ["idle", "run"]);
  assert.deepEqual(a.imports, ["./helper", "zod"]);
  assert.equal(a.inert, false);
  const added = await analyzeModule(FILE, BASE.replace("idle()", "extra() {}\n  idle()"));
  assert.deepEqual(added.methods, ["extra", "idle", "run"]);
  assert.equal(usedFacts(a, USE).digest, usedFacts(added, USE).digest);
  assert.equal(usedFacts(a, USE).words.has("helper"), true);
  assert.equal(usedFacts(a, USE).words.has("unusedHelper"), false);
  // In a class with a parent, a new method may override one that ran.
  const child = (s) => s.replace("class Service", "class Service extends Parent");
  const [x, y] = await Promise.all(
    [child(BASE), child(BASE.replace("idle()", "extra() {}\n  idle()"))].map((s) => analyzeModule(FILE, s)),
  );
  assert.notEqual(usedFacts(x, USE).digest, usedFacts(y, USE).digest);
  const quiet = await analyzeModule(
    FILE,
    'import { a } from "./a";\nexport * from "./b";\nexport const x = () => a;',
  );
  assert.equal(quiet.inert, true);
  assert.deepEqual(quiet.imports, ["./a", "./b"]);
});

test("a table definition counts with its table: its name and columns, not its indexes, checks and enum values", async () => {
  const schema = "packages/db/src/schema/app.ts";
  const source = `
import { sql, text } from "drizzle";
const KINDS = ["a", "b"];
const title = () => text("title").default("none");
export const notes = appSchema.table(
  "notes",
  { kind: text("kind", { enum: KINDS }), title: title(), owner: text("owner").references(() => people.id) },
  (t) => [index("notes_idx").on(t.kind)],
);
export const people = appSchema.table("people", { id: text("id") });
export function label() { return 1; }
`;
  const digests = async (from, to, options) => {
    assert.ok(source.includes(from), from);
    return tableDigests(await analyzeModule(schema, source.replace(from, to)), options);
  };
  const changed = async (from, to, options) => {
    const [before, after] = [await digests(from, from, options), await digests(from, to, options)];
    return [...before.keys()].filter((name) => before.get(name) !== after.get(name));
  };
  assert.deepEqual(await changed('text("id")', 'text("id").notNull()'), ["app.people"]);
  assert.deepEqual(await changed("=> people.id", "=> people.key"), ["app.notes"]);
  assert.deepEqual(await changed('"notes_idx"', '"notes_kind_idx"'), []);
  assert.deepEqual(await changed('["a", "b"]', '["a"]'), []);
  assert.deepEqual(await changed('["a", "b"]', '["a"]', { enums: true }), ["app.notes"]);

  // No code use of the module speaks for a table; the database does.
  const use = { ran: ["notes/0", "title/0", "label/0"], reads: ["notes", "label"] };
  const facts = async (from, to) =>
    usedFacts(await analyzeModule(schema, source.replace(from, to)), use).digest;
  assert.equal(await facts('text("id")', 'text("key")'), await facts("", ""));
  assert.notEqual(await facts("return 1", "return 2"), await facts("", ""));
  // A helper function runs on load, whatever the test does.
  assert.notEqual(await facts('default("none")', 'default("")'), await facts("", ""));
});
