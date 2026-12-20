import { generateKeyPairSync, randomUUID } from "node:crypto";
import { type SQL, sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createTenantDb, type TenantDb, type Tx } from "./tenant";
import { startTestDatabase, type TestDatabase } from "./testing";

let database: TestDatabase;
let db: TenantDb;
let fixture: pg.Client;
const org = randomUUID(),
  otherOrg = randomUUID(),
  creator = randomUUID(),
  host = randomUUID(),
  admin = randomUUID(),
  foreign = randomUUID(),
  device = randomUUID(),
  project = randomUUID(),
  connection = randomUUID();
const query = (text: string, values: unknown[] = []) => fixture.query(text, values);
function as(userId: string | null, statement: SQL, organizationId: string = org) {
  return db.withTenant({ organizationId, userId }, async (tx) => (await tx.execute(statement)).rows);
}
beforeAll(async () => {
  database = await startTestDatabase();
  db = createTenantDb(database.appUrl);
  fixture = new pg.Client({ connectionString: database.migratorUrl });
  await fixture.connect();
  for (const id of [org, otherOrg])
    await query("insert into auth.organization(id,name,slug) values ($1,'Fixture',$2)", [id, id]);
  for (const id of [creator, host, admin, foreign]) {
    await query("insert into auth.user(id,name,email) values ($1,'Member',$2)", [id, `${id}@example.test`]);
    await query(
      "insert into app.org_members(organization_id,user_id,display_name,role) values ($1,$2,'Member',$3)",
      [id === foreign ? otherOrg : org, id, id === admin ? "admin" : "developer"],
    );
  }
  const key = generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" }).x;
  await query(
    `insert into app.devices(id,organization_id,owner_user_id,name,platform,shared,status,identity_state,key_generation,public_key,key_fingerprint,current_connection_id)
 values($1,$2,$3,'Fixture','linux',true,'online','bound',1,$4,encode(sha256(decode(translate($4,'-_','+/')||'=','base64')),'hex'),$5)`,
    [device, org, host, key, connection],
  );
  await query(
    "insert into app.projects (id,organization_id,device_id,local_id,name) values ($1,$2,$3,'test','Fixture')",
    [project, org, device],
  );
  await query(
    "insert into app.work_zone_policies(organization_id,artifact_storage_mode,artifact_policy_revision) values ($1,'encrypted_only',2)",
    [org],
  );
}, 120_000);
afterAll(async () => {
  await fixture?.end();
  await db?.close();
  await database?.stop();
});

type Source = Awaited<ReturnType<typeof source>>;
async function source(ai = false) {
  const chat = randomUUID(),
    root = ai ? null : randomUUID(),
    session = randomUUID(),
    conversation = randomUUID(),
    review = randomUUID(),
    operation = randomUUID(),
    notice = randomUUID();
  await query(
    "insert into app.conversations(id,organization_id,kind,name) values ($1,$2,$3,'Origin'),($4,$2,'work_session','Session')",
    [chat, org, ai ? "ai_chat" : "channel", conversation],
  );
  await query(
    "insert into app.conversation_members(organization_id,conversation_id,member_kind,member_id) values ($1,$2,'user',$3)",
    [org, chat, creator],
  );
  if (ai) {
    await query("insert into app.ai_chats(organization_id,conversation_id,owner_user_id) values ($1,$2,$3)", [
      org,
      chat,
      creator,
    ]);
    await grant(chat);
  } else {
    await query(
      "insert into app.messages(organization_id,id,conversation_id,seq,author_kind,author_id,body) values ($1,$2,$3,1,'user',$4,'Origin')",
      [org, root, chat, creator],
    );
  }
  const readers = [
    {
      userId: creator,
      sourceAccess: ai ? "owner" : null,
      template: "owner",
      permissions: ["work_session.read", "work_session.prompt"],
    },
    {
      userId: host,
      sourceAccess: ai ? "view" : null,
      template: "viewer",
      permissions: ["work_session.read"],
    },
  ];
  const insert = (
    rootId: string | null = root,
  ) => sql`insert into app.work_launch_reviews(organization_id,requester_id,operation_id,id,session_id,source_kind,conversation_id,thread_root_id,
  project_id,device_id,host_generation,runtime,settings,source_revision,fingerprint,readers,protected_input,client_kind,expires_at)
 values (${org},${creator},${operation},${review},${session},${ai ? "ai_chat" : "thread"},${chat},${rootId},
 ${project},${device},1,'claude-code','{}',repeat('a',64),repeat('b',64),${JSON.stringify(readers)}::jsonb,
 '{"ciphertext":"opaque","tag":"test","iv":"test"}','web',now()+interval '9 minutes')`;
  return { chat, root, session, conversation, review, operation, notice, insert };
}
function grant(chat: string) {
  return query(
    "insert into app.ai_chat_grants(organization_id,conversation_id,subject_kind,subject_id,level,granted_by) values($1,$2,'user',$3,'view',$4)",
    [org, chat, host, creator],
  );
}
function consume(s: Source) {
  return sql`update app.work_launch_reviews set state='consumed' where id=${s.review} returning state,protected_input`;
}
async function start(tx: Tx, s: Source) {
  const row = await tx.execute(consume(s));
  expect(row.rows).toEqual([{ state: "consumed", protected_input: null }]);
  await tx.execute(sql`insert into app.work_sessions(id,organization_id,conversation_id,project_id,device_id,title,visibility,created_by)
 values(${s.session},${org},${s.conversation},${project},${device},'Session','owner',${creator}) returning id`);
}
async function activate(s: Source, message: string = s.notice) {
  return db.withTenant({ organizationId: org, userId: creator }, async (tx) => {
    await start(tx, s);
    const { rows } = await tx.execute<{ generation: string }>(
      sql`select app.post_work_launch(${s.review},${message},2) as generation`,
    );
    return rows[0]!.generation;
  });
}
const denied = { cause: { code: "42501" } };

