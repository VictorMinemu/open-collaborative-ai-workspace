import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startTestDatabase, type TestDatabase } from "./testing";

/**
 * Phase 07.41 (D-04, R-02, R-07; ADR-0115): one copy of the public MCP registry per install. The two global tables
 * carry no organization data, every request may read them, and only the three guarded SECURITY DEFINER writers, which
 * refuse a tenant or user context, may change them (the hourly tick runs with neither). A registry removal is an inert
 * tombstone that keeps the name and registry time, so an older page can never bring the server back.
 */

let tdb: TestDatabase;
/** ocw_migrator: the migrator role (it skips row level security), used to seed and inspect. */
let db: pg.Client;
/** ocw_app: the API's role, no RLS bypass. */
let app: pg.Client;
/** ocw_auth: the identity plane, which never needs the mirror. */
let auth: pg.Client;

const PRIVILEGE = "42501";
const CHECK = "23514";

interface Row {
  name: string;
  version?: string;
  title?: string | null;
  description?: string | null;
  website_url?: string | null;
  remote_type?: string;
  remote_url_template?: string;
  url_variables?: Record<string, unknown>;
  header_inputs?: unknown[];
  status?: "active" | "deprecated" | "deleted";
  updated_at_registry?: string;
  search_text?: string;
  signin_kind?: string;
}

function row(name: string, over: Partial<Row> = {}): Row {
  return {
    name,
    version: "1.0.0",
    title: `Title ${name}`,
    description: "A public server",
    website_url: "https://example.test",
    remote_type: "streamable_http",
    remote_url_template: `https://${name.split("/").at(-1)}.example.test/mcp`,
    url_variables: {},
    header_inputs: [],
    status: "active",
    updated_at_registry: "2026-12-01T00:00:00Z",
    search_text: `${name.split("/").at(-1)} title ${name}`.toLowerCase(),
    ...over,
  };
}

/** Calls the writer as ocw_app with neither a tenant nor a user, as the global tick does. */
async function apply(rows: unknown, client: pg.Client = app): Promise<Record<string, number>> {
  const r = await client.query("select app.mcp_registry_apply($1::jsonb) as counts", [JSON.stringify(rows)]);
  return r.rows[0].counts;
}

async function stored(name: string) {
  return (await db.query("select * from app.mcp_registry_servers where name = $1", [name])).rows[0];
}

async function code(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
    return undefined;
  } catch (e) {
    return (e as { code?: string }).code;
  }
}

/** Runs `fn` as ocw_app inside a transaction with the given settings, then rolls back. */
async function withSettings<T>(settings: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  await app.query("begin");
  try {
    for (const [k, v] of Object.entries(settings)) await app.query("select set_config($1, $2, true)", [k, v]);
    return await fn();
  } finally {
    await app.query("rollback");
  }
}

beforeAll(async () => {
  tdb = await startTestDatabase();
  db = new pg.Client({ connectionString: tdb.migratorUrl });
  await db.connect();
  app = new pg.Client({ connectionString: tdb.appUrl });
  await app.connect();
  auth = new pg.Client({ connectionString: tdb.authUrl });
  await auth.connect();
});

afterAll(async () => {
  await auth?.end();
  await app?.end();
  await db?.end();
  await tdb?.stop();
});

beforeEach(async () => {
  await db.query("delete from app.mcp_registry_servers");
});

