// The recorded runs of `used-code.mjs`, kept in one SQLite file for every worktree beside the other passes.
// A run is one pass of one test file: a `base` (everything a pass rests on besides modules and the database: toolchain,
// lockfile, test servers), per module it loaded what it used of it, and what it used of the database. A run still holds
// when its base is the same and every module, and the database, is unchanged or changed only where the run did not look.
// Any doubt or error means: run the test.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import {
  analyzeModule,
  definesTables,
  digestOf,
  mapRan,
  readScript,
  tableDigests,
  usedFacts,
} from "./used-code.mjs";
import {
  changesBetween,
  digestDatabase,
  indexDatabase,
  mergeUses,
  restsOn,
  stillHolds,
} from "./used-database.mjs";

const FILE_NAME = "used-v2.sqlite";
const OLD_FILES = ["used-v1.sqlite", "used-v1.sqlite-wal", "used-v1.sqlite-shm"];
const OLD_AFTER_MS = 14 * 86_400_000;
const RUNS_PER_TEST = 6;
const MAX_USES = 400_000;

/** Modules weighed part by part. The rest counts as a whole: tests, plain JavaScript, and what makes test databases. */
const weighed = (file) =>
  /^(?:apps\/api|packages)\/.*\.ts$/.test(file) &&
  !/^packages\/db\/src\/(?:testing|migrate)\.ts$/.test(file) &&
  !file.includes(".test.");

/** What a run used of the database, when that could not be recorded: it holds on the same migrations only. */
const UNKNOWN = new Uint8Array(0);
const pack = (value) => deflateRawSync(JSON.stringify(value));
const unpack = (blob) => JSON.parse(inflateRawSync(blob).toString("utf8"));

/** Worktrees on an older version still use the older file; once nobody does, it goes. */
function dropOldFiles(dir) {
  for (const name of OLD_FILES) {
    const file = join(dir, name);
    try {
      if (Date.now() - statSync(file).mtimeMs > OLD_AFTER_MS) unlinkSync(file);
    } catch {
      // Not there.
    }
  }
}

async function open(dir) {
  // Only here: importing it prints a warning in some Node versions, and most callers never need it.
  const { DatabaseSync } = await import("node:sqlite");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(dir, FILE_NAME));
  db.exec(`pragma busy_timeout = 30000; pragma journal_mode = wal; pragma synchronous = normal;
    create table if not exists uses (id integer primary key, sig text not null unique, file text not null,
      hash text not null, body text not null);
    create table if not exists runs (id integer primary key, test text not null, base text not null,
      uses blob not null, database text not null, rests blob not null, unique (test, base, uses, database, rests));
    create table if not exists databases (id integer primary key, key text not null unique, body blob not null);`);
  return db;
}

function transaction(db, run) {
  db.exec("begin immediate");
  try {
    run();
    db.exec("commit");
  } catch (error) {
    db.exec("rollback");
    throw error;
  }
}

/** Keeps the digests of the database `raw` (`readDatabase`) of the present tree, and returns them. */
async function keepDatabase(db, raw, tree) {
  const tables = new Map();
  const enums = tree
    .list("apps/api/src")
    .some((file) => file.endsWith(".ts") && tree.read(file).includes("enumValues"));
  for (const file of tree.list("packages/db/src/schema").filter((f) => definesTables(f) && f.endsWith(".ts")))
    for (const [name, digest] of tableDigests(await analyzeModule(file, tree.read(file)), { enums }))
      tables.set(name, digest);
  const known = new Set(raw.relations.map((r) => r.name));
  for (const name of tables.keys()) if (!known.has(name)) throw new Error(`${name} is not in the database`);
  const body = digestDatabase(raw, tables);
  transaction(db, () => {
    db.prepare("insert or ignore into databases (key, body) values (?, ?)").run(tree.databaseKey, pack(body));
    db.prepare(
      `delete from databases where key not in (select database from runs)
        and id not in (select id from databases order by id desc limit 20)`,
    ).run();
  });
  return body;
}

const databaseOf = (db, key) => {
  const row = db.prepare("select body from databases where key = ?").get(key);
  return row ? unpack(row.body) : null;
};

const idsOf = (blob) => new Int32Array(blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength));

/**
 * Turns what the recorder wrote into runs. `tests`: test file → base, only files that passed on the present tree.
 * `tree`: `{ read(file), hash(file), resolve(file, specifier), list(folder), databaseKey }`. `memory`: a Map to pass
 * again for the same `recordedDir`. Returns the tests whose run was stored.
 */
