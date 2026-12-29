// node --test scripts/used-database.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  changesBetween,
  digestDatabase,
  dottedNames,
  indexDatabase,
  isForeignKeyCheck,
  mergeUses,
  readsDefinitions,
  restsOn,
  setsSearchPath,
  stillHolds,
} from "./used-database.mjs";

const column = (name, more = {}) => ({
  name,
  type: "text",
  acl: null,
  collation: null,
  default: null,
  ...more,
});
const relation = (name, more = {}) => ({
  name,
  kind: "r",
  acl: "{app=arw}",
  owner: "migrator",
  columns: [column("id"), column("title")],
  constraints: null,
  foreign_keys: null,
  indexes: null,
  triggers: null,
  policies: null,
  ...more,
});
const fn = (name, def, more = {}) => ({
  name,
  language: "plpgsql",
  definer: true,
  config: null,
  acl: null,
  def,
  ...more,
});

const DATABASE = {
  relations: [
    relation("app.notes", {
      foreign_keys: ["notes_fk FOREIGN KEY (owner) REFERENCES app.people(id)"],
      triggers: ["CREATE TRIGGER t BEFORE INSERT ON app.notes FOR EACH ROW EXECUTE FUNCTION app.guard()"],
      policies: [["mine", "r", true, ["app"], "(EXISTS ( SELECT 1 FROM app.grants g))", null]],
    }),
    relation("app.people"),
    relation("app.grants"),
    relation("app.limits"),
    relation("app.log"),
    relation("app.far"),
  ],
  functions: [
    fn("app.guard", "begin perform 1 from app.limits; end"),
    fn("app.simple", "select id from app.people", { language: "sql", definer: false }),
    fn(
      "app.swallow",
      "begin insert into app.log values (1); exception when others then perform app.guard(); end",
    ),
    fn("app.short", "begin\n-- never app.people\nperform 1 from far; end", {
      config: ["search_path=app, pg_temp"],
    }),
  ],
  everywhere: { roles: ["app"] },
};
const use = (more) =>
  mergeUses([{ named: [], checked: [], failed: [], called: [], touched: [], definitions: false, ...more }]);
const TABLES = new Map([["app.notes", "d1"]]);
const before = digestDatabase(DATABASE, TABLES);

/** Whether a pass with this use survives `edit` to a copy of the database. */
function survives(used, edit, tables = TABLES) {
  const after = structuredClone(DATABASE);
  edit(after);
  const rests = restsOn(indexDatabase(DATABASE), use(used));
  return stillHolds(rests, changesBetween(before, digestDatabase(after, tables)));
}
const at = (db, name) => [...db.relations, ...db.functions].find((o) => o.name === name);
const addColumn = (name) => (db) => at(db, name).columns.push(column("extra"));

test("finds every dotted name of a statement", () => {
  assert.deepEqual(
    [...dottedNames('select "app"."notes"."id" from app.notes n join auth . "user" u on n.id=u.id')].sort(),
    ["app.notes", "auth.user", "n.id", "notes.id", "u.id"],
  );
});

test("tells apart the statements that need care", () => {
  assert.ok(
    isForeignKeyCheck(
      'SELECT $3 FROM ONLY "app"."people" x WHERE "id" OPERATOR(pg_catalog.=) $1 FOR KEY SHARE OF x',
    ),
  );
  assert.ok(!isForeignKeyCheck("select 1 from app.people"));
  for (const sql of [
    "select $1::regclass",
    "EXPLAIN select 1",
    "select * from pg_policies",
    "SELECT to_regclass($1)",
  ])
    assert.ok(readsDefinitions(sql), sql);
  for (const sql of [
    "SELECT to_regclass($1) as name",
    "select rolname from pg_roles",
    "select explained from app.x",
  ])
    assert.ok(!readsDefinitions(sql), sql);
  assert.ok(setsSearchPath("set local search_path to app"));
  assert.ok(!setsSearchPath("create or replace function app.f() returns int set search_path = app as $$ $$"));
});

