import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createTenantDb, type TenantDb } from "./tenant";
import { startTestDatabase, type TestDatabase } from "./testing";

let db: TenantDb;
let test: TestDatabase;
const a = { organizationId: randomUUID(), userId: randomUUID() };
const b = { organizationId: randomUUID(), userId: randomUUID() };
const device = randomUUID();
const project = randomUUID();
const migration = "20261216090000_work_checkout";

beforeAll(async () => {
  test = await startTestDatabase();
  db = createTenantDb(test.appUrl);
  const seed = new pg.Client({ connectionString: test.migratorUrl });
  await seed.connect();
  try {
    for (const { organizationId, userId } of [a, b]) {
      await seed.query("insert into auth.organization (id,name,slug) values ($1,'Organization',$2)", [
        organizationId,
        organizationId,
      ]);
      await seed.query("insert into auth.user (id,name,email) values ($1,'Owner',$2)", [
        userId,
        `${userId}@example.test`,
      ]);
      await seed.query(
        "insert into app.org_members (organization_id,user_id,display_name,role) values ($1,$2,'Owner','developer')",
        [organizationId, userId],
      );
    }
    await seed.query(
      "insert into app.devices (id,organization_id,owner_user_id,name,platform,token_hash) values ($1,$2,$3,'Fixture','linux',$4)",
      [device, a.organizationId, a.userId, randomUUID()],
    );
    await seed.query(
      "insert into app.projects (id,organization_id,device_id,local_id,name) values ($1,$2,$3,'local','Project')",
      [project, a.organizationId, device],
    );
  } finally {
    await seed.end();
  }
}, 180_000);

afterAll(async () => {
  await db?.close();
  await test?.stop();
});

const query = (statement: ReturnType<typeof sql>, actor = a) =>
  db.withTenant(actor, async (tx) => (await tx.execute(statement)).rows);

async function session() {
  const id = randomUUID();
  const conversation = randomUUID();
  await query(
    sql`insert into app.conversations (id,organization_id,kind,name) values (${conversation},${a.organizationId},'work_session','Session')`,
  );
  await query(sql`insert into app.work_sessions (id,organization_id,conversation_id,project_id,device_id,title,created_by)
      values (${id},${a.organizationId},${conversation},${project},${device},'Synthetic',${a.userId})`);
  return id;
}

const commit = { kind: "commit", baseSha: "a".repeat(40) };
const read = (id: string, actor = a) =>
  query(sql`select checkout_admission, checkout_conflict from app.work_sessions where id=${id}`, actor);
const capture = (id: string, value: unknown) =>
  sql`update app.work_sessions set checkout_admission=${JSON.stringify(value)}::jsonb where id=${id} returning checkout_admission`;
const conflict = (id: string, value: unknown) =>
  sql`update app.work_sessions set checkout_conflict=${JSON.stringify(value)}::jsonb where id=${id} returning checkout_conflict`;

async function invalid(statement: ReturnType<typeof sql>) {
  const code = await query(statement).then(
    () => null,
    (err: unknown) => {
      const cause = err instanceof Error ? (err.cause ?? err) : err;
      return cause && typeof cause === "object" && "code" in cause ? cause.code : "unexpected";
    },
  );
  expect(code).toBe("23514");
}

it("follows the merged device identity snapshot and adds only nullable evidence", async () => {
  const snapshot = (name: string) =>
    JSON.parse(readFileSync(new URL(`../drizzle/${name}/snapshot.json`, import.meta.url), "utf8")) as {
      id: string;
      prevIds: string[];
    };
  const parent = snapshot("20261216080000_device_identity");
  const next = snapshot(migration);
  expect(next.prevIds).toEqual([parent.id]);
  expect(next.id).not.toBe(parent.id);
  expect(
    await query(sql`select column_name, data_type, is_nullable, column_default from information_schema.columns
    where table_schema='app' and table_name='work_sessions' and column_name like 'checkout_%' order by column_name`),
  ).toEqual(
    ["checkout_admission", "checkout_conflict"].map((column_name) => ({
      column_name,
      data_type: "jsonb",
      is_nullable: "YES",
      column_default: null,
    })),
  );
});

it("leaves an old-shaped session unknown, permits a first capture and keeps it immutable under the app role", async () => {
  for (const value of [
    commit,
    { kind: "commit", baseSha: "abcd".repeat(16) },
    { kind: "unborn" },
    { kind: "non_git" },
  ]) {
    const id = await session();
    expect(await read(id)).toEqual([{ checkout_admission: null, checkout_conflict: null }]);
    expect(await query(capture(id, value))).toEqual([{ checkout_admission: value }]);
    expect(await query(capture(id, value))).toEqual([{ checkout_admission: value }]);
    await invalid(capture(id, { kind: "commit", baseSha: "b".repeat(40) }));
    await invalid(sql`update app.work_sessions set checkout_admission=null where id=${id}`);
    expect(
      await query(
        sql`update app.work_sessions set title='Updated' where id=${id} returning title, checkout_admission`,
      ),
    ).toEqual([{ title: "Updated", checkout_admission: value }]);
  }
});

