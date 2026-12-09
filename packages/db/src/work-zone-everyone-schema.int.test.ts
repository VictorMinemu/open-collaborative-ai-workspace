import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDatabase, type TestDatabase } from "./testing";

/**
 * Phase 07.22 (D-04, D-06, D-07, D-08, D-14, D-17, D-21; ADR-0058): Work Zone for everyone storage. A fresh database
 * with every migration and post-migrate applied: the two new tables (`app.work_project_creations`, the name
 * reservation of a project the device has not created yet; `app.invitation_units`, the unit an invitation joins), the
 * device capability and toggle, the organization's allowed clone hosts and the project archive columns, their named
 * checks and uniqueness, then as `ocw_app` the tenant policy and the requester-only policy on creations. Every name is
 * fictional.
 */

let tdb: TestDatabase;
let db: pg.Client;
let app: pg.Client;

type Q = (text: string, values?: unknown[]) => Promise<pg.QueryResult>;

const ORG_A = randomUUID();
const ORG_B = randomUUID();
/** Members U and V of org A, member W of org B. */
const U = randomUUID();
const V = randomUUID();
const W = randomUUID();

/** Org A's committed fixture (inserted as the migrator). */
const A_ = {
  department: randomUUID(),
  team: randomUUID(),
  project: randomUUID(),
  device: randomUUID(),
  folder: randomUUID(),
  /** U's pending creation "Atlas" under the team. */
  creation: randomUUID(),
  invitation: randomUUID(),
};
const B_ = { team: randomUUID(), device: randomUUID(), creation: randomUUID(), invitation: randomUUID() };

const NEW_TABLES = ["work_project_creations", "invitation_units"] as const;
const DEFAULT_HOSTS = ["github.com", "gitlab.com", "bitbucket.org", "codeberg.org"];

const CREATION =
  "insert into app.work_project_creations (id, organization_id, requested_by, parent_unit_id, device_id, name, slug, source, clone_host, state, error_code, unit_id, project_id, folder, expires_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, now() + interval '2 minutes')";
const INVITATION_UNIT =
  "insert into app.invitation_units (organization_id, invitation_id, unit_id, created_by) values ($1, $2, $3, $4)";

type Creation = {
  id: string;
  org: string;
  by: string;
  parent: string;
  device: string;
  name: string;
  slug: string;
  source: string;
  cloneHost: string | null;
  state: string;
  errorCode: string | null;
  unit: string | null;
  project: string | null;
  folder: string | null;
};

/** A pending empty creation in org A by U under the team on the device, with `over` applied. */
function creation(over: Partial<Creation> = {}): unknown[] {
  const c: Creation = {
    id: randomUUID(),
    org: ORG_A,
    by: U,
    parent: A_.team,
    device: A_.device,
    name: "Spring campaign",
    slug: "spring-campaign",
    source: "empty",
    cloneHost: null,
    state: "pending",
    errorCode: null,
    unit: null,
    project: null,
    folder: null,
    ...over,
  };
  return [
    c.id,
    c.org,
    c.by,
    c.parent,
    c.device,
    c.name,
    c.slug,
    c.source,
    c.cloneHost,
    c.state,
    c.errorCode,
    c.unit,
    c.project,
    c.folder,
  ];
}

