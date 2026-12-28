// The recorded runs of `used-code.mjs`, kept in one SQLite file for every worktree beside the other passes.
// A run is one pass of one test file: a `base` (everything a pass rests on besides modules: toolchain, lockfile, DB,
// fixtures) and, per module it loaded, what it used of it. A run still holds when its base is the same and every module
// is unchanged or changed only where the run did not look. Any doubt or error means: run the test.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { analyzeModule, digestOf, mapRan, readScript, usedFacts } from "./used-code.mjs";

const FILE_NAME = "used-v1.sqlite";
const RUNS_PER_TEST = 6;
const MAX_USES = 400_000;

/** Modules weighed part by part. The rest counts as a whole: tests, plain JavaScript, and `packages/db` (in `base`). */
const weighed = (file) =>
  /^(?:apps\/api|packages)\/.*\.ts$/.test(file) &&
  !file.startsWith("packages/db/") &&
  !file.includes(".test.");

async function open(dir) {
  // Only here: importing it prints a warning in some Node versions, and most callers never need it.
  const { DatabaseSync } = await import("node:sqlite");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(dir, FILE_NAME));
  db.exec(`pragma busy_timeout = 30000; pragma journal_mode = wal; pragma synchronous = normal;
    create table if not exists uses (id integer primary key, sig text not null unique, file text not null,
      hash text not null, body text not null);
    create table if not exists runs (id integer primary key, test text not null, base text not null,
      uses blob not null, unique (test, base, uses));`);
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

const idsOf = (blob) => new Int32Array(blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength));

/**
 * Turns what the recorder wrote into runs. `tests`: test file → base, only files that passed on the present tree.
 * `tree`: `{ read(file), hash(file), resolve(file, specifier) }`. `memory`: a Map to pass again for the same
 * `recordedDir`. Returns the tests whose run was stored.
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
      const seeds = files.filter((f) => name.test(f)).map((f) => load(f).modules);
      fixtures.set(key, seeds.length > 0 ? seeds.flat() : null);
    }
    return fixtures.get(key);
  };

  const db = await open(dir);
  try {
    const find = db.prepare("select id from uses where sig = ?");
    const addUse = db.prepare("insert into uses (sig, file, hash, body) values (?, ?, ?, ?)");
    const addRun = db.prepare("insert or ignore into runs (test, base, uses) values (?, ?, ?)");
    const trim = db.prepare(
      "delete from runs where test = ? and id not in (select id from runs where test = ? order by id desc limit ?)",
    );
    for (const [test, base] of tests) {
      const name = `test-${createHash("sha256").update(test).digest("hex")}.json`;
      if (!files.includes(name)) continue;
      const record = load(name);
      const seeds = record.fixtures.map(seedOf);
      if (seeds.includes(null)) continue; // a fixture of unknown origin
      const all = [...record.modules, ...seeds.flat()];
      if (all.some((m) => tree.hash(m.file) !== m.hash)) continue; // edited since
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
        addRun.run(test, base, blob);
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

  return async (ids) => {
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
    return true;
  };
}

/** The tests of `tests` (test file → base) that some recorded run still vouches for. */
export async function testsStillPassing(dir, tests, tree) {
  const passing = new Set();
  if (tests.size === 0 || !existsSync(join(dir, FILE_NAME))) return passing;
  const db = await open(dir);
  try {
    const holds = judge(db, tree);
    const runs = db.prepare("select uses from runs where test = ? and base = ? order by id desc");
    for (const [test, base] of tests)
      for (const { uses } of runs.all(test, base))
        if (await holds(idsOf(uses))) {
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
    const runs = db.prepare("select id, uses from runs where test = ? and base = ?");
    const drop = db.prepare("delete from runs where id = ?");
    for (const [test, base] of tests)
      for (const { id, uses } of runs.all(test, base)) if (await holds(idsOf(uses))) drop.run(id);
  } finally {
    db.close();
  }
}