it("requires the reviewed requester, exact thread and a new system notice", async () => {
  const s = await source(),
    other = await source();
  await expect(as(host, s.insert())).rejects.toMatchObject(denied);
  await expect(as(creator, s.insert(other.root))).rejects.toMatchObject({ cause: { code: "23514" } });
  await as(creator, s.insert());
  const read = sql`select id from app.work_launch_reviews where id=${s.review}`;
  expect(await as(creator, read)).toHaveLength(1);
  for (const who of [host, admin, null]) {
    expect(await as(who, read)).toHaveLength(0);
    expect(await as(who, consume(s))).toHaveLength(0);
  }
  expect(await as(foreign, read, otherOrg)).toHaveLength(0);
  await expect(
    as(creator, sql`update app.work_launch_reviews set requester_id=${host}`),
  ).rejects.toMatchObject(denied);
  await expect(as(creator, sql`insert into app.work_launch_origins default values`)).rejects.toMatchObject(
    denied,
  );
  await expect(as(admin, sql`insert into app.work_result_cards default values`)).rejects.toMatchObject(
    denied,
  );
  const bare = randomUUID();
  await query(
    "insert into app.messages(id,organization_id,conversation_id,seq,author_kind,body) values($1,$2,$3,3,'system','Work Zone update')",
    [bare, org, s.chat],
  );
  for (const id of [bare, s.root!])
    await expect(activate(s, id)).rejects.toMatchObject({ cause: { code: "23505" } });
  const generation = await activate(s);
  const notice = await as(
    creator,
    sql`select author_kind,author_id,thread_id from app.messages where id=${s.notice}`,
  );
  expect(notice).toEqual([{ author_kind: "system", author_id: null, thread_id: s.root }]);
  await expect(
    as(creator, sql`update app.messages set author_kind='user',author_id=${creator} where id=${s.notice}`),
  ).rejects.toMatchObject({ cause: { code: "23514" } });
  await expect(
    as(creator, sql`select app.post_work_launch(${s.review},${randomUUID()},4)`),
  ).rejects.toMatchObject({ cause: { code: "23514" } });
  expect(
    await as(creator, sql`select * from app.work_launch_origins where work_session_id=${s.session}`),
  ).toHaveLength(1);
  const advance = sql`select app.advance_work_card(${s.notice},${generation},1,'running') as v`;
  expect(await as(creator, advance)).toEqual([{ v: null }]);
  expect(await as(null, advance)).toEqual([{ v: 2 }]);
  expect(await as(null, advance)).toEqual([{ v: null }]);
  await as(creator, sql`update app.messages set deleted_at=now(),body='' where id=${s.root}`);
  expect(
    await as(
      creator,
      sql`select version,retired_at is not null as retired from app.work_launch_origins where message_id=${s.notice}`,
    ),
  ).toEqual([{ version: 3, retired: true }]);
  expect(await as(creator, sql`select id from app.work_sessions where id=${s.session}`)).toHaveLength(1);
});