beforeAll(async () => {
  tdb = await startTestDatabase();
  db = new pg.Client({ connectionString: tdb.migratorUrl });
  app = new pg.Client({ connectionString: tdb.appUrl });
  await db.connect();
  await app.connect();
  for (const org of [ORG_A, ORG_B]) {
    await db.query("insert into auth.organization (id, name, slug) values ($1, 'O', $2)", [org, `o-${org}`]);
  }
  for (const u of [U, V, W]) {
    await db.query("insert into auth.user (id, name, email) values ($1, 'U', $2)", [u, `${u}@wze.test`]);
  }
  const q = (text: string, values: unknown[]) => db.query(text, values);
  await q(
    "insert into app.org_units (id, organization_id, kind, name, path) values ($1, $2, 'department', 'Marketing', ARRAY[$1]::uuid[])",
    [A_.department, ORG_A],
  );
  await q(
    "insert into app.org_units (id, organization_id, parent_id, kind, name, path) values ($1, $2, $3, 'team', 'Content', ARRAY[$3, $1]::uuid[])",
    [A_.team, ORG_A, A_.department],
  );
  await q(
    "insert into app.org_units (id, organization_id, parent_id, kind, name, path) values ($1, $2, $3, 'project', 'Atlas', ARRAY[$4, $3, $1]::uuid[])",
    [A_.project, ORG_A, A_.team, A_.department],
  );
  await q(
    "insert into app.devices (id, organization_id, owner_user_id, name, platform, token_hash) values ($1, $2, $3, 'Company server', 'linux', $4)",
    [A_.device, ORG_A, U, `wze-${A_.device}`],
  );
  await q(
    "insert into app.projects (id, organization_id, device_id, local_id, name) values ($1, $2, $3, 'l1', 'atlas')",
    [A_.folder, ORG_A, A_.device],
  );
  await q(CREATION, creation({ id: A_.creation, name: "Atlas", slug: "atlas" }));
  await q(INVITATION_UNIT, [ORG_A, A_.invitation, A_.team, U]);
  // Org B: a team, a device, a pending creation and an invitation unit of W.
  await q(
    "insert into app.org_units (id, organization_id, kind, name, path) values ($1, $2, 'team', 'Ops', ARRAY[$1]::uuid[])",
    [B_.team, ORG_B],
  );
  await q(
    "insert into app.devices (id, organization_id, owner_user_id, name, platform, token_hash) values ($1, $2, $3, 'Server B', 'linux', $4)",
    [B_.device, ORG_B, W, `wze-${B_.device}`],
  );
  await q(
    CREATION,
    creation({
      id: B_.creation,
      org: ORG_B,
      by: W,
      parent: B_.team,
      device: B_.device,
      name: "Ops tools",
      slug: "ops-tools",
    }),
  );
  await q(INVITATION_UNIT, [ORG_B, B_.invitation, B_.team, W]);
});

afterAll(async () => {
  await app?.end();
  await db?.end();
  await tdb?.stop();
});

/** Runs `fn` as ocw_app in the tenant transaction withTenant() would open (user-less when `user` is null); rolled back. */
async function asApp<T>(org: string, user: string | null, fn: (q: Q) => Promise<T>): Promise<T> {
  await app.query("begin");
  try {
    await app.query(
      "select set_config('app.organization_id', $1, true), set_config('app.user_id', $2, true)",
      [org, user ?? ""],
    );
    return await fn((text, values) => app.query(text, values));
  } finally {
    await app.query("rollback");
  }
}

/** Runs `fn` as the migrator in a transaction that is always rolled back. */
async function asMigrator<T>(fn: (q: Q) => Promise<T>): Promise<T> {
  await db.query("begin");
  try {
    return await fn((text, values) => db.query(text, values));
  } finally {
    await db.query("rollback");
  }
}

/** Runs one statement as the migrator inside a rolled-back transaction and expects `code` on `constraint`. */
async function refusedBy(
  code: string,
  sqlText: string,
  params: unknown[],
  constraint: string,
): Promise<void> {
  await db.query("begin");
  try {
    await expect(db.query(sqlText, params), constraint).rejects.toMatchObject({ code, constraint });
  } finally {
    await db.query("rollback");
  }
}
const refused = (sqlText: string, params: unknown[], constraint: string) =>
  refusedBy("23514", sqlText, params, constraint);
const duplicate = (sqlText: string, params: unknown[], constraint: string) =>
  refusedBy("23505", sqlText, params, constraint);

