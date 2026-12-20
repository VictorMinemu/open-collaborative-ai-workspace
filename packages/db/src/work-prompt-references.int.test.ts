import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createTenantDb, type TenantDb } from "./tenant";
import { startTestDatabase, type TestDatabase } from "./testing";

let db: TenantDb;
let test: TestDatabase;
const actor = () => ({ organizationId: randomUUID(), userId: randomUUID(), session: randomUUID() });
const owner = actor();
const foreign = actor();

beforeAll(async () => {
  test = await startTestDatabase();
  db = createTenantDb(test.appUrl);
  const seed = new pg.Client({ connectionString: test.migratorUrl });
  await seed.connect();
  try {
    for (const { organizationId, userId, session } of [owner, foreign]) {
      const device = randomUUID(),
        project = randomUUID(),
        conversation = randomUUID();
      await seed.query("insert into auth.organization(id,name,slug) values ($1,'Synthetic',$2)", [
        organizationId,
        organizationId,
      ]);
      await seed.query("insert into auth.user(id,name,email) values ($1,'Owner',$2)", [
        userId,
        `${userId}@example.test`,
      ]);
      await seed.query(
        "insert into app.org_members(organization_id,user_id,display_name,role) values ($1,$2,'Owner','developer')",
        [organizationId, userId],
      );
      await seed.query(
        "insert into app.devices(id,organization_id,owner_user_id,name,platform,token_hash) values ($1,$2,$3,'Host','linux',$4)",
        [device, organizationId, userId, randomUUID()],
      );
      await seed.query(
        "insert into app.projects(id,organization_id,device_id,local_id,name) values ($1,$2,$3,'repo','Repo')",
        [project, organizationId, device],
      );
      await seed.query(
        "insert into app.conversations(id,organization_id,kind,name) values ($1,$2,'work_session','Queue')",
        [conversation, organizationId],
      );
      await seed.query(
        "insert into app.work_sessions(id,organization_id,conversation_id,device_id,project_id,created_by,title) values ($1,$2,$3,$4,$5,$6,'Queue')",
        [session, organizationId, conversation, device, project, userId],
      );
    }
  } finally {
    await seed.end();
  }
}, 180_000);

afterAll(async () => {
  await db?.close();
  await test?.stop();
});

const run = (statement: ReturnType<typeof sql>, principal = owner) =>
  db.withTenant(principal, async (tx) => (await tx.execute(statement)).rows);
const file = (index: number) => ({
  path: `docs/Design 文 ${index}.md`,
  identity: String.fromCharCode(65 + index).repeat(43),
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
});
const generation = randomUUID();
const refs = (files: unknown[]) => ({ checkoutGeneration: generation, files });
const add = (value: unknown, principal = owner, session: string = owner.session) =>
  run(
    sql`insert into app.work_prompts
    (organization_id,work_session_id,author_user_id,body,position,host_file_refs)
    values (${owner.organizationId},${session},${owner.userId},'Typed @name',2,${JSON.stringify(value)}::jsonb)
    returning id,body,host_file_refs`,
    principal,
  );

it("keeps selected identities immutable, tenant scoped and separate from ordinary edits", async () => {
  expect(
    await run(sql`select current_user, relrowsecurity,relforcerowsecurity
    from pg_class where oid='app.work_prompts'::regclass`),
  ).toEqual([{ current_user: "ocw_app", relrowsecurity: true, relforcerowsecurity: true }]);
  expect(
    await run(sql`insert into app.work_prompts(organization_id,work_session_id,author_user_id,body,position)
    values (${owner.organizationId},${owner.session},${owner.userId},'Plain',1) returning host_file_refs`),
  ).toEqual([{ host_file_refs: null }]);
  const choices = refs(Array.from({ length: 10 }, (_, i) => file(i)));
  const [stored] = await add(choices);
  expect(stored).toEqual({ id: expect.any(String), body: "Typed @name", host_file_refs: choices });
  expect(
    await run(sql`update app.work_prompts set body='Revised',version=version+1
    where id=${stored!.id} returning body,version,host_file_refs`),
  ).toEqual([{ body: "Revised", version: 2, host_file_refs: choices }]);
  expect(await run(sql`select host_file_refs from app.work_prompts`, foreign)).toEqual([]);
  await expect(add(choices, foreign)).rejects.toMatchObject({ cause: { code: "42501" } });
  await expect(add(choices, owner, foreign.session)).rejects.toMatchObject({ cause: { code: "42501" } });
  await expect(
    run(sql`update app.work_prompts set host_file_refs=null where id=${stored!.id}`),
  ).rejects.toMatchObject({ cause: { code: "42501" } });
});

it("rejects empty, oversized, malformed and duplicate evidence before a queue row can be written", async () => {
  const entry = file(0);
  for (const value of [
    null,
    [],
    {},
    refs([]),
    refs(Array.from({ length: 11 }, (_, i) => file(i))),
    { files: [entry] },
    { checkoutGeneration: "not-a-generation", files: [entry] },
    { ...refs([entry]), deviceId: randomUUID() },
    refs([null]),
    refs([{}]),
    refs([entry, entry]),
    refs([entry, { ...entry, path: "docs/other.md" }]),
    refs([entry, { ...entry, identity: "Z".repeat(43) }]),
    refs([{ ...entry, identity: null }]),
    refs([{ ...entry, identity: "!".repeat(43) }]),
    refs([{ ...entry, expiresAt: "later" }]),
    refs([{ ...entry, expiresAt: "2026-02-31T12:00:00.000Z" }]),
    refs([{ ...entry, handle: "opaque" }]),
    refs([{ ...entry, content: "forbidden" }]),
    ...[
      "",
      "/home/report",
      "../report",
      "dir/../report",
      "dir//report",
      "C:\\report",
      "folder/.env",
      "a\nfile",
      "x".repeat(1025),
    ].map((path) => refs([{ ...entry, path }])),
  ]) {
    await expect(add(value)).rejects.toMatchObject({
      cause: { code: "23514", constraint: "work_prompt_host_file_refs_ck" },
    });
  }
});
