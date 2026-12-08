import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDatabase, type TestDatabase } from "./testing";

/**
 * Phase 07.18.1 (D-02, D-03, D-08, D-10; ADR-0055): the storage of the model proxy. The additive `model_proxy`
 * migration adds the `server_chatgpt` pool kind (a ChatGPT sign-in the server holds, sealed like a pool token),
 * `app.devices.model_proxy_version` (the device's proxy capability) and the `work_zone` usage shape on
 * `app.ai_usage_records` (one append-only row per upstream generation of a proxied Work Zone request). Seeded and checked
 * as ocw_migrator on a fresh database; tenant isolation, the append-only revokes and the keep-alive lister's grants are
 * proven as ocw_app. N-1 inserts (07.18 columns and kinds only) keep working.
 */

let tdb: TestDatabase;
let db: pg.Client;
let app: pg.Client;

type Q = pg.Client["query"];

const DAY = 86_400_000;
const HOUR = 3_600_000;
const NOW = new Date("2026-12-08T12:00:00.000Z");
const at = (offsetMs: number) => new Date(NOW.getTime() + offsetMs).toISOString();

interface Org {
  id: string;
  user: string;
  device: string;
}

async function seedOrg(): Promise<Org> {
  const id = randomUUID();
  await db.query("insert into auth.organization (id, name, slug) values ($1, 'O', $2)", [id, `o-${id}`]);
  const user = randomUUID();
  await db.query("insert into auth.user (id, name, email) values ($1, 'P', $2)", [
    user,
    `${user}@proxy.test`,
  ]);
  await db.query(
    "insert into app.org_members (organization_id, user_id, display_name, role) values ($1, $2, 'P', 'admin')",
    [id, user],
  );
  const device = randomUUID();
  await db.query(
    "insert into app.devices (id, organization_id, owner_user_id, name, platform, token_hash) values ($1, $2, $3, 'laptop', 'linux', $4)",
    [device, id, user, `tok-${device}`],
  );
  return { id, user, device };
}

/** Inserts one row into `table` (`cols` as given; `undefined` leaves a column to its default) as `q`. */
async function insert(table: string, cols: Record<string, unknown>, q: Q = db.query.bind(db) as Q) {
  const set = Object.entries(cols).filter(([, v]) => v !== undefined);
  return q(
    `insert into ${table} (${set.map(([k]) => k).join(", ")}) values (${set.map((_, i) => `$${i + 1}`).join(", ")}) returning id`,
    set.map(([, v]) => v),
  );
}

async function poolSecret(o: Org, provider: string): Promise<string> {
  const id = randomUUID();
  await db.query(
    "insert into app.secrets (id, organization_id, name, kind, provider, ciphertext, iv, tag) values ($1, $2, 'pool token', 'pool_token', $3, 'c', 'i', 't')",
    [id, o.id, provider],
  );
  return id;
}

async function account(o: Org, cols: Record<string, unknown>): Promise<string> {
  const res = await insert("app.account_pool_accounts", {
    id: randomUUID(),
    organization_id: o.id,
    label: "Work",
    ...cols,
  });
  return res.rows[0].id as string;
}

/** A server-held ChatGPT account of `o` with its own sealed secret (`cols` override). */
const serverAccount = async (o: Org, cols: Record<string, unknown> = {}) =>
  account(o, {
    provider: "chatgpt",
    kind: "server_chatgpt",
    secret_id: await poolSecret(o, "chatgpt"),
    ...cols,
  });

const tokenAccount = async (o: Org, cols: Record<string, unknown> = {}) =>
  account(o, { provider: "claude", kind: "token", secret_id: await poolSecret(o, "claude"), ...cols });

const cellAccount = (o: Org, cols: Record<string, unknown> = {}) =>
  account(o, {
    provider: "chatgpt",
    kind: "cell_profile",
    cell_profile_id: `openai:pool-${randomUUID()}`,
    ...cols,
  });

const slotAccount = (o: Org, cols: Record<string, unknown> = {}) =>
  account(o, {
    provider: "chatgpt",
    kind: "device_slot",
    device_id: o.device,
    slot_id: randomUUID(),
    ...cols,
  });

/** One usage row of `o` (a `work_zone` record unless `cols` say otherwise), as `q`. */
async function usage(o: Org, cols: Record<string, unknown>, q?: Q): Promise<string> {
  const res = await insert(
    "app.ai_usage_records",
    {
      id: randomUUID(),
      organization_id: o.id,
      requester_user_id: o.user,
      provider: "anthropic",
      model_id: "claude-sonnet",
      input_tokens: 10,
      output_tokens: 5,
      ...cols,
    },
    q,
  );
  return res.rows[0].id as string;
}

const workZoneUsage = (o: Org, cols: Record<string, unknown> = {}, q?: Q) =>
  usage(
    o,
    {
      kind: "work_zone",
      backend: "pool_claude",
      subject_id: randomUUID(),
      work_session_id: randomUUID(),
      pool_account_id: randomUUID(),
      ...cols,
    },
    q,
  );

