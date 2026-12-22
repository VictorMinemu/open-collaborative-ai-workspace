import { randomUUID } from "node:crypto";
import type pg from "pg";

export const privateTables = [
  "private_sessions",
  "usage_attempts",
  "usage_bands",
  "meeting_intakes",
  "meeting_segments",
  "meeting_drafts",
  "meeting_publications",
  "meeting_calendars",
  "meeting_occurrences",
  "meeting_claims",
  "native_installations",
  "native_deliveries",
].map((name) => `app.${name}`);

/** One genuine row per owner relation, shared with the exhaustive RLS suite. */
export async function seedChmu(c: pg.Client, org: string, owner: string) {
  const server = randomUUID(),
    account = randomUUID();
  const insert = async (table: string, fields: string, values: string, params: string[] = []) => {
    const row = await c.query<{ id: string }>(
      `insert into app.${table}(organization_id,owner_user_id,${fields}) values($1,$2,${values}) returning id`,
      [org, owner, ...params],
    );
    return row.rows[0]!.id;
  };
  await c.query(
    "insert into app.mcp_servers(id,organization_id,name,safe_name,transport,url,auth_mode,oauth_status) values ($1,$2,'Calendar','meeting-fixture','streamable-http','https://calendar.example.test','per_member_oauth','ready')",
    [server, org],
  );
  // 07.40: the meeting selections bind a member's own account (member custody, owner audience) in connector_accounts.
  await c.query(
    `insert into app.connector_accounts(id,organization_id,server_id,custody,method,audience_kind,owner_user_id,label,label_key,is_default,aad_form,status)
     values ($1,$2,$4,'member','oauth','owner',$3,'Account 1','account 1',true,2,'connected')`,
    [account, org, owner, server],
  );
  await insert("private_sessions", "login_id,model_ref,review_id", "'session','mock/model','test'");
  await insert(
    "usage_attempts",
    "producer,execution_key,ordinal,grant_id,backend,provider,model_id,policy_day",
    "'chat',uuidv7(),1,uuidv7(),'mock','mock','m',current_date",
  );
  await insert("usage_bands", "budget,policy_day,band", "'org_key.requests',current_date,80");
  const intake = await insert(
    "meeting_intakes",
    "source,engine,total_frames,login_id,expires_at",
    "'audio','mock',8000,'session',now()+interval '1 hour'",
  );
  await insert(
    "meeting_segments",
    "intake_id,part,attempt,request_key,frames,state",
    "$3,0,1,uuidv7(),8000,'processing'",
    [intake],
  );
  const draft = await insert("meeting_drafts", "intake_id,document", "$3,'{}'", [intake]);
  await insert(
    "meeting_publications",
    "draft_id,revision,channel_id,action_hash,expires_at",
    "$3,1,uuidv7(),'h',now()+interval '1 minute'",
    [draft],
  );
  const cal = await insert(
    "meeting_calendars",
    "server_id,connection_id,calendar_id,source_version",
    "$3,$4,'test',repeat('a',64)",
    [server, account],
  );
  const event = await insert(
    "meeting_occurrences",
    "calendar_id,instance_key,external_id,revision,zone",
    "$3,'key','id','v1','UTC'",
    [cal],
  );
  await insert("meeting_claims", "occurrence_id,operation,revision,due_at", "$3,'notify','v1',now()", [
    event,
  ]);
  const install = await insert(
    "native_installations",
    "login_id,generation,platform,app_id,environment,consented_at,expires_at,revoked_at,token_key",
    "'login',uuidv7(),'ios','test','sandbox',now(),now(),now(),'retired'",
  );
  await insert(
    "native_deliveries",
    "installation_id,revision,notice_id,event_key,expires_at",
    "$3,1,uuidv7(),'test',now()",
    [install],
  );
}