describe("Work Zone for everyone storage (07.22 D-04, D-06, D-07, D-08, D-14, D-17, D-21)", () => {
  it("creates the two tables, each org-scoped, forced and under the tenant policy", async () => {
    const res = await db.query(
      `select c.relname as tbl, c.relrowsecurity as rls, c.relforcerowsecurity as force,
              exists (select 1 from pg_policy p where p.polrelid = c.oid and p.polname = 'tenant_isolation') as tenant,
              exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'organization_id') as org
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'app' and c.relkind = 'r' and c.relname = any($1) order by 1`,
      [[...NEW_TABLES]],
    );
    expect(res.rows.map((r) => r.tbl)).toEqual([...NEW_TABLES].sort());
    for (const r of res.rows)
      expect(r, r.tbl).toMatchObject({ rls: true, force: true, tenant: true, org: true });
  });

  it("stores no clone URL and no absolute path: only the host and a relative folder", async () => {
    const cols = await db.query(
      "select column_name from information_schema.columns where table_schema = 'app' and table_name = 'work_project_creations' order by ordinal_position",
    );
    const names = cols.rows.map((r) => r.column_name as string);
    expect(names).toEqual(expect.arrayContaining(["clone_host", "folder"]));
    expect(names.filter((n) => /url|path|remote/.test(n))).toEqual([]);
  });

  it("as the requester, a pending creation is stored and read back; a second pending one with the same name (any case) under the team is refused until the first fails; a done and a pending one coexist", async () => {
    const out = await asApp(ORG_A, U, async (q) => {
      const first = randomUUID();
      await q(CREATION, creation({ id: first }));
      const read = await q(
        "select requested_by, parent_unit_id, device_id, name, slug, source, clone_host, state, error_code, unit_id, project_id, folder, suffixed, expires_at > now() as future, finished_at from app.work_project_creations where id = $1",
        [first],
      );
      await q("savepoint s1");
      const dup = await q(CREATION, creation({ name: "spring CAMPAIGN" })).then(
        () => null,
        (err: { code?: string; constraint?: string }) => ({ code: err.code, constraint: err.constraint }),
      );
      await q("rollback to savepoint s1");
      await q(
        "update app.work_project_creations set state = 'failed', error_code = 'device_offline', finished_at = now() where id = $1",
        [first],
      );
      const second = randomUUID();
      await q(CREATION, creation({ id: second, name: "spring CAMPAIGN" }));
      await q(
        "update app.work_project_creations set state = 'done', unit_id = $2, project_id = $3, folder = 'content/spring-campaign', finished_at = now() where id = $1",
        [second, A_.project, A_.folder],
      );
      const third = randomUUID();
      await q(CREATION, creation({ id: third, name: "Spring Campaign" }));
      const states = await q(
        "select state from app.work_project_creations where lower(name) = 'spring campaign' order by state",
      );
      return { read: read.rows, dup, states: states.rows.map((r) => r.state) };
    });
    expect(out.read).toEqual([
      {
        requested_by: U,
        parent_unit_id: A_.team,
        device_id: A_.device,
        name: "Spring campaign",
        slug: "spring-campaign",
        source: "empty",
        clone_host: null,
        state: "pending",
        error_code: null,
        unit_id: null,
        project_id: null,
        folder: null,
        suffixed: false,
        future: true,
        finished_at: null,
      },
    ]);
    expect(out.dup).toEqual({ code: "23505", constraint: "work_project_creations_pending_name_uq" });
    expect(out.states).toEqual(["done", "failed", "pending"]);
  });

  it("the same pending name under another unit is not reserved", async () => {
    const n = await asApp(ORG_A, U, async (q) => {
      await q(CREATION, creation({ parent: A_.department, name: "Atlas", slug: "atlas" }));
      return (await q("select count(*)::int as n from app.work_project_creations where name = 'Atlas'"))
        .rows[0].n;
    });
    expect(n).toBe(2);
  });

  it("the named checks refuse bad creation values", async () => {
    await refused(CREATION, creation({ state: "running" }), "work_project_creations_state_ck");
    await refused(CREATION, creation({ source: "zip" }), "work_project_creations_source_ck");
    for (const slug of ["Spring", "../x", "a".repeat(65), "-x", "x-"]) {
      await refused(CREATION, creation({ slug }), "work_project_creations_slug_ck");
    }
    await refused(CREATION, creation({ name: "" }), "work_project_creations_name_ck");
    await refused(CREATION, creation({ name: "n".repeat(121) }), "work_project_creations_name_ck");
    await refused(CREATION, creation({ cloneHost: "github.com" }), "work_project_creations_clone_host_ck");
    await refused(
      CREATION,
      creation({ source: "clone", cloneHost: `${"h".repeat(250)}.com` }),
      "work_project_creations_clone_host_ck",
    );
    await refused(
      CREATION,
      creation({ state: "failed", errorCode: "e".repeat(41) }),
      "work_project_creations_error_code_ck",
    );
    await refused(CREATION, creation({ state: "failed" }), "work_project_creations_failed_ck");
    await refused(
      CREATION,
      creation({ state: "done", project: A_.folder }),
      "work_project_creations_done_ck",
    );
    await refused(CREATION, creation({ state: "done", unit: A_.project }), "work_project_creations_done_ck");
    for (const folder of ["/srv/ocw/content/x", "~/OCW Projects/x", "content/../x", "..", "f".repeat(201)]) {
      await refused(CREATION, creation({ folder }), "work_project_creations_folder_ck");
    }
    // A clone with its host and a done row with its unit, folder row and relative folder are accepted.
    await asMigrator(async (q) => {
      await q(CREATION, creation({ source: "clone", cloneHost: "github.com", name: "Clone" }));
      await q(
        CREATION,
        creation({
          state: "done",
          unit: A_.project,
          project: A_.folder,
          folder: "content/atlas-2",
          name: "Atlas done",
        }),
      );
    });
  });

  it("a creation names a unit, a device and a folder of its own organization, and goes with its unit or device", async () => {
    // B's team, device and folder ids do not fit org A's creation (composite keys).
    const fk = (over: Partial<Creation>, constraint: string) =>
      refusedBy("23503", CREATION, creation(over), constraint);
    await fk({ parent: B_.team }, "work_project_creations_parent_fk");
    await fk({ device: B_.device }, "work_project_creations_device_fk");
    await asMigrator(async (q) => {
      const other = randomUUID();
      await q(
        "insert into app.devices (id, organization_id, owner_user_id, name, platform, token_hash) values ($1, $2, $3, 'Laptop', 'darwin', $4)",
        [other, ORG_A, U, `wze-${other}`],
      );
      // The folder row must be on the creation's own device.
      await q("savepoint s1");
      await expect(
        q(
          CREATION,
          creation({ device: other, state: "done", unit: A_.project, project: A_.folder, name: "Elsewhere" }),
        ),
      ).rejects.toMatchObject({ code: "23503", constraint: "work_project_creations_project_fk" });
      await q("rollback to savepoint s1");
      // Deleting the device removes its creations; deleting the created project unit removes its done creation.
      await q(CREATION, creation({ device: other, name: "On laptop" }));
      await q("delete from app.devices where id = $1", [other]);
      const onLaptop = await q(
        "select count(*)::int as n from app.work_project_creations where name = 'On laptop'",
      );
      expect(onLaptop.rows[0].n).toBe(0);
      await q("delete from app.work_project_creations where parent_unit_id = $1", [A_.team]);
      const done = randomUUID();
      await q(
        CREATION,
        creation({
          id: done,
          parent: A_.department,
          state: "done",
          unit: A_.project,
          project: A_.folder,
          folder: "marketing/atlas",
          name: "Atlas again",
        }),
      );
      await q("delete from app.org_units where id = $1", [A_.project]);
      const gone = await q("select count(*)::int as n from app.work_project_creations where id = $1", [done]);
      expect(gone.rows[0].n).toBe(0);
    });
  });

  it("an invitation joins at most one unit, and goes with its unit", async () => {
    const read = await asApp(ORG_A, U, (q) =>
      q("select invitation_id, unit_id, created_by from app.invitation_units where invitation_id = $1", [
        A_.invitation,
      ]),
    );
    expect(read.rows).toEqual([{ invitation_id: A_.invitation, unit_id: A_.team, created_by: U }]);
    await duplicate(INVITATION_UNIT, [ORG_A, A_.invitation, A_.department, U], "invitation_units_pkey");
    await refusedBy("23503", INVITATION_UNIT, [ORG_A, randomUUID(), B_.team, U], "invitation_units_unit_fk");
    await asMigrator(async (q) => {
      const unit = randomUUID();
      const inv = randomUUID();
      await q(
        "insert into app.org_units (id, organization_id, kind, name, path) values ($1, $2, 'team', 'Short lived', ARRAY[$1]::uuid[])",
        [unit, ORG_A],
      );
      await q(INVITATION_UNIT, [ORG_A, inv, unit, U]);
      await q("delete from app.org_units where id = $1", [unit]);
      const n = await q("select count(*)::int as n from app.invitation_units where invitation_id = $1", [
        inv,
      ]);
      expect(n.rows[0].n).toBe(0);
    });
  });

  it("a new device can create projects by its switch but announces no capability; versions are bounded", async () => {
    const row = await asMigrator(async (q) => {
      const id = randomUUID();
      await q(
        "insert into app.devices (id, organization_id, owner_user_id, name, platform, token_hash) values ($1, $2, $3, 'New', 'linux', $4)",
        [id, ORG_A, U, `wze-${id}`],
      );
      return (
        await q(
          "select project_create_version, project_root_configured, project_clone_supported, project_create_enabled from app.devices where id = $1",
          [id],
        )
      ).rows;
    });
    expect(row).toEqual([
      {
        project_create_version: null,
        project_root_configured: false,
        project_clone_supported: false,
        project_create_enabled: true,
      },
    ]);
    for (const v of [0, 101]) {
      await refused(
        "update app.devices set project_create_version = $2 where id = $1",
        [A_.device, v],
        "devices_project_create_version_ck",
      );
    }
    await asMigrator((q) =>
      q("update app.devices set project_create_version = 1 where id = $1", [A_.device]),
    );
  });

  it("a new policy row allows the four public Git hosts, at most 50", async () => {
    const hosts = await asMigrator(async (q) => {
      await q("insert into app.work_zone_policies (organization_id) values ($1)", [ORG_A]);
      return (
        await q("select allowed_clone_hosts from app.work_zone_policies where organization_id = $1", [ORG_A])
      ).rows[0].allowed_clone_hosts;
    });
    expect(hosts).toEqual(DEFAULT_HOSTS);
    const many = Array.from({ length: 51 }, (_, i) => `git${i}.example.test`);
    await refused(
      "insert into app.work_zone_policies (organization_id, allowed_clone_hosts) values ($1, $2)",
      [ORG_A, many],
      "work_zone_policies_allowed_clone_hosts_ck",
    );
  });

  it("a project archive names its time when it names its person", async () => {
    const row = await asMigrator(async (q) => {
      await q(
        "insert into app.work_project_settings (organization_id, unit_id, default_visibility, updated_by) values ($1, $2, 'project', $3)",
        [ORG_A, A_.project, U],
      );
      const read = await q(
        "select archived_at, archived_by from app.work_project_settings where unit_id = $1",
        [A_.project],
      );
      await q(
        "update app.work_project_settings set archived_at = now(), archived_by = $2 where unit_id = $1",
        [A_.project, U],
      );
      return read.rows;
    });
    expect(row).toEqual([{ archived_at: null, archived_by: null }]);
    await refused(
      "insert into app.work_project_settings (organization_id, unit_id, default_visibility, updated_by, archived_by) values ($1, $2, 'project', $3, $3)",
      [ORG_A, A_.project, U],
      "work_project_settings_archived_ck",
    );
  });

  it("tenant B reads none of A's creations or invitation units and cannot insert with A's organization id", async () => {
    for (const tbl of NEW_TABLES) {
      for (const user of [null, W]) {
        const n = await asApp(ORG_B, user, (q) =>
          q(`select count(*)::int as n from app.${tbl} where organization_id = $1`, [ORG_A]),
        );
        expect(n.rows[0].n, `${tbl} as ${user ?? "user-less"}`).toBe(0);
        const own = await asApp(ORG_B, user, (q) => q(`select count(*)::int as n from app.${tbl}`));
        expect(own.rows[0].n, `${tbl} own as ${user ?? "user-less"}`).toBe(1);
      }
    }
    for (const user of [null, W]) {
      await expect(
        asApp(ORG_B, user, (q) => q(CREATION, creation({ by: user ?? W }))),
        `creation as ${user ?? "user-less"}`,
      ).rejects.toThrow(/row-level security|violates foreign key/);
      await expect(
        asApp(ORG_B, user, (q) => q(INVITATION_UNIT, [ORG_A, randomUUID(), A_.team, W])),
        `invitation unit as ${user ?? "user-less"}`,
      ).rejects.toThrow(/row-level security|violates foreign key/);
      const touched = await asApp(ORG_B, user, async (q) => ({
        update: (
          await q("update app.work_project_creations set name = name where organization_id = $1", [ORG_A])
        ).rowCount,
        delete: (await q("delete from app.invitation_units where organization_id = $1", [ORG_A])).rowCount,
      }));
      expect(touched, `writes as ${user ?? "user-less"}`).toEqual({ update: 0, delete: 0 });
    }
  });
});