async function refused(p: Promise<unknown>, constraint: string): Promise<void> {
  await expect(p, constraint).rejects.toMatchObject({ constraint });
}

/** Runs `fn` as ocw_app with withTenant()'s two settings; rolled back. */
async function as<T>(o: Org, fn: (q: Q) => Promise<T>): Promise<T> {
  await app.query("begin");
  try {
    await app.query(
      "select set_config('app.organization_id', $1, true), set_config('app.user_id', $2, true)",
      [o.id, o.user],
    );
    return await fn(app.query.bind(app) as Q);
  } finally {
    await app.query("rollback");
  }
}

let A: Org;
let B: Org;

beforeAll(async () => {
  tdb = await startTestDatabase();
  db = new pg.Client({ connectionString: tdb.migratorUrl });
  app = new pg.Client({ connectionString: tdb.appUrl });
  await db.connect();
  await app.connect();
  A = await seedOrg();
  B = await seedOrg();
});

afterAll(async () => {
  await db?.end();
  await app?.end();
  await tdb?.stop();
});

describe("server_chatgpt pool accounts (07.18.1 D-03, D-08)", () => {
  it("takes a ChatGPT account with a sealed secret and no device, slot or cell profile", async () => {
    const id = await serverAccount(A);
    const row = await db.query("select kind, provider from app.account_pool_accounts where id = $1", [id]);
    expect(row.rows[0]).toEqual({ kind: "server_chatgpt", provider: "chatgpt" });
  });

  it("refuses any other shape by the shape check", async () => {
    const shape = "account_pool_accounts_shape_ck";
    await refused(serverAccount(A, { provider: "claude" }), shape);
    await refused(serverAccount(A, { device_id: A.device }), shape);
    await refused(serverAccount(A, { slot_id: randomUUID() }), shape);
    await refused(serverAccount(A, { cell_profile_id: "openai:x" }), shape);
    await refused(serverAccount(A, { secret_id: null }), shape);
  });

  it("a removed account may have lost its secret", async () => {
    const id = await serverAccount(A, { secret_id: null, removed_at: at(-DAY) });
    expect(id).toBeTruthy();
  });

  it("an unknown kind is still refused by the kind check", async () => {
    await refused(
      account(A, { provider: "chatgpt", kind: "server_claude", secret_id: await poolSecret(A, "chatgpt") }),
      "account_pool_accounts_kind_ck",
    );
  });

  it("an N-1 insert (07.18 columns, kind token) still succeeds", async () => {
    const res = await db.query(
      "insert into app.account_pool_accounts (organization_id, provider, kind, label, secret_id) values ($1, 'claude', 'token', 'Old', $2) returning id",
      [A.id, await poolSecret(A, "claude")],
    );
    expect(res.rowCount).toBe(1);
  });

  it("is invisible to another organization's tenant", async () => {
    const id = await serverAccount(B);
    const own = await as(B, (q) =>
      q("select count(*)::int as n from app.account_pool_accounts where id = $1", [id]),
    );
    expect(own.rows[0].n).toBe(1);
    const cross = await as(A, (q) =>
      q("select count(*)::int as n from app.account_pool_accounts where id = $1", [id]),
    );
    expect(cross.rows[0].n).toBe(0);
  });
});

describe("devices.model_proxy_version (07.18.1 D-02)", () => {
  it("is a nullable integer, null for an N-1 insert", async () => {
    const col = await db.query(
      `select data_type, is_nullable, column_default from information_schema.columns
        where table_schema = 'app' and table_name = 'devices' and column_name = 'model_proxy_version'`,
    );
    expect(col.rows).toEqual([{ data_type: "integer", is_nullable: "YES", column_default: null }]);
    const row = await db.query("select model_proxy_version from app.devices where id = $1", [A.device]);
    expect(row.rows[0].model_proxy_version).toBeNull();
  });

  it("accepts 1..100 and refuses the rest by its check", async () => {
    await db.query("update app.devices set model_proxy_version = 1 where id = $1", [A.device]);
    await db.query("update app.devices set model_proxy_version = 100 where id = $1", [A.device]);
    for (const v of [0, 101]) {
      await refused(
        db.query("update app.devices set model_proxy_version = $2 where id = $1", [A.device, v]),
        "devices_model_proxy_version_ck",
      );
    }
    await db.query("update app.devices set model_proxy_version = null where id = $1", [A.device]);
  });
});