it("keeps concealed and missing launch records closed to the host, admin and creator", async () => {
  const s = await source(true);
  await as(creator, s.insert());
  // Simulate an interrupted caller that commits the reservation but never posts its notice.
  await db.withTenant({ organizationId: org, userId: creator }, (tx) => start(tx, s));
  for (const userId of [host, admin, creator]) {
    expect(await as(userId, sql`select id from app.work_sessions where id=${s.session}`)).toHaveLength(0);
    expect(await as(userId, sql`select app.work_session_access(${s.session},${userId}) as facts`)).toEqual([
      { facts: ["launch_blocked"] },
    ]);
  }
});

it("caps even direct ownership changes and never inherits a regranted source or follow epoch", async () => {
  const s = await source(true);
  await as(creator, s.insert());
  const generation = await activate(s);
  const read = sql`select id from app.work_sessions where id=${s.session}`;
  expect(await as(creator, read)).toHaveLength(1);
  expect(await as(host, read)).toHaveLength(1);
  expect(await as(admin, read)).toHaveLength(0);
  expect(await as(foreign, read, otherOrg)).toHaveLength(0);
  expect(
    await as(host, sql`select permissions from app.work_launch_readers where work_session_id=${s.session}`),
  ).toEqual([{ permissions: ["work_session.read"] }]);
  await expect(
    as(
      host,
      sql`update app.work_launch_readers set permissions=array['work_session.read','work_session.prompt']`,
    ),
  ).rejects.toMatchObject(denied);
  const [{ epoch }] = (await as(
    host,
    sql`insert into app.work_session_follows(organization_id,work_session_id,user_id)
   values (${org},${s.session},${host}) returning epoch`,
  )) as [{ epoch: string }];
  const follow = (
    epochId: string,
    gen = generation,
  ) => sql`insert into app.work_launch_follows(organization_id,work_session_id,user_id,epoch,conversation_id,message_id,generation)
    values(${org},${s.session},${host},${epochId},${s.chat},${s.notice},${gen})`;
  await expect(as(host, follow(epoch, randomUUID()))).rejects.toMatchObject(denied);
  await as(host, follow(epoch));
  expect(
    await as(host, sql`select epoch from app.work_launch_follows where work_session_id=${s.session}`),
  ).toHaveLength(1);
  await as(
    host,
    sql`update app.work_session_follows set revoked_at=now() where work_session_id=${s.session}`,
  );
  await as(host, sql`update app.work_session_follows set revoked_at=null where work_session_id=${s.session}`);
  await expect(as(host, follow(epoch))).rejects.toMatchObject(denied);
  expect(
    await as(host, sql`select epoch from app.work_launch_follows where work_session_id=${s.session}`),
  ).toHaveLength(0);
  await query("update app.ai_chat_grants set revoked_at=now() where conversation_id=$1", [s.chat]);
  expect(await as(host, read)).toHaveLength(0);
  await grant(s.chat);
  expect(await as(host, read)).toHaveLength(0);
  await query("update app.work_sessions set created_by=$1,visibility='project' where id=$2", [
    admin,
    s.session,
  ]);
  expect(await as(admin, read)).toHaveLength(0);
  expect(await as(creator, read)).toHaveLength(1);
});

async function publication(s: Source) {
  const rows = await as(
    creator,
    sql`insert into app.session_artifact_transfers
 (organization_id,work_session_id,device_id,project_id,actor_id,operation_id,request_hash,recipient_ids,
 checkout_generation,device_generation,connection_id,selection,source,policy_revision,retention_days,expires_at,retire_at)
 values(${org},${s.session},${device},${project},${creator},uuidv7(),repeat('a',64),array[${host}::uuid],
 uuidv7(),1,${connection},jsonb_build_object('path','file.txt','identity',repeat('a',43),'expiresAt',now()+interval '1 minute'),
 '{}'::jsonb,2,30,now()+interval '1 minute',now()+interval '30 days') returning id,artifact_id`,
  );
  const transfer = String(rows[0]!.id),
    artifact = String(rows[0]!.artifact_id),
    seal = randomUUID();
  await query(
    "insert into app.device_commands(id,organization_id,work_session_id,device_id,kind,status) values($1,$2,$3,$4,'session.artifact.publish','acked')",
    [transfer, org, s.session, device],
  );
  await query(
    "insert into app.secrets(id,organization_id,name,kind,ciphertext,iv,tag) values($1,$2,'Fixture','session_artifact_key','c','i','t')",
    [seal, org],
  );
  await query(
    `update app.session_artifact_transfers set command_id=id,key_ref=$2,attempt_id=uuidv7(),attempt_state='complete',attempt_generation=1,
   manifest=jsonb_build_object('sizeBytes',2,'contentType','text/plain','sha256',repeat('a',64),'checks','passed','policyRevision',2),
   verification='verified',receipt_id=$3,ack='accepted',ack_receipt_id=$3,status='published' where id=$1`,
    [transfer, seal, randomUUID()],
  );
  await query(
    `insert into app.session_artifacts(organization_id,id,version,work_session_id,transfer_id,actor_id,filename,content_type,size_bytes,sha256)
   values($1,$2,1,$3,$4,$5,'file.txt','text/plain',2,repeat('a',64))`,
    [org, artifact, s.session, transfer, creator],
  );
  return artifact;
}