test("a change to a table concerns the tests that name it, and only those", () => {
  assert.equal(survives({ named: ["app.notes"] }, addColumn("app.notes")), false);
  assert.equal(survives({ named: ["app.people"] }, addColumn("app.notes")), true);
  assert.equal(
    survives({ named: ["app.people"] }, (db) => db.relations.push(relation("app.fresh"))),
    true,
  );
  assert.equal(
    survives({ touched: ["app.people"] }, addColumn("app.people")),
    false,
    "touched, statement unknown",
  );
  assert.equal(
    survives({ named: ["app.notes"] }, (db) => (at(db, "app.notes").policies = null)),
    false,
  );
  assert.equal(
    survives({ named: ["app.notes"] }, () => {}, new Map([["app.notes", "d2"]])),
    false,
    "its definition in code",
  );
});

test("a policy's own tables count when they break, not when they grow", () => {
  assert.equal(survives({ named: ["app.notes"] }, addColumn("app.grants")), true);
  assert.equal(
    survives({ named: ["app.notes"] }, (db) => at(db, "app.grants").columns.pop()),
    false,
  );
  assert.equal(
    survives({ named: ["app.notes"] }, (db) => (at(db, "app.grants").columns[1].type = "int")),
    false,
  );
  assert.equal(
    survives({ named: ["app.notes"] }, (db) => (at(db, "app.grants").acl = "{}")),
    false,
  );
  assert.equal(
    survives({ named: ["app.notes"] }, (db) => db.relations.splice(2, 1)),
    false,
  );
});

test("a table read through a policy counts, looked at for foreign keys or not", () => {
  const used = { named: ["app.notes"], touched: ["app.notes", "app.grants"] };
  assert.equal(survives(used, addColumn("app.grants")), false);
  assert.equal(survives({ ...used, checked: ["app.grants"] }, addColumn("app.grants")), false);
});

test("a table only looked at for foreign keys counts for its keys", () => {
  assert.equal(survives({ checked: ["app.notes"], touched: ["app.notes"] }, addColumn("app.notes")), true);
  assert.equal(
    survives({ checked: ["app.notes"] }, (db) => (at(db, "app.notes").foreign_keys = null)),
    false,
  );
  assert.equal(
    survives({ checked: ["app.notes"] }, (db) => (at(db, "app.notes").triggers = null)),
    false,
  );
});

test("a function counts when it ran, and its body where PostgreSQL does not report it", () => {
  const edit = (name) => (db) => (at(db, name).def += " ");
  assert.equal(survives({ called: ["app.guard"] }, edit("app.guard")), false);
  assert.equal(survives({ named: ["app.notes"] }, edit("app.guard")), true, "its trigger did not run");
  assert.equal(survives({ failed: ["app.notes"] }, edit("app.guard")), false, "it may be what failed");
  assert.equal(survives({ failed: ["app.notes"] }, addColumn("app.limits")), false);
  assert.equal(
    survives({ named: ["app.simple"] }, (db) => at(db, "app.people").columns.pop()),
    false,
  );
  assert.equal(survives({ called: ["app.swallow"] }, addColumn("app.log")), false);
  assert.equal(survives({ called: ["app.swallow"] }, addColumn("app.limits")), false);
  assert.equal(
    survives({ called: ["app.short"] }, (db) => at(db, "app.far").columns.pop()),
    false,
    "no schema named",
  );
  assert.equal(
    survives({ called: ["app.short"] }, (db) => at(db, "app.people").columns.pop()),
    true,
    "a comment",
  );
});

test("an index that only speeds things up counts for tests that read definitions", () => {
  const index = (neutral) => (db) =>
    (at(db, "app.notes").indexes = [{ def: "CREATE INDEX i ON app.notes (title)", valid: true, neutral }]);
  assert.equal(survives({ named: ["app.notes"] }, index(true)), true);
  assert.equal(survives({ named: ["app.notes"] }, index(false)), false);
  assert.equal(survives({ named: ["app.people"], definitions: true }, index(true)), false);
  assert.equal(
    survives({ named: ["app.people"], definitions: true }, () => {}),
    true,
  );
});

test("roles, types and the like concern everybody", () => {
  assert.equal(
    survives({ named: ["app.people"] }, (db) => db.everywhere.roles.push("other")),
    false,
  );
});