it("rejects noncanonical or identifying evidence without consuming the first write", async () => {
  const id = await session();
  for (const value of [
    null,
    {},
    true,
    [],
    { kind: "unknown" },
    { kind: "commit" },
    { kind: "commit", baseSha: null },
    { kind: "unborn", baseSha: commit.baseSha },
    { ...commit, remote: "private" },
    { kind: "non_git", path: "private" },
    ...[
      "a".repeat(39),
      "a".repeat(41),
      "a".repeat(63),
      "0".repeat(65),
      "Z".repeat(40),
      "A".repeat(64),
      `${commit.baseSha}\n`,
    ].map((baseSha) => ({ kind: "commit", baseSha })),
  ])
    await invalid(capture(id, value));
  expect(await read(id)).toEqual([{ checkout_admission: null, checkout_conflict: null }]);
});

it("can roll the additive schema back in a disposable transaction without changing old session data", async () => {
  const id = await session();
  await query(capture(id, commit));
  const migrator = new pg.Client({ connectionString: test.migratorUrl });
  await migrator.connect();
  try {
    await migrator.query("begin");
    await migrator.query("drop trigger work_sessions_checkout_guard on app.work_sessions");
    await migrator.query("drop function app.guard_work_checkout()");
    await migrator.query(
      "alter table app.work_sessions drop column checkout_conflict, drop column checkout_admission",
    );
    expect((await migrator.query("select title from app.work_sessions where id=$1", [id])).rows).toEqual([
      { title: "Synthetic" },
    ]);
    await migrator.query(
      readFileSync(new URL(`../drizzle/${migration}/migration.sql`, import.meta.url), "utf8"),
    );
    expect(
      (
        await migrator.query(
          "select checkout_admission,checkout_conflict from app.work_sessions where id=$1",
          [id],
        )
      ).rows,
    ).toEqual([{ checkout_admission: null, checkout_conflict: null }]);
  } finally {
    await migrator.query("rollback");
    await migrator.end();
  }
  expect(await read(id)).toEqual([{ checkout_admission: commit, checkout_conflict: null }]);
});

it("rolls a first capture back with the transaction and isolates competing tenant writers", async () => {
  const id = await session();
  const abort = new Error("rollback");
  await expect(
    db.withTenant(a, async (tx) => {
      await tx.execute(capture(id, commit));
      throw abort;
    }),
  ).rejects.toBe(abort);
  expect(await read(id)).toEqual([{ checkout_admission: null, checkout_conflict: null }]);
  expect(await read(id, b)).toEqual([]);
  expect(await query(capture(id, commit), b)).toEqual([]);
  const writes = await Promise.allSettled(
    [commit, { kind: "unborn" }].map((value) => query(capture(id, value))),
  );
  expect(writes.filter((x) => x.status === "fulfilled")).toHaveLength(1);
  expect(writes.filter((x) => x.status === "rejected")).toHaveLength(1);
  expect([commit, { kind: "unborn" }]).toContainEqual((await read(id))[0]?.checkout_admission);
});

it("binds a removable conflict to its own failed start and a fixed recovery menu independently of the base", async () => {
  const id = await session();
  const other = await session();
  const startCommandId = randomUUID();
  await query(capture(id, commit));
  const marker = { startCommandId, choices: ["retry", "cancel"] };
  await invalid(conflict(id, marker));
  await query(sql`insert into app.device_commands(id,organization_id,device_id,work_session_id,kind)
    values (${startCommandId},${a.organizationId},${device},${id},'session.start')`);
  await invalid(conflict(id, marker));
  await query(
    sql`update app.device_commands set status='failed',error='checkout_busy',acked_at=now() where id=${startCommandId}`,
  );
  await invalid(conflict(other, marker));
  for (const value of [
    null,
    [],
    {},
    { ...marker, startCommandId: "wrong" },
    { ...marker, choices: ["copy"] },
    { ...marker, choices: ["copy", "copy", "retry", "cancel"] },
    { ...marker, choices: ["retry", "cancel", "other"] },
    { ...marker, owner: randomUUID() },
  ])
    await invalid(conflict(id, value));
  expect(await query(conflict(id, marker), b)).toEqual([]);
  for (const value of [marker, { startCommandId, choices: ["copy", "retry", "cancel"] }]) {
    expect(await query(conflict(id, value))).toEqual([{ checkout_conflict: value }]);
    expect(await read(id)).toEqual([{ checkout_admission: commit, checkout_conflict: value }]);
    await query(sql`update app.work_sessions set checkout_conflict=null where id=${id}`);
    expect(await read(id)).toEqual([{ checkout_admission: commit, checkout_conflict: null }]);
  }
});
