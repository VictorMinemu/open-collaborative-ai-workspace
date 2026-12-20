import { generateKeyPairSync, randomUUID } from "node:crypto";
import { type SQL, sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createTenantDb, type TenantDb } from "./tenant";
import { startTestDatabase, type TestDatabase } from "./testing";

let database: TestDatabase;
let db: TenantDb;
let fixture: pg.Client;
type Scope = Awaited<ReturnType<typeof seed>>;
let left: Scope, right: Scope;

async function seed() {
  const org = randomUUID(),
    owner = randomUUID(),
    reader = randomUUID(),
    other = randomUUID(),
    device = randomUUID(),
    project = randomUUID(),
    conversation = randomUUID(),
    session = randomUUID(),
    connection = randomUUID(),
    checkout = randomUUID();
  const key = generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" }).x;
  const q = (text: string, values: unknown[]) => fixture.query(text, values);
  await q("insert into auth.organization(id,name,slug) values ($1,'Fixture',$2)", [org, org]);
  for (const id of [owner, reader, other]) {
    await q("insert into auth.user(id,name,email) values($1,'Member',$2)", [id, `${id}@example.test`]);
    await q(
      "insert into app.org_members(organization_id,user_id,display_name,role) values ($1,$2,'Fixture',$3)",
      [org, id, id === other ? "admin" : "developer"],
    );
  }
  await q(
    `insert into app.work_zone_policies(organization_id,artifact_storage_mode,artifact_policy_revision)
    values ($1,'encrypted_only',2)`,
    [org],
  );
  await q(
    `insert into app.devices(id,organization_id,owner_user_id,name,platform,shared,identity_state,key_generation,
    public_key,key_fingerprint,current_connection_id)
    values ($1,$2,$3,'Fixture','linux',true,'bound',1,$4,encode(sha256(decode(translate($4,'-_','+/')||'=','base64')),'hex'),$5)`,
    [device, org, owner, key, connection],
  );
  await q(
    "insert into app.projects(id,organization_id,device_id,local_id,name) values ($1,$2,$3,'fixture','Fixture')",
    [project, org, device],
  );
  await q(
    "insert into app.conversations(id,organization_id,kind,name) values ($1,$2,'work_session','Fixture')",
    [conversation, org],
  );
  await q(
    `insert into app.work_sessions(id,organization_id,conversation_id,project_id,device_id,title,created_by)
    values ($1,$2,$3,$4,$5,'Fixture',$6)`,
    [session, org, conversation, project, device, owner],
  );
  const as = (userId: string | null, statement: SQL) =>
    db.withTenant({ organizationId: org, userId }, async (tx) => (await tx.execute(statement)).rows);
  return { org, owner, reader, other, device, project, session, connection, checkout, as };
}

beforeAll(async () => {
  database = await startTestDatabase();
  db = createTenantDb(database.appUrl);
  fixture = new pg.Client({ connectionString: database.migratorUrl });
  await fixture.connect();
  left = await seed();
  right = await seed();
}, 180000);
afterAll(async () => {
  await fixture?.end();
  await db?.close();
  await database?.stop();
});

function request(s: Scope, operation: string, recipient: string = s.reader) {
  return sql`insert into app.session_artifact_transfers
    (organization_id,work_session_id,device_id,project_id,actor_id,operation_id,request_hash,recipient_ids,
     checkout_generation,device_generation,connection_id,selection,source,policy_revision,retention_days,expires_at,retire_at)
    values (${s.org},${s.session},${s.device},${s.project},${s.owner},${operation},repeat('a',64),array[${recipient}::uuid],
      ${s.checkout},1,${s.connection},jsonb_build_object('path','file.txt','identity',repeat('a',43),'expiresAt',now()+interval '1 minute'),
      '{}'::jsonb,2,30,now()+interval '1 minute',now()+interval '30 days') returning id,artifact_id`;
}

async function add(s: Scope, operation = randomUUID()) {
  const rows = await s.as(s.owner, request(s, operation));
  expect(rows).toHaveLength(1);
  return { transfer: String(rows[0]!.id), artifact: String(rows[0]!.artifact_id) };
}

function view(id: string) {
  return sql`select current_user as role,
    (select count(*)::int from app.session_artifact_transfers where artifact_id=${id}) transfers,
    (select count(*)::int from app.session_artifact_shares where artifact_id=${id}) shares,
    (select count(*)::int from app.session_artifacts where id=${id}) publications,
    (select count(*)::int from app.session_artifact_links where artifact_id=${id}) links`;
}
const hidden = { role: "ocw_app", transfers: 0, shares: 0, publications: 0, links: 0 };
const denied = { cause: { code: "42501" } };

