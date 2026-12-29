// What PostgreSQL saw a test do in its own databases, for `../used-database.mjs`: the statements it ran, those inside
// functions included (`pg_stat_statements`), the functions it called and the tables it touched (statistics views). None
// of them has a statement that failed, so those are taken from the `pg` client.
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import {
  dottedNames,
  emptyUse,
  isForeignKeyCheck,
  mergeUses,
  plainUse,
  readDatabase,
  readsDefinitions,
  setsSearchPath,
} from "../used-database.mjs";

/** Settings of the shared test servers while recording. */
export const RECORDING_SETTINGS = [
  "shared_preload_libraries=pg_stat_statements",
  "pg_stat_statements.track=all",
  "pg_stat_statements.max=20000",
  "track_functions=all",
];

const DB_PACKAGE = new URL("../../packages/db/package.json", import.meta.url);

/** Runs `run` with a connection to `url`. */
async function connected(pg, url, run) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}
const besideOf = (url) => Object.assign(new URL(url), { pathname: "/postgres" }).href;

/** Makes a shared test server ready for recording; `outDir`: also keeps the definitions of its migrated database. */
export async function prepareServer(url, outDir) {
  const pg = createRequire(DB_PACKAGE)("pg");
  await connected(pg, besideOf(url), async (client) => {
    await client.query("create extension pg_stat_statements");
    await client.query("select pg_stat_statements_reset()"); // the migrations alone are over 7,000 statements
  });
  if (outDir)
    writeFileSync(join(outDir, "database.json"), JSON.stringify(await connected(pg, url, readDatabase)));
}

export class DatabaseRecorder {
  #pg;
  /** Each database this test connected to, by port and name: its use, whether it was read, and why something was missed. */
  #databases = new Map();
  #unwatch = [];

  constructor(root) {
    const fromDb = createRequire(join(root, "packages/db/package.json"));
    const fromBoss = createRequire(fromDb.resolve("pg-boss"));
    const fromApi = createRequire(join(root, "apps/api/package.json"));
    this.#pg = fromDb("pg");
    for (const pg of new Set([this.#pg, fromBoss("pg"), fromApi("pg")])) this.#watch(pg.Client.prototype);
  }

  /** Follows the `pg` client's own bookkeeping. `pg` is pinned; should it change, recording stops with an error. */
  #watch(client) {
    const { connect, _handleErrorMessage, _errorAllQueries, _getActiveQuery } = client;
    for (const f of [connect, _handleErrorMessage, _errorAllQueries, _getActiveQuery])
      if (typeof f !== "function") throw new Error("this version of pg cannot be recorded");
    this.#unwatch.push(() => Object.assign(client, { connect, _handleErrorMessage, _errorAllQueries }));
    const recorder = this;
    const failed = (client) => {
      const query = client._getActiveQuery();
      if (!query) return;
      const into = recorder.#of(client.port, client.database);
      if (typeof query.text === "string") recorder.#statement(into, query.text, "failed");
      else into.lost = "a failed statement without text";
    };
    client.connect = function (...args) {
      recorder.#of(this.port, this.database);
      return connect.apply(this, args);
    };
    client._handleErrorMessage = function (...args) {
      failed(this);
      return _handleErrorMessage.apply(this, args);
    };
    client._errorAllQueries = function (...args) {
      failed(this);
      return _errorAllQueries.apply(this, args);
    };
  }

  #of(port, name) {
    const key = `${port}/${name}`;
    if (!this.#databases.has(key))
      this.#databases.set(key, { use: emptyUse(), read: name === "postgres", lost: null });
    return this.#databases.get(key);
  }

  #statement(into, sql, kind) {
    if (setsSearchPath(sql)) into.lost = "search_path";
    if (readsDefinitions(sql)) into.use.definitions = true;
    const names = into.use[kind === "failed" ? "failed" : isForeignKeyCheck(sql) ? "checked" : "named"];
    for (const name of dottedNames(sql)) names.add(name);
  }

  /** Reads what happened in the database at `url`, whose test is done with it, and ends its connections. */
  async read(url) {
    const { port, pathname } = new URL(url);
    const name = decodeURIComponent(pathname.slice(1));
    const into = this.#of(port, name);
    if (into.read) return;
    const open = (at, run) =>
      connected(this.#pg, at, (client) => run(async (sql, values) => (await client.query(sql, values)).rows));
    try {
      const statements = await open(besideOf(url), async (query) => {
        // A connection hands in its statistics when it ends.
        const others = "from pg_stat_activity where datname = $1 and backend_type = 'client backend'";
        await query(`select pg_terminate_backend(pid) ${others}`, [name]);
        for (let i = 0; (await query(`select 1 ${others}`, [name])).length > 0; i++) {
          if (i > 2000) throw new Error("a connection does not end");
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        const [{ dealloc }] = await query("select dealloc from pg_stat_statements_info");
        const [{ oid }] = await query("select oid from pg_database where datname = $1", [name]);
        const rows = await query("select distinct query from pg_stat_statements(true) where dbid = $1", [
          oid,
        ]);
        // Everything, unless this test still uses another database: what is left over would fill it up during a run, and
        // then PostgreSQL drops statements of every later test on this server.
        const more = [...this.#databases.values()].some((other) => other !== into && !other.read);
        await query("select pg_stat_statements_reset(0, $1, 0)", [more ? oid : 0]);
        if (Number(dealloc) > 0) throw new Error("PostgreSQL dropped statements");
        return rows;
      });
      for (const { query } of statements) {
        if (typeof query !== "string") throw new Error("a statement without text");
        this.#statement(into, query);
      }
      await open(url, async (query) => {
        for (const { name } of await query(
          "select schemaname || '.' || funcname as name from pg_stat_user_functions where calls > 0",
        ))
          into.use.called.add(name);
        for (const { name } of await query(
          `select schemaname || '.' || relname as name from pg_stat_user_tables
            where coalesce(seq_scan, 0) + coalesce(idx_scan, 0) + n_tup_ins + n_tup_upd + n_tup_del > 0`,
        ))
          into.use.touched.add(name);
      });
      into.read = true;
    } catch (error) {
      into.lost = error.message;
    }
  }

  stop() {
    for (const unwatch of this.#unwatch) unwatch();
  }

  /** What was used of the database at `url` (of all without it), or why that is not known. */
  used(url) {
    const at = url && new URL(url);
    const all = at
      ? [this.#of(at.port, decodeURIComponent(at.pathname.slice(1)))]
      : [...this.#databases.values()];
    const missed = all
      .map((d) => d.lost ?? (d.read ? null : "a database outside the shared servers"))
      .find(Boolean);
    return missed ? { database: null, missed } : { database: mergeUses(all.map((d) => plainUse(d.use))) };
  }
}