it("requires a live matching AI launch and exact publication for one result per artifact revision", async () => {
  const s = await source(true),
    other = await source(true);
  await as(creator, s.insert());
  const generation = await activate(s);
  const artifact = await publication(s);
  const target = {
    operation: randomUUID(),
    session: s.session,
    chat: s.chat,
    launch: s.notice,
    generation,
    artifact,
    version: 1,
  };
  function post(change: Partial<typeof target> = {}) {
    const t = { ...target, ...change };
    return sql`select app.post_work_result(${t.operation},${t.session},${t.artifact},${t.version},${t.chat},null,${t.launch},${t.generation},${randomUUID()},3) as gen`;
  }
  // A source launch alone does not activate the session on another member's machine.
  const publicationRead = sql`select version from app.session_artifacts where id=${artifact} and work_session_id=${s.session}`;
  expect(await as(creator, publicationRead)).toEqual([]);
  await expect(as(creator, post())).rejects.toMatchObject({ cause: { code: "23514" } });
  const activated = await query(
    `insert into app.work_session_admissions
    (organization_id, session_id, device_id, owner_user_id, requester_id, key_generation, project_id,
     runtime, permission_mode, operation_id, fingerprint, state, decided_by, decided_at, activated_session_id)
    select w.organization_id, w.id, w.device_id, d.owner_user_id, w.created_by, d.key_generation, w.project_id,
           w.runtime, w.permission_mode, $3, repeat('b',64), 'activated', d.owner_user_id, now(), w.id
    from app.work_sessions w join app.devices d on d.organization_id=w.organization_id and d.id=w.device_id
    where w.organization_id=$1 and w.id=$2 and d.owner_user_id=$4 and w.created_by=$5`,
    [org, s.session, s.operation, host, creator],
  );
  expect(activated.rowCount).toBe(1);
  expect(await as(creator, publicationRead)).toEqual([{ version: 1 }]);
  expect(await as(host, publicationRead)).toEqual([]);
  for (const change of [
    { session: other.session },
    { chat: other.chat },
    { launch: other.notice },
    { generation: randomUUID() },
    { artifact: randomUUID() },
    { version: 2 },
  ])
    await expect(as(creator, post(change))).rejects.toMatchObject({ cause: { code: "23514" } });
  await expect(as(host, post())).rejects.toMatchObject({ cause: { code: "23514" } });
  await expect(as(foreign, post(), otherOrg)).rejects.toMatchObject({ cause: { code: "23514" } });
  expect((await as(creator, post()))[0]?.gen).toBeTruthy();
  await expect(as(creator, post({ operation: randomUUID() }))).rejects.toMatchObject({
    cause: { code: "23505" },
  });
  expect(
    await as(creator, sql`select version from app.work_result_cards where work_session_id=${s.session}`),
  ).toEqual([{ version: 1 }]);
  expect(
    await as(host, sql`select version from app.work_result_cards where work_session_id=${s.session}`),
  ).toHaveLength(0);
  await as(creator, sql`update app.messages set deleted_at=now(),body='' where id=${s.notice}`);
  await expect(as(creator, post())).rejects.toMatchObject({ cause: { code: "23514" } });
  expect(
    await as(
      creator,
      sql`select version,retired_at is not null as retired from app.work_result_cards where work_session_id=${s.session}`,
    ),
  ).toEqual([{ version: 2, retired: true }]);
});