it("allows only the private initial claim and binds identity and organization to every pending record", async () => {
  const s = left;
  const operation = randomUUID();
  const { transfer, artifact } = await add(s, operation);
  await expect(s.as(s.owner, request(s, operation))).rejects.toMatchObject({
    cause: { code: "23505", constraint: "session_artifact_transfers_operation_uq" },
  });
  const foreign = await add(right, operation);
  expect(foreign.transfer).not.toBe(transfer);
  expect(await s.as(s.owner, view(artifact))).toEqual([{ ...hidden, transfers: 1, shares: 1 }]);
  for (const user of [s.reader, s.other, null]) expect(await s.as(user, view(artifact))).toEqual([hidden]);
  expect(await right.as(right.owner, view(artifact))).toEqual([hidden]);
  expect(await s.as(s.owner, view(foreign.artifact))).toEqual([hidden]);
  await expect(right.as(right.owner, request(s, randomUUID()))).rejects.toMatchObject(denied);
  await expect(s.as(s.other, request(s, randomUUID()))).rejects.toMatchObject(denied);
  await expect(s.as(s.owner, request(s, randomUUID(), right.reader))).rejects.toMatchObject(denied);
  for (const user of [s.owner, s.other, null])
    for (const statement of [
      sql`update app.session_artifact_transfers set status='published' where id=${transfer}`,
      sql`update app.session_artifact_shares set state='active' where transfer_id=${transfer}`,
      sql`delete from app.session_artifact_cleanup where transfer_id=${transfer}`,
      sql`insert into app.session_artifacts(id) values (${artifact})`,
      sql`insert into app.session_artifact_links(artifact_id) values (${artifact})`,
    ])
      await expect(s.as(user, statement)).rejects.toMatchObject(denied);
  await expect(
    fixture.query("update app.session_artifact_transfers set ack='complete' where id=$1", [transfer]),
  ).rejects.toMatchObject({ code: "23514" });
  await expect(
    fixture.query("update app.session_artifact_transfers set recipient_ids=array[$2::uuid] where id=$1", [
      transfer,
      right.reader,
    ]),
  ).rejects.toMatchObject({ code: "23514" });
  await expect(
    fixture.query("update app.session_artifact_shares set recipient_id=$1 where transfer_id=$2", [
      right.reader,
      transfer,
    ]),
  ).rejects.toMatchObject({ code: "23503" });
  expect(
    await s.as(
      s.owner,
      sql`select count(*)::int as total from app.session_artifact_cleanup where transfer_id=${transfer}`,
    ),
  ).toEqual([{ total: 2 }]);
});