export async function storeRuns(dir, recordedDir, tests, tree, memory = new Map()) {
  const stored = [];
  if (tests.size === 0 || !existsSync(recordedDir)) return stored;
  const once = async (key, make) => {
    if (!memory.has(key))
      memory.set(
        key,
        await Promise.resolve()
          .then(make)
          .catch(() => null),
      );
    return memory.get(key);
  };
  const describe = async ({ file, hash, script, ran }) => {
    if (!weighed(file)) return {};
    const module = await once(`module ${file} ${hash}`, () => analyzeModule(file, tree.read(file)));
    const parsed = await once(`script ${script}`, () =>
      readScript(readFileSync(join(recordedDir, "scripts", script), "utf8")),
    );
    const used = module && parsed && mapRan(parsed, module, ran);
    if (!used) return {};
    return {
      ...used,
      digest: usedFacts(module, used).digest,
      methods: module.methods,
      imports: importsOf(module, file, tree),
    };
  };

  const fixtures = new Map();
  const files = readdirSync(recordedDir);
  const load = (name) => JSON.parse(readFileSync(join(recordedDir, name), "utf8"));
  const seedOf = (key) => {
    if (!fixtures.has(key)) {
      const name = new RegExp(`^fixture-${key}-\\d+\\.json$`);
      const seeds = files.filter((f) => name.test(f)).map(load);
      const modules = seeds.flatMap((s) => s.modules);
      fixtures.set(key, seeds.length > 0 ? { modules, databases: seeds.map((s) => s.database) } : null);
    }
    return fixtures.get(key);
  };

  const db = await open(dir);
  try {
    // The definitions of the database these tests ran on, which the test servers wrote down.
    const objects = await once("database", async () => {
      const raw = load("database.json");
      if (!databaseOf(db, tree.databaseKey)) await keepDatabase(db, raw, tree);
      return indexDatabase(raw);
    });
    const find = db.prepare("select id from uses where sig = ?");
    const addUse = db.prepare("insert into uses (sig, file, hash, body) values (?, ?, ?, ?)");
    const addRun = db.prepare(
      "insert or ignore into runs (test, base, uses, database, rests) values (?, ?, ?, ?, ?)",
    );
    const trim = db.prepare(
      "delete from runs where test = ? and id not in (select id from runs where test = ? order by id desc limit ?)",
    );
    for (const [test, base] of tests) {
      const name = `test-${createHash("sha256").update(test).digest("hex")}.json`;
      if (!files.includes(name)) continue;
      const record = load(name);
      const seeds = record.fixtures.map(seedOf);
      if (seeds.includes(null)) continue; // a fixture of unknown origin
      const all = [...record.modules, ...seeds.flatMap((s) => s.modules)];
      if (all.some((m) => tree.hash(m.file) !== m.hash)) continue; // edited since
      const databases = [record.database, ...seeds.flatMap((s) => s.databases)];
      const rests =
        objects && databases.every(Boolean) ? pack(restsOn(objects, mergeUses(databases))) : UNKNOWN;
      const uses = [];
      for (const m of all) {
        const sig = digestOf(`${m.file}\0${m.hash}\0${m.script}\0${m.ran.join()}`);
        const key = `use ${sig}`;
        if (!memory.has(key))
          memory.set(key, { sig, file: m.file, hash: m.hash, body: JSON.stringify(await describe(m)) });
        uses.push(memory.get(key));
      }
      transaction(db, () => {
        const ids = new Set();
        for (const use of uses) {
          use.id ??=
            find.get(use.sig)?.id ??
            Number(addUse.run(use.sig, use.file, use.hash, use.body).lastInsertRowid);
          ids.add(use.id);
        }
        const blob = new Uint8Array(Int32Array.from([...ids].sort((a, b) => a - b)).buffer);
        addRun.run(test, base, blob, tree.databaseKey, rests);
        trim.run(test, test, RUNS_PER_TEST);
      });
      stored.push(test);
    }
    if (db.prepare("select count(*) as n from uses").get().n > MAX_USES) dropUnused(db);
    return stored;
  } finally {
    db.close();
  }
}

/** The tests whose database use is not known, by why: they rerun with every migration. */
export function unknownDatabaseUse(recordedDir) {
  const reasons = new Map();
  if (!existsSync(recordedDir)) return reasons;
  for (const name of readdirSync(recordedDir).filter((f) => /^(?:test|fixture)-.*\.json$/.test(f))) {
    const { test, missed } = JSON.parse(readFileSync(join(recordedDir, name), "utf8"));
    if (!missed) continue;
    const reason = test ? missed : `${missed}, in the fixture ${name.split("-")[1]} and every test on it`;
    reasons.set(reason, [...(reasons.get(reason) ?? []), test ?? name]);
  }
  return reasons;
}

function dropUnused(db) {
  transaction(db, () => {
    const live = new Set();
    for (const { uses } of db.prepare("select uses from runs").iterate())
      for (const id of idsOf(uses)) live.add(id);
    const drop = db.prepare("delete from uses where id = ?");
    for (const { id } of db.prepare("select id from uses").all()) if (!live.has(id)) drop.run(id);
  });
}

const importsOf = (module, file, tree) => [
  ...new Set(module.imports.map((spec) => tree.resolve(file, spec) ?? spec)),
];