describe("a creation is its requester's business (07.22 D-21, T-07.22-04-02)", () => {
  it("the requester reads and updates their creation; another member of the same tenant reads none and updates nothing", async () => {
    const own = await asApp(ORG_A, U, async (q) => ({
      read: (await q("select id from app.work_project_creations where id = $1", [A_.creation])).rows,
      update: (
        await q(
          "update app.work_project_creations set expires_at = now() + interval '1 minute' where id = $1",
          [A_.creation],
        )
      ).rowCount,
    }));
    expect(own).toEqual({ read: [{ id: A_.creation }], update: 1 });
    const other = await asApp(ORG_A, V, async (q) => ({
      read: (await q("select count(*)::int as n from app.work_project_creations")).rows[0].n,
      update: (
        await q(
          "update app.work_project_creations set state = 'failed', error_code = 'x', finished_at = now() where id = $1",
          [A_.creation],
        )
      ).rowCount,
      delete: (await q("delete from app.work_project_creations where id = $1", [A_.creation])).rowCount,
    }));
    expect(other).toEqual({ read: 0, update: 0, delete: 0 });
  });

  it("a member inserts a creation only as themselves, and cannot hand theirs to someone else", async () => {
    await expect(asApp(ORG_A, V, (q) => q(CREATION, creation({ by: U, name: "Forged" })))).rejects.toThrow(
      /row-level security/,
    );
    await expect(
      asApp(ORG_A, U, (q) =>
        q("update app.work_project_creations set requested_by = $2 where id = $1", [A_.creation, V]),
      ),
    ).rejects.toThrow(/row-level security/);
    const mine = await asApp(ORG_A, V, async (q) => {
      await q(CREATION, creation({ by: V, name: "Mine" }));
      return (await q("select requested_by from app.work_project_creations where name = 'Mine'")).rows;
    });
    expect(mine).toEqual([{ requested_by: V }]);
  });

  it("a user-less transaction (the expiry job) reads and updates every creation of its tenant", async () => {
    const out = await asApp(ORG_A, null, async (q) => {
      await q(CREATION, creation({ by: V, name: "Job seen" }));
      return {
        read: (await q("select count(*)::int as n from app.work_project_creations")).rows[0].n,
        update: (
          await q(
            "update app.work_project_creations set state = 'failed', error_code = 'device_timeout', finished_at = now() where state = 'pending'",
          )
        ).rowCount,
      };
    });
    expect(out).toEqual({ read: 2, update: 2 });
  });

  it("the app role never truncates creations", async () => {
    for (const user of [null, U]) {
      await expect(
        asApp(ORG_A, user, (q) => q("truncate app.work_project_creations")),
        `truncate as ${user ?? "user-less"}`,
      ).rejects.toThrow(/permission denied/);
    }
  });

  it("invitation units stay under tenant isolation only", async () => {
    const n = await asApp(ORG_A, V, (q) => q("select count(*)::int as n from app.invitation_units"));
    expect(n.rows[0].n).toBe(1);
  });
});