it("only exposes a published version through the exact current share and retires old link receipts permanently", async () => {
  const s = left;
  const { transfer, artifact } = await add(s);
  const seal = randomUUID(),
    receipt = randomUUID();
  const query = (statement: string, values: unknown[]) => fixture.query(statement, values);
  await query(
    `insert into app.device_commands(id,organization_id,work_session_id,device_id,kind,status)
    values($1,$2,$3,$4,'session.artifact.publish','acked')`,
    [transfer, s.org, s.session, s.device],
  );
  await query(
    `insert into app.secrets(id,organization_id,name,kind,ciphertext,iv,tag)
    values($1,$2,'fixture','session_artifact_key','c','i','t')`,
    [seal, s.org],
  );
  const publish = () =>
    query(
      `insert into app.session_artifacts
    (organization_id,id,version,work_session_id,transfer_id,actor_id,filename,content_type,size_bytes,sha256)
    values($1,$2,1,$3,$4,$5,'file.txt','text/plain',2,repeat('a',64))`,
      [s.org, artifact, s.session, transfer, s.owner],
    );
  await expect(publish()).rejects.toMatchObject({ code: "23514" });
  await query(
    `update app.session_artifact_transfers set
    command_id=id,key_ref=$2,attempt_id=uuidv7(),attempt_state='complete',attempt_generation=1,
    manifest=jsonb_build_object('sizeBytes',2,'contentType','text/plain','sha256',repeat('a',64),'checks','passed','policyRevision',2),
    verification='verified',receipt_id=$3,ack='accepted',ack_receipt_id=$3,status='published' where id=$1`,
    [transfer, seal, receipt],
  );
  await publish();
  await expect(publish()).rejects.toMatchObject({ code: "23505" });
  await expect(
    query("update app.session_artifacts set filename='changed.txt' where id=$1", [artifact]),
  ).rejects.toMatchObject({ code: "23514" });
  expect(await s.as(s.reader, view(artifact))).toEqual([hidden]);
  await query(
    `update app.session_artifact_shares set state='active',published_id=artifact_id,activated_at=now()
    where transfer_id=$1`,
    [transfer],
  );
  const link = (generation: number, digest: string) =>
    query(
      `insert into app.session_artifact_links
    (organization_id,work_session_id,artifact_id,version,recipient_id,share_id,generation,token_hash,purpose,expires_at)
    select organization_id,work_session_id,artifact_id,version,recipient_id,id,$2,$3,'preview',now()+interval '1 minute'
    from app.session_artifact_shares where transfer_id=$1 and state='active'`,
      [transfer, generation, digest],
    );
  await expect(link(2, "a".repeat(64))).rejects.toMatchObject({ code: "23503" });
  await expect(link(1, "invalid")).rejects.toMatchObject({ code: "23514" });
  await link(1, "a".repeat(64));
  const active = { ...hidden, shares: 1, publications: 1, links: 1 };
  expect(await s.as(s.reader, view(artifact))).toEqual([active]);
  for (const user of [s.other, null]) expect(await s.as(user, view(artifact))).toEqual([hidden]);
  expect(await right.as(right.owner, view(artifact))).toEqual([hidden]);
  const replace = () =>
    query(
      `insert into app.session_artifact_shares
    (organization_id,work_session_id,transfer_id,actor_id,artifact_id,version,recipient_id,generation,state,published_id,activated_at)
    select organization_id,work_session_id,transfer_id,actor_id,artifact_id,version,recipient_id,2,'active',artifact_id,now()
    from app.session_artifact_shares where transfer_id=$1 and generation=1`,
      [transfer],
    );
  await expect(replace()).rejects.toMatchObject({
    code: "23505",
    constraint: "session_artifact_share_live_uq",
  });
  await query(
    "update app.session_artifact_shares set state='revoked',revoked_at=now() where transfer_id=$1",
    [transfer],
  );
  expect(await s.as(s.reader, view(artifact))).toEqual([hidden]);
  await replace();
  expect(await s.as(s.reader, view(artifact))).toEqual([{ ...active, links: 0 }]);
  await link(2, "b".repeat(64));
  expect(await s.as(s.reader, view(artifact))).toEqual([active]);
  await query("update app.work_sessions set visibility='owner' where id=$1", [s.session]);
  expect(await s.as(s.reader, view(artifact))).toEqual([hidden]);
  await query("update app.work_sessions set visibility='project' where id=$1", [s.session]);
  await query("update app.session_artifact_transfers set retire_at=now() where id=$1", [transfer]);
  expect(await s.as(s.reader, view(artifact))).toEqual([hidden]);
  await expect(
    query("update app.session_artifact_transfers set retire_at=now()+interval '1 day' where id=$1", [
      transfer,
    ]),
  ).rejects.toMatchObject({ code: "23514" });
});

it("bounds device lookups to one signed connection and maintenance to due objects of the same tenant", async () => {
  const s = right;
  const { transfer } = await add(s);
  const binding = (connection: string = s.connection, generation = 1) =>
    sql`select * from app.session_artifact_device_binding(${transfer},${s.device},${generation},${connection},${s.checkout})`;
  expect(await s.as(null, binding())).toEqual([]);
  await fixture.query(
    `insert into app.device_commands(id,organization_id,work_session_id,device_id,kind)
    values($1,$2,$3,$4,'session.artifact.publish')`,
    [transfer, s.org, s.session, s.device],
  );
  await fixture.query("update app.session_artifact_transfers set command_id=id where id=$1", [transfer]);
  expect(await s.as(null, binding())).toEqual([{ work_session_id: s.session, actor_id: s.owner }]);
  expect(await s.as(s.owner, binding())).toEqual([]);
  expect(await left.as(null, binding())).toEqual([]);
  expect(await s.as(null, binding(randomUUID()))).toEqual([]);
  expect(await s.as(null, binding(s.connection, 2))).toEqual([]);
  const due = (n: number) =>
    sql`select kind from app.due_session_artifact_cleanup(${n}) where transfer_id=${transfer} order by kind`;
  expect(await s.as(null, due(5))).toEqual([]);
  await fixture.query(
    `update app.session_artifact_transfers set status='failed',failure='cancelled' where id=$1`,
    [transfer],
  );
  await fixture.query("update app.session_artifact_cleanup set due_at=now() where transfer_id=$1", [
    transfer,
  ]);
  expect(await s.as(null, binding())).toEqual([]);
  expect(await s.as(null, due(0))).toEqual([]);
  expect(await s.as(s.owner, due(5))).toEqual([]);
  expect(await left.as(null, due(5))).toEqual([]);
  expect(await s.as(null, due(5))).toEqual([{ kind: "candidate" }]);
});