describe("Phase 07.41 registry mirror storage", () => {
  it("both tables are global, RLS forced, readable by ocw_app only and writable by nobody directly", async () => {
    const t = await db.query(
      `select c.relname, c.relrowsecurity as rls, c.relforcerowsecurity as force,
              has_table_privilege('ocw_app', c.oid, 'select') as app_select,
              has_table_privilege('ocw_app', c.oid, 'insert,update,delete,truncate,references,trigger') as app_write,
              has_table_privilege('ocw_auth', c.oid, 'select,insert,update,delete,truncate,references,trigger') as auth,
              exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'organization_id'
                       and not a.attisdropped) as org_column,
              array(select polname::text || ':' || polcmd::text || ':' || array_to_string(polroles::regrole[], ',')
                      from pg_policy where polrelid = c.oid order by 1) as policies
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'app' and c.relname in ('mcp_registry_servers', 'mcp_registry_sync') order by 1`,
    );
    expect(t.rows).toEqual([
      {
        relname: "mcp_registry_servers",
        rls: true,
        force: true,
        app_select: true,
        app_write: false,
        auth: false,
        org_column: false,
        policies: ["registry_read:r:ocw_app"],
      },
      {
        relname: "mcp_registry_sync",
        rls: true,
        force: true,
        app_select: true,
        app_write: false,
        auth: false,
        org_column: false,
        policies: ["registry_read:r:ocw_app"],
      },
    ]);
    const pub = await db.query(
      `select count(*)::int as n from information_schema.role_table_grants
        where table_schema = 'app' and table_name in ('mcp_registry_servers', 'mcp_registry_sync')
          and grantee = 'PUBLIC'`,
    );
    expect(pub.rows).toEqual([{ n: 0 }]);
  });

  it("ocw_app reads both tables without a tenant and cannot insert, update, delete or truncate them", async () => {
    expect(await apply([row("io.example/reader")])).toMatchObject({ upserted: 1 });
    expect((await app.query("select name from app.mcp_registry_servers")).rows).toEqual([
      { name: "io.example/reader" },
    ]);
    expect((await app.query("select id from app.mcp_registry_sync")).rows).toEqual([{ id: 1 }]);
    // Also inside a tenant: the rows are public, every organization reads the same copy.
    await withSettings({ "app.organization_id": randomUUID(), "app.user_id": randomUUID() }, async () => {
      expect((await app.query("select count(*)::int as n from app.mcp_registry_servers")).rows).toEqual([
        { n: 1 },
      ]);
    });

    const writes = [
      `insert into app.mcp_registry_servers (name, version, remote_type, remote_url_template, updated_at_registry, search_text)
       values ('io.example/x', '1', 'sse', 'https://x.example.test/sse', now(), 'x')`,
      "update app.mcp_registry_servers set title = 'Changed'",
      "delete from app.mcp_registry_servers",
      "truncate app.mcp_registry_servers",
      "insert into app.mcp_registry_sync (id) values (1)",
      "update app.mcp_registry_sync set last_error_code = 'forged'",
      "delete from app.mcp_registry_sync",
      "truncate app.mcp_registry_sync",
    ];
    for (const q of writes) expect(await code(app.query(q)), q).toBe(PRIVILEGE);
    for (const q of ["select * from app.mcp_registry_servers", "select * from app.mcp_registry_sync"]) {
      expect(await code(auth.query(q)), q).toBe(PRIVILEGE);
    }
    expect((await stored("io.example/reader")).title).toBe("Title io.example/reader");
  });

  it("the writers are SECURITY DEFINER with a fixed search_path, executable by ocw_app only", async () => {
    const f = await db.query(
      `select p.proname, p.prosecdef, p.proconfig, r.rolname as owner,
              has_function_privilege('ocw_app', p.oid, 'execute') as app,
              has_function_privilege('ocw_auth', p.oid, 'execute') as auth,
              exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                       where a.grantee = 0 and a.privilege_type = 'EXECUTE') as public
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace join pg_roles r on r.oid = p.proowner
        where n.nspname = 'app'
          and p.proname in ('mcp_registry_apply', 'mcp_registry_checkpoint', 'mcp_registry_set_signin_kind')
        order by 1`,
    );
    expect(f.rows).toEqual(
      ["mcp_registry_apply", "mcp_registry_checkpoint", "mcp_registry_set_signin_kind"].map((proname) => ({
        proname,
        prosecdef: true,
        proconfig: ["search_path=app, pg_temp"],
        owner: "ocw_migrator",
        app: true,
        auth: false,
        public: false,
      })),
    );
  });

  it("apply refuses a tenant or a user context and writes nothing", async () => {
    for (const settings of [
      { "app.organization_id": randomUUID() } as Record<string, string>,
      { "app.user_id": randomUUID() },
      { "app.organization_id": randomUUID(), "app.user_id": randomUUID() },
    ]) {
      const c = await withSettings(settings, () => code(apply([row("io.example/tenant")])));
      expect(c, JSON.stringify(Object.keys(settings))).toBe(PRIVILEGE);
    }
    expect(await stored("io.example/tenant")).toBeUndefined();
    // An empty setting (what a reset leaves) counts as unset.
    const ok = await withSettings({ "app.organization_id": "", "app.user_id": "" }, () =>
      apply([row("io.example/tenant")]),
    );
    expect(ok).toEqual({ upserted: 1, removed: 0, hidden: 0, skipped: 0 });
  });

  it("apply upserts by name and is idempotent", async () => {
    const rows = [row("io.example/one"), row("io.example/two", { remote_type: "sse" })];
    expect(await apply(rows)).toEqual({ upserted: 2, removed: 0, hidden: 0, skipped: 0 });
    expect(await apply(rows)).toEqual({ upserted: 2, removed: 0, hidden: 0, skipped: 0 });
    const one = await stored("io.example/one");
    expect(one).toMatchObject({
      version: "1.0.0",
      title: "Title io.example/one",
      remote_type: "streamable_http",
      remote_url_template: "https://one.example.test/mcp",
      url_variables: {},
      header_inputs: [],
      status: "active",
      signin_kind: "unknown",
      signin_checked_at: null,
    });
    expect(one.synced_at).toBeInstanceOf(Date);
    expect((await db.query("select count(*)::int as n from app.mcp_registry_servers")).rows).toEqual([
      { n: 2 },
    ]);
  });

  it("upsert is monotonic: an older page changes nothing, the same or a newer one applies", async () => {
    await apply([row("io.example/mono", { updated_at_registry: "2026-12-10T00:00:00Z", version: "2.0.0" })]);
    expect(
      await apply([
        row("io.example/mono", { updated_at_registry: "2026-12-09T00:00:00Z", version: "1.0.0" }),
      ]),
    ).toEqual({ upserted: 0, removed: 0, hidden: 0, skipped: 0 });
    expect((await stored("io.example/mono")).version).toBe("2.0.0");
    // An old deletion does not remove a newer row either.
    expect(
      await apply([
        { name: "io.example/mono", status: "deleted", updated_at_registry: "2026-12-09T00:00:00Z" },
      ]),
    ).toEqual({ upserted: 0, removed: 0, hidden: 0, skipped: 0 });
    expect(await stored("io.example/mono")).toBeDefined();
    await apply([row("io.example/mono", { updated_at_registry: "2026-12-11T00:00:00Z", version: "3.0.0" })]);
    expect((await stored("io.example/mono")).version).toBe("3.0.0");
  });

  it("deleted hides the row behind a tombstone; deprecated is kept as deprecated and counted as hidden", async () => {
    await apply([row("io.example/gone"), row("io.example/old")]);
    expect(
      await apply([
        { name: "io.example/gone", status: "deleted", updated_at_registry: "2026-12-02T00:00:00Z" },
        row("io.example/old", { status: "deprecated", updated_at_registry: "2026-12-02T00:00:00Z" }),
        { name: "io.example/never-seen", status: "deleted", updated_at_registry: "2026-12-02T00:00:00Z" },
      ]),
    ).toEqual({ upserted: 0, removed: 1, hidden: 1, skipped: 0 });
    // The removal keeps only the name and the registry's time; the remote and its text are gone.
    for (const name of ["io.example/gone", "io.example/never-seen"]) {
      expect(await stored(name), name).toMatchObject({
        status: "deleted",
        updated_at_registry: new Date("2026-12-02T00:00:00Z"),
        version: null,
        title: null,
        description: null,
        website_url: null,
        remote_type: null,
        remote_url_template: null,
        url_variables: {},
        header_inputs: [],
        search_text: null,
        signin_kind: "unknown",
        signin_checked_at: null,
      });
    }
    // A tombstone is inert for the API's role: no remote to connect to, nothing a search can match, and the live
    // read (`status <> 'deleted'`) leaves only the deprecated row.
    expect(
      (await app.query("select name, status from app.mcp_registry_servers where status <> 'deleted'")).rows,
    ).toEqual([{ name: "io.example/old", status: "deprecated" }]);
    expect(
      (
        await app.query(
          "select name from app.mcp_registry_servers where search_text ilike '%gone%' or search_text operator(app.%) 'gone' or remote_url_template is not null and name = 'io.example/gone'",
        )
      ).rows,
    ).toEqual([]);
    expect((await stored("io.example/old")).status).toBe("deprecated");
    // A deprecated server first seen as deprecated is stored hidden as well.
    expect(await apply([row("io.example/born-old", { status: "deprecated" })])).toEqual({
      upserted: 0,
      removed: 0,
      hidden: 1,
      skipped: 0,
    });
  });

  it("a deleted server stays deleted and unread when an older or equally old active row arrives", async () => {
    // Seen, then removed at t2; and removed at t2 without ever being seen.
    await apply([row("io.example/moderated", { updated_at_registry: "2026-12-01T00:00:00Z" })]);
    expect(
      await apply([
        { name: "io.example/moderated", status: "deleted", updated_at_registry: "2026-12-02T00:00:00Z" },
        { name: "io.example/unseen", status: "deleted", updated_at_registry: "2026-12-02T00:00:00Z" },
      ]),
    ).toEqual({ upserted: 0, removed: 1, hidden: 0, skipped: 0 });
    // A stale or retried page carries the t1 versions (and a deprecated one): nothing changes, nothing is counted.
    const stale = [
      row("io.example/moderated", { updated_at_registry: "2026-12-01T00:00:00Z" }),
      row("io.example/unseen", { updated_at_registry: "2026-12-01T00:00:00Z", status: "deprecated" }),
    ];
    expect(await apply(stale)).toEqual({ upserted: 0, removed: 0, hidden: 0, skipped: 0 });
    // A tie goes to the removal: the same instant never brings a server back.
    const tie = [
      row("io.example/moderated", { updated_at_registry: "2026-12-02T00:00:00Z" }),
      row("io.example/unseen", { updated_at_registry: "2026-12-02T00:00:00Z" }),
    ];
    expect(await apply(tie)).toEqual({ upserted: 0, removed: 0, hidden: 0, skipped: 0 });
    for (const name of ["io.example/moderated", "io.example/unseen"]) {
      expect(await stored(name), name).toMatchObject({
        status: "deleted",
        updated_at_registry: new Date("2026-12-02T00:00:00Z"),
        remote_url_template: null,
        search_text: null,
      });
    }
    // Out of every read, inside a tenant or not: search (`status = 'active'`, and the text alone), the live read by
    // name, and a raw read by name finds only the inert tombstone with no remote.
    const names = ["io.example/moderated", "io.example/unseen"];
    await withSettings({ "app.organization_id": randomUUID(), "app.user_id": randomUUID() }, async () => {
      for (const q of [
        "select name from app.mcp_registry_servers where status = 'active' and search_text ilike '%example%'",
        "select name from app.mcp_registry_servers where search_text ilike '%moderated%' or search_text ilike '%unseen%'",
        "select name from app.mcp_registry_servers where search_text operator(app.%) 'moderated'",
      ]) {
        expect((await app.query(q)).rows, q).toEqual([]);
      }
      expect(
        (
          await app.query(
            "select name from app.mcp_registry_servers where name = any($1) and status <> 'deleted'",
            [names],
          )
        ).rows,
      ).toEqual([]);
      expect(
        (
          await app.query(
            "select name, status, remote_url_template, version from app.mcp_registry_servers where name = any($1) order by 1",
            [names],
          )
        ).rows,
      ).toEqual(names.map((name) => ({ name, status: "deleted", remote_url_template: null, version: null })));
    });
    // A repeated removal is not counted twice, and an older removal does not move the tombstone back.
    expect(
      await apply([
        { name: "io.example/moderated", status: "deleted", updated_at_registry: "2026-12-02T00:00:00Z" },
        { name: "io.example/unseen", status: "deleted", updated_at_registry: "2026-12-01T00:00:00Z" },
      ]),
    ).toEqual({ upserted: 0, removed: 0, hidden: 0, skipped: 0 });
    expect((await stored("io.example/unseen")).updated_at_registry).toEqual(new Date("2026-12-02T00:00:00Z"));
  });

  it("a newer active row restores a deleted server, with its way in unknown again", async () => {
    await apply([row("io.example/back", { signin_kind: "direct" })]);
    await apply([
      { name: "io.example/back", status: "deleted", updated_at_registry: "2026-12-02T00:00:00Z" },
    ]);
    expect(
      await apply([
        row("io.example/back", { updated_at_registry: "2026-12-03T00:00:00Z", version: "2.0.0" }),
      ]),
    ).toEqual({ upserted: 1, removed: 0, hidden: 0, skipped: 0 });
    expect(await stored("io.example/back")).toMatchObject({
      status: "active",
      version: "2.0.0",
      remote_url_template: "https://back.example.test/mcp",
      search_text: "back title io.example/back",
      updated_at_registry: new Date("2026-12-03T00:00:00Z"),
      signin_kind: "unknown",
      signin_checked_at: null,
    });
    expect((await app.query("select name from app.mcp_registry_servers")).rows).toEqual([
      { name: "io.example/back" },
    ]);
    // A newer deprecated row restores it hidden.
    await apply([
      { name: "io.example/back", status: "deleted", updated_at_registry: "2026-12-04T00:00:00Z" },
    ]);
    expect(
      await apply([
        row("io.example/back", { updated_at_registry: "2026-12-05T00:00:00Z", status: "deprecated" }),
      ]),
    ).toEqual({ upserted: 0, removed: 0, hidden: 1, skipped: 0 });
    expect((await stored("io.example/back")).status).toBe("deprecated");
  });

  it("set_signin_kind only updates the exact stored version and never creates a row", async () => {
    const mark = (args: unknown[], client: pg.Client = app) =>
      client
        .query("select app.mcp_registry_set_signin_kind($1, $2, $3, $4) as updated", args)
        .then((r) => r.rows[0].updated as boolean);
    const at = "2026-12-01T00:00:00Z";

    // Absent: nothing is created.
    expect(await mark(["io.example/absent", "1.0.0", at, "direct"])).toBe(false);
    expect(await stored("io.example/absent")).toBeUndefined();

    await apply([row("io.example/kind")]);
    // A different version, an older or newer registry time, or another name: no change.
    for (const args of [
      ["io.example/kind", "0.9.0", at, "direct"],
      ["io.example/kind", "1.0.0", "2026-11-30T00:00:00Z", "direct"],
      ["io.example/kind", "1.0.0", "2026-12-02T00:00:00Z", "direct"],
      ["io.example/kind2", "1.0.0", at, "direct"],
    ]) {
      expect(await mark(args), JSON.stringify(args)).toBe(false);
    }
    expect(await stored("io.example/kind")).toMatchObject({
      signin_kind: "unknown",
      signin_checked_at: null,
    });
    expect(await stored("io.example/kind2")).toBeUndefined();

    // A deleted server: the tombstone stays a tombstone.
    await apply([{ name: "io.example/kind-gone", status: "deleted", updated_at_registry: at }]);
    expect(await mark(["io.example/kind-gone", null, at, "direct"])).toBe(false);
    expect(await mark(["io.example/kind-gone", "1.0.0", at, "direct"])).toBe(false);
    expect(await stored("io.example/kind-gone")).toMatchObject({ status: "deleted", signin_kind: "unknown" });

    // The exact row: set, with the time it was checked; everything else unchanged.
    const before = await stored("io.example/kind");
    expect(await mark(["io.example/kind", "1.0.0", at, "company_app"])).toBe(true);
    const after = await stored("io.example/kind");
    expect(after.signin_kind).toBe("company_app");
    expect(after.signin_checked_at).toBeInstanceOf(Date);
    expect({ ...after, signin_kind: before.signin_kind, signin_checked_at: null, synced_at: null }).toEqual({
      ...before,
      synced_at: null,
    });
    // Unknown clears the checked time; a closed value is enforced.
    expect(await mark(["io.example/kind", "1.0.0", at, "unknown"])).toBe(true);
    expect(await stored("io.example/kind")).toMatchObject({
      signin_kind: "unknown",
      signin_checked_at: null,
    });
    expect(await code(mark(["io.example/kind", "1.0.0", at, "magic"]))).toBe(CHECK);

    // The same guard as the other writers.
    for (const settings of [
      { "app.organization_id": randomUUID() } as Record<string, string>,
      { "app.user_id": randomUUID() },
    ]) {
      expect(
        await withSettings(settings, () => code(mark(["io.example/kind", "1.0.0", at, "direct"]))),
        JSON.stringify(Object.keys(settings)),
      ).toBe(PRIVILEGE);
    }
    expect(await code(mark(["io.example/kind", "1.0.0", at, "direct"], auth))).toBe(PRIVILEGE);
    expect((await stored("io.example/kind")).signin_kind).toBe("unknown");
    expect((await db.query("select count(*)::int as n from app.mcp_registry_servers")).rows).toEqual([
      { n: 2 },
    ]);
  });

  it("the way in is kept across a same-version refresh, reset by a new version, and set through apply", async () => {
    await apply([row("io.example/way")]);
    expect(await apply([row("io.example/way", { signin_kind: "direct" })])).toMatchObject({ upserted: 1 });
    const marked = await stored("io.example/way");
    expect(marked.signin_kind).toBe("direct");
    expect(marked.signin_checked_at).toBeInstanceOf(Date);
    // The hourly refresh of the same version does not forget it.
    await apply([row("io.example/way")]);
    expect((await stored("io.example/way")).signin_kind).toBe("direct");
    // A new version or address may change the way in: back to unknown.
    await apply([row("io.example/way", { version: "1.1.0", updated_at_registry: "2026-12-03T00:00:00Z" })]);
    expect(await stored("io.example/way")).toMatchObject({ signin_kind: "unknown", signin_checked_at: null });
    expect(await apply([row("io.example/way-bad", { signin_kind: "magic" })])).toMatchObject({ skipped: 1 });
  });

  it("stores templated variables and header names only, and skips any other shape", async () => {
    const templated = row("io.example/tenant-mcp", {
      remote_url_template: "https://{tenant}.example.test/mcp",
      url_variables: {
        tenant: { isRequired: true },
        region: { isRequired: false, choices: ["eu", "us"], default: "eu" },
      },
      header_inputs: [{ name: "X-Api-Key", isSecret: true }],
    });
    expect(await apply([templated])).toEqual({ upserted: 1, removed: 0, hidden: 0, skipped: 0 });
    expect(await stored("io.example/tenant-mcp")).toMatchObject({
      url_variables: templated.url_variables,
      header_inputs: [{ name: "X-Api-Key", isSecret: true }],
    });

    const refused: Row[] = [
      // A header value, a secret or file-path variable and unknown keys never reach the table.
      row("io.example/h-value", {
        header_inputs: [{ name: "Authorization", isSecret: true, value: "Bearer x" }],
      }),
      row("io.example/h-default", { header_inputs: [{ name: "X-Key", isSecret: false, default: "k" }] }),
      row("io.example/v-secret", { url_variables: { token: { isRequired: true, isSecret: true } } }),
      row("io.example/v-path", { url_variables: { dir: { isRequired: true, format: "filepath" } } }),
      row("io.example/v-shape", { url_variables: { tenant: "acme" } }),
      row("io.example/v-required", { url_variables: { tenant: {} } }),
      row("io.example/v-choices", {
        url_variables: {
          tenant: { isRequired: true, choices: Array.from({ length: 21 }, (_, i) => `c${i}`) },
        },
      }),
      row("io.example/v-name", { url_variables: { "bad name": { isRequired: true } } }),
      row("io.example/h-name", { header_inputs: [{ name: "Bad Header", isSecret: true }] }),
      row("io.example/h-shape", { header_inputs: ["X-Key"] }),
      // Closed enums and required fields.
      row("io.example/type", { remote_type: "stdio" }),
      row("io.example/status", { status: "active-ish" as "active" }),
      row("io.example/url", { remote_url_template: "ftp://x.example.test" }),
      row("io.example/date", { updated_at_registry: "not a date" }),
      { name: "io.example/missing" },
    ];
    expect(await apply([...refused, row("io.example/fine")])).toEqual({
      upserted: 1,
      removed: 0,
      hidden: 0,
      skipped: refused.length,
    });
    const names = (await db.query("select name from app.mcp_registry_servers order by 1")).rows.map(
      (r) => r.name,
    );
    expect(names).toEqual(["io.example/fine", "io.example/tenant-mcp"]);
  });

  it("column limits are CHECKs, and apply skips and counts rows beyond them", async () => {
    const vars = (n: number) =>
      Object.fromEntries(Array.from({ length: n }, (_, i) => [`v${i}`, { isRequired: false }]));
    const headers = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ name: `X-H${i}`, isSecret: false }));
    const atLimit = [
      row(`io.example/${"n".repeat(200 - "io.example/".length)}`, { title: "Long name" }),
      row("io.example/title", { title: "t".repeat(200) }),
      row("io.example/desc", { description: "d".repeat(1000) }),
      row("io.example/url", { remote_url_template: `https://u.example.test/${"p".repeat(2048 - 23)}` }),
      row("io.example/vars", { url_variables: vars(16) }),
      row("io.example/headers", { header_inputs: headers(8) }),
    ];
    const beyond = [
      row(`io.example/${"n".repeat(201 - "io.example/".length)}`, { title: "Long name" }),
      row("io.example/title2", { title: "t".repeat(201) }),
      row("io.example/desc2", { description: "d".repeat(1001) }),
      row("io.example/url2", { remote_url_template: `https://u.example.test/${"p".repeat(2049 - 23)}` }),
      row("io.example/vars2", { url_variables: vars(17) }),
      row("io.example/headers2", { header_inputs: headers(9) }),
    ];
    expect(atLimit.map((r) => r.remote_url_template?.length ?? 0).at(3)).toBe(2048);
    expect(await apply([...atLimit, ...beyond])).toEqual({
      upserted: atLimit.length,
      removed: 0,
      hidden: 0,
      skipped: beyond.length,
    });

    // The CHECKs themselves refuse the same rows, whoever writes them.
    const insert = (r: Row) =>
      db.query(
        `insert into app.mcp_registry_servers (name, version, title, description, remote_type, remote_url_template,
           url_variables, header_inputs, updated_at_registry, search_text)
         values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, $10)`,
        [
          r.name,
          r.version,
          r.title,
          r.description,
          r.remote_type,
          r.remote_url_template,
          JSON.stringify(r.url_variables),
          JSON.stringify(r.header_inputs),
          r.updated_at_registry,
          r.search_text,
        ],
      );
    for (const r of beyond) expect(await code(insert(r)), r.name).toBe(CHECK);
    expect(
      await code(
        insert(row("io.example/hv", { header_inputs: [{ name: "X-K", isSecret: true, value: "v" }] })),
      ),
    ).toBe(CHECK);
    expect(
      await code(
        insert(row("io.example/vs", { url_variables: { t: { isRequired: true, isSecret: true } } })),
      ),
    ).toBe(CHECK);
  });

  it("apply takes at most 500 rows per call and only a JSON array", async () => {
    const many = Array.from({ length: 501 }, (_, i) => row(`io.example/batch-${i}`));
    expect(await code(apply(many))).toBe("22023");
    expect(await code(apply({ name: "io.example/object" }))).toBe("22023");
    expect((await db.query("select count(*)::int as n from app.mcp_registry_servers")).rows).toEqual([
      { n: 0 },
    ]);
    expect(await apply(many.slice(0, 500))).toMatchObject({ upserted: 500, skipped: 0 });
    expect(await apply([])).toEqual({ upserted: 0, removed: 0, hidden: 0, skipped: 0 });
  });

  it("checkpoint updates the singleton under the same guard and a closed error code", async () => {
    const cp = (args: unknown[], client: pg.Client = app) =>
      client.query("select app.mcp_registry_checkpoint($1, $2, $3, $4, $5)", args);
    const contexts: Record<string, string>[] = [
      { "app.organization_id": randomUUID() },
      { "app.user_id": randomUUID() },
    ];
    for (const settings of contexts) {
      expect(
        await withSettings(settings, () => code(cp([null, "2026-12-01T00:00:00Z", "c1", null, null]))),
      ).toBe(PRIVILEGE);
    }
    expect((await db.query("select pending_cursor from app.mcp_registry_sync")).rows).toEqual([
      { pending_cursor: null },
    ]);

    await cp([null, "2026-12-01T00:00:00Z", "cursor-2", null, null]);
    expect((await app.query("select * from app.mcp_registry_sync")).rows).toEqual([
      expect.objectContaining({
        id: 1,
        checkpoint: null,
        pending_since: new Date("2026-12-01T00:00:00Z"),
        pending_cursor: "cursor-2",
        last_ok_at: null,
        last_error_code: null,
      }),
    ]);
    await cp(["2026-12-01T00:00:00Z", null, null, "2026-12-01T00:05:00Z", null]);
    expect(
      (await app.query("select checkpoint, pending_cursor, last_ok_at from app.mcp_registry_sync")).rows,
    ).toEqual([
      {
        checkpoint: new Date("2026-12-01T00:00:00Z"),
        pending_cursor: null,
        last_ok_at: new Date("2026-12-01T00:05:00Z"),
      },
    ]);
    await cp(["2026-12-01T00:00:00Z", null, null, "2026-12-01T00:05:00Z", "upstream_error"]);
    expect((await app.query("select last_error_code from app.mcp_registry_sync")).rows).toEqual([
      { last_error_code: "upstream_error" },
    ]);
    for (const bad of ["Upstream", "has space", "x".repeat(41), "", "a-b"]) {
      expect(await code(cp([null, null, null, null, bad])), bad).toBe(CHECK);
    }
    expect(await code(cp([null, null, "c".repeat(513), null, null]))).toBe(CHECK);
    expect((await db.query("select count(*)::int as n from app.mcp_registry_sync")).rows).toEqual([{ n: 1 }]);
    expect(await code(db.query("insert into app.mcp_registry_sync (id) values (2)"))).toBe(CHECK);
  });

  it("a trigram search on search_text uses the GIN index at 2,000 rows", async () => {
    const words = ["gmail", "calendar", "notion", "linear", "github", "slack", "drive", "jira"];
    for (let page = 0; page < 4; page++) {
      const rows = Array.from({ length: 500 }, (_, i) => {
        const n = page * 500 + i;
        const word = `${words[n % words.length]}${n}`;
        return row(`io.example/${word}`, { search_text: `${word} server ${n}` });
      });
      expect(await apply(rows)).toMatchObject({ upserted: 500 });
    }
    // VACUUM flushes the GIN pending list, which otherwise dominates the index's estimated cost.
    await db.query("vacuum analyze app.mcp_registry_servers");
    const index = await db.query(
      `select indexdef from pg_indexes where schemaname = 'app' and tablename = 'mcp_registry_servers'
          and indexname = 'mcp_registry_servers_search_trgm'`,
    );
    expect(index.rows[0]?.indexdef).toMatch(/USING gin \(search_text app\.gin_trgm_ops\)/);
    const explain = async (where: string) =>
      (await app.query(`explain select name from app.mcp_registry_servers where ${where}`)).rows
        .map((r) => r["QUERY PLAN"])
        .join("\n");
    // As ocw_app, under RLS: a substring search picks the index on its own at 2,000 rows.
    expect(await explain("search_text ilike '%notion42%'")).toContain(
      "Bitmap Index Scan on mcp_registry_servers_search_trgm",
    );
    // The similarity operator is served by the same index. At 2,000 short rows the planner rightly prefers reading the
    // whole table for it (its default 1% selectivity); with the sequential scan priced out it takes the index.
    await app.query("begin");
    try {
      await app.query("set local enable_seqscan = off");
      expect(await explain("search_text operator(app.%) 'notion42'")).toContain(
        "Bitmap Index Scan on mcp_registry_servers_search_trgm",
      );
    } finally {
      await app.query("rollback");
    }
    const hits = await app.query(
      "select name from app.mcp_registry_servers where search_text operator(app.%) 'notion42' order by app.similarity(search_text, 'notion42') desc, name limit 3",
    );
    expect(hits.rows.map((r) => r.name)).toContain("io.example/notion42");
    const sub = await app.query(
      "select name from app.mcp_registry_servers where search_text ilike '%notion42%'",
    );
    expect(sub.rows.map((r) => r.name).sort()).toEqual(["io.example/notion42", "io.example/notion426"]);
  });

  it("the switch for members' registry installs exists and is on for every organization", async () => {
    const col = await db.query(
      `select is_nullable, column_default from information_schema.columns
        where table_schema = 'app' and table_name = 'bot_policies' and column_name = 'member_registry_installs'`,
    );
    expect(col.rows).toEqual([{ is_nullable: "NO", column_default: "true" }]);
    const org = randomUUID();
    await db.query("insert into auth.organization (id, name, slug) values ($1, 'O', $2)", [org, `o-${org}`]);
    await db.query("insert into app.bot_policies (organization_id) values ($1)", [org]);
    expect(
      (
        await db.query("select member_registry_installs from app.bot_policies where organization_id = $1", [
          org,
        ])
      ).rows,
    ).toEqual([{ member_registry_installs: true }]);
  });
});