/** Judges recorded runs against the present tree. */
function judge(db, tree) {
  const useRow = db.prepare("select file, hash, body from uses where id = ?");
  const uses = new Map();
  const modules = new Map();
  const patterns = new Map();
  const moduleOf = (file) => {
    if (!modules.has(file))
      modules.set(
        file,
        Promise.resolve()
          .then(() => analyzeModule(file, tree.read(file)))
          .catch(() => null),
      );
    return modules.get(file);
  };
  /** One recorded use: whether it holds and, when its module changed, what to check against the rest of the run. */
  const look = async (id) => {
    const row = useRow.get(id);
    if (!row) return { holds: false };
    const { file, hash } = row;
    const body = JSON.parse(row.body);
    const now = tree.hash(file);
    if (now === hash) return { holds: true, file, imports: body.imports ?? [] };
    if (now === null || !body.digest) return { holds: false };
    const module = await moduleOf(file);
    const facts = module && usedFacts(module, body);
    if (facts?.digest !== body.digest) return { holds: false };
    const imports = importsOf(module, file, tree);
    const differ = (a, b) => a.filter((x) => !b.includes(x));
    return {
      holds: true,
      file,
      imports,
      words: facts.words,
      added: differ(imports, body.imports),
      removed: differ(body.imports, imports),
      methods: [...differ(module.methods, body.methods), ...differ(body.methods, module.methods)],
    };
  };
  const useOf = async (id) => {
    if (!uses.has(id)) uses.set(id, await look(id));
    return uses.get(id);
  };
  const mentions = (use, name) => {
    if (use.words) return use.words.has(name);
    const key = `${name}\0${use.file}`;
    if (!patterns.has(key))
      patterns.set(key, new RegExp(`(?<![\\w$])${RegExp.escape(name)}(?![\\w$])`).test(tree.read(use.file)));
    return patterns.get(key);
  };
  /** Whether loading `file`, new to the run, only defines things (and so does all it loads in turn). */
  const loadsQuietly = async (file, loaded) => {
    if (loaded.has(file) || file.startsWith("node:")) return true;
    if (tree.hash(file) === null || !weighed(file)) return false;
    loaded.add(file);
    const module = await moduleOf(file);
    if (!module?.inert) return false;
    for (const next of importsOf(module, file, tree)) if (!(await loadsQuietly(next, loaded))) return false;
    return true;
  };

  const databases = new Map();
  /** What changed in the database since the one named `key`; null when that cannot be told. */
  const changesSince = (key) => {
    if (!databases.has(key))
      databases.set(
        key,
        (async () => {
          const before = databaseOf(db, key);
          if (!before) return null;
          if (!databases.has("now"))
            databases.set(
              "now",
              (async () =>
                databaseOf(db, tree.databaseKey) ??
                (tree.readDatabase ? await keepDatabase(db, await tree.readDatabase(), tree) : null))(),
            );
          const now = await databases.get("now");
          return now && changesBetween(before, now);
        })(),
      );
    return databases.get(key);
  };
  const databaseHolds = async ({ database, rests }) => {
    if (database === tree.databaseKey) return true;
    if (rests.byteLength === 0) return false;
    const changes = await changesSince(database);
    return changes !== null && stillHolds(unpack(rests), changes);
  };

  return async (row) => {
    const ids = idsOf(row.uses);
    const run = [];
    for (const id of ids) {
      const use = await useOf(id);
      if (!use.holds) return false;
      run.push(use);
    }
    const loaded = new Set(run.flatMap((use) => [use.file, ...(use.words ? [] : use.imports)]));
    for (const use of run) {
      if (!use.words) continue;
      for (const file of use.added) if (!(await loadsQuietly(file, loaded))) return false;
      for (const file of use.removed) if (!run.some((other) => other.imports.includes(file))) return false; // may no longer be loaded
      // A public method that came or went matters if anything this run used speaks of that name.
      for (const name of use.methods) if (run.some((other) => mentions(other, name))) return false;
    }
    return databaseHolds(row);
  };
}

/**
 * The tests of `tests` (test file → base) that some recorded run still vouches for. `tree` as for `storeRuns`, with
 * `readDatabase()` to migrate a database and read it, when its migrations are new.
 */
export async function testsStillPassing(dir, tests, tree) {
  const passing = new Set();
  if (tests.size === 0 || !existsSync(join(dir, FILE_NAME))) return passing;
  dropOldFiles(dir);
  const db = await open(dir);
  try {
    const holds = judge(db, tree);
    const runs = db.prepare(
      "select uses, database, rests from runs where test = ? and base = ? order by id desc",
    );
    for (const [test, base] of tests)
      for (const run of runs.all(test, base))
        if (await holds(run)) {
          passing.add(test);
          break;
        }
    return passing;
  } finally {
    db.close();
  }
}

/** A test that failed on the present tree: the runs that would have vouched for it are not to be trusted. */
export async function forgetRuns(dir, tests, tree) {
  if (tests.size === 0 || !existsSync(join(dir, FILE_NAME))) return;
  const db = await open(dir);
  try {
    const holds = judge(db, tree);
    const runs = db.prepare("select id, uses, database, rests from runs where test = ? and base = ?");
    const drop = db.prepare("delete from runs where id = ?");
    for (const [test, base] of tests)
      for (const run of runs.all(test, base)) if (await holds(run)) drop.run(run.id);
  } finally {
    db.close();
  }
}