describe("work_zone usage records (07.18.1 D-10)", () => {
  it("adds work_session_id and pool_account_id as nullable uuids and the work session index", async () => {
    const cols = await db.query(
      `select column_name, data_type, is_nullable from information_schema.columns
        where table_schema = 'app' and table_name = 'ai_usage_records'
          and column_name in ('work_session_id', 'pool_account_id') order by column_name`,
    );
    expect(cols.rows).toEqual([
      { column_name: "pool_account_id", data_type: "uuid", is_nullable: "YES" },
      { column_name: "work_session_id", data_type: "uuid", is_nullable: "YES" },
    ]);
    const idx = await db.query(
      "select indexdef from pg_indexes where schemaname = 'app' and indexname = 'ai_usage_records_work_session_idx'",
    );
    expect(idx.rows[0]?.indexdef).toContain("(organization_id, work_session_id, created_at)");
  });

  it("takes a work_zone row with a subject and a work session, and refuses the wrong shapes", async () => {
    expect(await workZoneUsage(A)).toBeTruthy();
    const kind = "ai_usage_records_kind_check";
    await refused(workZoneUsage(A, { work_session_id: null }), kind);
    await refused(workZoneUsage(A, { subject_id: null }), kind);
    await refused(workZoneUsage(A, { generation_id: randomUUID() }), kind);
    await refused(workZoneUsage(A, { conversation_id: randomUUID() }), kind);
  });

  it("a chat row as today (N-1, no new columns) still succeeds", async () => {
    const id = await usage(A, {
      kind: "chat",
      backend: "org_key",
      generation_id: randomUUID(),
      conversation_id: randomUUID(),
    });
    expect(id).toBeTruthy();
  });

  it("is append-only for the app role", async () => {
    const id = await workZoneUsage(A);
    const denied = { code: "42501" };
    await expect(
      as(A, (q) => q("update app.ai_usage_records set input_tokens = 0 where id = $1", [id])),
    ).rejects.toMatchObject(denied);
    await expect(
      as(A, (q) => q("delete from app.ai_usage_records where id = $1", [id])),
    ).rejects.toMatchObject(denied);
    // The app role writes its own organization's row inside its tenant.
    const written = await as(A, (q) => workZoneUsage(A, {}, q));
    expect(written).toBeTruthy();
  });
});

describe("app.due_server_chatgpt_accounts (07.18.1 D-03, ADR-0048)", () => {
  const expected: { id: string; organization_id: string }[] = [];

  beforeAll(async () => {
    // A fresh pair of organizations so earlier fixtures never show up.
    const C = await seedOrg();
    const D = await seedOrg();
    const idle = await serverAccount(C, {
      last_refresh_at: at(-4 * DAY),
      credential_expires_at: at(5 * DAY),
    });
    const expiring = await serverAccount(D, {
      last_refresh_at: at(-HOUR),
      credential_expires_at: at(2 * HOUR),
    });
    const never = await serverAccount(D, { created_at: at(-10 * DAY), credential_expires_at: at(5 * DAY) });
    // Not due: fresh, removed, disabled, needs a sign-in; and other kinds that would otherwise match.
    await serverAccount(C, { last_refresh_at: at(-HOUR), credential_expires_at: at(5 * DAY) });
    await serverAccount(C, { secret_id: null, removed_at: at(-DAY), last_refresh_at: at(-10 * DAY) });
    await serverAccount(D, { enabled: false, last_refresh_at: at(-10 * DAY) });
    await serverAccount(D, {
      credential_state: "needs_sign_in",
      needs_sign_in_reason: "refresh_failed",
      last_refresh_at: at(-10 * DAY),
    });
    await tokenAccount(C, { last_refresh_at: at(-10 * DAY), credential_expires_at: at(HOUR) });
    await cellAccount(C, { last_refresh_at: at(-10 * DAY), credential_expires_at: at(HOUR) });
    await slotAccount(D, { last_refresh_at: at(-10 * DAY) });
    // Oldest first: never refreshed (created 10 days ago), idle 4 days, refreshed an hour ago but expiring.
    expected.push(
      { id: never, organization_id: D.id },
      { id: idle, organization_id: C.id },
      { id: expiring, organization_id: D.id },
    );
  });

  const list = async (limit = 100) =>
    (await app.query("select * from app.due_server_chatgpt_accounts($1, $2)", [limit, NOW.toISOString()]))
      .rows;

  it("lists only live, enabled, ok server_chatgpt accounts idle 3 days or expiring within 24 h, ids only", async () => {
    const rows = (await list()).filter((r) => expected.some((e) => e.organization_id === r.organization_id));
    expect(rows).toEqual(expected);
    expect(Object.keys(rows[0] ?? {})).toEqual(["id", "organization_id"]);
  });

  it("clamps the limit to 1..1000", async () => {
    expect(await list(0)).toHaveLength(1);
  });

  it("only ocw_app may execute it: SECURITY DEFINER, fixed search_path, no PUBLIC execute", async () => {
    const r = await db.query(
      `select p.prosecdef as definer, p.proconfig as config,
              has_function_privilege('ocw_app', $1::regprocedure, 'EXECUTE') as app_exec,
              exists (select 1 from aclexplode(p.proacl) a where a.grantee = 0 and a.privilege_type = 'EXECUTE') as public_exec
         from pg_proc p where p.oid = $1::regprocedure`,
      ["app.due_server_chatgpt_accounts(integer, timestamptz)"],
    );
    expect(r.rows[0]).toEqual({
      definer: true,
      config: ["search_path=pg_catalog, pg_temp"],
      app_exec: true,
      public_exec: false,
    });
  });
});
