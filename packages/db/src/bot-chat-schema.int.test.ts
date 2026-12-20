import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDatabase, type TestDatabase } from "./testing";

let db: TestDatabase;
let owner: pg.Client;
let app: pg.Client;
const org = randomUUID(),
  otherOrg = randomUUID(),
  ana = randomUUID(),
  mia = randomUUID(),
  sam = randomUUID(),
  agent = randomUUID(),
  conversation = randomUUID(),
  message = randomUUID();
const tables = ["bot_chat_queue", "bot_chat_settings", "message_context_refs"];
beforeAll(async () => {
  db = await startTestDatabase();
  owner = new pg.Client({ connectionString: db.migratorUrl });
  app = new pg.Client({ connectionString: db.appUrl });
  await owner.connect();
  await app.connect();
  for (const id of [org, otherOrg])
    await owner.query("insert into auth.organization (id,name,slug) values ($1,'Org',$2)", [id, id]);
  for (const [id, role] of [
    [ana, "standard"],
    [mia, "standard"],
    [sam, "admin"],
  ]) {
    await owner.query("insert into auth.user(id,name,email) values($1,'User',$2)", [
      id,
      `${id}@example.test`,
    ]);
    await owner.query(
      "insert into app.org_members(organization_id,user_id,display_name,role) values ($1,$2,'User',$3)",
      [org, id, role],
    );
  }
  await owner.query(
    "insert into app.agents(id,organization_id,name,username,instructions,model_provider,model_id,scope,owner_user_id) values($1,$2,'Nova','nova','Help','mock','mock-1','personal',$3)",
    [agent, org, ana],
  );
  await owner.query(
    "insert into app.conversations(id,organization_id,kind,visibility,created_by) values($1,$2,'agent_chat','private',$3)",
    [conversation, org, ana],
  );
  await owner.query(
    "insert into app.messages(id,organization_id,conversation_id,seq,author_kind,author_id,body) values($1,$2,$3,1,'user',$4,'Hi')",
    [message, org, conversation, ana],
  );
  await owner.query(
    "insert into app.bot_chat_queue(organization_id,conversation_id,agent_id,message_id,author_user_id,position,state) values ($1,$2,$3,$4,$5,1,'queued')",
    [org, conversation, agent, message, ana],
  );
  await owner.query(
    "insert into app.bot_chat_settings(organization_id,conversation_id,agent_id,user_id,model_mode) values ($1,$2,$3,$4,'auto')",
    [org, conversation, agent, ana],
  );
  await owner.query(
    "insert into app.message_context_refs(organization_id,message_id,author_user_id,ordinal,kind,conversation_id) values ($1,$2,$3,1,'channel',$4)",
    [org, message, ana, randomUUID()],
  );
});
afterAll(async () => {
  await app?.end();
  await owner?.end();
  await db?.stop();
});
describe("bot chat private storage", () => {
  it.each(tables)("enforces the tenant and owner on %s even for admins", async (table) => {
    for (const [tenant, user, n] of [
      [org, ana, 1],
      [org, mia, 0],
      [org, sam, 0],
      [otherOrg, ana, 0],
      [org, "", 1],
    ] as const) {
      await app.query("begin");
      try {
        await app.query(
          "select set_config('app.organization_id',$1,true),set_config('app.user_id',$2,true)",
          [tenant, user],
        );
        expect((await app.query(`select * from app.${table}`)).rowCount).toBe(n);
        expect((await app.query(`update app.${table} set organization_id=organization_id`)).rowCount).toBe(n);
        expect(
          (
            await app.query("select has_table_privilege(current_user,$1,'TRUNCATE') as granted", [
              `app.${table}`,
            ])
          ).rows[0].granted,
        ).toBe(false);
      } finally {
        await app.query("rollback");
      }
    }
  });
  it("rejects inconsistent states and unsafe settings", async () => {
    for (const [statement, constraint] of [
      ["update app.bot_chat_queue set state='steering'", "bot_chat_queue_steer_ids"],
      ["update app.bot_chat_queue set position=0", "bot_chat_queue_position"],
      ["update app.bot_chat_settings set model_mode='fixed'", "bot_chat_settings_fixed_model"],
      ["update app.bot_chat_settings set effort='extreme'", "bot_chat_settings_effort"],
      ["update app.message_context_refs set kind='thread'", "message_context_refs_kind_shape"],
      ["update app.message_context_refs set ordinal=4", "message_context_refs_ordinal"],
      ["update app.agents set chat_models=array_fill('x'::text,array[21])", "agents_chat_models_max"],
    ] as const)
      await expect(owner.query(statement)).rejects.toThrow(constraint);
  });
  it("keeps the global due-id finder outside member, administrator and tenant transactions", async () => {
    for (const [tenant, user] of [
      [org, ana],
      [org, mia],
      [org, sam],
      [otherOrg, ana],
      [otherOrg, ""],
      [org, ""],
    ] as const) {
      await app.query("begin");
      try {
        await app.query(
          "select set_config('app.organization_id',$1,true),set_config('app.user_id',$2,true)",
          [tenant, user],
        );
        expect((await app.query("select * from app.due_bot_chat_queues()")).rows).toEqual([]);
      } finally {
        await app.query("rollback");
      }
    }
    expect((await app.query("select * from app.due_bot_chat_queues()")).rows).toEqual([
      { organization_id: org, agent_id: agent, conversation_id: conversation },
    ]);
  });
  it("finds only due ids and excludes a running turn until stale", async () => {
    const due = (at: string) => app.query(`select * from app.due_bot_chat_queues(now()+interval '${at}',1)`);
    expect((await due("0 minutes")).rows).toEqual([
      { organization_id: org, agent_id: agent, conversation_id: conversation },
    ]);
    await owner.query("begin");
    try {
      await owner.query(
        "insert into app.agent_turns(event_id,organization_id,agent_id,user_id,conversation_id,conversation_kind,message_id) values($1,$2,$3,$4,$5,'agent_chat',$6)",
        [randomUUID(), org, agent, ana, conversation, message],
      );
      expect((await owner.query("select * from app.due_bot_chat_queues()")).rowCount).toBe(0);
      expect(
        (await owner.query("select * from app.due_bot_chat_queues(now()+interval '31 minutes')")).rowCount,
      ).toBe(1);
    } finally {
      await owner.query("rollback");
    }
  });
});
