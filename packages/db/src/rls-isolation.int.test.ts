import { generateKeyPairSync, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { DEFAULT_AI_CHAT_POLICY } from "@ocw/contracts";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isDelgTable, PRIVATE_WRITES, seedDelgTenant } from "./delg-fixture";
import { seedMiniAppTables } from "./mini-app-fixture";
import { createTenantDb, type TenantDb } from "./tenant";
import { startTestDatabase, type TestDatabase } from "./testing";
import { BACKGROUND_TABLES, seedBackground } from "./testing-background";
import { privateTables, seedChmu } from "./testing-chmu";

/**
 * FOUND-02/03: every org-scoped table in schema `app` has RLS + FORCE + a policy, cross-tenant reads return
 * 0 rows and cross-tenant writes fail when connected as ocw_app; ocw_app cannot touch schema `auth`.
 * A new table without a fixture below FAILS this test (new tables cannot dodge it).
 */

let tdb: TestDatabase;
let migrator: pg.Client;
let app: pg.Client;

const A = randomUUID();
const B = randomUUID();

// Exercise the reviewed writes as the application user. The migrator supplies
// the host, conversation and previously verified artifact, never a forged card.
async function seedReviewedSession(c: pg.Client, org: string, user: string, device: string, project: string) {
  const q = (text: string, values: unknown[]) => c.query(text, values);
  const ws = randomUUID(),
    conv = randomUUID(),
    channel = randomUUID(),
    review = randomUUID(),
    message = randomUUID();
  await q(
    `insert into app.conversations(id,organization_id,kind,name)
     values ($1,$2,'work_session','Fixture'),($3,$2,'channel','Origin')`,
    [conv, org, channel],
  );
  await q(
    "insert into app.conversation_members(organization_id,conversation_id,member_kind,member_id) values ($1,$2,'user',$3)",
    [org, channel, user],
  );
  await q(
    "insert into app.work_zone_policies(organization_id,artifact_storage_mode,artifact_policy_revision) values ($1,'encrypted_only',2)",
    [org],
  );
  const actor = { organizationId: org, userId: user };
  const db = createTenantDb(tdb.appUrl, { max: 1 });
  try {
    const readers = [{ userId: user, template: "owner", permissions: ["work_session.read"] }];
    await db.withTenant(actor, async (tx) => {
      await tx.execute(sql`insert into app.work_launch_reviews
        (organization_id,requester_id,operation_id,id,session_id,source_kind,conversation_id,
        project_id,device_id,host_generation,runtime,settings,source_revision,fingerprint,readers,protected_input,client_kind,expires_at)
        values (${org},${user},uuidv7(),${review},${ws},'channel',${channel},${project},${device},1,
        'claude-code','{}',repeat('a',64),repeat('b',64),${JSON.stringify(readers)}::jsonb,
        '{"ciphertext":"opaque","tag":"test","iv":"test"}','web',now()+interval '9 minutes')`);
    });
    await db.withTenant(actor, async (tx) => {
      const transition = await tx.execute(sql`update app.work_launch_reviews
        set state='consumed' where id=${review} returning state,protected_input`);
      expect(transition.rows).toEqual([{ state: "consumed", protected_input: null }]);
      await tx.execute(sql`insert into app.work_sessions
        (id,organization_id,conversation_id,project_id,device_id,title,visibility,created_by)
        values (${ws},${org},${conv},${project},${device},'Fixture','owner',${user})`);
      await tx.execute(sql`select app.post_work_launch(${review},${message},1)`);
      await tx.execute(sql`insert into app.work_session_follows(organization_id,work_session_id,user_id)
        values (${org},${ws},${user})`);
      const followed = await tx.execute(sql`insert into app.work_launch_follows
        (organization_id,work_session_id,user_id,epoch,conversation_id,message_id,generation)
        select f.organization_id,f.work_session_id,f.user_id,f.epoch,o.conversation_id,o.message_id,o.generation
        from app.work_session_follows f join app.work_launch_origins o using(organization_id,work_session_id)
        where f.work_session_id=${ws} and f.user_id=${user} and o.message_id=${message}`);
      expect(followed.rowCount).toBe(1);
    });
    const artifact = await seedSessionArtifact(c, org, user, device, project, ws);
    await db.withTenant(actor, async (tx) => {
      await tx.execute(
        sql`select app.post_work_result(uuidv7(),${ws},${artifact},1,${channel},null,null,null,uuidv7(),2)`,
      );
    });
  } finally {
    await db.close();
  }
}

async function seedSessionArtifact(
  c: pg.Client,
  org: string,
  user: string,
  device: string,
  project: string,
  ws: string,
) {
  const q = (text: string, values: unknown[]) => c.query(text, values);
  // The real reservation trigger seeds both cleanup records and the pending share.
  const transfer = randomUUID(),
    artifact = randomUUID(),
    seal = randomUUID(),
    receipt = randomUUID();
  await q(
    `insert into app.device_commands(id,organization_id,work_session_id,device_id,kind,status)
    values($1,$2,$3,$4,'session.artifact.publish','acked')`,
    [transfer, org, ws, device],
  );
  await q(
    `insert into app.secrets(id,organization_id,name,kind,ciphertext,iv,tag)
    values($1,$2,'fixture','session_artifact_key','c','i','t')`,
    [seal, org],
  );
  await q(
    `insert into app.session_artifact_transfers
    (id,organization_id,work_session_id,device_id,project_id,actor_id,operation_id,request_hash,recipient_ids,
    checkout_generation,device_generation,connection_id,selection,source,policy_revision,retention_days,
    expires_at,retire_at,artifact_id,command_id,key_ref,attempt_id,attempt_state,attempt_generation,
    manifest,verification,receipt_id,ack,ack_receipt_id,status)
    values ($1,$2,$3,$4,$5,$6,uuidv7(),repeat('a',64),array[$6::uuid],uuidv7(),1,uuidv7(),
     jsonb_build_object('path','file.md','identity',repeat('a',43),'expiresAt',now()+interval '5 minutes'),
     '{}'::jsonb,2,30,now()+interval '5 minutes',now()+interval '30 days',$7,$1,$8,uuidv7(),'complete',1,
     jsonb_build_object('sizeBytes',1,'contentType','text/markdown','sha256',repeat('a',64),'checks','passed','policyRevision',2),
     'verified',$9,'accepted',$9,'published')`,
    [transfer, org, ws, device, project, user, artifact, seal, receipt],
  );
  await q(
    `insert into app.session_artifacts
    (organization_id,id,version,work_session_id,transfer_id,actor_id,filename,content_type,size_bytes,sha256)
    values($1,$2,1,$3,$4,$5,'file.md','text/markdown',1,repeat('a',64))`,
    [org, artifact, ws, transfer, user],
  );
  await q(
    `update app.session_artifact_shares set state='active',published_id=artifact_id,activated_at=now()
    where transfer_id=$1`,
    [transfer],
  );
  await q(
    `insert into app.session_artifact_links
    (organization_id,work_session_id,artifact_id,version,recipient_id,share_id,generation,token_hash,purpose,expires_at)
    select organization_id,work_session_id,artifact_id,version,recipient_id,id,generation,repeat('a',64),'preview',
      now()+interval '1 minute' from app.session_artifact_shares where transfer_id=$1`,
    [transfer],
  );
  return artifact;
}

/** ADR-0173: one app with a version, a collection, a share and a row; the counter row comes from its trigger. */
async function seedMadeApp(
  c: pg.Client,
  org: string,
  user: string,
  service: { server: string; account: string },
) {
  const app = randomUUID();
  await c.query(
    "insert into app.apps(id,organization_id,owner_id,name,icon) values($1,$2,$3,'Trucks','🚚')",
    [app, org, user],
  );
  await c.query(
    "insert into app.app_versions(organization_id,app_id,number,author_id,made_by,source,collections) values($1,$2,1,$3,'person','<p>x</p>','[]')",
    [org, app, user],
  );
  await c.query(
    "insert into app.app_collections(organization_id,app_id,key,sees,changes,adds) values($1,$2,'trucks','everyone','everyone','everyone')",
    [org, app],
  );
  await c.query(
    "insert into app.app_shares(organization_id,app_id,target_kind,target_id,role,granted_by) values($1,$2,'person',$3,'use',$3)",
    [org, app, user],
  );
  await c.query(
    "insert into app.app_rows(organization_id,app_id,collection,author_id,updated_by,values) values($1,$2,'trucks',$3,$3,'{}')",
    [org, app, user],
  );
  await c.query(
    "insert into app.app_share_requests(organization_id,app_id,requested_by,target_kind,target_id,role) values($1,$2,$3,'organization',$1,'use')",
    [org, app, user],
  );
  await c.query(
    "insert into app.app_files(organization_id,app_id,uploader_id,name,type,size) values($1,$2,$3,'photo.png','image/png',10)",
    [org, app, user],
  );
  await c.query(
    "insert into app.app_service_grants(organization_id,app_id,user_id,server_id,account_id,tools,author_ids) values($1,$2,$3,$4,$5,'{read}',array[$3::uuid])",
    [org, app, user, service.server, service.account],
  );
  await c.query(
    `with w as (insert into app.app_work(organization_id,app_id,user_id,project_id,kind,title,brief)
       values($1,$2,$3,gen_random_uuid(),'item','Fix it','They cannot open it') returning id)
     insert into app.app_work_rows(organization_id,app_id,row_id,collection,work_id,seen,version)
     select $1,$2,r.id,r.collection,w.id,repeat('a',64),1 from w, app.app_rows r where r.app_id=$2`,
    [org, app, user],
  );
}

async function seedOrg(c: pg.Client, org: string) {
  const user = randomUUID();
  const conv = randomUUID();
  const msg = randomUUID();
  const agent = randomUUID();
  const secret = randomUUID();
  const device = randomUUID();
  const project = randomUUID();
  const ws = randomUUID();
  const q = (text: string, values: unknown[]) => c.query(text, values);
  await q("insert into auth.organization (id, name, slug) values ($1, $2, $3)", [
    org,
    `Org ${org}`,
    `org-${org}`,
  ]);
  await q("insert into auth.user (id, name, email) values ($1, 'U', $2)", [user, `${user}@example.test`]);
  await q(
    "insert into app.org_members (organization_id, user_id, display_name, role) values ($1, $2, 'U', 'admin')",
    [org, user],
  );
  await seedChmu(c, org, user);
  const unit = randomUUID();
  await q(
    "insert into app.org_units (id, organization_id, kind, name, path) values ($1, $2, 'department', 'Engineering', ARRAY[$1]::uuid[])",
    [unit, org],
  );
  await q("insert into app.unit_memberships (organization_id, unit_id, user_id) values ($1, $2, $3)", [
    org,
    unit,
    user,
  ]);
  await q(
    "insert into app.permission_rules (organization_id, subject_kind, permission, effect) values ($1, 'everyone', 'channel.create', 'deny')",
    [org],
  );
  await q(
    "insert into app.audit_events (organization_id, actor_kind, actor_id, resource_type, action, result) values ($1, 'user', $2, 'org', 'test.seed', 'success')",
    [org, user],
  );
  await q("insert into app.streams (id, organization_id, last_seq) values ($1, $2, 1)", [
    `conv:${conv}`,
    org,
  ]);
  await q(
    "insert into app.stream_events (stream_id, seq, organization_id, type, payload) values ($1, 1, $2, 'test', '{}')",
    [`conv:${conv}`, org],
  );
  await q(
    "insert into app.conversations (id, organization_id, kind, name, slug, created_by) values ($1, $2, 'channel', 'general', $3, $4)",
    [conv, org, `general-${conv}`, user],
  );
  await q(
    "insert into app.conversation_members (conversation_id, organization_id, member_kind, member_id, role) values ($1, $2, 'user', $3, 'owner')",
    [conv, org, user],
  );
  await q(
    "insert into app.messages (id, organization_id, conversation_id, seq, author_kind, author_id, body) values ($1, $2, $3, 1, 'user', $4, 'hi')",
    [msg, org, conv, user],
  );
  await q(
    "insert into app.agents (id, organization_id, name, username, instructions, model_provider, model_id) values ($1, $2, 'Bot', $3, 'be nice', 'mock', 'mock-1')",
    [agent, org, `bot-${agent.slice(0, 8)}`],
  );
  await q(
    "insert into app.agent_credentials (organization_id, agent_id, kind, token_hash) values ($1, $2, 'channel_plugin', $3)",
    [org, agent, `hash-${agent}`],
  );
  await q(
    "insert into app.secrets (id, organization_id, name, kind, ciphertext, iv, tag) values ($1, $2, 'k', 'provider_api_key', 'c', 'i', 't')",
    [secret, org],
  );
  await q(
    "insert into app.model_providers (organization_id, provider, secret_id, allowed_models) values ($1, 'mock', $2, '{mock-1}')",
    [org, secret],
  );
  await c.query(
    `insert into app.provider_model_lists (organization_id, provider, models) values ($1, 'anthropic', '[{"id":"claude-opus-9"}]')`,
    [org],
  );
  await q(
    "insert into app.devices (id, organization_id, owner_user_id, name, platform, token_hash) values ($1, $2, $3, 'laptop', 'darwin', $4)",
    [device, org, user, `dev-${device}`],
  );
  await q(
    "insert into app.device_enrollments (code_hash, organization_id, user_id, expires_at) values ($1, $2, $3, now() + interval '10 minutes')",
    [`code-${device}`, org, user],
  );
  await q(
    "insert into app.projects (id, organization_id, device_id, local_id, name) values ($1, $2, $3, 'p1', 'repo')",
    [project, org, device],
  );
  // ADR-0203: a terminal on the member's own computer, owner-only.
  await q(
    "insert into app.work_terminals (organization_id, user_id, device_id, project_id, name) values ($1, $2, $3, $4, 'Terminal')",
    [org, user, device, project],
  );
  const wsConv = randomUUID();
  await q(
    "insert into app.conversations (id, organization_id, kind, name) values ($1, $2, 'work_session', 'ws')",
    [wsConv, org],
  );
  await q(
    "insert into app.work_sessions (id, organization_id, conversation_id, project_id, device_id, title, created_by) values ($1, $2, $3, $4, $5, 'T', $6)",
    [ws, org, wsConv, project, device, user],
  );
  await q(
    "insert into app.work_session_follows (organization_id,work_session_id,user_id) values ($1,$2,$3)",
    [org, ws, user],
  );
  await q(
    `insert into app.work_session_participants
       (organization_id, work_session_id, principal_kind, principal_id, template, assigned_by, revision)
     values ($1, $2, 'agent', $3, 'reviewer', $4, 1)`,
    [org, ws, agent, user],
  );
  await q(
    "insert into app.work_prompts (organization_id, work_session_id, author_user_id, body, position) values ($1, $2, $3, 'do it', 1)",
    [org, ws, user],
  );
  await q(
    `insert into app.work_approvals (organization_id, work_session_id, request) values ($1, $2, '{"tool":"Edit","summary":"x","paths":["a.ts"]}')`,
    [org, ws],
  );
  await q(
    "insert into app.device_commands (organization_id, device_id, work_session_id, kind, payload) values ($1, $2, $3, 'prompt', '{}')",
    [org, device, ws],
  );

  // The original prompt and approval above predate operation receipts. Use a separate
  // bound turn for revocable approvals and an actual stop command for its retirement.
  const opPrompt = randomUUID(),
    opApproval = randomUUID(),
    operationId = randomUUID(),
    retirement = randomUUID();
  await q(
    `insert into app.work_prompts
      (id,organization_id,work_session_id,author_user_id,operation_id,body,position,execution_device_id,requested_mode,origin_source,client_kind)
    values ($1,$2,$3,$4,$5,'Bound',4,$6,'queue','web','web')`,
    [opPrompt, org, ws, user, operationId, device],
  );
  await q(
    `insert into app.work_prompt_operations
      (organization_id,user_id,actor_kind,actor_id,operation_id,verb,target_id,fingerprint,work_session_id,prompt_id)
    values ($1,$2,'user',$2,$3,'submit',$4,repeat('a',64),$4,$5)`,
    [org, user, operationId, ws, opPrompt],
  );
  await q(
    `insert into app.work_prompt_revisions
    (organization_id,work_session_id,prompt_id,version,queue_revision,actor_user_id,body,position,priority,run_next)
    values ($1,$2,$3,1,1,$4,'Before',4,'normal',false)`,
    [org, ws, opPrompt, user],
  );
  await q(
    `insert into app.work_approvals
    (id,organization_id,work_session_id,prompt_id,attempt_id,device_id,device_generation,deadline,tool,request,status,decision,decided_by,decided_at)
    values ($1,$2,$3,$4,uuidv7(),$5,1,now()+interval '1 minute','Read','{"tool":"Read","summary":"Check","paths":[]}','approved','session',$6,now())`,
    [opApproval, org, ws, opPrompt, device, user],
  );
  await q(
    `insert into app.device_commands(id,organization_id,device_id,work_session_id,kind) values($1,$2,$3,$4,'session.stop')`,
    [retirement, org, device, ws],
  );
  await q(
    `insert into app.work_session_retirements(organization_id,work_session_id,device_id,device_generation,command_id)
    values ($1,$2,$3,1,$4)`,
    [org, ws, device, retirement],
  );
  await q(
    `insert into app.work_session_allowances(organization_id,work_session_id,device_id,device_generation,approval_id,granted_by,tool,revoked_at,retirement_command_id)
    values ($1,$2,$3,1,$4,$5,'Read',now(),$6)`,
    [org, ws, device, opApproval, user, retirement],
  );

  // Phase 3.1 (personal bots and bot capabilities): one row per new table.
  const personal = randomUUID();
  const dm = randomUUID();
  const mcp = randomUUID();
  const plugin = randomUUID();
  await q(
    "insert into app.agents (id, organization_id, name, username, instructions, model_provider, model_id, scope, owner_user_id) values ($1, $2, 'Mine', $3, 'x', 'mock', 'mock-1', 'personal', $4)",
    [personal, org, `mine-${personal.slice(0, 8)}`, user],
  );
  await q(
    "insert into app.conversations (id, organization_id, kind, visibility, dm_key) values ($1, $2, 'dm', 'private', $3)",
    [dm, org, `agent:${personal}|user:${user}`],
  );
  await q("insert into app.bot_policies (organization_id) values ($1)", [org]);
  const eventId = randomUUID();
  await q(
    "insert into app.agent_turns (event_id, organization_id, agent_id, user_id, conversation_id, conversation_kind, message_id) values ($1, $2, $3, $4, $5, 'dm', $6)",
    [eventId, org, personal, user, dm, randomUUID()],
  );
  await q(
    "insert into app.agent_tool_calls (organization_id, event_id, agent_id, user_id, tool, source_kind, decision) values ($1, $2, $3, $4, 'web_search', 'builtin', 'allowed')",
    [org, eventId, personal, user],
  );
  await q(
    "insert into app.agent_usage_daily (organization_id, agent_id, day, turns) values ($1, $2, current_date, 1)",
    [org, personal],
  );
  await q(
    "insert into app.agent_limit_notices (organization_id, agent_id, conversation_id, day) values ($1, $2, $3, current_date)",
    [org, personal, dm],
  );
  await q(
    "insert into app.agent_memories (organization_id, agent_id, user_id, text) values ($1, $2, $3, 'likes tea')",
    [org, personal, user],
  );
  await q(
    "insert into app.mcp_servers (id, organization_id, name, safe_name, transport, url) values ($1, $2, 'Docs', $3, 'streamable-http', 'https://mcp.example.test')",
    [mcp, org, `m${mcp.replace(/-/g, "").slice(0, 8)}`],
  );
  await q(
    "insert into app.mcp_server_tools (organization_id, server_id, name, openclaw_name) values ($1, $2, 'search', 'mx__search')",
    [org, mcp],
  );
  await q(
    "insert into app.cell_plugins (id, organization_id, package_name, version, channel, artifact_sha256, risk, status) values ($1, $2, '@openclaw/duckduckgo-plugin', '2026.9.7', 'official', 'abc', 'low', 'approved')",
    [plugin, org],
  );
  await q(
    "insert into app.cell_plugin_tools (organization_id, plugin_row_id, name) values ($1, $2, 'web_search')",
    [org, plugin],
  );
  await q(
    "insert into app.bot_tool_grants (organization_id, agent_id, source_kind, source_id, tool_name) values ($1, $2, 'mcp', $3, 'search')",
    [org, personal, mcp],
  );

  // Phase 03.2 (Work Zone session controls): one row per new table.
  await q(
    "insert into app.device_grants (organization_id, device_id, principal_kind, principal_id, max_mode, created_by) values ($1, $2, 'user', $3, 'acceptEdits', $3)",
    [org, device, user],
  );
  // ADR-0127: one folder of the device shared with a person.
  await q(
    "insert into app.project_grants (organization_id, project_id, device_id, principal_kind, principal_id, max_mode, created_by) select $1, id, device_id, 'user', $2, 'acceptEdits', $2 from app.projects where organization_id = $1 and device_id = $3 limit 1",
    [org, user, device],
  );
  await q("insert into app.work_zone_policies (organization_id) values ($1)", [org]);

  // Phase 4 (chat workspace): one row per new table, on the seeded channel message.
  await q(
    "insert into app.message_versions (organization_id, message_id, version, kind, body, edited_by_kind, edited_by) values ($1, $2, 1, 'edit', 'hi there', 'user', $3)",
    [org, msg, user],
  );
  await q(
    "insert into app.message_reactions (organization_id, message_id, conversation_id, emoji, member_kind, member_id) values ($1, $2, $3, '👍', 'user', $4)",
    [org, msg, conv, user],
  );
  await q(
    "insert into app.message_pins (organization_id, conversation_id, message_id, pinned_by) values ($1, $2, $3, $4)",
    [org, conv, msg, user],
  );
  await q("insert into app.message_saves (organization_id, user_id, message_id) values ($1, $2, $3)", [
    org,
    user,
    msg,
  ]);
  await q(
    "insert into app.notifications (organization_id, user_id, kind, conversation_id, message_id, actor_kind, actor_id) values ($1, $2, 'mention', $3, $4, 'user', $2)",
    [org, user, conv, msg],
  );
  await q("insert into app.notification_prefs (organization_id, user_id) values ($1, $2)", [org, user]);
  await q(
    "insert into app.thread_reads (organization_id, user_id, root_message_id, last_read_seq) values ($1, $2, $3, 1)",
    [org, user, msg],
  );
  const attachment = randomUUID();
  await q(
    "insert into app.attachments (id, organization_id, conversation_id, uploader_id, filename, declared_type, size_bytes) values ($1, $2, $3, $4, 'plan.pdf', 'application/pdf', 1234)",
    [attachment, org, conv, user],
  );

  // Phase 5 (direct AI chat): one row per new table, on the seeded conversation and an assistant message.
  const assistant = randomUUID();
  const completedGen = randomUUID();
  const credentialSecret = randomUUID();
  await q(
    "insert into app.messages (id, organization_id, conversation_id, seq, author_kind, author_id, body, status) values ($1, $2, $3, 2, 'agent', null, '', 'streaming')",
    [assistant, org, conv],
  );
  await q("insert into app.ai_chats (conversation_id, organization_id, owner_user_id) values ($1, $2, $3)", [
    conv,
    org,
    user,
  ]);
  await q("insert into app.ai_user_preferences (organization_id, user_id) values ($1, $2)", [org, user]);
  // 07.13.1.1.3 (D-01): the member's Work Zone start preference, owner-only like their Work Zone sign-ins.
  await q("insert into app.work_zone_user_preferences (organization_id, user_id) values ($1, $2)", [
    org,
    user,
  ]);
  // ADR-0159: the member's own sidebar (an open section, a group and the chat in it), owner-only.
  const sidebarGroup = randomUUID();
  await q(
    "insert into app.sidebar_sections (organization_id, user_id, key, open) values ($1, $2, 'wz:personal', true)",
    [org, user],
  );
  await q(
    "insert into app.sidebar_groups (id, organization_id, user_id, area, name, position) values ($1, $2, $3, 'chats', 'Clients', 0)",
    [sidebarGroup, org, user],
  );
  await q(
    "insert into app.sidebar_group_items (organization_id, user_id, conversation_id, group_id) values ($1, $2, $3, $4)",
    [org, user, conv, sidebarGroup],
  );
  await q(
    "insert into app.sidebar_orders (organization_id, user_id, key, items) values ($1, $2, 'wz:sections', '{personal}')",
    [org, user],
  );
  await q(
    "insert into app.ai_generations (id, organization_id, conversation_id, assistant_message_id, requester_user_id, backend, provider, model_id, status, instance_id, finished_at) values ($1, $2, $3, $4, $5, 'org_key', 'anthropic', 'claude-sonnet-5-5', 'completed', 'api-1', now())",
    [completedGen, org, conv, assistant, user],
  );
  await q(
    "insert into app.ai_generations (organization_id, conversation_id, assistant_message_id, requester_user_id, backend, provider, model_id, attempt, instance_id) values ($1, $2, $3, $4, 'org_key', 'anthropic', 'claude-sonnet-5-5', 2, 'api-1')",
    [org, conv, assistant, user],
  );
  await q(
    "insert into app.ai_usage_records (organization_id, generation_id, kind, requester_user_id, conversation_id, message_id, backend, provider, model_id, input_tokens, output_tokens, cost_micros_usd, price_ref) values ($1, $2, 'chat', $3, $4, $5, 'org_key', 'anthropic', 'claude-sonnet-5-5', 10, 20, 220, '2026-10-06:anthropic/claude-sonnet-5-5')",
    [org, completedGen, user, conv, assistant],
  );
  await q(
    "insert into app.ai_usage_daily (organization_id, user_id, day, backend_class, generations, input_tokens, output_tokens, cost_micros_usd) values ($1, $2, current_date, 'org_key', 1, 10, 20, 220)",
    [org, user],
  );
  await q("insert into app.ai_chat_policies (organization_id) values ($1)", [org]);
  // 07.13.1.1.5 (D-02, D-03, D-05): the organization's dictation engine, the member's language (owner-only) and one
  // append-only usage record.
  await q("insert into app.dictation_settings (organization_id, engine) values ($1, 'self_hosted')", [org]);
  await q(
    "insert into app.dictation_user_preferences (organization_id, user_id, language) values ($1, $2, 'es')",
    [org, user],
  );
  await q(
    "insert into app.dictation_usage_records (organization_id, user_id, engine, model, audio_ms, metered) values ($1, $2, 'self_hosted', 'm', 3000, false)",
    [org, user],
  );
  await q(
    "insert into app.secrets (id, organization_id, name, kind, provider, ciphertext, iv, tag) values ($1, $2, 'chatgpt', 'user_model_credential', 'chatgpt_plan', 'c', 'i', 't')",
    [credentialSecret, org],
  );
  await q(
    "insert into app.user_model_credentials (organization_id, user_id, provider, secret_id, status) values ($1, $2, 'chatgpt_plan', $3, 'connected')",
    [org, user, credentialSecret],
  );
  await q(
    `insert into app.ai_chat_shares (organization_id, conversation_id, created_by, title, snapshot) values ($1, $2, $3, 'Trip plan', '{"messages":[]}')`,
    [org, conv, user],
  );

  // Phase 6 (multiplayer AI chat): one row per new table. An `ai_chat` conversation shared with a second person and
  // with the whole organization, a context row on its user message answered by a generation, an Agent Card on an
  // agent message in the channel and a follow of that card.
  const aiConv = randomUUID();
  const aiAsk = randomUUID();
  const aiAnswer = randomUUID();
  const aiGen = randomUUID();
  const guest = randomUUID();
  const cardMsg = randomUUID();
  await q(
    "insert into app.conversations (id, organization_id, kind, visibility, name, created_by) values ($1, $2, 'ai_chat', 'private', 'Trip plan', $3)",
    [aiConv, org, user],
  );
  await q("insert into app.ai_chats (conversation_id, organization_id, owner_user_id) values ($1, $2, $3)", [
    aiConv,
    org,
    user,
  ]);
  await q(
    "insert into app.conversation_members (conversation_id, organization_id, member_kind, member_id, role) values ($1, $2, 'user', $3, 'owner')",
    [aiConv, org, user],
  );
  await q(
    "insert into app.messages (id, organization_id, conversation_id, seq, author_kind, author_id, body) values ($1, $2, $3, 1, 'user', $4, 'Plan the trip')",
    [aiAsk, org, aiConv, user],
  );
  await q(
    "insert into app.messages (id, organization_id, conversation_id, seq, author_kind, author_id, body, status) values ($1, $2, $3, 2, 'agent', null, 'Here is a plan', 'completed')",
    [aiAnswer, org, aiConv],
  );
  await q(
    "insert into app.ai_generations (id, organization_id, conversation_id, user_message_id, assistant_message_id, requester_user_id, backend, provider, model_id, status, instance_id, finished_at) values ($1, $2, $3, $4, $5, $6, 'mock', 'mock', 'mock-1', 'completed', 'api-1', now())",
    [aiGen, org, aiConv, aiAsk, aiAnswer, user],
  );
  await q(
    "insert into app.ai_chat_grants (organization_id, conversation_id, subject_kind, subject_id, level, granted_by) values ($1, $2, 'user', $3, 'chat', $4)",
    [org, aiConv, guest, user],
  );
  await q(
    "insert into app.ai_chat_grants (organization_id, conversation_id, subject_kind, subject_id, level, granted_by) values ($1, $2, 'org', null, 'view', $3)",
    [org, aiConv, user],
  );
  await q(
    `insert into app.ai_message_context (message_id, organization_id, conversation_id, author_kind, access, level, addressed, answered_by_generation_id, model) values ($1, $2, $3, 'user', 'owner', 'owner', true, $4, '{"backend":"mock","provider":"mock","modelId":"mock-1"}')`,
    [aiAsk, org, aiConv, aiGen],
  );
  await q(
    "insert into app.messages (id, organization_id, conversation_id, seq, author_kind, author_id, body) values ($1, $2, $3, 3, 'agent', $4, 'Deploy web to production: pending')",
    [cardMsg, org, conv, agent],
  );
  await q(
    `insert into app.message_cards (message_id, organization_id, conversation_id, agent_id, kind, title, fields, status, actions) values ($1, $2, $3, $4, 'approval', 'Deploy web to production', '[{"label":"Environment","value":"production"}]', 'pending', '[{"kind":"approve","label":"Approve"}]')`,
    [cardMsg, org, conv, agent],
  );
  await q("insert into app.message_card_follows (organization_id, message_id, user_id) values ($1, $2, $3)", [
    org,
    cardMsg,
    user,
  ]);

  // Phase 07.1 (board channels and record templates): one row per new table. An organization-wide template, a
  // board channel created from it with one column, and a card on the board's first top-level message.
  const template = randomUUID();
  const board = randomUUID();
  const column = randomUUID();
  const cardRoot = randomUUID();
  await q(
    `insert into app.record_templates (id, organization_id, unit_id, name, prefix, naming_rule, fields, columns, created_by) values ($1, $2, null, 'Case file', 'EXP', '{prefix}-{seq:0000} · {summary}', '[{"key":"customer","label":"Customer","type":"text"}]', '[{"name":"Backlog","category":"backlog"}]', $3)`,
    [template, org, user],
  );
  await q(
    "insert into app.conversations (id, organization_id, kind, name, slug, created_by, layout) values ($1, $2, 'channel', 'cases', $3, $4, 'board')",
    [board, org, `cases-${board}`, user],
  );
  await q(
    "insert into app.conversation_members (conversation_id, organization_id, member_kind, member_id, role) values ($1, $2, 'user', $3, 'owner')",
    [board, org, user],
  );
  await q(
    `insert into app.boards (conversation_id, organization_id, template_id, prefix, naming_rule, fields, last_number) values ($1, $2, $3, 'EXP', '{prefix}-{seq:0000} · {summary}', '[{"key":"customer","label":"Customer","type":"text"}]', 1)`,
    [board, org, template],
  );
  await q(
    "insert into app.board_columns (id, organization_id, conversation_id, name, rank, category) values ($1, $2, $3, 'Backlog', 'a0', 'backlog')",
    [column, org, board],
  );
  await q(
    "insert into app.messages (id, organization_id, conversation_id, seq, author_kind, author_id, body) values ($1, $2, $3, 1, 'user', $4, 'EXP-0001 · Broken pump')",
    [cardRoot, org, board, user],
  );
  await q(
    `insert into app.board_cards (message_id, organization_id, conversation_id, column_id, rank, title, title_source, description, number, fields) values ($1, $2, $3, $4, 'a0', 'EXP-0001 · Broken pump', 'auto', 'Broken pump', 1, '{"customer":"Acme"}')`,
    [cardRoot, org, board, column],
  );

  // Phase 07.2 (scoped memory files and approvals): one row per new table, all in the department's SHARED scope so the
  // generic enumerator below counts them without an `app.user_id`. Personal rows (owner-only on top of the tenant
  // policy) have their own suite: memory-privacy.int.test.ts.
  const memScope = randomUUID();
  const memFile = randomUUID();
  const approval = randomUUID();
  await q("insert into app.memory_scopes (id, organization_id, kind, unit_id) values ($1, $2, 'unit', $3)", [
    memScope,
    org,
    unit,
  ]);
  await q(
    "insert into app.memory_files (id, organization_id, scope_id, path, content, bytes, updated_by_kind, updated_by_id) values ($1, $2, $3, 'MEMORY.md', '# Memory\n', 9, 'user', $4)",
    [memFile, org, memScope, user],
  );
  await q(
    `insert into app.approval_requests (id, organization_id, kind, mode, resource_type, resource_id, action_hash, requested_by_agent_id, requested_for_user_id, card_message_id, expires_at) values ($1, $2, 'memory.write', 'server_apply', 'memory_proposal', $3, $4, $5, $6, $7, now() + interval '14 days')`,
    [approval, org, randomUUID(), "f".repeat(64), agent, user, cardMsg],
  );
  await q(
    "insert into app.memory_file_revisions (organization_id, file_id, scope_id, version, op, path, content, lines_added, author_kind, author_id, approval_request_id) values ($1, $2, $3, 1, 'create', 'MEMORY.md', '# Memory\n', 1, 'user', $4, $5)",
    [org, memFile, memScope, user, approval],
  );
  await q(
    `insert into app.memory_proposals (organization_id, scope_id, file_id, path, op, base_version, content, content_sha256, findings, reader_count, tainted, requested_by_agent_id, requested_for_user_id) values ($1, $2, $3, 'MEMORY.md', 'append', 1, '- uses pnpm', $4, '[]', 3, false, $5, $6)`,
    [org, memScope, memFile, "e".repeat(64), agent, user],
  );

  // Phase 07.4 (per-member connectors, keychain, templates): one row per new table. A per-member OAuth connector with
  // a pre-registered client, the member's sealed connection, a member-account share in the channel, a personal key
  // granted to the personal bot, and a unit template (v1) the personal bot was started from. Secret-bearing columns
  // hold only ids / SecretReferences; the values are the sealed `app.secrets` rows.
  const crm = randomUUID();
  const clientSecret = randomUUID();
  const connSecret = randomUUID();
  const vaultSecret = randomUUID();
  const vaultItem = randomUUID();
  const agentTemplate = randomUUID();
  await q(
    "insert into app.mcp_servers (id, organization_id, name, safe_name, transport, url, auth_mode, oauth_status) values ($1, $2, 'CRM', $3, 'streamable-http', 'https://crm.example.test/mcp', 'per_member_oauth', 'ready')",
    [crm, org, `m${crm.replace(/-/g, "").slice(0, 8)}`],
  );
  await q(
    "insert into app.secrets (id, organization_id, name, kind, ciphertext, iv, tag) values ($1, $2, 'client', 'mcp_credential', 'c', 'i', 't'), ($3, $2, 'conn', 'connector_credential', 'c', 'i', 't'), ($4, $2, 'key', 'vault_item', 'c', 'i', 't')",
    [clientSecret, org, connSecret, vaultSecret],
  );
  await q(
    "insert into app.connector_oauth_clients (organization_id, server_id, issuer, client_id, client_secret_id, method) values ($1, $2, 'https://auth.crm.example.test', 'ocw-client', $3, 'pre_registered')",
    [org, crm, clientSecret],
  );
  // 07.40 (D-01, D-05): the member's own account lives in connector_accounts (member custody, owner audience, AAD form
  // 2); the share names that account.
  const memberAccount = randomUUID();
  await q(
    "insert into app.connector_accounts (id, organization_id, server_id, custody, method, audience_kind, owner_user_id, label, label_key, is_default, aad_form, status, secret_id, issuer, client_id, scopes, account_label, access_expires_at, created_by) values ($1, $2, $3, 'member', 'oauth', 'owner', $4, 'Account 1', 'account 1', true, 2, 'connected', $5, 'https://auth.crm.example.test', 'ocw-client', '{crm.read}', 'ada@example.test', now() + interval '1 hour', $4)",
    [memberAccount, org, crm, user, connSecret],
  );
  await q(
    "insert into app.member_account_shares (organization_id, user_id, conversation_id, resource_kind, resource_id, readers_at_grant) values ($1, $2, $3, 'connector', $4, 1)",
    [org, user, conv, memberAccount],
  );
  // Phase 07.14 (D-06): the organization's own account on an `org_oauth` server; only state, the bundle is sealed.
  const ops = randomUUID();
  const orgConnSecret = randomUUID();
  await q(
    "insert into app.mcp_servers (id, organization_id, name, safe_name, transport, url, auth_mode) values ($1, $2, 'Ops', $3, 'streamable-http', 'https://ops.example.test/mcp', 'org_oauth')",
    [ops, org, `m${ops.replace(/-/g, "").slice(0, 8)}`],
  );
  await q(
    "insert into app.secrets (id, organization_id, name, kind, ciphertext, iv, tag) values ($1, $2, 'org conn', 'connector_credential', 'c', 'i', 't')",
    [orgConnSecret, org],
  );
  // 07.40: the organization's per-server account (organization custody, company audience, AAD form 3).
  await q(
    "insert into app.connector_accounts (organization_id, server_id, custody, method, audience_kind, label, label_key, aad_form, status, secret_id, issuer, client_id, scopes, account_label, access_expires_at, created_by) values ($1, $2, 'org', 'oauth', 'company', 'ops@example.test', 'ops@example.test', 3, 'connected', $3, 'https://auth.ops.example.test', 'ocw-client', '{ops.read}', 'ops@example.test', now() + interval '1 hour', $4)",
    [org, ops, orgConnSecret, user],
  );
  await q(
    `insert into app.vault_items (id, organization_id, scope, owner_user_id, name, handle, kind, injection, allowed_hosts, secret_ref, created_by) values ($1, $2, 'personal', $3, 'ERP key', 'k_abcdefghij', 'api_key', '{"header":"Authorization","scheme":"bearer"}', '{erp.example.test}', $4::jsonb, $3)`,
    [vaultItem, org, user, JSON.stringify({ provider: "db", secretId: vaultSecret, organizationId: org })],
  );
  await q(
    "insert into app.agent_vault_grants (organization_id, agent_id, vault_item_id, created_by) values ($1, $2, $3, $4)",
    [org, personal, vaultItem, user],
  );
  // 07.4-07: an organization key too. Personal keys sit behind the owner-only policy, so a session without that owner
  // (the enumerator's tenant-only context) sees this one.
  const orgVaultSecret = randomUUID();
  await q(
    "insert into app.secrets (id, organization_id, name, kind, ciphertext, iv, tag) values ($1, $2, 'org key', 'vault_item', 'c', 'i', 't')",
    [orgVaultSecret, org],
  );
  const orgVaultItem = randomUUID();
  await q(
    `insert into app.vault_items (id, organization_id, scope, name, handle, kind, injection, allowed_hosts, secret_ref, created_by) values ($4, $1, 'unit', 'Org ERP key', 'k_orgkeyaaaa', 'api_key', '{"header":"Authorization","scheme":"bearer"}', '{erp.example.test}', $2::jsonb, $3)`,
    [
      org,
      JSON.stringify({ provider: "db", secretId: orgVaultSecret, organizationId: org }),
      user,
      orgVaultItem,
    ],
  );
  // 07.4-14 (WINDOWS #182): grants on a personal key are owner-only too; a grant on the organization key stays visible
  // to the tenant-only context.
  await q(
    "insert into app.agent_vault_grants (organization_id, agent_id, vault_item_id, created_by) values ($1, $2, $3, $4)",
    [org, personal, orgVaultItem, user],
  );
  await q(
    "insert into app.agent_templates (id, organization_id, unit_id, name, description, current_version, created_by) values ($1, $2, $3, 'Sales assistant', 'Answers from the CRM', 1, $4)",
    [agentTemplate, org, unit, user],
  );
  await q(
    `insert into app.agent_template_versions (organization_id, template_id, version, instructions, model_provider, model_id, capabilities, required_connector_ids, created_by) values ($1, $2, 1, 'Help the sales team', 'mock', 'mock-1', '{"internet":false,"memory":true,"dailyLimit":null}', ARRAY[$3]::uuid[], $4)`,
    [org, agentTemplate, crm, user],
  );
  await q("update app.agents set template_id = $1, template_version = 1 where id = $2", [
    agentTemplate,
    personal,
  ]);

  // Phase 07.5 (per-tool approvals and Work Zone proposals): one row per new table, and the two new columns set. An
  // organization rule on every CRM tool and a unit rule naming its approvers; the stored action behind a `tool.call`
  // approval the personal bot asked for in the DM (synthetic arguments); a Work Zone proposal of the same turn, started
  // as the seeded session; a prompt that proposal wrote and the ledger row of the approved call.
  const crmSafe = `m${crm.replace(/-/g, "").slice(0, 8)}`;
  const toolPolicy = randomUUID();
  await q(
    "insert into app.tool_approval_policies (id, organization_id, scope_unit_id, tool_pattern, mode, approver_kind, created_by, updated_by) values ($1, $2, null, $3, 'always', 'admins', $4, $4)",
    [toolPolicy, org, `${crmSafe}__*`, user],
  );
  await q(
    "insert into app.tool_approval_policies (organization_id, scope_unit_id, tool_pattern, mode, approver_kind, approver_user_ids, created_by) values ($1, $2, 'ocw_http_request', 'when_tainted', 'users', ARRAY[$3]::uuid[], $3)",
    [org, unit, user],
  );
  const toolApproval = randomUUID();
  await q(
    `insert into app.tool_call_approvals (id, organization_id, agent_id, requested_for_user_id, conversation_id, event_id, tool_call_id, tool, source_kind, source_id, target, arguments_canonical, arguments_sha256, action_hash, tainted, policy_id)
     values ($1, $2, $3, $4, $5, $6, 'call-1', $7, 'mcp', $8, $9, '{"amount":10,"customer":"Acme"}', $10, $11, false, $12)`,
    [
      toolApproval,
      org,
      personal,
      user,
      dm,
      eventId,
      `${crmSafe}__create_invoice`,
      crm,
      crmSafe,
      "a".repeat(64),
      "b".repeat(64),
      toolPolicy,
    ],
  );
  await q(
    `insert into app.work_zone_proposals (organization_id, agent_id, requested_for_user_id, conversation_id, event_id, project_id, device_id, runtime, prompt, prompt_sha256, work_session_id)
     values ($1, $2, $3, $4, $5, $6, $7, 'claude-code', 'Fix the failing test', $8, $9)`,
    [org, personal, user, dm, eventId, project, device, "c".repeat(64), ws],
  );
  await q(
    "insert into app.work_prompts (organization_id, work_session_id, author_user_id, body, position, proposed_by_agent_id) values ($1, $2, $3, 'Fix the failing test', 2, $4)",
    [org, ws, user, personal],
  );
  await q(
    "insert into app.agent_tool_calls (organization_id, event_id, agent_id, user_id, tool, source_kind, source_id, target, decision, approval_id) values ($1, $2, $3, $4, $5, 'mcp', $6, $7, 'allowed', $8)",
    [org, randomUUID(), personal, user, `${crmSafe}__create_invoice`, crm, crmSafe, toolApproval],
  );

  // Phase 07.8 (bot sandboxes, packages and the live browser): one row per new table, and the two new turn columns
  // set. The organization's sandbox policy and event cursor; the personal bot's shell and browser sandboxes with
  // today's usage; a browser context in the DM on the member's sealed session for the site (the state itself is only
  // the `browser_session` secret) and the sign-in request that produced it; the turn's activity; an approved npm
  // package installed for the bot.
  await q(
    "insert into app.sandbox_policies (organization_id, enabled, egress_allow_hosts, updated_by) values ($1, true, '{registry.npmjs.org}', $2)",
    [org, user],
  );
  await q("insert into app.sandbox_event_cursor (organization_id, boot_id, seq) values ($1, $2, 7)", [
    org,
    randomUUID(),
  ]);
  await q(
    "insert into app.bot_sandboxes (organization_id, agent_id, kind, state, runtime, disk_bytes, last_active_at) values ($1, $2, 'sbx', 'running', 'gvisor', 4096, now()), ($1, $2, 'brw', 'stopped', 'gvisor', 0, null)",
    [org, personal],
  );
  await q(
    "insert into app.sandbox_usage_daily (organization_id, agent_id, day, cpu_ms) values ($1, $2, current_date, 1200)",
    [org, personal],
  );
  const browserSecret = randomUUID();
  const browserSession = randomUUID();
  const browserContext = randomUUID();
  await q(
    "insert into app.secrets (id, organization_id, name, kind, ciphertext, iv, tag) values ($1, $2, 'browser session', 'browser_session', 'c', 'i', 't')",
    [browserSecret, org],
  );
  await q(
    "insert into app.browser_sessions (id, organization_id, user_id, agent_id, site_key, secret_id, expires_at) values ($1, $2, $3, $4, 'panel.example.test', $5, now() + interval '30 days')",
    [browserSession, org, user, personal, browserSecret],
  );
  await q(
    "insert into app.browser_contexts (id, organization_id, agent_id, conversation_id, requested_for_user_id, event_id, host, secure, state, session_id) values ($1, $2, $3, $4, $5, $6, 'panel.example.test', true, 'live', $7)",
    [browserContext, org, personal, dm, user, eventId, browserSession],
  );
  await q(
    "insert into app.browser_signin_requests (organization_id, agent_id, context_id, requester_user_id, conversation_id, event_id, host, reason, status, session_id, expires_at, decided_at) values ($1, $2, $3, $4, $5, $6, 'panel.example.test', 'Read the open invoices', 'signed_in', $7, now() + interval '15 minutes', now())",
    [org, personal, browserContext, user, dm, eventId, browserSession],
  );
  await q(
    `insert into app.bot_turn_activity (event_id, organization_id, agent_id, conversation_id, steps, running) values ($1, $2, $3, $4, '[{"id":"s1","tool":"ocw_sandbox_exec","verb":"ran"}]', false)`,
    [eventId, org, personal, dm],
  );
  const sandboxPackage = randomUUID();
  await q(
    `insert into app.sandbox_packages (id, organization_id, source, name, version, sha256, size_bytes, has_install_script, risk, review_token, tree_sha256, dependency_count, lockfile, status, approved_by, approved_at)
     values ($1, $2, 'npm', 'left-pad', '1.3.0', $3, 1024, false, 'low', 'review-token', $4, 0, '{"lockfileVersion":3}', 'approved', $5, now())`,
    [sandboxPackage, org, "d".repeat(64), "e".repeat(64), user],
  );
  await q(
    "insert into app.sandbox_package_installs (organization_id, agent_id, package_id, status) values ($1, $2, $3, 'installed')",
    [org, personal, sandboxPackage],
  );
  await q("update app.agent_turns set sandbox_calls = 3, member_data = true where event_id = $1", [eventId]);
  // 07.8-28 (WINDOWS #292): the bot's member data in this DM is sticky.
  await q(
    "insert into app.agent_member_data (organization_id, agent_id, conversation_id, sites, first_event_id) values ($1, $2, $3, '{panel.example.test}', $4)",
    [org, personal, dm, eventId],
  );

  // Phase 07.9 (D-01, D-03, D-04): a team project under a team of the department, with its default, the team assigned,
  // the seeded repo linked, and a person and a team in the seeded session's audience.
  const team = randomUUID();
  const projectUnit = randomUUID();
  await q(
    "insert into app.org_units (id, organization_id, parent_id, kind, name, path) values ($1, $2, $3, 'team', 'Platform', ARRAY[$3, $1]::uuid[])",
    [team, org, unit],
  );
  await q(
    "insert into app.org_units (id, organization_id, parent_id, kind, name, path) values ($1, $2, $3, 'project', 'Atlas', ARRAY[$4, $3, $1]::uuid[])",
    [projectUnit, org, team, unit],
  );
  await q(
    "insert into app.work_project_settings (organization_id, unit_id, default_visibility, updated_by) values ($1, $2, 'owner', $3)",
    [org, projectUnit, user],
  );
  await q(
    "insert into app.work_project_teams (organization_id, project_unit_id, team_unit_id, assigned_by) values ($1, $2, $3, $4)",
    [org, projectUnit, team, user],
  );
  await q(
    "insert into app.work_project_repos (organization_id, project_id, device_id, unit_id, linked_by) values ($1, $2, $3, $4, $5)",
    [org, project, device, projectUnit, user],
  );
  await q(
    "insert into app.work_session_grants (organization_id, work_session_id, subject_kind, subject_id, granted_by) values ($1, $2, 'user', $3, $3), ($1, $2, 'unit', $4, $3)",
    [org, ws, user, team],
  );

  // Phase 07.11 (D-06, PD-04): one finished automatic run on the seeded device.
  await q(
    "insert into app.device_runtime_updates (organization_id, device_id, runtime, run_id, trigger, state, from_version, to_version, candidate, method, started_at, finished_at) values ($1, $2, 'claude-code', $3, 'automatic', 'succeeded', '2.1.289', '2.1.290', '2.1.290', 'native', now(), now())",
    [org, device, randomUUID()],
  );

  // Phase 07.6 (D-01, D-02, D-04, D-06, D-07): one row per new table. A scheduled automation posting to the channel, a
  // webhook automation filing board cards, a mail automation answering in a thread and the personal digest; the
  // endpoint (its sealed `webhook_secret`), the mailbox (the organization key), one inbound item per source, a scheduled
  // and an inbound run, a pending draft, a watched record on the board card with one change, the seeded session's memory
  // state (proposed to the team project) and a preference. The usage kinds are covered by automations-schema.int.test.ts.
  const scheduled = randomUUID();
  const hook = randomUUID();
  const mail = randomUUID();
  const digest = randomUUID();
  await q(
    "insert into app.automations (id, organization_id, name, agent_id, run_as_user_id, created_by, instructions, trigger_kind, schedule_cron, time_zone, target_kind, conversation_id, next_run_at) values ($1, $2, 'Weekly sales report', $3, $4, $4, 'Summarise the week', 'schedule', '0 17 * * 5', 'Europe/Madrid', 'channel', $5, now() + interval '1 day')",
    [scheduled, org, agent, user, conv],
  );
  await q(
    "insert into app.automations (id, organization_id, name, agent_id, run_as_user_id, created_by, trigger_kind, target_kind, conversation_id, board_column_id, inbound_action) values ($1, $2, 'Orders to cards', $3, $4, $4, 'webhook', 'board', $5, $6, 'board_card')",
    [hook, org, agent, user, board, column],
  );
  await q(
    "insert into app.automations (id, organization_id, name, agent_id, run_as_user_id, created_by, trigger_kind, target_kind, conversation_id, thread_root_message_id, inbound_action, inbound_ask_bot) values ($1, $2, 'Support inbox', $3, $4, $4, 'mail', 'thread', $5, $6, 'post', false)",
    [mail, org, agent, user, conv, msg],
  );
  await q(
    `insert into app.automations (id, organization_id, name, agent_id, run_as_user_id, created_by, action_kind, trigger_kind, schedule_cron, time_zone, target_kind, config) values ($1, $2, 'Daily digest', $3, $4, $4, 'digest', 'schedule', '0 8 * * 1-5', 'Europe/Madrid', 'dm', '{"sections":["mentions"]}')`,
    [digest, org, personal, user],
  );
  const hookSecret = randomUUID();
  await q(
    "insert into app.secrets (id, organization_id, name, kind, ciphertext, iv, tag) values ($1, $2, 'hook', 'webhook_secret', 'c', 'i', 't')",
    [hookSecret, org],
  );
  const endpoint = randomUUID();
  await q(
    "insert into app.webhook_endpoints (id, organization_id, automation_id, public_id, secret_id) values ($1, $2, $3, $4, $5)",
    // 26 hex characters are valid Crockford base32.
    [endpoint, org, hook, endpoint.replace(/-/g, "").slice(0, 26), hookSecret],
  );
  const mailbox = randomUUID();
  await q(
    "insert into app.mailboxes (id, organization_id, automation_id, owner_user_id, vault_item_id, host, port, folder, poll_interval_minutes) values ($1, $2, $3, $4, $5, 'imap.example.test', 993, 'INBOX', 5)",
    [mailbox, org, mail, user, orgVaultItem],
  );
  const hookEvent = randomUUID();
  await q(
    `insert into app.automation_events (id, organization_id, source, webhook_endpoint_id, external_id, body_json, result) values ($1, $2, 'webhook', $3, 'msg_2Lh9', '{"order":"SO-1001"}', 'accepted')`,
    [hookEvent, org, endpoint],
  );
  await q(
    "insert into app.automation_events (organization_id, source, mailbox_id, external_id, thread_key, subject, sender, body_text, result) values ($1, 'mail', $2, '<a1@example.test>', '<a1@example.test>', 'Broken pump', 'ana@example.test', 'The pump is broken', 'accepted')",
    [org, mailbox],
  );
  await q(
    "insert into app.automation_runs (organization_id, automation_id, trigger, scheduled_for, status, anchor_message_id, delivered_at) values ($1, $2, 'schedule', now() - interval '1 day', 'delivered', $3, now())",
    [org, scheduled, msg],
  );
  await q(
    "insert into app.automation_runs (organization_id, automation_id, trigger, inbound_event_id, status, board_card_message_id, tainted) values ($1, $2, 'webhook', $3, 'queued', $4, true)",
    [org, hook, hookEvent, cardRoot],
  );
  await q(
    "insert into app.automation_drafts (organization_id, agent_id, run_as_user_id, event_id, name, instructions, schedule_cron, time_zone, target_kind, conversation_id, max_runs_per_day) values ($1, $2, $3, $4, 'Monday standup', 'Ask for blockers', '0 9 * * 1', 'Europe/Madrid', 'channel', $5, 1)",
    [org, agent, user, eventId, conv],
  );
  const watched = randomUUID();
  await q(
    `insert into app.watched_records (id, organization_id, card_message_id, conversation_id, agent_id, mcp_server_id, external_ref, read_tool, id_arg, fields, snapshot, snapshot_hash, check_as_user_id, check_interval_minutes, created_by) values ($1, $2, $3, $4, $5, $6, 'SO-1001', 'get_order', 'id', '[{"pointer":"/status","label":"Status"}]', '{"/status":"open"}', $7, $8, 60, $8)`,
    [watched, org, cardRoot, board, agent, mcp, "b".repeat(64), user],
  );
  await q(
    `insert into app.watched_record_changes (organization_id, watched_record_id, source, before, after, before_hash, after_hash) values ($1, $2, 'schedule', '{"/status":"new"}', '{"/status":"open"}', $3, $4)`,
    [org, watched, "a".repeat(64), "b".repeat(64)],
  );
  await q(
    "insert into app.work_session_memory (work_session_id, organization_id, unit_id, status, approval_id, summarized_seq) values ($1, $2, $3, 'proposed', $4, 12)",
    [ws, org, projectUnit, randomUUID()],
  );
  await q(
    "insert into app.work_memory_prefs (organization_id, user_id, auto_propose) values ($1, $2, true)",
    [org, user],
  );
  // The platform-owned card labels (UI-SPEC R1) on the seeded card.
  await q(
    `update app.message_cards set status_label = 'Received', notices = '[{"tone":"warning","text":"From outside the workspace"}]' where message_id = $1`,
    [cardMsg],
  );

  // Phase 07.7 (A2A-01, D-14): one chain rooted at the team bot's turn in the channel, with one pending consult of the
  // personal bot (a schema fixture only: v1 never consults personal bots, which the API decides, not the table).
  const chain = randomUUID();
  await q(
    "insert into app.agent_chains (id, organization_id, conversation_id, thread_root_id, root_event_id, root_agent_id, human_user_id) values ($1, $2, $3, $4, $5, $6, $7)",
    [chain, org, conv, msg, randomUUID(), agent, user],
  );
  await q(
    "insert into app.agent_chain_hops (organization_id, chain_id, root_agent_id, source_agent_id, target_agent_id, depth, mode, source_event_id, question_message_id, idempotency_key, deadline_at) values ($1, $2, $3, $3, $4, 1, 'consult', $5, $6, $7, now() + interval '5 minutes')",
    [org, chain, agent, personal, randomUUID(), msg, `${randomUUID()}:consult:0`],
  );

  // Phase 07.16 (D-01, D-03, D-05): the team bot's Work Zone profile on the seeded device with the seeded project, the
  // device owner's consent for it, and the bot side of the seeded session (asked for in the channel's message).
  const bwzProfile = randomUUID();
  await q(
    "insert into app.bot_work_zone_profiles (id, organization_id, agent_id, sponsor_user_id, device_id, runtime, updated_by) values ($1, $2, $3, $4, $5, 'claude-code', $4)",
    [bwzProfile, org, agent, user, device],
  );
  await q(
    "insert into app.bot_work_zone_profile_projects (organization_id, profile_id, device_id, project_id) values ($1, $2, $3, $4)",
    [org, bwzProfile, device, project],
  );
  await q(
    "insert into app.device_bot_consents (organization_id, device_id, agent_id, granted_by) values ($1, $2, $3, $4)",
    [org, device, agent, user],
  );
  await q(
    `insert into app.bot_work_sessions (work_session_id, organization_id, agent_id, profile_id, sponsor_user_id, requester_user_id, origin_conversation_id, origin_message_id, origin_event_id)
     values ($1, $2, $3, $4, $5, $5, $6, $7, $8)`,
    [ws, org, agent, bwzProfile, user, conv, msg, randomUUID()],
  );
  // Phase 07.17.1.1 (D-05, D-06): one finished upload of the bot into the seeded bot session (ids, sizes, a digest and
  // a path length only; no path or file name exists in the ledger).
  await q(
    "insert into app.bot_work_session_files (id, organization_id, work_session_id, agent_id, event_id, device_id, conversation_id, direction, attachment_id, max_bytes, limit_source, size_bytes, sha256, path_length, status, expires_at, completed_at) values ($1, $2, $3, $4, $5, $6, $7, 'to_device', $8, 26214400, 'organization', 1536, $9, 14, 'done', now() + interval '10 minutes', now())",
    [randomUUID(), org, ws, agent, randomUUID(), device, conv, randomUUID(), "d".repeat(64)],
  );
  // Phase 07.17.1.1.2 (D-01, D-03): the team bot's running long task in the channel's thread and the background process
  // it waits for (ids, a status and numbers only).
  const botTask = randomUUID();
  const taskEvent = randomUUID();
  await q(
    "insert into app.bot_tasks (id, organization_id, agent_id, conversation_id, thread_root_id, requester_user_id, started_event_id, current_event_id, goal, max_turns, deadline_at) values ($1, $2, $3, $4, $5, $6, $7, $7, 'Read the knowledge pack', 40, now() + interval '8 hours')",
    [botTask, org, agent, conv, msg, user, taskEvent],
  );
  await q(
    "insert into app.bot_task_processes (organization_id, task_id, agent_id, process_id, event_id, deadline_at) values ($1, $2, $3, 'p-seed', $4, now() + interval '10 minutes')",
    [org, botTask, agent, taskEvent],
  );
  // 07.34. One of each account-scoped fact, with no routable peer or actual message.
  const linkId = randomUUID(),
    threadId = randomUUID(),
    profileId = randomUUID(),
    externalInput = randomUUID(),
    generationId = randomUUID();
  await q(
    "insert into app.messaging_links(id,organization_id,provider,mode,label,created_by) values($1,$2,'telegram','shared','Fixture',$3)",
    [linkId, org, user],
  );
  await q(
    "insert into app.messaging_acl(organization_id,link_id,user_id,operator,inbox) values($1,$2,$3,true,true)",
    [org, linkId, user],
  );
  await q(
    "insert into app.messaging_credentials(organization_id,link_id,generation,kind,handle,secret_id) values($1,$2,1,'telegram','handle',$3)",
    [org, linkId, secret],
  );
  await q(
    "insert into app.messaging_key_receipts(organization_id,link_id,generation,operation,revision,digest) values($1,$2,1,$3,1,'digest')",
    [org, linkId, randomUUID()],
  );
  await q(
    "insert into app.messaging_profiles(organization_id,link_id,id,agent_id,created_by,revision,scope,consent) values($1,$2,$3,$4,$5,1,'{}','approved')",
    [org, linkId, profileId, agent, user],
  );
  await q(
    "insert into app.messaging_threads(organization_id,link_id,id,peer,assignee) values ($1,$2,$3,'opaque',$4)",
    [org, linkId, threadId, user],
  );
  await q(
    "insert into app.messaging_routes(organization_id,link_id,kind,match,priority,profile_id) values($1,$2,'default','',1,$3)",
    [org, linkId, profileId],
  );
  await q(
    "insert into app.messaging_aliases(organization_id,link_id,thread_id,handle) values ($1,$2,$3,'alias')",
    [org, linkId, threadId],
  );
  await q(
    "insert into app.messaging_receipts(organization_id,link_id,thread_id,provider_key,digest,disposition) values($1,$2,$3,'unique','opaque','ignored')",
    [org, linkId, threadId],
  );
  await q(
    "insert into app.messaging_messages(organization_id,link_id,thread_id,id,direction,expires_at) values($1,$2,$3,$4,'in',now())",
    [org, linkId, threadId, externalInput],
  );
  await q(
    "insert into app.messaging_commands(organization_id,link_id,thread_id,command_id,actor_id,digest,revision) values ($1,$2,$3,$4,$5,'opaque',1)",
    [org, linkId, threadId, randomUUID(), user],
  );
  await q(
    "insert into app.messaging_generations(organization_id,link_id,thread_id,id,event_id,input_id,agent_id,profile_id,cell_id,epoch,policy_revision,assignment,quote,local_day,bot_day,maximum,expires_at) values ($1,$2,$3,$4,$5,$6,$7,$8,$1,1,1,1,'{}',current_date,current_date,10,now())",
    [org, linkId, threadId, generationId, randomUUID(), externalInput, agent, profileId],
  );
  await q("insert into app.messaging_days(organization_id,link_id,day) values($1,$2,current_date)", [
    org,
    linkId,
  ]);
  await q(
    "insert into app.messaging_usage(organization_id,link_id,thread_id,generation_id,micro_eur,input,output,reasoning) values($1,$2,$3,$4,1,1,0,0)",
    [org, linkId, threadId, generationId],
  );
  await q(
    "insert into app.messaging_outbox(organization_id,link_id,thread_id,generation_id,message_id,assignment,policy_revision,epoch,digest) values($1,$2,$3,$4,$5,1,1,1,'opaque')",
    [org, linkId, threadId, generationId, externalInput],
  );
  // Phase 34 (D-01, D-02): the member's own linked WhatsApp with one allowed chat (an HMAC handle, no chat id), one
  // message, a follow-up cursor of the scheduled automation and a pending draft: owner-only rows. The organization
  // switch is tenant-only.
  await q("insert into app.messaging_org_settings(organization_id, personal_whatsapp) values ($1, true)", [
    org,
  ]);
  const personalLinkId = randomUUID(),
    personalChatId = randomUUID();
  await q(
    "insert into app.messaging_links(id,organization_id,provider,mode,label,created_by,owner_user_id) values($1,$2,'whatsapp','personal','WhatsApp',$3,$3)",
    [personalLinkId, org, user],
  );
  await q("insert into app.messaging_personal(organization_id,link_id,owner_user_id) values ($1,$2,$3)", [
    org,
    personalLinkId,
    user,
  ]);
  await q(
    "insert into app.messaging_personal_chats(id,organization_id,link_id,owner_user_id,handle,allowed,allowed_at) values ($1,$2,$3,$4,$5,true,now())",
    [personalChatId, org, personalLinkId, user, "a".repeat(64)],
  );
  await q(
    "insert into app.messaging_personal_messages(organization_id,link_id,chat_id,owner_user_id,provider_key,from_me,kind,body,sent_at,source,expires_at) values ($1,$2,$3,$4,$5,true,'text','Fixture',now(),'live',now()+interval '14 days')",
    [org, personalLinkId, personalChatId, user, "b".repeat(64)],
  );
  await q(
    "insert into app.messaging_personal_cursors(organization_id,automation_id,chat_id,owner_user_id,last_seq) values ($1,$2,$3,$4,1)",
    [org, scheduled, personalChatId, user],
  );
  await q(
    "insert into app.messaging_personal_drafts(organization_id,link_id,chat_id,owner_user_id,agent_id,event_id,body,digest) values ($1,$2,$3,$4,$5,$6,'Fixture',$7)",
    [org, personalLinkId, personalChatId, user, personal, randomUUID(), "c".repeat(64)],
  );
  // 34-01 security follow-up: a group sender's phone id handle mapped to its lid handle (opaque HMACs only).
  await q(
    "insert into app.messaging_personal_aliases(organization_id,link_id,owner_user_id,alias_handle,canonical_handle) values ($1,$2,$3,$4,$5)",
    [org, personalLinkId, user, "d".repeat(64), "e".repeat(64)],
  );
  // Phase 07.31. These five rows are confidential even from a tenant job with no acting user.
  const approvalChild = randomUUID();
  const scopedTool = "m1234abcd__write_note";
  await q(
    "insert into app.agent_turns(event_id,organization_id,agent_id,user_id,conversation_id,conversation_kind,message_id) values ($1,$2,$3,$4,$5,'dm',$6)",
    [approvalChild, org, personal, user, dm, randomUUID()],
  );
  await q(
    "insert into app.approval_subagent_turns(organization_id,user_id,event_id,parent_event_id,subagent_id,name) values ($1,$2,$3,$4,$5,'Reviewer')",
    [org, user, approvalChild, eventId, randomUUID()],
  );
  await q(
    "insert into app.approval_consents(organization_id,user_id,agent_id,approval_id,action_hash,binding,tool,scope) values ($1,$2,$3,$4,$5,$5,$6,'always')",
    [org, user, personal, approval, "f".repeat(64), scopedTool],
  );
  await q(
    "insert into app.connector_approval_preferences(organization_id,user_id,agent_id,server_id,tool,preference) values ($1,$2,$3,$4,$5,'ask')",
    [org, user, personal, mcp, scopedTool],
  );
  await q(
    "insert into app.automation_tool_consents(organization_id,user_id,automation_id,tool,binding) values ($1,$2,$3,$4,$5)",
    [org, user, scheduled, scopedTool, "a".repeat(64)],
  );
  await q(
    "insert into app.approval_push_subscriptions(organization_id,user_id,session_id,endpoint_hash,secret_id) values ($1,$2,$3,$4,$5)",
    [org, user, randomUUID(), "b".repeat(64), secret],
  );
  // 07.35: each private relation must be invisible to the tenant enumerator's user-less session.
  const voter = randomUUID(),
    profile = randomUUID(),
    request = randomUUID(),
    policy = randomUUID(),
    link = randomUUID();
  const hash = "c".repeat(64);
  await q("insert into auth.user(id,name,email) values ($1,'Reviewer',$2)", [voter, `${voter}@example.test`]);
  await q(
    "insert into app.org_members(organization_id,user_id,display_name,role) values ($1,$2,'Reviewer','standard')",
    [org, voter],
  );
  await q(
    "insert into app.key_use_requests(id,organization_id,user_id,vault_item_id,agent_id,event_id,conversation_id,origin,operation,binding,action_hash,expires_at) values ($1,$2,$3,$4,$5,$6,$7,'https://erp.example.test','GET',$8,$8,now()+interval '5 minutes')",
    [request, org, user, vaultItem, personal, eventId, dm, hash],
  );
  await q(
    "insert into app.key_use_grants(organization_id,user_id,request_id,binding,scope) values ($1,$2,$3,$4,'once')",
    [org, user, request, hash],
  );
  await q(
    "insert into app.key_use_events(organization_id,user_id,vault_item_id,request_id,agent_id,result) values ($1,$2,$3,$4,$5,'pending')",
    [org, user, vaultItem, request, personal],
  );
  await q(
    "insert into app.key_import_receipts(organization_id,user_id,session_id,digest,selection,parser_revision,expires_at) values ($1,$2,$3,$4,'{row}',1,now()+interval '1 minute')",
    [org, user, randomUUID(), hash],
  );
  const profileSecret = randomUUID();
  await q(
    "insert into app.secrets(id,organization_id,kind,name,ciphertext,iv,tag,created_by) values ($1,$2,'signin_profile','private','c','i','t',$3)",
    [profileSecret, org, user],
  );
  await q(
    "insert into app.signin_profiles(id,organization_id,user_id,kind,alias,origin,service_id,service_revision,secret_id,expires_at) values ($1,$2,$3,'shared','Ops','https://panel.example.test','panel',1,$4,now()+interval '1 day')",
    [profile, org, user, profileSecret],
  );
  await q(
    "insert into app.signin_profile_grants(organization_id,user_id,profile_id,recipient_id,expires_at) values ($1,$2,$3,$4,now()+interval '30 minutes')",
    [org, user, profile, voter],
  );
  await q(
    "insert into app.signin_private_holds(organization_id,user_id,profile_id,request_id,context_id,agent_id,session_id,expires_at) select $1,$2,$3,id,$4,$5,$6,now()+interval '1 minute' from app.browser_signin_requests where context_id=$4",
    [org, user, profile, browserContext, personal, randomUUID()],
  );
  await q(
    "insert into app.signin_mail_receipts(organization_id,user_id,mailbox_id,generation,correlation,expires_at) values ($1,$2,$3,$4,$5,now()+interval '1 day')",
    [org, user, mailbox, randomUUID(), hash],
  );
  await q(
    "insert into app.approval_policy_revisions(organization_id,user_id,policy_id,commitment) values ($1,$2,$3,$4)",
    [org, user, toolPolicy, hash],
  );
  await q(
    "insert into app.approval_review_bindings(organization_id,user_id,approval_id,commitment,eligible_ids,obligations) values ($1,$2,$3,$4,array[$5]::uuid[],'[{}]')",
    [org, user, approval, hash, voter],
  );
  await q(
    "insert into app.approval_votes(organization_id,user_id,approval_id,decision) values ($1,$2,$3,'approve')",
    [org, voter, approval],
  );
  await q(
    "insert into app.workspace_mcp_sources(organization_id,work_session_id,source_kind,source_id,source_version) values ($1,$2,'conversation',$3,'1')",
    [org, ws, conv],
  );
  await q(
    "insert into app.workspace_mcp_audience(organization_id,user_id,work_session_id) values ($1,$2,$3)",
    [org, user, ws],
  );
  await q(
    "insert into app.mcp_call_receipts(organization_id,user_id,caller,invocation_id,digest) values ($1,$2,$3,$4,$3)",
    [org, user, hash, randomUUID()],
  );
  await q(
    "insert into app.mcp_client_policies(id,organization_id,user_id,client_id,generation,scopes,resource_ids) values ($1,$2,$3,'local',1,'{identity:read}','{}')",
    [policy, org, user],
  );
  await q(
    "insert into app.mcp_subject_links(id,organization_id,user_id,policy_id,policy_revision,generation,issuer,subject_key,resource,client_id) values ($1,$2,$3,$4,1,1,'https://issuer.example.test',$5,'https://resource.example.test','local')",
    [link, org, user, policy, org.replaceAll("-", "").repeat(2)],
  );
  await q(
    "insert into app.mcp_user_consents(organization_id,user_id,link_id,scopes,resource_ids,expires_at) values ($1,$2,$3,'{identity:read}','{}',now()+interval '1 hour')",
    [org, user, link],
  );
  // Phase 07.18 (D-01, D-03, PD-21): the account pool: a Claude token account (its token only a sealed `pool_token`
  // secret), a ChatGPT sign-in slot on the device, and the Claude strategy.
  const poolSecret = randomUUID();
  await q(
    "insert into app.secrets (id, organization_id, name, kind, provider, ciphertext, iv, tag) values ($1, $2, 'pool token', 'pool_token', 'claude', 'c', 'i', 't')",
    [poolSecret, org],
  );
  await q(
    "insert into app.account_pool_accounts (organization_id, provider, kind, label, secret_id) values ($1, 'claude', 'token', 'Max', $2)",
    [org, poolSecret],
  );
  await q(
    "insert into app.account_pool_accounts (organization_id, provider, kind, label, device_id, slot_id) values ($1, 'chatgpt', 'device_slot', 'Plus', $2, $3)",
    [org, device, randomUUID()],
  );
  await q(
    "insert into app.account_pool_policies (organization_id, provider, strategy) values ($1, 'claude', 'round_robin')",
    [org],
  );
  // Phase 07.13 (D-23, PD-03, PD-04): the member's sealed Work Zone sign-in (its state only a `browser_session` secret)
  // and the seeded session's browser with that sign-in loaded.
  const wbSecret = randomUUID();
  const wbSignin = randomUUID();
  await q(
    "insert into app.secrets (id, organization_id, name, kind, ciphertext, iv, tag,created_by) values ($1, $2, 'work_browser_signin', 'browser_session', 'c', 'i', 't',$3)",
    [wbSecret, org, user],
  );
  await q(
    "insert into app.work_browser_signins (id, organization_id, user_id, site_key, secret_id, expires_at) values ($1, $2, $3, 'github.com', $4, now() + interval '30 days')",
    [wbSignin, org, user, wbSecret],
  );
  await q(
    "insert into app.work_browsers (work_session_id, organization_id, origin, signin_id, signin_user_id) values ($1, $2, 'https://github.com:443', $3, $4)",
    [ws, org, wbSignin, user],
  );
  // Phase 07.42 (ADR-0117 §3): one answered connector call of the session's bound prompt.
  await q(
    `insert into app.work_connector_calls
      (organization_id, work_session_id, prompt_id, author_user_id, requester_user_id, device_id, generation, request_id,
       server_id, tool_name, logical_tool, title, account_id, account_label, own_account, read_only, state,
       arguments_sha256, finished_at)
     values ($1, $2, $3, $4, $4, $5, uuidv7(), uuidv7(), $6, 'search', 'mx__search', 'Docs · Search', uuidv7(), 'Work',
       true, true, 'ok', repeat('a', 64), now())`,
    [org, ws, opPrompt, user, device, mcp],
  );

  // Phase 07.17 (D-02, D-03): a fan-out automation posting to the channel, one Run now and the one item it opened, with
  // the channel's message as its root (the item's key is stored only as a sha256 hex).
  const fanOut = randomUUID();
  await q(
    "insert into app.automations (id, organization_id, name, agent_id, run_as_user_id, created_by, trigger_kind, schedule_cron, time_zone, target_kind, conversation_id, fan_out_enabled) values ($1, $2, 'Open new orders', $3, $4, $4, 'schedule', '*/10 * * * *', 'Europe/Madrid', 'channel', $5, true)",
    [fanOut, org, agent, user, conv],
  );
  const fanOutRun = randomUUID();
  await q(
    "insert into app.automation_runs (id, organization_id, automation_id, trigger) values ($1, $2, $3, 'manual')",
    [fanOutRun, org, fanOut],
  );
  await q(
    "insert into app.automation_conversations (organization_id, automation_id, run_id, external_key_hash, conversation_id, root_message_id) values ($1, $2, $3, $4, $5, $6)",
    [org, fanOut, fanOutRun, "c".repeat(64), conv, msg],
  );

  // Phase 07.19 (D-24, PD-07, PD-14): HR: the settings (the team bot as HR agent), a via-intermediary route paid and
  // received by the member, a group, a person with the member's account, their terms, a group raise rule, their
  // November inputs, a confirmed month with its confirmed line, a rate, the route's funding, the person's payout, a
  // question and a proposal. Fictional names and amounts only.
  const hrRoute = randomUUID();
  const hrGroup = randomUUID();
  const hrPerson = randomUUID();
  const hrMonth = randomUUID();
  const hrRate = randomUUID();
  await q("insert into app.hr_settings (organization_id, agent_id) values ($1, $2)", [org, agent]);
  await q(
    "insert into app.hr_pay_routes (id, organization_id, name, kind, payer_user_id, intermediary_user_id, pay_currency, funding_currency, fx_source) values ($1, $2, 'Route R1', 'via_intermediary', $3, $3, 'USD', 'EUR', 'ecb')",
    [hrRoute, org, user],
  );
  await q(
    "insert into app.hr_groups (id, organization_id, name, default_route_id) values ($1, $2, 'Group G1', $3)",
    [hrGroup, org, hrRoute],
  );
  await q(
    "insert into app.hr_people (id, organization_id, user_id, display_name, start_date) values ($1, $2, $3, 'Person A1', '2026-01-01')",
    [hrPerson, org, user],
  );
  await q("insert into app.hr_person_groups (organization_id, person_id, group_id) values ($1, $2, $3)", [
    org,
    hrPerson,
    hrGroup,
  ]);
  await q(
    "insert into app.hr_terms (organization_id, person_id, effective_from, basis, amount_minor, currency, route_id) values ($1, $2, '2026-01-01', 'monthly', 100000, 'USD', $3)",
    [org, hrPerson, hrRoute],
  );
  await q(
    "insert into app.hr_raise_rules (organization_id, group_id, kind, months, delta_minor, currency) values ($1, $2, 'every_months', 12, 5000, 'USD')",
    [org, hrGroup],
  );
  await q(
    "insert into app.hr_monthly_inputs (organization_id, person_id, period) values ($1, $2, '2026-11')",
    [org, hrPerson],
  );
  await q(
    "insert into app.hr_months (id, organization_id, period, status, confirmation_seq) values ($1, $2, '2026-11', 'confirmed', 1)",
    [hrMonth, org],
  );
  await q(
    "insert into app.hr_ledger (organization_id, month_id, period, person_id, route_id, kind, stage, amount_minor, currency, breakdown, source, confirmation_seq) values ($1, $2, '2026-11', $3, $4, 'base', 'confirmed', 100000, 'USD', '1,000.00 USD monthly', 'terms', 1)",
    [org, hrMonth, hrPerson, hrRoute],
  );
  await q(
    "insert into app.hr_fx_rates (id, organization_id, base, quote, rate, source, rate_at) values ($1, $2, 'EUR', 'USD', '1.087015', 'ecb', now())",
    [hrRate, org],
  );
  await q(
    "insert into app.hr_fundings (organization_id, month_id, route_id, confirmation_seq, payer_user_id, intermediary_user_id, currency, counter_value_minor, commission_minor, total_minor, fx_rate_id) values ($1, $2, $3, 1, $4, $4, 'EUR', 91995, 0, 91995, $5)",
    [org, hrMonth, hrRoute, user, hrRate],
  );
  await q(
    "insert into app.hr_payouts (organization_id, month_id, route_id, person_id, confirmation_seq, payee_label, operator_user_id, amount_minor, currency) values ($1, $2, $3, $4, 1, 'Person A1', $5, 100000, 'USD')",
    [org, hrMonth, hrRoute, hrPerson, user],
  );
  await q(
    "insert into app.hr_questions (organization_id, kind, person_id, target_user_id, month_id, text) values ($1, 'missing_info', $2, $3, $4, 'How many days did you work?')",
    [org, hrPerson, user, hrMonth],
  );
  await q(
    `insert into app.hr_proposals (organization_id, kind, payload, person_id, requested_by_agent_id, requested_for_user_id) values ($1, 'terms.add', '{"reason":"Annual review"}', $2, $3, $4)`,
    [org, hrPerson, agent, user],
  );

  // Phase 07.20 (D-20, D-21, D-28, D-30, D-35): HR time and absences: a calendar with one holiday, an organization
  // absence type and the vacation policy, the person's clock-in, a pending correction of that day and a requested
  // absence. Fictional names only.
  const hrCalendar = randomUUID();
  await q("insert into app.hr_calendars (id, organization_id, name) values ($1, $2, 'Calendar C1')", [
    hrCalendar,
    org,
  ]);
  await q(
    "insert into app.hr_holidays (organization_id, calendar_id, date, name) values ($1, $2, '2026-12-25', 'Holiday H1')",
    [org, hrCalendar],
  );
  await q(
    "insert into app.hr_absence_types (organization_id, key, label, paid) values ($1, 'study', 'Study leave', true)",
    [org],
  );
  await q(
    "insert into app.hr_absence_policies (organization_id, type_key, days_per_year_halves) values ($1, 'vacation', 44)",
    [org],
  );
  await q(
    "insert into app.hr_time_events (organization_id, person_id, kind, at, local_date, source) values ($1, $2, 'clock_in', '2026-12-01T09:00:00Z', '2026-12-01', 'sidebar')",
    [org, hrPerson],
  );
  await q(
    "insert into app.hr_time_corrections (organization_id, person_id, local_date, before, reason, requested_by_user_id, via, step) values ($1, $2, '2026-12-01', '{}', 'Forgot to clock out', $3, 'panel', 'person')",
    [org, hrPerson, user],
  );
  await q(
    "insert into app.hr_absences (organization_id, person_id, type_key, from_date, to_date, status, via, requested_by_user_id) values ($1, $2, 'vacation', '2026-12-14', '2026-12-18', 'requested', 'panel', $3)",
    [org, hrPerson, user],
  );

  // Phase 07.21 (D-21, D-25, D-40): HR onboarding and agenda: the person's confirmed profile version (their panel save),
  // a parsed import with its template, and the route's chase run for November. Fictional values only.
  await q(
    `insert into app.hr_person_profile (organization_id, person_id, values, state, via, created_by) values ($1, $2, '{"country":"ES"}', 'confirmed', 'panel', $3)`,
    [org, hrPerson, user],
  );
  await q(
    "insert into app.hr_imports (organization_id, created_by, source, file_sha256) values ($1, $2, 'direct', $3)",
    [org, user, "e".repeat(64)],
  );
  await q(
    `insert into app.hr_import_templates (organization_id, name, mapping, created_by) values ($1, 'Template T1', '{"people":null}', $2)`,
    [org, user],
  );
  await q(
    "insert into app.hr_agenda_runs (organization_id, kind, ref, period, user_id, route_id) values ($1, 'chase', $2, '2026-11', $3, $4)",
    [org, `chase:2026-11:${hrRoute}:${user}`, user, hrRoute],
  );

  // Phase 07.22 (D-14, D-21): the member's pending creation of a project under the team on the seeded device (the name
  // reservation), and an invitation from the Teams page that joins the team.
  await q(
    "insert into app.work_project_creations (organization_id, requested_by, parent_unit_id, device_id, name, slug, source, expires_at) values ($1, $2, $3, $4, 'Spring campaign', 'spring-campaign', 'empty', now() + interval '2 minutes')",
    [org, user, team, device],
  );
  await q(
    "insert into app.invitation_units (organization_id, invitation_id, unit_id, created_by) values ($1, $2, $3, $4)",
    [org, randomUUID(), team, user],
  );

  // Phase 07.23 (D-02): the member's agent chat with their personal agent (an `agent_chat` conversation, its chat row,
  // and its two fixed members: the owner and the agent).
  const agentChat = randomUUID();
  await q(
    "insert into app.conversations (id, organization_id, kind, visibility, created_by) values ($1, $2, 'agent_chat', 'private', $3)",
    [agentChat, org, user],
  );
  await q(
    "insert into app.agent_chats (conversation_id, organization_id, agent_id, owner_user_id, title, title_source, emoji, origin_kind) values ($1, $2, $3, $4, 'Q1 plan', 'pending', 'target', 'human')",
    [agentChat, org, personal, user],
  );
  await q(
    "insert into app.conversation_members (conversation_id, organization_id, member_kind, member_id, role) values ($1, $2, 'user', $3, 'owner'), ($1, $2, 'agent', $4, 'member')",
    [agentChat, org, user, personal],
  );

  // ADR-0069: a pending question with one structural reference in the owner's chat.
  const pendingQuestionId = randomUUID();
  await q(
    "insert into app.messages(id,organization_id,conversation_id,seq,author_kind,author_id,body) values($1,$2,$3,1,'user',$4,'Read it')",
    [pendingQuestionId, org, agentChat, user],
  );
  await q(
    "insert into app.bot_chat_queue(organization_id,conversation_id,agent_id,message_id,author_user_id,position,state,has_context) values($1,$2,$3,$4,$5,1,'queued',true)",
    [org, agentChat, personal, pendingQuestionId, user],
  );
  await q(
    "insert into app.bot_chat_settings(organization_id,conversation_id,agent_id,user_id,model_mode) values($1,$2,$3,$4,'auto')",
    [org, agentChat, personal, user],
  );
  await q(
    "insert into app.message_context_refs(organization_id,message_id,author_user_id,ordinal,kind,conversation_id) values ($1,$2,$3,1,'channel',$4)",
    [org, pendingQuestionId, user, conv],
  );

  // Phase 07.24 (D-05, D-07, D-10, D-32): the member's notice from their personal agent (linked to its DM), their
  // preferences (zone set), a mute of `agent.notice`, and one open question of the agent in that DM, asked in the
  // seeded turn, with its card message.
  await q(
    "insert into app.notices (organization_id, user_id, agent_id, kind, source, source_ref_type, source_ref_id, title, body, link_kind, link_conversation_id) values ($1, $2, $3, 'agent.notice', 'agent', 'agent_turn', $4, 'Mine sent you a notice', 'The report is ready.', 'conversation', $5)",
    [org, user, personal, eventId, dm],
  );
  // ADR-0163: the company's look.
  await q("insert into app.organization_appearance (organization_id, accent) values ($1, '#0f766e')", [org]);
  await q(
    "insert into app.person_preferences (organization_id, user_id, time_zone) values ($1, $2, 'Europe/Madrid')",
    [org, user],
  );
  await q("insert into app.notice_mutes (organization_id, user_id, kind) values ($1, $2, 'agent.notice')", [
    org,
    user,
  ]);
  const questionCard = randomUUID();
  await q(
    "insert into app.messages (id, organization_id, conversation_id, seq, author_kind, author_id, body) values ($1, $2, $3, 1, 'agent', $4, 'Which day suits you?')",
    [questionCard, org, dm, personal],
  );
  await q(
    `insert into app.agent_questions (organization_id, agent_id, asked_user_id, conversation_id, card_message_id, event_id, question, options, expires_at) values ($1, $2, $3, $4, $5, $6, 'Which day suits you?', '["Monday","Tuesday"]', now() + interval '7 days')`,
    [org, personal, user, dm, questionCard, eventId],
  );

  // Phase 07.25 (D-07, D-20): the member's Saved copy of the seeded attachment (top folder) and the file reference of
  // the seeded message (root `attachment`, the bot reads that attachment).
  const savedFile = randomUUID();
  await q(
    "insert into app.saved_files (id, organization_id, owner_user_id, folder, name, object_key, size_bytes, content_type, sha256) values ($1, $2, $3, '', 'plan.pdf', $4, 1234, 'application/pdf', $5)",
    [savedFile, org, user, `org/${org}/saved/${user}/${savedFile}/v1`, "b".repeat(64)],
  );
  await q(
    "insert into app.message_file_refs (organization_id, message_id, conversation_id, root, attachment_id, name, created_by) values ($1, $2, $3, 'attachment', $4, 'plan.pdf', $5)",
    [org, msg, conv, attachment, user],
  );

  await q(
    "insert into app.saved_file_revisions(organization_id,owner_user_id,saved_file_id,version,object_key,bytes,sha256) values ($1,$2,$3,1,'earlier',5,repeat('a',64))",
    [org, user, savedFile],
  );
  await q(
    "insert into app.file_renditions(organization_id,kind,source_sha256,object_key,bytes) values ($1,'table_json',repeat('b',64),'derived',10)",
    [org],
  );
  await q(
    "insert into app.connector_member_notes(organization_id,user_id,server_id,body) values ($1,$2,$3,'Notes')",
    [org, user, crm],
  );
  await q(
    "insert into app.mcp_server_audiences(organization_id,server_id,kind,target_id,created_by) values ($1,$2,'user',$3,$3)",
    [org, crm, user],
  );
  await q(
    "insert into app.work_project_proposals(organization_id,requested_by,agent_id,conversation_id,event_id,payload) values ($1,$2,$3,$4,$5,'{}')",
    [org, user, agent, conv, randomUUID()],
  );
  await q(
    "insert into app.settings_proposals(organization_id,requested_by,agent_id,conversation_id,event_id,payload) values ($1,$2,$3,$4,$5,'{}')",
    [org, user, agent, conv, randomUUID()],
  );

  // Phase 07.26 (D-02, D-20, D-27, D-29): the member's running interview with their personal agent in its DM; an
  // applied import into it with the one file row it wrote (the seeded memory file); a pending proposal of an MCP server
  // by URL; and the team bot's fixed account on the per-member CRM server (its sealed secret is the seeded
  // `connector_credential` row). Ids and state only.
  await q(
    "insert into app.agent_onboarding (organization_id, agent_id, owner_user_id, status, conversation_id, locale) values ($1, $2, $3, 'running', $4, 'es-ES')",
    [org, personal, user, dm],
  );
  const assistantImport = randomUUID();
  await q(
    "insert into app.assistant_imports (id, organization_id, agent_id, owner_user_id, source, status, item_count, file_count, applied_at, expires_at) values ($1, $2, $3, $4, 'chatgpt', 'applied', 1, 1, now(), now() + interval '30 days')",
    [assistantImport, org, personal, user],
  );
  await q(
    "insert into app.assistant_import_files (organization_id, import_id, owner_user_id, memory_file_id, scope_id, path, version_written) values ($1, $2, $3, $4, $5, 'MEMORY.md', 1)",
    [org, assistantImport, user, memFile, memScope],
  );
  await q(
    "insert into app.connector_proposals (organization_id, proposer_user_id, url, url_key, source, expires_at) values ($1, $2, 'https://mcp.holded.example/mcp', 'https://mcp.holded.example/mcp', 'url', now() + interval '30 days')",
    [org, user],
  );
  // 07.40: the bot's fixed account (bot custody and audience, AAD form 5).
  await q(
    "insert into app.connector_accounts (organization_id, server_id, custody, method, audience_kind, agent_id, label, label_key, aad_form, status, secret_id, created_by) values ($1, $2, 'bot', 'oauth', 'bot', $3, 'Bot account', 'bot account', 5, 'connected', $4, $5)",
    [org, crm, agent, connSecret, user],
  );
  // Phase 07.40 (D-01, D-05): next to the member, organization and bot accounts above, one shared team account (AAD
  // form 4) on the organization server, usable by Engineering, adds the audience table.
  const teamAccount = randomUUID();
  await q(
    "insert into app.connector_accounts (id, organization_id, server_id, custody, method, audience_kind, label, label_key, aad_form, status, created_by) values ($1, $2, $3, 'org', 'oauth', 'units', 'Engineering', 'engineering', 4, 'connected', $4)",
    [teamAccount, org, ops, user],
  );
  await q(
    "insert into app.connector_account_audiences (organization_id, account_id, kind, target_id, created_by) values ($1, $2, 'unit', $3, $4)",
    [org, teamAccount, unit, user],
  );
  // Phase 07.41 (D-02, D-03): the member's open connect request for the CRM server from their DM turn, waiting at the
  // sign-in widget (owner audience). Owner-only: only the asker's own session reads it.
  await q(
    `insert into app.connect_requests (organization_id, asker_user_id, agent_id, turn_event_id, conversation_id, intent, station, widget, state, service, server_id, label, audience, way_in, action_hash, language, expires_at) values ($1, $2, $3, $4, $5, 'connect', 6, 'sign_in', 'idle', 'CRM', $6, 'Account 1', '{"kind":"owner"}', 'direct', $7, 'es', now() + interval '24 hours')`,
    [org, user, personal, eventId, dm, crm, "c".repeat(64)],
  );
  // Phase 07.42 (ADR-0117 §6): the same member's request from the session's bound prompt, what its readers see of it, and
  // the call that counts against their day.
  const sessionRequest = randomUUID();
  await q(
    `insert into app.connect_requests (id, organization_id, asker_user_id, work_session_id, prompt_id, idempotency_key, intent, station, widget, state, service, server_id, label, audience, way_in, action_hash, expires_at) values ($1, $2, $3, $4, $5, $6, 'connect', 6, 'sign_in', 'idle', 'CRM', $7, 'Account 2', '{"kind":"owner"}', 'direct', $6, now() + interval '24 hours')`,
    [sessionRequest, org, user, ws, opPrompt, "d".repeat(64), crm],
  );
  await q(
    "insert into app.connect_session_cards (request_id, organization_id, work_session_id, asker_user_id, widget, state, service, expires_at) values ($1, $2, $3, $4, 'sign_in', 'idle', 'CRM', now() + interval '24 hours')",
    [sessionRequest, org, ws, user],
  );
  await q(
    "insert into app.connect_work_calls (organization_id, user_id, work_session_id, prompt_id, tool) values ($1, $2, $3, $4, 'connect')",
    [org, user, ws, opPrompt],
  );

  const apiServer = randomUUID();
  await q(
    "insert into app.mcp_servers (id,organization_id,name,safe_name,transport,url,auth_mode) values ($1,$2,'Items','m01543210','http-api','https://items.example','per_member_secret')",
    [apiServer, org],
  );
  await q(
    "insert into app.api_connector_versions(organization_id,server_id,seq,definition,definition_sha256,origin,author_user_id) values ($1,$2,1,'{}',$3,'editor',$4)",
    [org, apiServer, "a".repeat(64), user],
  );

  await q(
    `insert into app.api_connector_drafts(organization_id,owner_user_id,event_id,agent_id,conversation_id,payload,draft_sha256,source,outside_content,expires_at)
    values ($1,$2,$3,$4,$5,'{}',$6,'{"kind":"manual","host":null}',false,now()+interval '14 days')`,
    [org, user, eventId, personal, dm, "d".repeat(64)],
  );

  // 07.43. One provider and an advanced request in each tenant.
  const advanced = randomUUID();
  const providerSecret = randomUUID();
  await q(
    "insert into app.secrets(id,organization_id,name,kind,ciphertext,iv,tag) values($1,$2,'advanced','connection_provider_key','c','i','t')",
    [providerSecret, org],
  );
  await q(
    "insert into app.connection_providers(organization_id,provider,secret_id,status,tested_at,set_by) values($1,'composio',$2,'needs_key',now(),$3)",
    [org, providerSecret, user],
  );
  await q("insert into app.advanced_connection_requests(id,organization_id) values($1,$2)", [advanced, org]);
  await q(
    "insert into app.advanced_connection_waiters(organization_id,request_id,user_id,toolkit) values($1,$2,$3,'gmail')",
    [org, advanced, user],
  );
  await q(
    "insert into app.advanced_connection_admin_cards(organization_id,request_id,admin_user_id,message_id) values($1,$2,$3,$4)",
    [org, advanced, user, msg],
  );

  // Phase 07.27 (D-04, D-15, D-17, D-26, D-38, D-46, D-58, D-59): the member's personal skill with its one version and
  // `SKILL.md`, a use share to Engineering, the member's own offer and install, a pending publish review to Engineering,
  // one use by their personal agent, a Work Zone bundle of that version, a pending agent draft in the agent's DM, a
  // working copy with one edited file, a ready ZIP import with one item and its file, and one finished compaction of the
  // DM. Ids, digests and short fixed texts only.
  const hex = (c: string) => c.repeat(64);
  const skill = randomUUID();
  const skillVersion = randomUUID();
  await q(
    "insert into app.skills (id, organization_id, owner_user_id, scope, name, title, description) values ($1, $2, $3, 'personal', 'supplier-emails', 'Supplier emails', 'Writes supplier emails.')",
    [skill, org, user],
  );
  await q(
    "insert into app.skill_versions (id, organization_id, skill_id, seq, semver, manifest_sha256, author_user_id, origin, file_count, bytes) values ($1, $2, $3, 1, '1.0.0', $4, $5, 'editor', 1, 8)",
    [skillVersion, org, skill, hex("a"), user],
  );
  await q(
    "insert into app.skill_files (organization_id, version_id, path, kind, text, bytes, sha256) values ($1, $2, 'SKILL.md', 'text', '# Skill\n', 8, $3)",
    [org, skillVersion, hex("b")],
  );
  await q("update app.skills set stable_version_id = $1 where id = $2", [skillVersion, skill]);
  const skillShare = randomUUID();
  await q(
    "insert into app.skill_shares (id, organization_id, skill_id, grantee_unit_id, access, shared_by) values ($1, $2, $3, $4, 'use', $5)",
    [skillShare, org, skill, unit, user],
  );
  await q(
    "insert into app.skill_share_offers (organization_id, skill_id, user_id, share_id, state, offered_by) values ($1, $2, $3, $4, 'offered', $3)",
    [org, skill, user, skillShare],
  );
  await q(
    "insert into app.skill_installs (organization_id, skill_id, subject, subject_id, installed_by) values ($1, $2, 'user', $3, $3)",
    [org, skill, user],
  );
  await q(
    "insert into app.skill_reviews (organization_id, skill_id, version_id, kind, target_scope, target_unit_id, manifest_sha256, requested_by, expires_at) values ($1, $2, $3, 'publish', 'unit', $4, $5, $6, now() + interval '14 days')",
    [org, skill, skillVersion, unit, hex("a"), user],
  );
  await q(
    "insert into app.skill_uses (organization_id, skill_id, version_id, surface, user_id, agent_id, conversation_id) values ($1, $2, $3, 'bot', $4, $5, $6)",
    [org, skill, skillVersion, user, personal, dm],
  );
  await q(
    "insert into app.skill_bundles (organization_id, sha256, object_key, version_ids, bytes) values ($1, $2, $3, $4::uuid[], 100)",
    [org, hex("c"), `org/${org}/skill-bundles/${hex("c")}`, [skillVersion]],
  );
  await q(
    "insert into app.skill_drafts (organization_id, owner_user_id, agent_id, conversation_id, payload, draft_sha256, expires_at) values ($1, $2, $3, $4, '{\"name\":\"invoice-check\"}', $5, now() + interval '14 days')",
    [org, user, personal, dm, hex("d")],
  );
  const workingCopy = randomUUID();
  await q(
    "insert into app.skill_working_copies (id, organization_id, skill_id, owner_user_id, base_version_id) values ($1, $2, $3, $4, $5)",
    [workingCopy, org, skill, user, skillVersion],
  );
  await q(
    "insert into app.skill_working_files (organization_id, working_copy_id, owner_user_id, path, change, kind, text, bytes, sha256, base_sha256) values ($1, $2, $3, 'SKILL.md', 'modified', 'text', '# Edited\n', 9, $4, $5)",
    [org, workingCopy, user, hex("e"), hex("b")],
  );
  const skillImport = randomUUID();
  const importItem = randomUUID();
  await q(
    "insert into app.skill_imports (id, organization_id, owner_user_id, source, status, preview_hash, skill_count, expires_at) values ($1, $2, $3, 'zip', 'ready', $4, 1, now() + interval '1 day')",
    [skillImport, org, user, hex("f")],
  );
  await q(
    "insert into app.skill_import_items (id, organization_id, import_id, owner_user_id, name, folder, manifest_sha256, file_count, bytes) values ($1, $2, $3, $4, 'invoice-check', 'invoice-check', $5, 1, 10)",
    [importItem, org, skillImport, user, hex("1")],
  );
  await q(
    "insert into app.skill_import_files (organization_id, item_id, owner_user_id, path, kind, text, bytes, sha256) values ($1, $2, $3, 'SKILL.md', 'text', '# Invoice\n', 10, $4)",
    [org, importItem, user, hex("2")],
  );
  // Phase 07.45 (D-08): the member's dismissal of a skill suggestion (owner-only + restrictive, strict like drafts).
  await q(
    "insert into app.skill_suggestion_dismissals (organization_id, user_id, skill_id) values ($1, $2, $3)",
    [org, user, skill],
  );
  await q(
    "insert into app.conversation_compactions (organization_id, conversation_id, agent_id, requested_by, status, decided_at) values ($1, $2, $3, $4, 'done', now())",
    [org, dm, personal, user],
  );

  // Phase 07.28: one shared board document and its chunk, a research task, and the tenant's web data.
  const document = randomUUID();
  const source = randomUUID();
  const question = randomUUID();
  await q(
    "insert into app.search_documents (id, organization_id, source_kind, card_message_id, conversation_id, source_version, title, body) values ($1, $2, 'card', $3, $4, 1, 'Broken pump', 'Acme')",
    [document, org, cardRoot, board],
  );
  await q(
    "insert into app.search_chunks (organization_id, source_kind, document_id, conversation_id, source_version, chunk_no, model_id, embedding, text) values ($1, 'document', $2, $3, 1, 0, 'test', array_fill(1::real,array[1024])::halfvec, 'Acme')",
    [org, document, board],
  );
  await q(
    "insert into app.web_page_cache (organization_id, url_hash, final_url, host, title, text, content_type, outcome, expires_at) values ($1, $2, 'https://a.test/', 'a.test', 'Title', 'Page', 'text/html', 'read', now() + interval '1 day')",
    [org, hex("a")],
  );
  await q(
    "insert into app.web_sources (id, organization_id, scope_kind, scope_key, n, url, url_hash, host, title, provider) values ($1, $2, 'task', $3, 1, 'https://a.test/', $4, 'a.test', 'Title', 'direct')",
    [source, org, botTask, hex("a")],
  );
  await q(
    "insert into app.web_provider_stats (organization_id, day, provider) values ($1, current_date, 'wikipedia')",
    [org],
  );
  await q("insert into app.web_research_settings (organization_id) values ($1)", [org]);
  await q("insert into app.web_eval_runs (organization_id, status, started_by) values ($1, 'running', $2)", [
    org,
    user,
  ]);
  await q("update app.bot_tasks set kind = 'research' where id = $1", [botTask]);
  await q(
    "insert into app.research_runs (organization_id, task_id, question, depth, phase, max_turns, max_searches, max_reads, max_minutes) values ($1,$2,'Which pump?', 'quick','researching',4,5,10,5)",
    [org, botTask],
  );
  await q(
    "insert into app.research_subquestions (id, organization_id, task_id, ord, text, state, added_in) values ($1,$2,$3,1,'Model?', 'pending', 'plan')",
    [question, org, botTask],
  );
  await q(
    "insert into app.research_notes (organization_id, task_id, sub_question_id, web_source_id, quote, finding, verified) values ($1,$2,$3,$4,'The model number is seven.', 'Seven', true)",
    [org, botTask, question, source],
  );
  // ADR-0065. An immutable spill and a private review with a skill example and an incomplete comparison.
  const topic = randomUUID(),
    run = randomUUID(),
    proof = randomUUID(),
    suggestion = randomUUID();
  const model = JSON.stringify({ backend: "mock", provider: "mock", modelId: "test" });
  await q(
    "insert into app.memory_files(id,organization_id,scope_id,path,content,bytes,updated_by_kind,updated_by_id) values($1,$2,$3,'topics/data.md','Tail',4,'user',$4)",
    [topic, org, memScope, user],
  );
  await q(
    "insert into app.memory_file_revisions(organization_id,file_id,scope_id,version,op,path,content,lines_added,author_kind,author_id,approval_request_id) values ($1,$2,$3,1,'create','topics/data.md','Tail',1,'user',$4,$5)",
    [org, topic, memScope, user, approval],
  );
  await q(
    "insert into app.memory_spill_links(organization_id,scope_id,root_file_id,root_version,topic_file_id,topic_version) values ($1,$2,$3,1,$4,1)",
    [org, memScope, memFile, topic],
  );
  await q("insert into app.memory_growth_settings(organization_id,owner_user_id,agent_id) values($1,$2,$3)", [
    org,
    user,
    personal,
  ]);
  await q(
    "insert into app.memory_growth_completions(organization_id,work_session_id,last_local_seq) values($1,$2,1)",
    [org, ws],
  );
  await q(
    "insert into app.memory_growth_runs(id,organization_id,owner_user_id,agent_id,revision,trigger,window_start,window_end) values($1,$2,$3,$4,1,'nightly',now()-interval '1 day',now())",
    [run, org, user, personal],
  );
  await q(
    "insert into app.memory_growth_steps(organization_id,owner_user_id,agent_id,run_id,purpose,day,model,source_digest) values($1,$2,$3,$4,'private',current_date,$5,$6)",
    [org, user, personal, run, model, hex("a")],
  );
  await q(
    "insert into app.memory_growth_evidence(id,organization_id,owner_user_id,agent_id,run_id,purpose,message_id,revision,source_digest,observed_at) values($1,$2,$3,$4,$5,'private',$6,1,$7,now())",
    [proof, org, user, personal, run, msg, hex("b")],
  );
  await q(
    "insert into app.memory_growth_suggestions(id,organization_id,owner_user_id,agent_id,run_id,action,skill_id,base_version_id,dedupe_key,digest,evidence_ids,state) values($1,$2,$3,$4,$5,'improvement',$6,$7,$8,$9,ARRAY[$10::uuid],'incomplete')",
    [suggestion, org, user, personal, run, skill, skillVersion, hex("c"), hex("d"), proof],
  );
  await q(
    "insert into app.skill_growth_examples(organization_id,skill_id,author_user_id,revision,examples) values($1,$2,$3,1,'[]')",
    [org, skill, user],
  );
  await q(
    `insert into app.skill_growth_evaluations(organization_id,owner_user_id,agent_id,run_id,suggestion_id,skill_id,base_version_id,base_hash,candidate_hash,example_revision,example_ids,model,scores) values($1,$2,$3,$4,$5,$6,$7,$8,$9,1,'{}',$10,'{"status":"incomplete"}')`,
    [org, user, personal, run, suggestion, skill, skillVersion, hex("a"), hex("b"), model],
  );
  await seedBackground(c, org, user, personal, dm);
  // ADR-0072. Separate devices keep the ordinary repo cascade fixture independent.
  const originId = randomUUID(),
    serviceId = randomUUID(),
    folderId = randomUUID(),
    prep = randomUUID(),
    reserved = randomUUID(),
    handoff = randomUUID(),
    stop = randomUUID();
  for (const [id, kind] of [
    [originId, "desktop"],
    [serviceId, "service"],
  ])
    await q(
      "insert into app.devices(id,organization_id,owner_user_id,name,platform,token_hash,host_kind) values ($1,$2,$3,'Private','linux',$4,$5)",
      [id, org, user, "fixture-" + id, kind],
    );
  const root = [org, user, folderId, originId];
  const generation = [...root, serviceId, prep];
  await q(
    "insert into app.local_folders(organization_id,owner_user_id,id,device_id,alias,nonce) values ($1,$2,$3,$4,'Private',uuidv7())",
    root,
  );
  await q(
    "insert into app.local_folder_grants(organization_id,owner_user_id,folder_id,origin_device_id,agent_id,rights) values($1,$2,$3,$4,$5,array['read'])",
    [...root, personal],
  );
  await q(
    "insert into app.local_folder_operations(organization_id,owner_user_id,folder_id,origin_device_id,agent_id,event_id,revision,nonce,kind,action_hash,expires_at) values($1,$2,$3,$4,$5,$6,1,uuidv7(),'read',repeat('a',64),now()+interval '1 minute')",
    [...root, personal, eventId],
  );
  await q(
    "insert into app.local_folder_leases(organization_id,owner_user_id,folder_id,origin_device_id,service_device_id,preparation_id,service_owner_id,generation,revision,start_id,baseline,runtime,model) values($1,$2,$3,$4,$5,$6,$2,1,1,uuidv7(),repeat('a',64),'codex','test')",
    generation,
  );
  await q(
    "insert into app.local_folder_transfers(organization_id,owner_user_id,folder_id,origin_device_id,service_device_id,preparation_id,generation,revision,operation_id,object_id,purpose,direction,bytes,sha256,manifest_sha256,expires_at) values($1,$2,$3,$4,$5,$6,1,1,uuidv7(),uuidv7(),'snapshot','upload',2,repeat('b',64),repeat('c',64),now()+interval '1 minute')",
    generation,
  );
  await q(
    "insert into app.local_folder_receipts(organization_id,owner_user_id,folder_id,origin_device_id,service_device_id,preparation_id,generation,operation_id,kind,digest) values($1,$2,$3,$4,$5,$6,1,uuidv7(),'frozen',repeat('a',64))",
    generation,
  );
  await q(
    "update app.local_folder_leases set frozen_at=now(),dispatched_at=now(),phase='staged',stage_id=uuidv7() where preparation_id=$1",
    [prep],
  );
  await q("begin", []);
  try {
    await q("select set_config('app.user_id',$1,true)", [user]);
    await q(
      "insert into app.projects(id,organization_id,device_id,local_id,name,created_by,folder_preparation_id,git) values($1,$2,$3,$4,'Private folder',$5,$6,false)",
      [reserved, org, serviceId, "folder:" + prep, user, prep],
    );
    await q(
      "insert into app.local_folder_projects(organization_id,owner_user_id,folder_id,origin_device_id,service_device_id,preparation_id,generation,project_id) values($1,$2,$3,$4,$5,$6,1,$7)",
      [...generation, reserved],
    );
    await q("commit", []);
  } catch (error) {
    await q("rollback", []);
    throw error;
  }
  await q("update app.local_folder_leases set phase='closing',stop_id=$2 where preparation_id=$1", [
    prep,
    stop,
  ]);
  await q(
    "insert into app.local_folder_results(organization_id,owner_user_id,folder_id,origin_device_id,service_device_id,preparation_id,generation,handoff_id,expires_at) values($1,$2,$3,$4,$5,$6,1,$7,now()+interval '7 days')",
    [...generation, handoff],
  );
  await seedMiniAppTables(c, org, user, msg);
  await seedMadeApp(c, org, user, { server: crm, account: memberAccount });
}

/**
 * Phase 07.19 (D-24): the fifteen HR tables (person, operator and lens policies on top of the tenant's); Phase 07.20
 * (D-35): the seven time and absence tables (own-person and lens policies); Phase 07.21 (D-21, D-25, D-40): the profile
 * versions (own-person and lens policies), the imports, templates and agenda runs (lens only).
 */
const HR_TABLES = [
  "app.hr_settings",
  "app.hr_groups",
  "app.hr_pay_routes",
  "app.hr_people",
  "app.hr_person_groups",
  "app.hr_terms",
  "app.hr_raise_rules",
  "app.hr_monthly_inputs",
  "app.hr_months",
  "app.hr_ledger",
  "app.hr_fx_rates",
  "app.hr_fundings",
  "app.hr_payouts",
  "app.hr_questions",
  "app.hr_proposals",
  "app.hr_time_events",
  "app.hr_time_corrections",
  "app.hr_absence_types",
  "app.hr_absence_policies",
  "app.hr_absences",
  "app.hr_calendars",
  "app.hr_holidays",
  "app.hr_person_profile",
  "app.hr_imports",
  "app.hr_import_templates",
  "app.hr_agenda_runs",
] as const;

/** Phase 07.42: the ledger of the Work Zone connector bridge (tenant + the session's audience). */
const CONNECTOR_LEDGER_TABLES = ["app.work_connector_calls"] as const;

/** Phase 07.16: the bot Work Zone profile, its projects, the device consents and the bot side of a session. */
const BOT_WORK_ZONE_TABLES = [
  "app.bot_work_zone_profiles",
  "app.bot_work_zone_profile_projects",
  "app.device_bot_consents",
  "app.bot_work_sessions",
] as const;

/** Phase 07.17.1.1: the transfer ledger of a bot's file moves with its Work Zone sessions. */
const BOT_FILE_TABLES = ["app.bot_work_session_files"] as const;

/** Phase 07.17.1.1.2: a bot's long tasks and the background processes they wait for. */
const BOT_TASK_TABLES = ["app.bot_tasks", "app.bot_task_processes"] as const;

/** Phase 07.18: the subscription account pool and its strategies. */
const ACCOUNT_POOL_TABLES = ["app.account_pool_accounts", "app.account_pool_policies"] as const;

/** Phase 07.7: the agent-to-agent ledger (chains and their hops). */
const AGENT_CHAIN_TABLES = ["app.agent_chains", "app.agent_chain_hops"] as const;

/** Phase 07.6: the ten automation, inbound, watched-record and Work Zone memory tables. */
const AUTOMATION_TABLES = [
  "app.automations",
  "app.automation_runs",
  "app.automation_drafts",
  "app.webhook_endpoints",
  "app.mailboxes",
  "app.automation_events",
  "app.watched_records",
  "app.watched_record_changes",
  "app.work_session_memory",
  "app.work_memory_prefs",
] as const;

const SANDBOX_TABLES = [
  "app.sandbox_policies",
  "app.bot_sandboxes",
  "app.sandbox_usage_daily",
  "app.sandbox_event_cursor",
  "app.browser_contexts",
  "app.browser_sessions",
  "app.browser_signin_requests",
  "app.bot_turn_activity",
  "app.sandbox_packages",
  "app.sandbox_package_installs",
  "app.agent_member_data",
] as const;

const TOOL_APPROVAL_TABLES = [
  "app.tool_approval_policies",
  "app.tool_call_approvals",
  "app.work_zone_proposals",
] as const;

const CONNECTOR_TABLES = [
  "app.api_connector_versions",
  "app.connector_oauth_clients",
  "app.member_account_shares",
  "app.vault_items",
  "app.agent_vault_grants",
  "app.agent_templates",
  "app.agent_template_versions",
  // Phase 07.40: every connector account (member rows owner-only on top of the tenant's) and its audience targets.
  "app.connector_accounts",
  "app.connector_account_audiences",
] as const;

/** Phase 07.41 (D-02, D-03): a connect request is its asker's alone (tenant policy + restrictive owner policy). */
const CONNECT_TABLES = ["app.connect_requests"] as const;

/**
 * Phase 07.42 (ADR-0117 §6): what a session's readers see of a connect card started there, and a person's own calls. A
 * transaction without a user reads and writes neither.
 */
const CONNECT_WORK_TABLES = ["app.connect_session_cards", "app.connect_work_calls"] as const;

const WORK_ZONE_VISIBILITY_TABLES = [
  "app.work_project_settings",
  "app.work_project_teams",
  "app.work_project_repos",
  "app.work_session_grants",
] as const;

/** Phase 07.22: project creations (requester-only on top of the tenant's) and the unit an invitation joins. */
const WORK_ZONE_EVERYONE_TABLES = ["app.work_project_creations", "app.invitation_units"] as const;

/** Phase 07.23: a person's chats with their personal agent (owner-only on top of the tenant's). */
const AGENT_SECTION_TABLES = ["app.agent_chats"] as const;

/**
 * Phase 34 (D-01, D-02, D-06): a member's own WhatsApp. The six personal tables (the sender aliases of the 34-01
 * security follow-up included) carry the owner pair (tenant AND owner,
 * strict: not even a user-less session reads them); `messaging_org_settings` (the organization switch) is tenant-only.
 */
const PERSONAL_WHATSAPP_TABLES: readonly string[] = [
  "app.messaging_personal",
  "app.messaging_personal_chats",
  "app.messaging_personal_messages",
  "app.messaging_personal_cursors",
  "app.messaging_personal_drafts",
  "app.messaging_personal_aliases",
];
const PERSONAL_WHATSAPP_TENANT_TABLES = ["app.messaging_org_settings"] as const;

/**
 * Phase 07.24: a person's notices, preferences and mutes, and the agents' questions (tenant policy from the generic
 * loop; plan 07.24-07's owner and audience policies on top: two policies each).
 */
const APPROVALS_NOTICES_TABLES = [
  "app.notices",
  "app.person_preferences",
  "app.notice_mutes",
  "app.agent_questions",
] as const;

/**
 * Phase 07.25: a person's Saved files (tenant policy from the generic loop + plan 07.25-02's strict owner policy: two
 * policies) and the file a message asks about (tenant policy only, like its message).
 */
const FILES_TABLES = ["app.saved_files", "app.message_file_refs"] as const;

/**
 * Phase 07.26: the onboarding interview, the imports and their file rows (tenant policy + plan 07.26-04's permissive
 * owner policy and RESTRICTIVE owner policy: three policies, strict) and the connector proposals (tenant + the RESTRICTIVE
 * proposer policy: two, strict). The bots' fixed accounts are bot-custody `connector_accounts` rows since 07.40
 * (CONNECTOR_TABLES and the 07.40 checks: tenant-readable, never truncated).
 */
const BOOTSTRAP_TABLES = [
  "app.agent_onboarding",
  "app.assistant_imports",
  "app.assistant_import_files",
  "app.connector_proposals",
] as const;

/**
 * Phase 07.27: the sixteen skill tables (plan 07.27-04), and Phase 07.45's skill suggestion dismissals (an owner pair). The seeded skill is its member's personal one, so the skill and
 * every row hanging from it (versions, files, shares, installs, reviews, uses: tenant + one RESTRICTIVE policy) and its
 * offer (tenant + the RESTRICTIVE recipient policy) are strict like the six owner tables (drafts, working copies and
 * their files, imports with their items and files: tenant + the permissive and RESTRICTIVE owner pair): not even a
 * user-less session reads them. Bundles and compactions are tenant-only.
 */
const SKILL_TABLES = [
  "app.skills",
  "app.skill_versions",
  "app.skill_files",
  "app.skill_shares",
  "app.skill_share_offers",
  "app.skill_installs",
  "app.skill_reviews",
  "app.skill_uses",
  "app.skill_bundles",
  "app.skill_drafts",
  "app.skill_working_copies",
  "app.skill_working_files",
  "app.skill_imports",
  "app.skill_import_items",
  "app.skill_import_files",
  "app.conversation_compactions",
  "app.skill_suggestion_dismissals",
] as const;
const SKILL_TENANT_TABLES: readonly string[] = ["app.skill_bundles", "app.conversation_compactions"];
/** The seeded skill tables no user-less session reads. */
const SKILL_STRICT_TABLES: readonly string[] = SKILL_TABLES.filter((t) => !SKILL_TENANT_TABLES.includes(t));

const AI_CHAT_TABLES = [
  "app.ai_chats",
  "app.ai_user_preferences",
  "app.ai_generations",
  "app.ai_usage_records",
  "app.ai_usage_daily",
  "app.ai_chat_policies",
  "app.user_model_credentials",
  "app.ai_chat_shares",
] as const;

const DICTATION_TABLES = [
  "app.dictation_settings",
  "app.dictation_user_preferences",
  "app.dictation_usage_records",
] as const;

const MULTIPLAYER_AI_TABLES = [
  "app.ai_chat_grants",
  "app.ai_message_context",
  "app.message_cards",
  "app.message_card_follows",
] as const;

const BOARD_TABLES = ["app.boards", "app.board_columns", "app.board_cards", "app.record_templates"] as const;

const MEMORY_TABLES = [
  "app.memory_scopes",
  "app.memory_files",
  "app.memory_file_revisions",
  "app.memory_proposals",
  "app.approval_requests",
] as const;

async function inTenant<T>(org: string, fn: () => Promise<T>, userId: string | null = null): Promise<T> {
  await app.query("begin");
  try {
    await app.query("select set_config('app.organization_id', $1, true)", [org]);
    if (userId) await app.query("select set_config('app.user_id', $1, true)", [userId]);
    return await fn();
  } finally {
    await app.query("rollback");
  }
}

// Each tenant check uses one client and transaction. Read the tables in
// sequence so no query can still be queued when that transaction rolls back.
async function visibleCounts(tables: typeof APPROVALS_NOTICES_TABLES | typeof FILES_TABLES) {
  const counts: Record<string, number> = {};
  for (const table of tables) {
    const result = await app.query<{ n: number }>(`select count(*)::int as n from ${table}`);
    const row = result.rows[0];
    if (!row) throw new Error("A count query returned no result");
    counts[table] = row.n;
  }
  return counts;
}

beforeAll(async () => {
  tdb = await startTestDatabase();
  migrator = new pg.Client({ connectionString: tdb.migratorUrl });
  app = new pg.Client({ connectionString: tdb.appUrl });
  await migrator.connect();
  await app.connect();
  await seedOrg(migrator, A);
  await seedOrg(migrator, B);
});

afterAll(async () => {
  await migrator?.end();
  await app?.end();
  await tdb?.stop();
});

async function orgScopedTables(): Promise<
  Array<{ tbl: string; rls: boolean; force: boolean; policies: number }>
> {
  const res = await migrator.query(`
    SELECT c.oid::regclass::text AS tbl, c.relrowsecurity AS rls, c.relforcerowsecurity AS force,
           (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid) AS policies
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'organization_id' AND NOT a.attisdropped
    WHERE c.relkind IN ('r','p') AND n.nspname = 'app' ORDER BY 1`);
  return res.rows;
}

describe("tenant isolation (RLS)", () => {
  it("Phase 3.1 schema constraints: personal bots need an owner, one DM per pair, bounded memory", async () => {
    const owner = randomUUID();
    await expect(
      migrator.query(
        "insert into app.agents (organization_id, name, username, instructions, model_provider, model_id, scope) values ($1, 'X', $2, 'x', 'mock', 'mock-1', 'personal')",
        [A, `x-${owner.slice(0, 8)}`],
      ),
    ).rejects.toThrow(/agents_owner_scope_check/);
    // Phase 6 (AGENT-01) relaxed the rule: a team bot may now have an accountable owner (see the Phase 6 test).
    const key = (
      await migrator.query(
        "select dm_key from app.conversations where organization_id = $1 and kind = 'dm'",
        [A],
      )
    ).rows[0].dm_key;
    await expect(
      migrator.query(
        "insert into app.conversations (organization_id, kind, visibility, dm_key) values ($1, 'dm', 'private', $2)",
        [A, key],
      ),
    ).rejects.toThrow(/conversations_org_dm_key_uq/);
    const agent = (
      await migrator.query("select id from app.agents where organization_id = $1 and scope = 'personal'", [A])
    ).rows[0].id;
    await expect(
      migrator.query(
        "insert into app.agent_memories (organization_id, agent_id, user_id, text) values ($1, $2, $3, $4)",
        [A, agent, owner, "x".repeat(501)],
      ),
    ).rejects.toThrow(/agent_memories_text_len_check/);
  });

  it("Phase 03.2 schema constraints: modes are the platform ladder, grants name a user or a unit", async () => {
    const device = (await migrator.query("select id from app.devices where organization_id = $1", [A]))
      .rows[0].id;
    for (const bad of ["bypassPermissions", "dontAsk", "danger-full-access"]) {
      await expect(
        migrator.query("update app.work_sessions set permission_mode = $2 where organization_id = $1", [
          A,
          bad,
        ]),
      ).rejects.toThrow(/work_sessions_permission_mode_ck/);
      await expect(
        migrator.query("update app.devices set share_max_mode = $2 where organization_id = $1", [A, bad]),
      ).rejects.toThrow(/devices_share_max_mode_ck/);
    }
    await expect(
      migrator.query(
        "insert into app.device_grants (organization_id, device_id, principal_kind, principal_id, max_mode) values ($1, $2, 'team', $3, 'plan')",
        [A, device, randomUUID()],
      ),
    ).rejects.toThrow(/device_grants_principal_kind_ck/);
    const policy = (
      await migrator.query(
        "select allowed_permission_modes, allow_full_access, allow_fast_mode from app.work_zone_policies where organization_id = $1",
        [A],
      )
    ).rows[0];
    expect(policy).toEqual({
      allowed_permission_modes: ["plan", "default", "acceptEdits", "auto"],
      allow_full_access: false,
      allow_fast_mode: false,
    });
  });

  it("app role is neither superuser nor BYPASSRLS", async () => {
    const r = await app.query("select rolsuper, rolbypassrls from pg_roles where rolname = current_user");
    expect(r.rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });
  });

  it("every tenant relation has FORCE RLS and installation singletons deny all direct access", async () => {
    const all = await migrator.query(
      "select c.oid::regclass::text as tbl from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'app' and c.relkind in ('r','p')",
    );
    const scoped = await orgScopedTables();
    // Installation generation is deployment-wide, even while the last organization is disabled.
    const installations = ["app.mcp_installation_state", "app.mini_app_policies"];
    // Phase 07.41 (D-04): the public registry mirror is global too. ocw_app may only read it; its guarded writers
    // are proven in registry-mirror.int.test.ts.
    const publicMirror = ["app.mcp_registry_servers", "app.mcp_registry_sync"];
    expect([...scoped.map((t) => t.tbl), ...installations, ...publicMirror].sort()).toEqual(
      all.rows.map((r) => r.tbl).sort(),
    );
    const mirror = await migrator.query(
      `select relrowsecurity,relforcerowsecurity,
      has_table_privilege('ocw_app',oid,'select') as app_read,
      has_table_privilege('ocw_app',oid,'insert,update,delete,truncate') as app_write,
      has_table_privilege('ocw_auth',oid,'select,insert,update,delete,truncate') as auth
      from pg_class where oid=any($1::regclass[])`,
      [publicMirror],
    );
    expect(mirror.rows).toEqual(
      publicMirror.map(() => ({
        relrowsecurity: true,
        relforcerowsecurity: true,
        app_read: true,
        app_write: false,
        auth: false,
      })),
    );
    const singleton = await migrator.query(
      `select relrowsecurity,relforcerowsecurity,
      has_table_privilege('ocw_app',oid,'select,insert,update,delete,truncate') as app,
      has_table_privilege('ocw_auth',oid,'select,insert,update,delete,truncate') as auth
      from pg_class where oid=any($1::regclass[])`,
      [installations],
    );
    expect(singleton.rows).toEqual(
      installations.map(() => ({ relrowsecurity: true, relforcerowsecurity: true, app: false, auth: false })),
    );
    for (const t of scoped) {
      expect(t, t.tbl).toMatchObject({ rls: true, force: true });
      expect(t.policies, t.tbl).toBeGreaterThan(0);
    }
  });

  it("cross-tenant reads return 0 rows and writes fail, for every org-scoped table", async () => {
    const tables = await orgScopedTables();
    expect(tables.length).toBeGreaterThanOrEqual(20);
    // Use two additional populated organizations for the multi-actor rows. The historical fixtures
    // retain their exact single-member counts, and the same generic SELECT/UPDATE/DELETE/INSERT checks run.
    // These rows can be created only by a restricted transition. Assert the
    // stronger table-level refusal, and require an RLS refusal everywhere else.
    const artifactTables = new Set([
      "app.session_artifact_transfers",
      "app.session_artifacts",
      "app.session_artifact_shares",
      "app.session_artifact_links",
      "app.session_artifact_cleanup",
    ]);
    const launchTables = new Set([
      "app.work_launch_reviews",
      "app.work_launch_origins",
      "app.work_launch_readers",
      "app.work_launch_follows",
      "app.work_result_cards",
    ]);
    const noDirectInsert = new Set([
      "app.app_usage",
      ...artifactTables,
      ...launchTables,
      "app.work_session_follows", // The app may name only the owner and session.
      "app.work_session_participants", // Explicit insert columns only. The database owns both timestamps.
      "app.notices",
      "app.mini_app_releases",
      "app.mini_app_heads",
      "app.mini_app_collections",
      // 34-01 security follow-up: the sender mapping is written only by `app.personal_sender`.
      "app.messaging_personal_aliases",
      ...PRIVATE_WRITES.map((name) => `app.${name}`),
    ]);
    const left = await seedDelgTenant(migrator);
    const right = await seedDelgTenant(migrator);
    // Both sides need a different current host and requester. Give them genuine bound public keys.
    for (const { org, owner, reader, admin, actor } of [left, right]) {
      await migrator.query(
        "insert into app.coordination_cases (organization_id,request_id,sender_id,recipient_id,subject,kind,state) values ($1,$2,$3,$4,'Review','request','requested')",
        [org, randomUUID(), owner, reader],
      );
      const procedure = randomUUID();
      const step = { role: "IT", work: "Review", hours: 24, when: "always", stage: 1 };
      await migrator.query(
        "insert into app.company_procedures (id,organization_id,name,key,version,editions) values ($1,$2,'Review','review',1,$3)",
        [procedure, org, JSON.stringify([[step]])],
      );
      await migrator.query(
        "insert into app.department_runs (organization_id,owner_id,request_id,definition_id,definition_version,name,reference,variant,recipients,steps,status) values ($1,$2,uuidv7(),$3,1,'Review','REF','internal',$4,$5,'active')",
        [
          org,
          owner,
          procedure,
          [reader],
          JSON.stringify([{ ...step, recipientId: reader, caseId: null, previous: [] }]),
        ],
      );
      await migrator.query(
        "insert into app.preparation_grants (organization_id,owner_user_id,agent_id,request_id,expires_at) values ($1,$2,$3,uuidv7(),now()+interval '15 minutes')",
        [org, owner, actor],
      );
      await migrator.query(
        "insert into app.coordination_drafts (organization_id,owner_id,expires_at) values ($1,$2,now()+interval '10 minutes')",
        [org, owner],
      );
      await migrator.query(
        "insert into app.coordination_source_proofs (organization_id,user_id,case_id,agent_id,source_kind,source_id,case_version) select $1,$2,id,$3,'board',uuidv7(),1 from app.coordination_cases where organization_id=$1 and sender_id=$2",
        [org, owner, actor],
      );
      // ADR-0151: a relayed case and the recipient's trust in its sender.
      await migrator.query(
        "insert into app.person_requests (id,organization_id,sender_id,recipient_id,kind,to_agent_id) select id,$1,sender_id,recipient_id,kind,$2 from app.coordination_cases where organization_id=$1 and sender_id=$3",
        [org, actor, owner],
      );
      await migrator.query(
        "insert into app.person_trust (organization_id,owner_id,person_id,level,set_via) values ($1,$2,$3,'always','settings')",
        [org, reader, owner],
      );
      const visible = (user: string, table: string) =>
        inTenant(org, async () => (await app.query(`select 1 from ${table}`)).rowCount, user);
      expect(await visible(owner, "app.person_requests"), "the sender").toBe(1);
      expect(await visible(reader, "app.person_requests"), "the recipient").toBe(1);
      expect(await visible(admin, "app.person_requests"), "an admin").toBe(0);
      expect(await visible(reader, "app.person_trust"), "the owner of the trust").toBe(1);
      expect(await visible(owner, "app.person_trust"), "the trusted person").toBe(0);
      expect(await visible(admin, "app.person_trust"), "an admin").toBe(0);
      // Nobody gives themselves somebody else's trust, not even with an upsert.
      for (const user of [owner, admin]) {
        await expect(
          inTenant(
            org,
            () =>
              app.query(
                "insert into app.person_trust (organization_id,owner_id,person_id,level,set_via) values ($1,$2,$3,'always','chat') on conflict (organization_id,owner_id,person_id) do update set level='always'",
                [org, reader, owner],
              ),
            user,
          ),
        ).rejects.toThrow(/row-level security/);
      }
      await expect(
        inTenant(
          org,
          () =>
            app.query(
              "insert into app.person_trust (organization_id,owner_id,person_id,level,set_via) values ($1,$2,$2,'always','chat')",
              [org, owner],
            ),
          owner,
        ),
      ).rejects.toThrow(/person_trust_self_ck/);
      const device = randomUUID(),
        project = randomUUID(),
        request = randomUUID(),
        grant = randomUUID();
      const key = generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" }).x;
      await migrator.query(
        `insert into app.devices(id,organization_id,owner_user_id,name,platform,shared,identity_state,key_generation,public_key,key_fingerprint,status,current_connection_id)
         values ($1,$2,$3,'Fixture','linux',true,'bound',1,$4,encode(sha256(decode(translate($4,'-_','+/')||'=','base64')),'hex'),'online',uuidv7())`,
        [device, org, owner, key],
      );
      await migrator.query(
        "insert into app.projects(id,organization_id,device_id,local_id,name) values ($1,$2,$3,'local','Fixture')",
        [project, org, device],
      );
      await seedReviewedSession(migrator, org, owner, device, project);
      await migrator.query(
        `insert into app.work_host_grants(id,organization_id,device_id,owner_user_id,key_generation,project_id,runtime,max_mode)
          values($1,$2,$3,$4,1,$5,'codex','plan')`,
        [grant, org, device, owner, project],
      );
      await migrator.query(
        `insert into app.work_session_admissions(id,organization_id,device_id,owner_user_id,requester_id,key_generation,project_id,runtime,permission_mode,operation_id,fingerprint,intent)
          values($1,$2,$3,$4,$5,1,$6,'claude-code','default',uuidv7(),repeat('b',64),'{"visibility":{"kind":"project"}}')`,
        [request, org, device, owner, reader, project],
      );
      for (const [user, grants, requests, reviews] of [
        [owner, [{ id: grant }], [], [{ id: request }]],
        [reader, [], [{ id: request }], []],
        [admin, [], [], []],
      ] as const) {
        await inTenant(
          org,
          async () => {
            // An owner-only launch and its result must actually be readable by
            // the requester in each tenant. A blanket deny would also hide leaks.
            for (const table of launchTables) {
              const count = await app.query(`select count(*)::int as n from ${table}`);
              expect(count.rows[0].n, `${table} actor visibility`).toBe(user === owner ? 1 : 0);
            }
            expect((await app.query("select id from app.work_host_grants")).rows).toEqual(grants);
            expect((await app.query("select id from app.work_session_admissions")).rows).toEqual(requests);
            expect((await app.query("select id from app.work_host_requests()")).rows).toEqual(reviews);
          },
          user,
        );
      }
      await inTenant(
        org,
        async () => {
          expect(
            (await app.query("select id from app.work_host_authority($1,'codex')", [project])).rows,
          ).toEqual([{ id: grant }]);
          expect(
            (await app.query("select id from app.work_host_authority($1,'claude-code')", [project])).rows,
          ).toEqual([]);
          expect(
            (await app.query("select id from app.end_work_admission($1,1,'reject')", [request])).rows,
          ).toEqual([]);
        },
        reader,
      );
      const other = org === left.org ? right.org : left.org;
      await inTenant(
        other,
        async () => {
          expect((await app.query("select id from app.work_host_requests($1)", [request])).rows).toEqual([]);
          expect(
            (await app.query("select id from app.work_host_authority($1,'codex')", [project])).rows,
          ).toEqual([]);
          expect(
            (await app.query("select id from app.end_work_admission($1,1,'reject')", [request])).rows,
          ).toEqual([]);
        },
        owner,
      );
    }
    for (const { tbl } of tables) {
      const scoped =
        tbl === "app.coordination_cases" ||
        tbl === "app.coordination_drafts" ||
        tbl === "app.person_requests" ||
        tbl === "app.person_trust" ||
        tbl === "app.coordination_source_proofs" ||
        tbl === "app.preparation_grants" ||
        tbl === "app.company_procedures" ||
        tbl === "app.department_runs" ||
        artifactTables.has(tbl) ||
        launchTables.has(tbl) ||
        isDelgTable(tbl) ||
        tbl === "app.work_host_grants" ||
        tbl === "app.work_session_admissions";
      const sourceOrg = scoped ? left.org : A;
      const otherOrg = scoped ? right.org : B;
      const seeded = await migrator.query(
        `select count(*)::int as n from ${tbl} where organization_id = $1`,
        [sourceOrg],
      );
      expect(seeded.rows[0].n, `${tbl} has no fixture row: add one to seedOrg()`).toBeGreaterThan(0);

      // Same tenant sees its rows (sanity), minus the personal keys (07.4-07), the member connector connections
      // (07.4-10), the sealed browser sessions (07.8-02), the Work Zone sign-ins (07.13-03), the Work Zone start
      // preferences (07.13.1.1.3), the notices (07.24-07), the Saved files (07.25-02), the interviews, imports,
      // import files and connector proposals (07.26-04) and the personal skill with its rows, offers, drafts, working
      // copies and imports (07.27-04) (all strict: not even a user-less session) only their owner's session sees …
      const ownerOnly =
        tbl === "app.secrets"
          ? (
              await migrator.query(
                "select count(*)::int as n from app.secrets where organization_id=$1 and kind='signin_profile'",
                [sourceOrg],
              )
            ).rows[0].n
          : tbl === "app.vault_items"
            ? (
                await migrator.query(
                  "select count(*)::int as n from app.vault_items where organization_id = $1 and scope = 'personal'",
                  [sourceOrg],
                )
              ).rows[0].n
            : // 07.40: a member's own accounts are owner-only; organization and bot accounts stay tenant-readable.
              tbl === "app.connector_accounts"
              ? (
                  await migrator.query(
                    "select count(*)::int as n from app.connector_accounts where organization_id = $1 and custody = 'member'",
                    [sourceOrg],
                  )
                ).rows[0].n
              : tbl === "app.browser_sessions" ||
                  tbl === "app.work_browser_signins" ||
                  tbl === "app.work_session_follows" ||
                  tbl === "app.work_zone_user_preferences" ||
                  tbl === "app.sidebar_sections" ||
                  tbl === "app.sidebar_groups" ||
                  tbl === "app.sidebar_group_items" ||
                  tbl === "app.sidebar_orders" ||
                  tbl === "app.work_terminals" ||
                  tbl === "app.dictation_user_preferences" ||
                  tbl === "app.notices" ||
                  tbl === "app.saved_files" ||
                  tbl === "app.agent_onboarding" ||
                  tbl === "app.assistant_imports" ||
                  tbl === "app.assistant_import_files" ||
                  tbl === "app.connector_proposals" ||
                  tbl === "app.advanced_connection_waiters" ||
                  tbl === "app.api_connector_drafts" ||
                  CONNECT_TABLES.includes(tbl as (typeof CONNECT_TABLES)[number]) ||
                  CONNECT_WORK_TABLES.includes(tbl as (typeof CONNECT_WORK_TABLES)[number]) ||
                  [
                    "app.key_use_requests",
                    "app.key_use_grants",
                    "app.key_use_events",
                    "app.key_import_receipts",
                    "app.signin_profiles",
                    "app.signin_profile_grants",
                    "app.signin_private_holds",
                    "app.signin_mail_receipts",
                    "app.approval_policy_revisions",
                    "app.approval_review_bindings",
                    "app.approval_votes",
                    "app.workspace_mcp_sources",
                    "app.workspace_mcp_audience",
                    "app.mcp_call_receipts",
                    "app.mcp_client_policies",
                    "app.mcp_subject_links",
                    "app.mcp_user_consents",
                    "app.approval_consents",
                    "app.connector_approval_preferences",
                    "app.automation_tool_consents",
                    "app.approval_push_subscriptions",
                    "app.approval_subagent_turns",
                  ].includes(tbl) ||
                  tbl === "app.connector_member_notes" ||
                  PERSONAL_WHATSAPP_TABLES.includes(tbl) ||
                  tbl === "app.memory_growth_evidence" ||
                  tbl === "app.memory_growth_runs" ||
                  tbl === "app.memory_growth_settings" ||
                  tbl === "app.memory_growth_steps" ||
                  tbl === "app.memory_growth_suggestions" ||
                  tbl === "app.saved_file_revisions" ||
                  tbl === "app.skill_growth_evaluations" ||
                  tbl === "app.skill_growth_examples" ||
                  tbl === "app.work_project_proposals" ||
                  tbl === "app.settings_proposals" ||
                  tbl.startsWith("app.local_folder") ||
                  BACKGROUND_TABLES.includes(tbl) ||
                  tbl.startsWith("app.mini_app") ||
                  /^app\.(apps$|app_)/.test(tbl) ||
                  scoped ||
                  privateTables.includes(tbl) ||
                  SKILL_STRICT_TABLES.includes(tbl)
                ? seeded.rows[0].n
                : tbl === "app.agent_vault_grants"
                  ? (
                      await migrator.query(
                        "select count(*)::int as n from app.agent_vault_grants g join app.vault_items v on v.id = g.vault_item_id where g.organization_id = $1 and v.scope = 'personal'",
                        [sourceOrg],
                      )
                    ).rows[0].n
                  : 0;
      const own = await inTenant(sourceOrg, () => app.query(`select count(*)::int as n from ${tbl}`));
      expect(own.rows[0].n, `${tbl} own rows`).toBe(seeded.rows[0].n - ownerOnly);

      // … another tenant sees none of sourceOrg's rows.
      const cross = await inTenant(otherOrg, () =>
        app.query(`select count(*)::int as n from ${tbl} where organization_id = $1`, [sourceOrg]),
      );
      expect(cross.rows[0].n, `${tbl} cross-tenant select`).toBe(0);

      // No context at all → zero rows, not an error (nullif on reused connections).
      const none = await app.query(`select count(*)::int as n from ${tbl}`);
      expect(none.rows[0].n, `${tbl} no-context select`).toBe(0);

      // UPDATE / DELETE of sourceOrg's rows from otherOrg affect 0 rows (or are not even granted for append-only logs).
      for (const stmt of [
        `update ${tbl} set organization_id = organization_id where organization_id = $1`,
        `delete from ${tbl} where organization_id = $1`,
      ]) {
        const r = await inTenant(otherOrg, () =>
          app.query(stmt, [sourceOrg]).then(
            (res) => res.rowCount,
            (err: Error) => (/permission denied/.test(err.message) ? 0 : Promise.reject(err)),
          ),
        );
        expect(r, `${tbl}: ${stmt}`).toBe(0);
      }

      // Check the grant separately so unexpected privilege changes cannot mask a failed RLS test.
      const grant = await app.query("select has_table_privilege(current_user, $1, 'INSERT') as allowed", [
        tbl,
      ]);
      expect(grant.rows[0].allowed, `${tbl} direct INSERT`).toBe(!noDirectInsert.has(tbl));

      // Copy only writable columns. The grant check runs before RLS on restricted tables.
      const row = await migrator.query(
        `select row_to_json(t) as j from ${tbl} t where organization_id = $1 limit 1`,
        [sourceOrg],
      );
      const cols = (
        await migrator.query(
          `select a.attname from pg_attribute a where a.attrelid = $1::regclass and a.attnum > 0
             and not a.attisdropped and a.attgenerated = '' and a.attidentity <> 'a' order by a.attnum`,
          [tbl],
        )
      ).rows.map((r) => `"${r.attname}"`);
      await expect(
        inTenant(otherOrg, () =>
          app.query(
            `insert into ${tbl} (${cols.join(", ")}) select ${cols.join(", ")} from json_populate_record(null::${tbl}, $1::json)`,
            [JSON.stringify(row.rows[0].j)],
          ),
        ),
        `${tbl} cross-tenant insert`,
      ).rejects.toThrow(
        // Launch follows grant INSERT on every named column but never the whole
        // table. The explicit column list therefore reaches the tenant policy.
        noDirectInsert.has(tbl) && tbl !== "app.work_launch_follows"
          ? /permission denied for table/
          : /row-level security/,
      );
      if (tbl === "app.work_session_follows") {
        const { user_id, work_session_id } = row.rows[0].j;
        await expect(
          inTenant(
            otherOrg,
            () =>
              app.query(
                "insert into app.work_session_follows (organization_id,work_session_id,user_id) values ($1,$2,$3)",
                [sourceOrg, work_session_id, user_id],
              ),
            user_id,
          ),
        ).rejects.toThrow(/row-level security/);
      }
      if (tbl === "app.work_session_participants") {
        // Also exercise RLS with the exact granted columns and a real actor for this row.
        const writable =
          "organization_id, work_session_id, principal_kind, principal_id, template, assigned_by, revision";
        await expect(
          inTenant(
            otherOrg,
            () =>
              app.query(
                `insert into app.work_session_participants (${writable})
               select ${writable} from json_populate_record(null::app.work_session_participants, $1::json)`,
                [JSON.stringify(row.rows[0].j)],
              ),
            row.rows[0].j.assigned_by,
          ),
        ).rejects.toThrow(/row-level security/);
      }
    }
  });

  it("Phase 4: the eight chat workspace tables are org-scoped, forced and seeded", async () => {
    const scoped = new Map((await orgScopedTables()).map((t) => [t.tbl, t]));
    for (const tbl of [
      "app.message_versions",
      "app.message_reactions",
      "app.message_pins",
      "app.message_saves",
      "app.notifications",
      "app.notification_prefs",
      "app.thread_reads",
      "app.attachments",
    ]) {
      expect(scoped.get(tbl), tbl).toMatchObject({ rls: true, force: true });
      const own = await inTenant(A, () => app.query(`select count(*)::int as n from ${tbl}`));
      expect(own.rows[0].n, `${tbl} seeded`).toBeGreaterThan(0);
      const cross = await inTenant(B, () =>
        app.query(`select count(*)::int as n from ${tbl} where organization_id = $1`, [A]),
      );
      expect(cross.rows[0].n, `${tbl} cross-tenant`).toBe(0);
    }
  });

  it("Phase 4: message versions are append-only for the app role", async () => {
    const msg = (
      await migrator.query("select message_id from app.message_versions where organization_id = $1", [A])
    ).rows[0].message_id;
    // Insert succeeds in the tenant…
    await inTenant(A, async () => {
      await app.query(
        "insert into app.message_versions (organization_id, message_id, version, kind, body, edited_by_kind) values ($1, $2, 2, 'delete', 'x', 'system')",
        [A, msg],
      );
    });
    // …but history can never be rewritten or erased, even in the owning tenant.
    for (const stmt of [
      "update app.message_versions set body = 'rewritten'",
      "delete from app.message_versions",
      "truncate app.message_versions",
    ]) {
      await expect(
        inTenant(A, () => app.query(stmt)),
        stmt,
      ).rejects.toThrow(/permission denied/);
    }
    // The audit and stream logs stay append-only too.
    await expect(inTenant(A, () => app.query("delete from app.audit_events"))).rejects.toThrow(
      /permission denied/,
    );
  });

  it("Phase 5: the eight AI chat tables are org-scoped, forced, seeded and invisible and unwritable across tenants", async () => {
    const scoped = new Map((await orgScopedTables()).map((t) => [t.tbl, t]));
    for (const tbl of AI_CHAT_TABLES) {
      expect(scoped.get(tbl), tbl).toMatchObject({ rls: true, force: true });
      expect(scoped.get(tbl)?.policies, tbl).toBeGreaterThan(0);
      const own = await inTenant(A, () => app.query(`select count(*)::int as n from ${tbl}`));
      expect(own.rows[0].n, `${tbl} seeded`).toBeGreaterThan(0);
      // As ocw_app in org A, nothing of org B is visible…
      const cross = await inTenant(A, () =>
        app.query(`select count(*)::int as n from ${tbl} where organization_id = $1`, [B]),
      );
      expect(cross.rows[0].n, `${tbl} cross-tenant`).toBe(0);
      // …updatable or deletable (0 rows, or not even granted for the append-only usage store)…
      for (const stmt of [
        `update ${tbl} set organization_id = organization_id where organization_id = $1`,
        `delete from ${tbl} where organization_id = $1`,
      ]) {
        const n = await inTenant(A, () =>
          app.query(stmt, [B]).then(
            (res) => res.rowCount,
            (err: Error) => (/permission denied/.test(err.message) ? 0 : Promise.reject(err)),
          ),
        );
        expect(n, `${tbl}: ${stmt}`).toBe(0);
      }
      // …or insertable: a copy of B's row written from A's context is refused by the policy.
      const row = await migrator.query(
        `select row_to_json(t) as j from ${tbl} t where organization_id = $1 limit 1`,
        [B],
      );
      await expect(
        inTenant(A, () =>
          app.query(`insert into ${tbl} select * from json_populate_record(null::${tbl}, $1::json)`, [
            JSON.stringify(row.rows[0].j),
          ]),
        ),
        `${tbl} cross-tenant insert`,
      ).rejects.toThrow(/row-level security/);
    }
  });

  it("Phase 5: usage records are append-only for the app role", async () => {
    const seeded = (
      await migrator.query(
        "select requester_user_id, conversation_id from app.ai_usage_records where organization_id = $1",
        [A],
      )
    ).rows[0];
    const inserted = await inTenant(A, () =>
      app.query(
        "insert into app.ai_usage_records (organization_id, generation_id, kind, requester_user_id, conversation_id, backend, provider, model_id, input_tokens, output_tokens) values ($1, $2, 'title', $3, $4, 'mock', 'mock', 'mock-1', 1, 1)",
        [A, randomUUID(), seeded.requester_user_id, seeded.conversation_id],
      ),
    );
    expect(inserted.rowCount).toBe(1);
    for (const stmt of [
      "update app.ai_usage_records set output_tokens = 0",
      "delete from app.ai_usage_records",
      "truncate app.ai_usage_records",
    ]) {
      await expect(
        inTenant(A, () => app.query(stmt)),
        stmt,
      ).rejects.toThrow(/permission denied/);
    }
    // One record per generation and kind: a duplicate finalize can never double-count.
    const gen = (
      await migrator.query("select generation_id from app.ai_usage_records where organization_id = $1", [A])
    ).rows[0].generation_id;
    await expect(
      inTenant(A, () =>
        app.query(
          "insert into app.ai_usage_records (organization_id, generation_id, kind, requester_user_id, conversation_id, backend, provider, model_id, input_tokens, output_tokens) values ($1, $2, 'chat', $3, $4, 'org_key', 'anthropic', 'claude-sonnet-5-5', 1, 1)",
          [A, gen, seeded.requester_user_id, seeded.conversation_id],
        ),
      ),
    ).rejects.toThrow(/ai_usage_records_generation_kind_uq/);
  });

  it("Phase 07.13.1.1.5: the dictation tables are org-scoped and forced, and dictation usage is append-only", async () => {
    const scoped = new Map((await orgScopedTables()).map((t) => [t.tbl, t]));
    for (const tbl of DICTATION_TABLES) {
      expect(scoped.get(tbl), tbl).toMatchObject({ rls: true, force: true });
      expect(scoped.get(tbl)?.policies, tbl).toBeGreaterThan(0);
    }
    const seeded = (
      await migrator.query("select user_id from app.dictation_usage_records where organization_id = $1", [A])
    ).rows[0];
    const inserted = await inTenant(A, () =>
      app.query(
        "insert into app.dictation_usage_records (organization_id, user_id, engine, model, audio_ms, metered) values ($1, $2, 'groq', 'whisper-large-v3-turbo', 1200, true)",
        [A, seeded.user_id],
      ),
    );
    expect(inserted.rowCount).toBe(1);
    for (const stmt of [
      "update app.dictation_usage_records set audio_ms = 1",
      "delete from app.dictation_usage_records",
      "truncate app.dictation_usage_records",
      "truncate app.dictation_settings",
      "truncate app.dictation_user_preferences",
    ]) {
      await expect(
        inTenant(A, () => app.query(stmt)),
        stmt,
      ).rejects.toThrow(/permission denied/);
    }
  });

  it("Phase 5: at most one running generation per conversation", async () => {
    const running = (
      await migrator.query(
        "select conversation_id, assistant_message_id, requester_user_id from app.ai_generations where organization_id = $1 and status = 'running'",
        [A],
      )
    ).rows;
    expect(running).toHaveLength(1);
    const g = running[0];
    const insert = (conversationId: string, status: string) =>
      app.query(
        "insert into app.ai_generations (organization_id, conversation_id, assistant_message_id, requester_user_id, backend, provider, model_id, status, instance_id) values ($1, $2, $3, $4, 'mock', 'mock', 'mock-1', $5, 'api-2')",
        [A, conversationId, g.assistant_message_id, g.requester_user_id, status],
      );
    await expect(inTenant(A, () => insert(g.conversation_id, "running"))).rejects.toThrow(
      /ai_generations_one_running_uq/,
    );
    for (const status of ["completed", "stopped", "failed", "interrupted"]) {
      const r = await inTenant(A, () => insert(g.conversation_id, status));
      expect(r.rowCount, status).toBe(1);
    }
    // Another conversation may run its own generation at the same time.
    const other = (
      await migrator.query("select id from app.conversations where organization_id = $1 and kind = 'dm'", [A])
    ).rows[0].id;
    expect((await inTenant(A, () => insert(other, "running"))).rowCount).toBe(1);
    await expect(inTenant(A, () => insert(g.conversation_id, "paused"))).rejects.toThrow(
      /ai_generations_status_check/,
    );
  });

  it("Phase 5: regenerate versions, credential secrets and the policy defaults", async () => {
    const msg = (
      await migrator.query(
        "select assistant_message_id from app.ai_generations where organization_id = $1 limit 1",
        [A],
      )
    ).rows[0].assistant_message_id;
    const version = (kind: string) =>
      app.query(
        "insert into app.message_versions (organization_id, message_id, version, kind, body, edited_by_kind) values ($1, $2, 1, $3, 'old answer', 'system')",
        [A, msg, kind],
      );
    expect((await inTenant(A, () => version("regenerate"))).rowCount).toBe(1);
    await expect(inTenant(A, () => version("rewrite"))).rejects.toThrow(/message_versions_kind_check/);
    const cred = await inTenant(A, () =>
      app.query(
        "select s.kind from app.user_model_credentials c join app.secrets s on s.id = c.secret_id where c.provider = 'chatgpt_plan'",
      ),
    );
    expect(cred.rows).toEqual([{ kind: "user_model_credential" }]);
    const policy = (
      await migrator.query(
        `select chatgpt_plan_enabled, org_keys_enabled, plan_allowed_models, org_key_daily_generations,
                org_key_daily_cost_micros, plan_daily_generations, concurrent_generations_per_user,
                max_context_tokens, web_enabled, title_models
           from app.ai_chat_policies where organization_id = $1`,
        [A],
      )
    ).rows[0];
    expect({
      chatgptPlanEnabled: policy.chatgpt_plan_enabled,
      orgKeysEnabled: policy.org_keys_enabled,
      planAllowedModels: policy.plan_allowed_models,
      orgKeyDailyGenerations: policy.org_key_daily_generations,
      orgKeyDailyCostMicros: policy.org_key_daily_cost_micros,
      planDailyGenerations: policy.plan_daily_generations,
      concurrentGenerationsPerUser: policy.concurrent_generations_per_user,
      maxContextTokens: policy.max_context_tokens,
      webEnabled: policy.web_enabled,
      titleModels: policy.title_models,
    }).toEqual(DEFAULT_AI_CHAT_POLICY);
  });

  it("Phase 6: the four multiplayer AI chat tables are org-scoped, forced, seeded and invisible and unwritable across tenants", async () => {
    const scoped = new Map((await orgScopedTables()).map((t) => [t.tbl, t]));
    for (const tbl of MULTIPLAYER_AI_TABLES) {
      expect(scoped.get(tbl), tbl).toMatchObject({ rls: true, force: true });
      expect(scoped.get(tbl)?.policies, tbl).toBeGreaterThan(0);
      const own = await inTenant(A, () => app.query(`select count(*)::int as n from ${tbl}`));
      expect(own.rows[0].n, `${tbl} seeded`).toBeGreaterThan(0);
      // As ocw_app in org A, nothing of org B is visible…
      const cross = await inTenant(A, () =>
        app.query(`select count(*)::int as n from ${tbl} where organization_id = $1`, [B]),
      );
      expect(cross.rows[0].n, `${tbl} cross-tenant`).toBe(0);
      // …updatable or deletable…
      for (const stmt of [
        `update ${tbl} set organization_id = organization_id where organization_id = $1`,
        `delete from ${tbl} where organization_id = $1`,
      ]) {
        const n = await inTenant(A, () => app.query(stmt, [B]).then((res) => res.rowCount));
        expect(n, `${tbl}: ${stmt}`).toBe(0);
      }
      // …or insertable: a copy of B's row written from A's context is refused by the policy.
      const row = await migrator.query(
        `select row_to_json(t) as j from ${tbl} t where organization_id = $1 limit 1`,
        [B],
      );
      await expect(
        inTenant(A, () =>
          app.query(`insert into ${tbl} select * from json_populate_record(null::${tbl}, $1::json)`, [
            JSON.stringify(row.rows[0].j),
          ]),
        ),
        `${tbl} cross-tenant insert`,
      ).rejects.toThrow(/row-level security/);
    }
  });

  it("Phase 6: one active grant per (chat, subject), org grants carry no subject id, a revoke frees the slot", async () => {
    const g = (
      await migrator.query(
        "select conversation_id, subject_id, granted_by from app.ai_chat_grants where organization_id = $1 and subject_kind = 'user'",
        [A],
      )
    ).rows[0];
    const grant = (kind: string, subject: string | null, level = "chat") =>
      app.query(
        "insert into app.ai_chat_grants (organization_id, conversation_id, subject_kind, subject_id, level, granted_by) values ($1, $2, $3, $4, $5, $6)",
        [A, g.conversation_id, kind, subject, level, g.granted_by],
      );
    // A second active grant for the same person, or a second organization grant, is refused.
    await expect(inTenant(A, () => grant("user", g.subject_id, "view"))).rejects.toThrow(
      /ai_chat_grants_active_uq/,
    );
    await expect(inTenant(A, () => grant("org", null))).rejects.toThrow(/ai_chat_grants_active_uq/);
    // Once revoked, the slot is free again (the revoked row stays as history).
    const regranted = await inTenant(A, async () => {
      const revoked = await app.query(
        "update app.ai_chat_grants set revoked_at = now(), revoked_by = granted_by where conversation_id = $1 and subject_kind = 'user' and subject_id = $2 and revoked_at is null",
        [g.conversation_id, g.subject_id],
      );
      expect(revoked.rowCount).toBe(1);
      const r = await grant("user", g.subject_id, "view");
      const n = await app.query(
        "select count(*)::int as n from app.ai_chat_grants where conversation_id = $1 and subject_id = $2",
        [g.conversation_id, g.subject_id],
      );
      return { inserted: r.rowCount, rows: n.rows[0].n };
    });
    expect(regranted).toEqual({ inserted: 1, rows: 2 });
    // Another subject coexists; subjects and levels are checked.
    expect((await inTenant(A, () => grant("unit", randomUUID()))).rowCount).toBe(1);
    await expect(inTenant(A, () => grant("org", randomUUID()))).rejects.toThrow(
      /ai_chat_grants_subject_check/,
    );
    await expect(inTenant(A, () => grant("user", null))).rejects.toThrow(/ai_chat_grants_subject_check/);
    await expect(inTenant(A, () => grant("team", randomUUID()))).rejects.toThrow(
      /ai_chat_grants_subject_kind_check/,
    );
    await expect(inTenant(A, () => grant("user", randomUUID(), "owner"))).rejects.toThrow(
      /ai_chat_grants_level_check/,
    );
  });

  it("Phase 6: shared bots may have an owner and a unit, personal bots need an owner, a unit with bots stays", async () => {
    const owner = (
      await migrator.query("select user_id from app.org_members where organization_id = $1", [A])
    ).rows[0].user_id;
    const bot = (scope: string, ownerId: string | null, unitId: string | null) =>
      app.query(
        "insert into app.agents (organization_id, name, username, instructions, model_provider, model_id, scope, owner_user_id, unit_id) values ($1, 'X', $2, 'x', 'mock', 'mock-1', $3, $4, $5)",
        [A, `p6-${randomUUID().slice(0, 8)}`, scope, ownerId, unitId],
      );
    expect((await inTenant(A, () => bot("team", owner, null))).rowCount).toBe(1);
    expect((await inTenant(A, () => bot("team", null, null))).rowCount).toBe(1);
    await expect(inTenant(A, () => bot("personal", null, null))).rejects.toThrow(/agents_owner_scope_check/);
    await expect(
      inTenant(A, async () => {
        const unit = randomUUID();
        await app.query(
          "insert into app.org_units (id, organization_id, kind, name, path) values ($1, $2, 'team', 'Platform', ARRAY[$1]::uuid[])",
          [unit, A],
        );
        expect((await bot("team", owner, unit)).rowCount).toBe(1);
        await app.query("delete from app.org_units where id = $1", [unit]);
      }),
    ).rejects.toThrow(/agents_unit_id_org_units_id_fkey/);
    const fk = await migrator.query(
      "select confdeltype from pg_constraint where conname = 'agents_unit_id_org_units_id_fkey'",
    );
    expect(fk.rows).toEqual([{ confdeltype: "r" }]);
  });

  it("Phase 6: notification kinds, card checks, card follows cascade, a deleted generation unlinks its messages", async () => {
    const ctx = (
      await migrator.query(
        "select message_id, conversation_id, answered_by_generation_id from app.ai_message_context where organization_id = $1",
        [A],
      )
    ).rows[0];
    const card = (
      await migrator.query(
        "select message_id, conversation_id, agent_id from app.message_cards where organization_id = $1",
        [A],
      )
    ).rows[0];
    const user = (await migrator.query("select user_id from app.org_members where organization_id = $1", [A]))
      .rows[0].user_id;
    const notify = (kind: string, messageId: string, conversationId: string) =>
      app.query(
        "insert into app.notifications (organization_id, user_id, kind, conversation_id, message_id, actor_kind, actor_id) values ($1, $2, $3, $4, $5, 'user', $2)",
        [A, user, kind, conversationId, messageId],
      );
    const kinds = await inTenant(A, async () => [
      (await notify("ai_chat_shared", ctx.message_id, ctx.conversation_id)).rowCount,
      (await notify("card_updated", card.message_id, card.conversation_id)).rowCount,
    ]);
    expect(kinds).toEqual([1, 1]);
    await expect(inTenant(A, () => notify("poke", card.message_id, card.conversation_id))).rejects.toThrow(
      /notifications_kind_check/,
    );

    const cardWith = (kind: string, status: string, decision: string | null, title = "Report") =>
      inTenant(A, async () => {
        const m = (
          await app.query(
            "insert into app.messages (organization_id, conversation_id, seq, author_kind, author_id, body) values ($1, $2, 50, 'agent', $3, 'summary') returning id",
            [A, card.conversation_id, card.agent_id],
          )
        ).rows[0].id;
        return app.query(
          "insert into app.message_cards (message_id, organization_id, conversation_id, agent_id, kind, title, status, decision) values ($1, $2, $3, $4, $5, $6, $7, $8)",
          [m, A, card.conversation_id, card.agent_id, kind, title, status, decision],
        );
      });
    expect((await cardWith("report", "succeeded", "approved")).rowCount).toBe(1);
    // Phase 07.45 (D-25, D-36): the platform-owned skill suggestion card.
    expect((await cardWith("skill_suggestion", "info", null)).rowCount).toBe(1);
    // ADR-0151: a colleague's request.
    expect((await cardWith("person_request", "pending", null)).rowCount).toBe(1);
    await expect(cardWith("poll", "pending", null)).rejects.toThrow(/message_cards_kind_check/);
    await expect(cardWith("report", "done", null)).rejects.toThrow(/message_cards_status_check/);
    await expect(cardWith("report", "pending", "maybe")).rejects.toThrow(/message_cards_decision_check/);
    await expect(cardWith("report", "pending", null, "x".repeat(201))).rejects.toThrow(
      /message_cards_title_len_check/,
    );

    // Deleting a card removes its follows.
    const follows = await inTenant(A, async () => {
      await app.query("delete from app.message_cards where message_id = $1", [card.message_id]);
      return (
        await app.query("select count(*)::int as n from app.message_card_follows where message_id = $1", [
          card.message_id,
        ])
      ).rows[0].n;
    });
    expect(follows).toBe(0);

    // Deleting a generation keeps the message context and only unlinks it.
    expect(ctx.answered_by_generation_id).not.toBeNull();
    const after = await inTenant(A, async () => {
      await app.query("delete from app.ai_generations where id = $1", [ctx.answered_by_generation_id]);
      return (
        await app.query(
          "select answered_by_generation_id from app.ai_message_context where message_id = $1",
          [ctx.message_id],
        )
      ).rows;
    });
    expect(after).toEqual([{ answered_by_generation_id: null }]);
  });

  it("Phase 07.1: a board channel in org A has its column and card in rank order, every other conversation is text, org B sees none of it", async () => {
    const board = (
      await migrator.query("select conversation_id from app.boards where organization_id = $1", [A])
    ).rows[0].conversation_id as string;
    const read = (org: string) =>
      inTenant(org, async () => {
        const rows = (
          await app.query(
            `select c.kind, c.layout, b.prefix, b.last_number, col.name as column_name, col.category,
                    card.title, card.number, card.waiting_on, card.title_source, t.name as template
               from app.conversations c
               join app.boards b on b.conversation_id = c.id
               join app.board_columns col on col.conversation_id = c.id
               join app.board_cards card on card.column_id = col.id
               join app.messages m on m.id = card.message_id
               left join app.record_templates t on t.id = b.template_id
              where c.id = $1
              order by col.rank, card.rank`,
            [board],
          )
        ).rows;
        const layouts = (
          await app.query(
            "select layout, count(*)::int as n from app.conversations group by layout order by 1",
          )
        ).rows;
        return { rows, layouts };
      });
    const own = await read(A);
    expect(own.rows).toEqual([
      {
        kind: "channel",
        layout: "board",
        prefix: "EXP",
        last_number: 1,
        column_name: "Backlog",
        category: "backlog",
        title: "EXP-0001 · Broken pump",
        number: 1,
        waiting_on: "none",
        title_source: "auto",
        template: "Case file",
      },
    ]);
    // The seed's five other conversations (07.23's agent chat included) default to `text`; only the board channel is a
    // board.
    expect(own.layouts).toEqual([
      { layout: "board", n: 1 },
      { layout: "text", n: 5 },
    ]);
    const cross = await read(B);
    expect(cross.rows).toEqual([]);
  });

  it("Phase 07.1: the four board tables are org-scoped, forced, seeded and invisible and unwritable across tenants", async () => {
    const scoped = new Map((await orgScopedTables()).map((t) => [t.tbl, t]));
    for (const tbl of BOARD_TABLES) {
      expect(scoped.get(tbl), tbl).toMatchObject({ rls: true, force: true });
      expect(scoped.get(tbl)?.policies, tbl).toBeGreaterThan(0);
      const own = await inTenant(A, () => app.query(`select count(*)::int as n from ${tbl}`));
      expect(own.rows[0].n, `${tbl} seeded`).toBeGreaterThan(0);
      // As ocw_app in org A, nothing of org B is visible…
      const cross = await inTenant(A, () =>
        app.query(`select count(*)::int as n from ${tbl} where organization_id = $1`, [B]),
      );
      expect(cross.rows[0].n, `${tbl} cross-tenant`).toBe(0);
      // …updatable or deletable…
      for (const stmt of [
        `update ${tbl} set organization_id = organization_id where organization_id = $1`,
        `delete from ${tbl} where organization_id = $1`,
      ]) {
        const n = await inTenant(A, () => app.query(stmt, [B]).then((res) => res.rowCount));
        expect(n, `${tbl}: ${stmt}`).toBe(0);
      }
      // …or insertable: a copy of B's row written from A's context is refused by the policy.
      const row = await migrator.query(
        `select row_to_json(t) as j from ${tbl} t where organization_id = $1 limit 1`,
        [B],
      );
      await expect(
        inTenant(A, () =>
          app.query(`insert into ${tbl} select * from json_populate_record(null::${tbl}, $1::json)`, [
            JSON.stringify(row.rows[0].j),
          ]),
        ),
        `${tbl} cross-tenant insert`,
      ).rejects.toThrow(/row-level security/);
    }
  });

  it("Phase 07.1: board constraints hold for layouts, columns, cards, numbers, templates and deletes", async () => {
    const user = (await migrator.query("select user_id from app.org_members where organization_id = $1", [A]))
      .rows[0].user_id as string;
    const unit = (await migrator.query("select id from app.org_units where organization_id = $1", [A]))
      .rows[0].id as string;
    const seeded = (
      await migrator.query(
        "select c.message_id, c.column_id, c.conversation_id from app.board_cards c where c.organization_id = $1",
        [A],
      )
    ).rows[0] as { message_id: string; column_id: string; conversation_id: string };
    const board = seeded.conversation_id;
    const tx = <T>(fn: () => Promise<T>) => inTenant(A, fn);
    const q = (text: string, values: unknown[] = []) => app.query(text, values);

    // Only a channel can be a board, and a layout is `text` or `board`.
    const conv = (kind: string, layout: string) =>
      q("insert into app.conversations (organization_id, kind, layout) values ($1, $2, $3) returning id", [
        A,
        kind,
        layout,
      ]);
    expect((await tx(() => conv("channel", "board"))).rowCount).toBe(1);
    for (const kind of ["dm", "group", "ai_chat", "thread", "work_session"]) {
      await expect(
        tx(() => conv(kind, "board")),
        kind,
      ).rejects.toThrow(/conversations_layout_kind_check/);
      expect((await tx(() => conv(kind, "text"))).rowCount, kind).toBe(1);
    }
    await expect(tx(() => conv("channel", "grid"))).rejects.toThrow(/conversations_layout_check/);
    // An existing conversation keeps the rule too.
    await expect(
      tx(() =>
        q("update app.conversations set layout = 'board' where organization_id = $1 and kind = 'dm'", [A]),
      ),
    ).rejects.toThrow(/conversations_layout_kind_check/);

    // Columns: four categories, four waiting states (or null = keep), bounded names, unique per board ignoring case.
    const column = (name: string, category: string, waiting: string | null = null, onBoard = board) =>
      q(
        "insert into app.board_columns (organization_id, conversation_id, name, rank, category, default_waiting_on) values ($1, $2, $3, 'a5', $4, $5) returning id",
        [A, onBoard, name, category, waiting],
      );
    for (const category of ["backlog", "started", "done", "cancelled"]) {
      expect((await tx(() => column(`C ${category}`, category, "customer"))).rowCount, category).toBe(1);
    }
    await expect(tx(() => column("Waiting", "waiting"))).rejects.toThrow(/board_columns_category_check/);
    await expect(tx(() => column("Waiting", "started", "them"))).rejects.toThrow(
      /board_columns_default_waiting_on_check/,
    );
    await expect(tx(() => column("", "started"))).rejects.toThrow(/board_columns_name_len_check/);
    await expect(tx(() => column("x".repeat(61), "started"))).rejects.toThrow(/board_columns_name_len_check/);
    await expect(
      tx(async () => {
        await column("Done", "done");
        return column("done", "done");
      }),
    ).rejects.toThrow(/board_columns_conv_name_uq/);

    // Boards: prefixes are 1-8 upper-case letters or digits, naming rules at most 120 characters.
    const setBoard = (col: string, value: string) =>
      q(`update app.boards set ${col} = $2 where conversation_id = $1`, [board, value]);
    expect((await tx(() => setBoard("prefix", "EXP2"))).rowCount).toBe(1);
    for (const bad of ["exp", "TOOLONGPRE", "EX-P", ""]) {
      await expect(
        tx(() => setBoard("prefix", bad)),
        bad,
      ).rejects.toThrow(/boards_prefix_check/);
    }
    await expect(tx(() => setBoard("naming_rule", "x".repeat(121)))).rejects.toThrow(
      /boards_naming_rule_len_check/,
    );

    // Cards: waiting states, title sources and bounded titles; numbers unique per board, nulls unlimited.
    let seq = 100;
    const card = (
      onBoard: string,
      columnId: string,
      o: {
        number?: number | null;
        title?: string;
        titleSource?: string;
        waitingOn?: string;
        /** Conversation of the root message (default: the card's own board). */
        messageIn?: string;
      } = {},
    ) =>
      (async () => {
        seq += 1;
        const m = (
          await q(
            "insert into app.messages (organization_id, conversation_id, seq, author_kind, author_id, body) values ($1, $2, $3, 'user', $4, 'card') returning id",
            [A, o.messageIn ?? onBoard, seq, user],
          )
        ).rows[0].id;
        return q(
          "insert into app.board_cards (message_id, organization_id, conversation_id, column_id, rank, title, title_source, waiting_on, number) values ($1, $2, $3, $4, 'a1', $5, $6, $7, $8)",
          [
            m,
            A,
            onBoard,
            columnId,
            o.title ?? "Card",
            o.titleSource ?? "user",
            o.waitingOn ?? "none",
            o.number ?? null,
          ],
        );
      })();
    const col = seeded.column_id;
    for (const waitingOn of ["none", "us", "customer", "both"]) {
      expect((await tx(() => card(board, col, { waitingOn }))).rowCount, waitingOn).toBe(1);
    }
    await expect(tx(() => card(board, col, { waitingOn: "them" }))).rejects.toThrow(
      /board_cards_waiting_on_check/,
    );
    for (const titleSource of ["user", "heuristic", "auto"]) {
      expect((await tx(() => card(board, col, { titleSource }))).rowCount, titleSource).toBe(1);
    }
    await expect(tx(() => card(board, col, { titleSource: "model" }))).rejects.toThrow(
      /board_cards_title_source_check/,
    );
    expect((await tx(() => card(board, col, { title: "t".repeat(200) }))).rowCount).toBe(1);
    await expect(tx(() => card(board, col, { title: "t".repeat(201) }))).rejects.toThrow(
      /board_cards_title_len_check/,
    );
    await expect(tx(() => card(board, col, { title: "" }))).rejects.toThrow(/board_cards_title_len_check/);
    // The seed's card is number 1 on this board.
    await expect(tx(() => card(board, col, { number: 1 }))).rejects.toThrow(/board_cards_number_uq/);
    /** A second board channel with its `boards` row (columns and cards need one). */
    const newBoard = async () => {
      const id = (await conv("channel", "board")).rows[0].id as string;
      await q("insert into app.boards (conversation_id, organization_id) values ($1, $2)", [id, A]);
      return id;
    };
    const numbers = await tx(async () => {
      const other = await newBoard();
      const otherCol = (await column("Backlog", "backlog", null, other)).rows[0].id as string;
      return [
        (await card(other, otherCol, { number: 1 })).rowCount, // same number, another board
        (await card(board, col, { number: null })).rowCount, // unnumbered cards are unlimited
        (await card(board, col, { number: null })).rowCount,
        (await card(board, col, { number: 2 })).rowCount,
      ];
    });
    expect(numbers).toEqual([1, 1, 1, 1]);

    // Integrity: a card's column, root message and board all belong to the card's own board channel, and a column
    // exists only on a board.
    await expect(
      tx(async () => {
        const otherCol = (await column("Backlog", "backlog", null, await newBoard())).rows[0].id as string;
        return card(board, otherCol);
      }),
      "a card in another board's column",
    ).rejects.toThrow(/board_cards_column_fk/);
    const general = (
      await migrator.query(
        "select id from app.conversations where organization_id = $1 and kind = 'channel' and layout = 'text'",
        [A],
      )
    ).rows[0].id as string;
    await expect(
      tx(() => card(board, col, { messageIn: general })),
      "a root message from another conversation",
    ).rejects.toThrow(/board_cards_message_fk/);
    await expect(
      tx(() => column("Backlog", "backlog", null, general)),
      "a column without a board",
    ).rejects.toThrow(/board_columns_board_fk/);
    // A card on a conversation without a board: its column cannot exist there either, so either FK may fire first;
    // the catalog check below pins the card → board FK itself.
    await expect(
      tx(() => card(general, col, { messageIn: general })),
      "a card on a conversation without a board",
    ).rejects.toThrow(/board_cards_(board|column)_fk/);
    const fks = await migrator.query(
      `select conname, confrelid::regclass::text as ref, confdeltype as on_delete,
              (select array_agg(a.attname::text order by k.ord) from unnest(conkey) with ordinality k(n, ord)
                 join pg_attribute a on a.attrelid = conrelid and a.attnum = k.n) as cols
         from pg_constraint
        where contype = 'f' and conrelid in ('app.board_cards'::regclass, 'app.board_columns'::regclass)
          and confrelid <> 'auth.organization'::regclass
        order by conname`,
    );
    expect(fks.rows).toEqual([
      { conname: "board_cards_board_fk", ref: "app.boards", on_delete: "c", cols: ["conversation_id"] },
      {
        conname: "board_cards_column_fk",
        ref: "app.board_columns",
        on_delete: "r",
        cols: ["column_id", "conversation_id"],
      },
      {
        conname: "board_cards_message_fk",
        ref: "app.messages",
        on_delete: "c",
        cols: ["message_id", "conversation_id"],
      },
      { conname: "board_columns_board_fk", ref: "app.boards", on_delete: "c", cols: ["conversation_id"] },
    ]);

    // Templates: names unique per (organization, unit) ignoring case; organization-wide ones collide too.
    const template = (unitId: string | null, name: string, prefix: string | null = null) =>
      q("insert into app.record_templates (organization_id, unit_id, name, prefix) values ($1, $2, $3, $4)", [
        A,
        unitId,
        name,
        prefix,
      ]);
    await expect(tx(() => template(null, "case file"))).rejects.toThrow(/record_templates_name_uq/);
    await expect(
      tx(async () => {
        await template(unit, "Case file");
        return template(unit, "CASE FILE");
      }),
    ).rejects.toThrow(/record_templates_name_uq/);
    const perUnit = await tx(async () => {
      const other = randomUUID();
      await q(
        "insert into app.org_units (id, organization_id, kind, name, path) values ($1, $2, 'team', 'Support', ARRAY[$1]::uuid[])",
        [other, A],
      );
      return [(await template(unit, "Case file")).rowCount, (await template(other, "Case file")).rowCount];
    });
    expect(perUnit).toEqual([1, 1]);
    await expect(tx(() => template(null, "Orders", "ord"))).rejects.toThrow(/record_templates_prefix_check/);
    await expect(tx(() => template(null, "x".repeat(81)))).rejects.toThrow(/record_templates_name_len_check/);

    // A card dies with its root message; a column that still has a card cannot be deleted.
    const afterDelete = await tx(async () => {
      await q("delete from app.messages where id = $1", [seeded.message_id]);
      return (
        await q("select count(*)::int as n from app.board_cards where message_id = $1", [seeded.message_id])
      ).rows[0].n;
    });
    expect(afterDelete).toBe(0);
    await expect(tx(() => q("delete from app.board_columns where id = $1", [col]))).rejects.toThrow(
      /RESTRICT setting of foreign key constraint "board_cards_column_fk"/,
    );
    // Deleting the board channel removes its board, columns and cards in one statement.
    const gone = await tx(async () => {
      await q("delete from app.conversations where id = $1", [board]);
      const n = async (tbl: string) =>
        (await q(`select count(*)::int as n from ${tbl} where conversation_id = $1`, [board])).rows[0].n;
      return [await n("app.boards"), await n("app.board_columns"), await n("app.board_cards")];
    });
    expect(gone).toEqual([0, 0, 0]);
  });

  it("Phase 07.1: ranks sort in SQL exactly as in JavaScript", async () => {
    const keys = ["a1", "Zz", "a0V", "A0", "a0", "b", "a0G"];
    const seeded = (
      await migrator.query(
        "select c.conversation_id, m.author_id from app.board_cards c join app.messages m on m.id = c.message_id where c.organization_id = $1",
        [A],
      )
    ).rows[0] as { conversation_id: string; author_id: string };
    const sql = await inTenant(A, async () => {
      const column = (
        await app.query(
          "insert into app.board_columns (organization_id, conversation_id, name, rank, category) values ($1, $2, 'Sorting', 'a1', 'started') returning id",
          [A, seeded.conversation_id],
        )
      ).rows[0].id;
      let seq = 200;
      for (const rank of keys) {
        seq += 1;
        const m = (
          await app.query(
            "insert into app.messages (organization_id, conversation_id, seq, author_kind, author_id, body) values ($1, $2, $3, 'user', $4, $5) returning id",
            [A, seeded.conversation_id, seq, seeded.author_id, rank],
          )
        ).rows[0].id;
        await app.query(
          "insert into app.board_cards (message_id, organization_id, conversation_id, column_id, rank, title) values ($1, $2, $3, $4, $5, $5)",
          [m, A, seeded.conversation_id, column, rank],
        );
      }
      return (
        await app.query("select rank from app.board_cards where column_id = $1 order by rank", [column])
      ).rows.map((r) => r.rank as string);
    });
    expect(sql).toEqual([...keys].sort());
    // The keys do tell byte order from a linguistic one, so the assertion above can fail.
    const linguistic = (
      await migrator.query('select k from unnest($1::text[]) k order by k collate "und-x-icu"', [keys])
    ).rows.map((r) => r.k as string);
    expect(linguistic).not.toEqual([...keys].sort());

    const collations = await migrator.query(
      "select table_name, collation_name from information_schema.columns where table_schema = 'app' and column_name = 'rank' order by table_name",
    );
    expect(collations.rows).toEqual([
      { table_name: "board_cards", collation_name: "C" },
      { table_name: "board_columns", collation_name: "C" },
    ]);
    // The card order index sorts `rank` by "C" too. Read from the catalog: `pg_indexes.indexdef` prints a key's
    // collation only when it differs from the column's, and the column itself is "C" now.
    const idx = await migrator.query(
      `select a.attname as col, co.collname as collation
         from pg_index i
         join pg_class c on c.oid = i.indexrelid
         cross join lateral unnest(i.indkey::int2[], i.indcollation::oid[]) with ordinality as k(attnum, coll, ord)
         join pg_attribute a on a.attrelid = i.indrelid and a.attnum = k.attnum
         left join pg_collation co on co.oid = k.coll
        where c.relname = 'board_cards_column_rank_idx'
        order by k.ord`,
    );
    expect(idx.rows).toEqual([
      { col: "organization_id", collation: null },
      { col: "conversation_id", collation: null },
      { col: "column_id", collation: null },
      { col: "rank", collation: "C" },
    ]);
  });

  it("Phase 07.2: the five memory and approval tables are org-scoped, forced, seeded and invisible and unwritable across tenants", async () => {
    const scoped = new Map((await orgScopedTables()).map((t) => [t.tbl, t]));
    for (const tbl of MEMORY_TABLES) {
      expect(scoped.get(tbl), tbl).toMatchObject({ rls: true, force: true });
      const own = await inTenant(A, () => app.query(`select count(*)::int as n from ${tbl}`));
      expect(own.rows[0].n, `${tbl} seeded`).toBeGreaterThan(0);
      const cross = await inTenant(A, () =>
        app.query(`select count(*)::int as n from ${tbl} where organization_id = $1`, [B]),
      );
      expect(cross.rows[0].n, `${tbl} cross-tenant`).toBe(0);
      for (const stmt of [
        `update ${tbl} set organization_id = organization_id where organization_id = $1`,
        `delete from ${tbl} where organization_id = $1`,
      ]) {
        const n = await inTenant(A, () =>
          app.query(stmt, [B]).then(
            (res) => res.rowCount,
            // Revisions and proposals are append-only: UPDATE is not even granted.
            (err: Error) => (/permission denied/.test(err.message) ? 0 : Promise.reject(err)),
          ),
        );
        expect(n, `${tbl}: ${stmt}`).toBe(0);
      }
      // A copy of B's row written from A's context is refused by the tenant policy (generated columns excluded).
      const row = await migrator.query(
        `select row_to_json(t) as j from ${tbl} t where organization_id = $1 limit 1`,
        [B],
      );
      const cols = (
        await migrator.query(
          `select a.attname from pg_attribute a where a.attrelid = $1::regclass and a.attnum > 0
             and not a.attisdropped and a.attgenerated = '' and a.attidentity <> 'a' order by a.attnum`,
          [tbl],
        )
      ).rows.map((r) => `"${r.attname}"`);
      await expect(
        inTenant(A, () =>
          app.query(
            `insert into ${tbl} (${cols.join(", ")}) select ${cols.join(", ")} from json_populate_record(null::${tbl}, $1::json)`,
            [JSON.stringify(row.rows[0].j)],
          ),
        ),
        `${tbl} cross-tenant insert`,
      ).rejects.toThrow(/row-level security/);
    }
    // The four memory tables (and, since 07.4-07, the keychain's personal keys, their grants since 07.4-14 and member
    // accounts since 07.4-10, in connector_accounts since 07.40, sealed browser sessions since 07.8-02, Work Zone sign-ins since 07.13-03, Work Zone start
    // preferences since 07.13.1.1.3, dictation languages since 07.13.1.1.5) carry the restrictive owner-only policy on
    // top of the tenant policy.
    const restrictive = await migrator.query(
      "select tablename, cmd, permissive from pg_policies where schemaname = 'app' and policyname = 'personal_owner_only' order by tablename",
    );
    expect(restrictive.rows).toEqual(
      [
        "advanced_connection_waiters",
        "agent_vault_grants",
        "approval_consents",
        "approval_push_subscriptions",
        "approval_subagent_turns",
        "automation_tool_consents",
        "browser_sessions",
        // 07.41 (D-02): a connect request, on its own `asker_user_id`.
        "connect_requests",
        // 07.42 (ADR-0117 §6): the connect calls a person made from Work Zone.
        "connect_work_calls",
        "connector_accounts",
        "connector_approval_preferences",
        "dictation_user_preferences",
        "memory_file_revisions",
        "memory_files",
        "memory_proposals",
        "memory_scopes",
        // ADR-0159: a person's sidebar.
        "sidebar_group_items",
        "sidebar_groups",
        "sidebar_orders",
        "sidebar_sections",
        "vault_items",
        "work_browser_signins",
        // ADR-0203: a person's own terminals.
        "work_terminals",
        "work_zone_user_preferences",
      ].map((tablename) => ({
        tablename,
        cmd: "ALL",
        permissive: "RESTRICTIVE",
      })),
    );
    // The owner triggers run as the migrator with a fixed search_path; the app role cannot call them directly.
    const fns = await migrator.query(
      `select p.proname, p.prosecdef, pg_get_userbyid(p.proowner) as owner, p.proconfig
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'app' and p.proname like 'memory_%_owner' order by 1`,
    );
    expect(fns.rows.map((r) => r.proname)).toEqual([
      "memory_revision_owner",
      "memory_scope_owner",
      "memory_scoped_row_owner",
    ]);
    for (const f of fns.rows) {
      expect(f, f.proname).toMatchObject({
        prosecdef: true,
        owner: "ocw_migrator",
        proconfig: ["search_path=pg_catalog, pg_temp"],
      });
    }
  });

  it("Phase 07.2: memory scope shapes, approval and card columns, and memory-only folder rules", async () => {
    const { unit, agent, user, card } = (
      await migrator.query(
        `select (select id from app.org_units where organization_id = $1 and kind = 'department' limit 1) as unit,
                (select id from app.agents where organization_id = $1 and scope = 'team' limit 1) as agent,
                (select user_id from app.org_members where organization_id = $1 limit 1) as user,
                (select message_id from app.message_cards where organization_id = $1 limit 1) as card`,
        [A],
      )
    ).rows[0];
    const tx = <T>(fn: () => Promise<T>) =>
      (async () => {
        await migrator.query("begin");
        try {
          return await fn();
        } finally {
          await migrator.query("rollback");
        }
      })();
    const scope = (kind: string, agentId: string | null, owner: string | null, unitId: string | null) =>
      migrator.query(
        "insert into app.memory_scopes (organization_id, kind, agent_id, owner_user_id, unit_id) values ($1, $2, $3, $4, $5)",
        [A, kind, agentId, owner, unitId],
      );
    // Each kind names exactly its own anchors.
    expect((await tx(() => scope("personal", agent, user, null))).rowCount).toBe(1);
    expect((await tx(() => scope("agent", agent, null, null))).rowCount).toBe(1);
    for (const [kind, a, o, u] of [
      ["personal", agent, null, null],
      ["personal", null, user, null],
      ["personal", agent, user, unit],
      ["agent", agent, user, null],
      ["agent", null, null, null],
      ["unit", null, null, null],
      ["unit", agent, null, unit],
      ["org", agent, null, null],
      ["org", null, null, unit],
    ] as const) {
      await expect(
        tx(() => scope(kind, a, o, u)),
        `${kind} ${a} ${o} ${u}`,
      ).rejects.toThrow(/memory_scopes_(shape|kind)_check/);
    }
    await expect(tx(() => scope("team", null, null, unit))).rejects.toThrow(/memory_scopes_kind_check/);
    // One scope per anchor: the seeded unit scope is already there; one org scope; one personal scope per pair.
    await expect(tx(() => scope("unit", null, null, unit))).rejects.toThrow(/memory_scopes_unit_uq/);
    await expect(
      tx(async () => {
        await scope("org", null, null, null);
        return scope("org", null, null, null);
      }),
    ).rejects.toThrow(/memory_scopes_org_uq/);
    await expect(
      tx(async () => {
        await scope("personal", agent, user, null);
        return scope("personal", agent, user, null);
      }),
    ).rejects.toThrow(/memory_scopes_personal_uq/);
    await expect(
      tx(async () => {
        await scope("agent", agent, null, null);
        return scope("agent", agent, null, null);
      }),
    ).rejects.toThrow(/memory_scopes_agent_uq/);
    await expect(
      migrator.query(
        "insert into app.memory_scopes (organization_id, kind, origin) values ($1, 'org', 'import')",
        [A],
      ),
    ).rejects.toThrow(/memory_scopes_origin_check/);

    // Approvals: 64-hex action hashes, known modes and statuses, a short decision note and at most three warnings.
    const approval = (overrides: Record<string, unknown>) => {
      const v = {
        mode: "server_apply",
        status: "pending",
        action_hash: "a".repeat(64),
        decision_note: null,
        card_warnings: [],
        ...overrides,
      };
      return migrator.query(
        "insert into app.approval_requests (organization_id, kind, mode, resource_type, resource_id, action_hash, status, decision_note, card_warnings, expires_at) values ($1, 'memory.write', $2, 'memory_proposal', $3, $4, $5, $6, $7, now() + interval '1 day')",
        [A, v.mode, randomUUID(), v.action_hash, v.status, v.decision_note, v.card_warnings],
      );
    };
    expect((await tx(() => approval({ mode: "grant", decision_note: "n".repeat(280) }))).rowCount).toBe(1);
    for (const status of ["pending", "approved", "denied", "applied", "failed", "expired"]) {
      expect((await tx(() => approval({ status }))).rowCount, status).toBe(1);
    }
    await expect(tx(() => approval({ mode: "auto" }))).rejects.toThrow(/approval_requests_mode_check/);
    await expect(tx(() => approval({ status: "cancelled" }))).rejects.toThrow(
      /approval_requests_status_check/,
    );
    await expect(tx(() => approval({ action_hash: "A".repeat(64) }))).rejects.toThrow(
      /approval_requests_action_hash_check/,
    );
    await expect(tx(() => approval({ action_hash: "a".repeat(63) }))).rejects.toThrow(
      /approval_requests_action_hash_check/,
    );
    await expect(tx(() => approval({ decision_note: "n".repeat(281) }))).rejects.toThrow(
      /approval_requests_decision_note_len_check/,
    );
    await expect(tx(() => approval({ card_warnings: ["a", "b", "c", "d"] }))).rejects.toThrow(
      /approval_requests_card_warnings_check/,
    );
    // One approval per card message.
    const seededCard = (
      await migrator.query(
        "select card_message_id from app.approval_requests where organization_id = $1 and kind = 'memory.write'",
        [A],
      )
    ).rows[0].card_message_id;
    expect(seededCard).toBe(card);
    await expect(
      tx(() =>
        migrator.query(
          "insert into app.approval_requests (organization_id, kind, mode, resource_type, resource_id, action_hash, card_message_id, expires_at) values ($1, 'memory.write', 'server_apply', 'memory_proposal', $2, $3, $4, now())",
          [A, randomUUID(), "b".repeat(64), card],
        ),
      ),
    ).rejects.toThrow(/approval_requests_card_message_uq/);

    // Cards: platform-owned defaults to false; the decision note is optional and short.
    const cardRow = (
      await migrator.query(
        "select platform_owned, decision_note from app.message_cards where message_id = $1",
        [card],
      )
    ).rows[0];
    expect(cardRow).toEqual({ platform_owned: false, decision_note: null });
    await expect(
      tx(() =>
        migrator.query("update app.message_cards set decision_note = $2 where message_id = $1", [
          card,
          "n".repeat(281),
        ]),
      ),
    ).rejects.toThrow(/message_cards_decision_note_len_check/);

    // Folder rules: only memory permissions, only the folder form (ends with "/").
    const rule = (permission: string, pathPrefix: string | null) =>
      migrator.query(
        "insert into app.permission_rules (organization_id, subject_kind, permission, effect, path_prefix) values ($1, 'everyone', $2, 'deny', $3)",
        [A, permission, pathPrefix],
      );
    expect((await tx(() => rule("memory.read", "hr/"))).rowCount).toBe(1);
    expect((await tx(() => rule("memory.*", "hr/payroll/"))).rowCount).toBe(1);
    expect((await tx(() => rule("channel.create", null))).rowCount).toBe(1);
    await expect(tx(() => rule("channel.create", "hr/"))).rejects.toThrow(
      /permission_rules_path_prefix_check/,
    );
    await expect(tx(() => rule("memory.read", "hr"))).rejects.toThrow(/permission_rules_path_prefix_check/);

    // Deleting an approval keeps the revision it produced and only unlinks it; deleting the card unlinks the approval.
    const linked = await tx(async () => {
      await migrator.query(
        "delete from app.approval_requests where organization_id = $1 and kind = 'memory.write'",
        [A],
      );
      return (
        await migrator.query(
          "select approval_request_id from app.memory_file_revisions where organization_id = $1",
          [A],
        )
      ).rows;
    });
    expect(linked).toEqual([{ approval_request_id: null }, { approval_request_id: null }]);
    const unlinked = await tx(async () => {
      await migrator.query("delete from app.messages where id = $1", [card]);
      return (
        await migrator.query(
          "select card_message_id from app.approval_requests where organization_id = $1 and kind = 'memory.write'",
          [A],
        )
      ).rows;
    });
    expect(unlinked).toEqual([{ card_message_id: null }]);
  });

  it("07.44 member and bot client credentials require an API pin and the current custody AAD", async () => {
    const [api] = (
      await migrator.query(
        "select server_id,author_user_id from app.api_connector_versions where organization_id=$1",
        [A],
      )
    ).rows;
    const regular = (
      await migrator.query(
        "select id from app.mcp_servers where organization_id=$1 and transport='streamable-http' limit 1",
        [A],
      )
    ).rows[0].id;
    const bot = (await migrator.query("select id from app.agents where organization_id=$1 limit 1", [A]))
      .rows[0].id;
    const store = (server: string, custody: "member" | "bot", form: number) =>
      inTenant(
        A,
        () =>
          app.query(
            `
      insert into app.connector_accounts(organization_id,server_id,custody,method,audience_kind,owner_user_id,agent_id,label,label_key,aad_form,status,created_by)
      values($1,$2,$3,'client_credentials',$4,$5,$6,'OAuth app','oauth app',$7,'needs_reconnect',$8) returning api_version_id`,
            [
              A,
              server,
              custody,
              custody === "member" ? "owner" : "bot",
              custody === "member" ? api.author_user_id : null,
              custody === "bot" ? bot : null,
              form,
              api.author_user_id,
            ],
          ),
        api.author_user_id,
      );
    for (const [custody, form] of [
      ["member", 2],
      ["bot", 5],
    ] as const) {
      expect((await store(api.server_id, custody, form)).rows[0].api_version_id).toBeTruthy();
      await expect(store(regular, custody, form)).rejects.toThrow(/connector_accounts_custody_coherence_ck/);
      await expect(store(api.server_id, custody, 1)).rejects.toThrow(
        /connector_accounts_custody_coherence_ck/,
      );
    }
  });

  it("07.44 versions are immutable, tenant-scoped and pin API accounts to the newest version by default", async () => {
    const [{ id, server_id, author_user_id }] = (
      await migrator.query("select * from app.api_connector_versions where organization_id=$1", [A])
    ).rows;
    const read = () => app.query("select id from app.api_connector_versions where id=$1", [id]);
    expect((await inTenant(B, read)).rowCount).toBe(0);
    const insert = () =>
      app.query(
        "insert into app.api_connector_versions(organization_id,server_id,seq,definition,definition_sha256,origin,author_user_id) values ($1,$2,2,'{}',$3,'editor',$4) returning id",
        [A, server_id, "b".repeat(64), author_user_id],
      );
    await expect(inTenant(B, insert)).rejects.toThrow(/row-level security/);
    await expect(
      inTenant(A, () => app.query("update app.api_connector_versions set definition='{}' where id=$1", [id])),
    ).rejects.toMatchObject({ code: "23514", message: "API connector versions are immutable" });

    const empty = (
      await migrator.query(
        "insert into app.mcp_servers(organization_id,name,safe_name,transport,url,auth_mode) values ($1,'No versions','m01543211','http-api','https://items.example','per_member_secret') returning id",
        [A],
      )
    ).rows[0].id;
    const account = (server: string, pin: string | null = null) =>
      app.query(
        "insert into app.connector_accounts(organization_id,server_id,custody,method,audience_kind,owner_user_id,label,label_key,aad_form,status,created_by,api_version_id) values ($1,$2,'member','secret','owner',$3,'Items','items',2,'needs_reconnect',$3,$4) returning id,api_version_id",
        [A, server, author_user_id, pin],
      );
    const other = (
      await migrator.query(
        "select id from app.mcp_servers where organization_id=$1 and transport='streamable-http' limit 1",
        [A],
      )
    ).rows[0].id;
    await expect(inTenant(A, () => account(empty), author_user_id)).rejects.toThrow(
      /requires an API version/,
    );
    await expect(inTenant(A, () => account(other, id), author_user_id)).rejects.toThrow(
      /cannot pin an API version/,
    );
    await inTenant(
      A,
      async () => {
        const latest = (await insert()).rows[0].id;
        const [created] = (await account(server_id)).rows;
        expect(created.api_version_id).toBe(latest);
      },
      author_user_id,
    );
    for (const change of [
      "headers='[{}]'",
      "url=null",
      "sandbox_server='x'",
      "auth_mode='org_secret'",
      "auth_mode='inventory_public'",
    ])
      await expect(
        inTenant(A, () => app.query(`update app.mcp_servers set ${change} where id=$1`, [empty])),
      ).rejects.toThrow(/mcp_servers_api_ck/);
    await migrator.query("delete from app.mcp_servers where id=$1", [empty]);
  });

  it("Phase 07.4: the connector, keychain and template tables are org-scoped, forced, seeded, with the tenant policy (+ owner-only on keys)", async () => {
    const scoped = new Map((await orgScopedTables()).map((t) => [t.tbl, t]));
    for (const tbl of CONNECTOR_TABLES) {
      // vault_items (personal keys, 07.4-07), their grants (07.4-14) and connector_accounts (member custody, 07.4-10 then
      // 07.40) also carry the restrictive owner-only policy; a member account is visible to its member's own session only.
      const ownerOnly =
        tbl === "app.vault_items" || tbl === "app.agent_vault_grants" || tbl === "app.connector_accounts";
      expect(scoped.get(tbl), tbl).toMatchObject({ rls: true, force: true, policies: ownerOnly ? 2 : 1 });
      const owner =
        tbl === "app.connector_accounts"
          ? (
              await migrator.query(
                "select owner_user_id from app.connector_accounts where organization_id = $1 and custody = 'member' limit 1",
                [A],
              )
            ).rows[0].owner_user_id
          : null;
      const own = await inTenant(A, () => app.query(`select count(*)::int as n from ${tbl}`), owner);
      expect(own.rows[0].n, `${tbl} seeded`).toBeGreaterThan(0);
    }
    // The `mcp.manage` path over every member's account (WINDOWS #186; since 07.40 the counts and the one clearing for
    // every custody read connector_accounts): migrator-owned, fixed search_path, executable by the app role only, scoped
    // to the tenant transaction's organization.
    const fns = await migrator.query(
      `select p.proname, p.prosecdef, pg_get_userbyid(p.proowner) as owner, p.proconfig,
              has_function_privilege('ocw_app', p.oid, 'execute') as app,
              has_function_privilege('public', p.oid, 'execute') as public
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'app' and p.proname in ('connector_connection_counts', 'clear_connector_accounts')
        order by 1`,
    );
    expect(fns.rows).toEqual(
      ["clear_connector_accounts", "connector_connection_counts"].map((proname) => ({
        proname,
        prosecdef: true,
        owner: "ocw_migrator",
        proconfig: ["search_path=pg_catalog, pg_temp"],
        app: true,
        public: false,
      })),
    );
    /** Members with an account per server (what the counts report), and every account of `org`. */
    const members = async (org: string) =>
      (
        await migrator.query(
          "select count(distinct (server_id, owner_user_id))::int as n from app.connector_accounts where organization_id = $1 and custody = 'member'",
          [org],
        )
      ).rows[0].n as number;
    const total = async (org: string) =>
      (
        await migrator.query(
          "select count(*)::int as n from app.connector_accounts where organization_id = $1",
          [org],
        )
      ).rows[0].n as number;
    expect(await members(A)).toBeGreaterThan(0);
    const counted = await inTenant(A, () =>
      app.query("select coalesce(sum(connections), 0)::int as n from app.connector_connection_counts(null)"),
    );
    expect(counted.rows[0].n).toBe(await members(A));
    // Without a tenant the functions see nothing; org B's clearing never reaches org A's rows.
    expect(
      (await app.query("select count(*)::int as n from app.connector_connection_counts(null)")).rows[0].n,
    ).toBe(0);
    const { server_id: aServer, agent_id: aBot } = (
      await migrator.query(
        "select server_id, agent_id from app.connector_accounts where organization_id = $1 and custody = 'bot' limit 1",
        [A],
      )
    ).rows[0];
    const before = await total(A);
    for (const [server, bot] of [
      [aServer, null],
      [null, aBot],
      [aServer, aBot],
    ]) {
      const cleared = await inTenant(B, () =>
        app.query("select * from app.clear_connector_accounts($1, $2, '{member,org,bot}')", [server, bot]),
      );
      expect(cleared.rows, `B clears A's ${server ? "server" : ""} ${bot ? "bot" : ""}`).toEqual([]);
    }
    // Without a tenant the clearing deletes nothing either.
    expect(
      (await app.query("select * from app.clear_connector_accounts($1, null, '{member,org,bot}')", [aServer]))
        .rows,
    ).toEqual([]);
    expect(await total(A)).toBe(before);
  });

  it("Phase 07.4: a member's connector account of org B is invisible, unchangeable and unforgeable from org A", async () => {
    const b = (
      await migrator.query(
        "select id, owner_user_id, server_id from app.connector_accounts where organization_id = $1 and custody = 'member' limit 1",
        [B],
      )
    ).rows[0];
    expect(b).toBeDefined();
    // Neither a user-less session of A nor A's session carrying B's member id reaches it.
    for (const user of [null, b.owner_user_id as string]) {
      await inTenant(
        A,
        async () => {
          expect(
            (await app.query("select * from app.connector_accounts where id = $1", [b.id])).rowCount,
          ).toBe(0);
          expect(
            (
              await app.query(
                "update app.connector_accounts set status = 'needs_reconnect', last_error = 'revoked' where id = $1",
                [b.id],
              )
            ).rowCount,
          ).toBe(0);
          expect((await app.query("delete from app.connector_accounts where id = $1", [b.id])).rowCount).toBe(
            0,
          );
        },
        user,
      );
    }
    // A row claiming organization B, written in A's context (even as its own owner), is refused by the tenant policy.
    const forged = randomUUID();
    await expect(
      inTenant(
        A,
        () =>
          app.query(
            "insert into app.connector_accounts (organization_id, server_id, custody, method, audience_kind, owner_user_id, label, label_key, aad_form, status) values ($1, $2, 'member', 'oauth', 'owner', $3, 'Forged', 'forged', 2, 'connected')",
            [B, b.server_id, forged],
          ),
        forged,
      ),
    ).rejects.toThrow(/row-level security/);
    const after = await migrator.query(
      "select status, last_error from app.connector_accounts where id = $1",
      [b.id],
    );
    expect(after.rows).toEqual([{ status: "connected", last_error: null }]);
  });

  it("Phase 07.40: member accounts are their owner's alone, organization and bot accounts stay tenant-readable, nothing crosses tenants", async () => {
    const byCustody = (org: string) =>
      migrator.query(
        "select custody, count(*)::int as n from app.connector_accounts where organization_id = $1 group by custody order by custody",
        [org],
      );
    const all = (await byCustody(A)).rows as Array<{ custody: string; n: number }>;
    expect(all.map((r) => r.custody)).toEqual(["bot", "member", "org"]);
    const shared = all.filter((r) => r.custody !== "member");
    const member = (
      await migrator.query(
        "select id, server_id, owner_user_id from app.connector_accounts where organization_id = $1 and custody = 'member' limit 1",
        [A],
      )
    ).rows[0];
    const seen = (user: string | null) =>
      inTenant(
        A,
        async () =>
          (
            await app.query(
              "select custody, count(*)::int as n from app.connector_accounts group by custody order by custody",
            )
          ).rows,
        user,
      );
    // The owner reads every row; anyone else of the tenant (an admin included) and a user-less session read no member row.
    expect(await seen(member.owner_user_id)).toEqual(all);
    const someoneElse = randomUUID();
    expect(await seen(someoneElse)).toEqual(shared);
    expect(await seen(null)).toEqual(shared);
    await inTenant(
      A,
      async () => {
        expect(
          (await app.query("update app.connector_accounts set last_error = 'x' where id = $1", [member.id]))
            .rowCount,
        ).toBe(0);
        expect(
          (await app.query("delete from app.connector_accounts where id = $1", [member.id])).rowCount,
        ).toBe(0);
      },
      someoneElse,
    );
    await expect(
      inTenant(
        A,
        () =>
          app.query(
            "insert into app.connector_accounts (organization_id, server_id, custody, method, audience_kind, owner_user_id, label, label_key, aad_form, status) values ($1, $2, 'member', 'oauth', 'owner', $3, 'Forged', 'forged', 2, 'connected')",
            [A, member.server_id, member.owner_user_id],
          ),
        someoneElse,
      ),
    ).rejects.toThrow(/row-level security/);
    // Org B's accounts and targets: invisible and untouchable from A, even with B's member id as the session's user.
    const bOwner = (
      await migrator.query(
        "select owner_user_id from app.connector_accounts where organization_id = $1 and custody = 'member' limit 1",
        [B],
      )
    ).rows[0].owner_user_id;
    for (const tbl of ["app.connector_accounts", "app.connector_account_audiences"]) {
      for (const user of [null, bOwner]) {
        await inTenant(
          A,
          async () => {
            const n = await app.query(`select count(*)::int as n from ${tbl} where organization_id = $1`, [
              B,
            ]);
            expect(n.rows[0].n, `${tbl} cross-tenant select`).toBe(0);
            for (const stmt of [
              `update ${tbl} set organization_id = organization_id where organization_id = $1`,
              `delete from ${tbl} where organization_id = $1`,
            ])
              expect((await app.query(stmt, [B])).rowCount, `${tbl}: ${stmt}`).toBe(0);
          },
          user,
        );
      }
    }
    expect((await byCustody(B)).rows.length).toBe(3);
    // Nobody of the tenant truncates the accounts or their targets, not even a member account's owner (the bot accounts'
    // 07.26 guarantee included).
    for (const tbl of ["app.connector_accounts", "app.connector_account_audiences"]) {
      await expect(
        inTenant(A, () => app.query(`truncate ${tbl} cascade`), member.owner_user_id),
        `truncate ${tbl}`,
      ).rejects.toThrow(/permission denied/);
    }
    // The candidates function answers only the caller's own lens in the caller's organization.
    const server = (
      await migrator.query(
        "select server_id from app.connector_accounts where organization_id = $1 and audience_kind = 'units' limit 1",
        [A],
      )
    ).rows[0].server_id;
    const candidates = (org: string, user: string, lens: string | null) =>
      inTenant(
        org,
        async () =>
          (
            await app.query("select account_id from app.connector_account_candidates($1, $2, null)", [
              server,
              user,
            ])
          ).rows,
        lens,
      );
    const engineer = member.owner_user_id;
    expect((await candidates(A, engineer, engineer)).length).toBeGreaterThan(0);
    expect(await candidates(A, engineer, someoneElse)).toEqual([]);
    expect(await candidates(A, engineer, null)).toEqual([]);
    expect(await candidates(B, engineer, engineer)).toEqual([]);
    const fn = await migrator.query(
      `select p.prosecdef, pg_get_userbyid(p.proowner) as owner, p.proconfig,
              has_function_privilege('ocw_app', p.oid, 'execute') as app,
              has_function_privilege('public', p.oid, 'execute') as public
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'app' and p.proname = 'connector_account_candidates'`,
    );
    expect(fn.rows).toEqual([
      {
        prosecdef: true,
        owner: "ocw_migrator",
        proconfig: ["search_path=pg_catalog, pg_temp"],
        app: true,
        public: false,
      },
    ]);
  });

  it("Phase 07.4: OAuth clients, shares, keys, key grants, templates and versions of org B are invisible and unwritable from org A", async () => {
    for (const tbl of CONNECTOR_TABLES) {
      const seeded = await migrator.query(
        `select count(*)::int as n from ${tbl} where organization_id = $1`,
        [B],
      );
      expect(seeded.rows[0].n, `${tbl} has B rows`).toBeGreaterThan(0);
      const cross = await inTenant(A, () =>
        app.query(`select count(*)::int as n from ${tbl} where organization_id = $1`, [B]),
      );
      expect(cross.rows[0].n, `${tbl} cross-tenant select`).toBe(0);
      for (const stmt of [
        `update ${tbl} set organization_id = organization_id where organization_id = $1`,
        `delete from ${tbl} where organization_id = $1`,
      ]) {
        const n = await inTenant(A, () => app.query(stmt, [B]).then((res) => res.rowCount));
        expect(n, `${tbl}: ${stmt}`).toBe(0);
      }
      // Moving one of A's own rows into B is refused too (WITH CHECK on UPDATE). A template version refuses every
      // update before RLS is checked (07.4-08: versions are immutable, a BEFORE UPDATE trigger).
      await expect(
        inTenant(A, () =>
          app.query(`update ${tbl} set organization_id = $1 where organization_id = $2`, [B, A]),
        ),
        `${tbl} cross-tenant move`,
      ).rejects.toThrow(
        tbl === "app.agent_template_versions"
          ? /agent template versions are immutable/
          : tbl === "app.api_connector_versions"
            ? /API connector versions are immutable/
            : /row-level security/,
      );
      const row = await migrator.query(
        `select row_to_json(t) as j from ${tbl} t where organization_id = $1 limit 1`,
        [B],
      );
      const cols = (
        await migrator.query(
          `select a.attname from pg_attribute a where a.attrelid = $1::regclass and a.attnum > 0
             and not a.attisdropped and a.attgenerated = '' and a.attidentity <> 'a' order by a.attnum`,
          [tbl],
        )
      ).rows.map((r) => `"${r.attname}"`);
      await expect(
        inTenant(A, () =>
          app.query(
            `insert into ${tbl} (${cols.join(", ")}) select ${cols.join(", ")} from json_populate_record(null::${tbl}, $1::json)`,
            [JSON.stringify(row.rows[0].j)],
          ),
        ),
        `${tbl} cross-tenant insert`,
      ).rejects.toThrow(/row-level security/);
      const still = await migrator.query(`select count(*)::int as n from ${tbl} where organization_id = $1`, [
        B,
      ]);
      expect(still.rows[0].n, `${tbl} B rows intact`).toBe(seeded.rows[0].n);
    }
  });

  it("Phase 07.5: the three approval-policy, stored-action and proposal tables are org-scoped, forced, seeded and invisible and unwritable across tenants", async () => {
    const scoped = new Map((await orgScopedTables()).map((t) => [t.tbl, t]));
    for (const tbl of TOOL_APPROVAL_TABLES) {
      // Deciders read the stored action, but user-scoped policies remain private.
      expect(scoped.get(tbl), tbl).toMatchObject({
        rls: true,
        force: true,
        policies: tbl === "app.tool_approval_policies" ? 2 : 1,
      });
      const seeded = await migrator.query(
        `select count(*)::int as n from ${tbl} where organization_id = $1`,
        [B],
      );
      expect(seeded.rows[0].n, `${tbl} has B rows`).toBeGreaterThan(0);
      const own = await inTenant(A, () => app.query(`select count(*)::int as n from ${tbl}`));
      expect(own.rows[0].n, `${tbl} seeded for A`).toBeGreaterThan(0);
      const cross = await inTenant(A, () =>
        app.query(`select count(*)::int as n from ${tbl} where organization_id = $1`, [B]),
      );
      expect(cross.rows[0].n, `${tbl} cross-tenant select`).toBe(0);
      for (const stmt of [
        `update ${tbl} set organization_id = organization_id where organization_id = $1`,
        `delete from ${tbl} where organization_id = $1`,
      ]) {
        const n = await inTenant(A, () => app.query(stmt, [B]).then((res) => res.rowCount));
        expect(n, `${tbl}: ${stmt}`).toBe(0);
      }
      // Moving one of A's own rows into B is refused: by the tenant policy, or first by the immutability trigger of the
      // stored action and of the proposal (a stored row never changes, except the links a deletion clears).
      await expect(
        inTenant(A, () =>
          app.query(`update ${tbl} set organization_id = $1 where organization_id = $2`, [B, A]),
        ),
        `${tbl} cross-tenant move`,
      ).rejects.toThrow(tbl === "app.tool_approval_policies" ? /row-level security/ : /are immutable/);
      const row = await migrator.query(
        `select row_to_json(t) as j from ${tbl} t where organization_id = $1 limit 1`,
        [B],
      );
      const cols = (
        await migrator.query(
          `select a.attname from pg_attribute a where a.attrelid = $1::regclass and a.attnum > 0
             and not a.attisdropped and a.attgenerated = '' and a.attidentity <> 'a' order by a.attnum`,
          [tbl],
        )
      ).rows.map((r) => `"${r.attname}"`);
      await expect(
        inTenant(A, () =>
          app.query(
            `insert into ${tbl} (${cols.join(", ")}) select ${cols.join(", ")} from json_populate_record(null::${tbl}, $1::json)`,
            [JSON.stringify(row.rows[0].j)],
          ),
        ),
        `${tbl} cross-tenant insert`,
      ).rejects.toThrow(/row-level security/);
      const still = await migrator.query(`select count(*)::int as n from ${tbl} where organization_id = $1`, [
        B,
      ]);
      expect(still.rows[0].n, `${tbl} B rows intact`).toBe(seeded.rows[0].n);
    }

    // Foreign keys bypass RLS, so every reference carries the organization (composite keys): a row of A naming B's bot,
    // unit, project, device, session or rule is refused even though the app role cannot read any of them.
    const ids = async (org: string) =>
      (
        await migrator.query(
          `select (select id from app.agents where organization_id = $1 and scope = 'personal' limit 1) as agent,
                  (select id from app.org_units where organization_id = $1 limit 1) as unit,
                  (select id from app.projects where organization_id = $1 limit 1) as project,
                  (select device_id from app.projects where organization_id = $1 limit 1) as device,
                  (select id from app.work_sessions where organization_id = $1 limit 1) as session,
                  (select id from app.tool_approval_policies where organization_id = $1 and scope_unit_id is null limit 1) as policy,
                  (select user_id from app.org_members where organization_id = $1 limit 1) as user`,
          [org],
        )
      ).rows[0];
    const a = await ids(A);
    const b = await ids(B);
    const hash = "d".repeat(64);
    const approval = (over: { agent?: string; policy?: string | null }) =>
      app.query(
        `insert into app.tool_call_approvals (organization_id, agent_id, requested_for_user_id, conversation_id, event_id, tool, source_kind, arguments_canonical, arguments_sha256, action_hash, tainted, policy_id)
         values ($1, $2, $3, $4, $4, 'ocw_http_request', 'vault', '{}', $5, $5, false, $6)`,
        [
          A,
          over.agent ?? a.agent,
          a.user,
          randomUUID(),
          hash,
          over.policy === undefined ? null : over.policy,
        ],
      );
    const proposal = (over: { agent?: string; project?: string; device?: string; session?: string | null }) =>
      app.query(
        `insert into app.work_zone_proposals (organization_id, agent_id, requested_for_user_id, conversation_id, event_id, project_id, device_id, runtime, prompt, prompt_sha256, work_session_id)
         values ($1, $2, $3, $4, $4, $5, $6, 'codex', 'Run the tests', $7, $8)`,
        [
          A,
          over.agent ?? a.agent,
          a.user,
          randomUUID(),
          over.project ?? a.project,
          over.device ?? a.device,
          hash,
          over.session === undefined ? null : over.session,
        ],
      );
    const fk = /violates foreign key constraint/;
    await inTenant(A, async () => {
      await approval({});
      await approval({ policy: a.policy });
      await proposal({ session: a.session });
    });
    await expect(inTenant(A, () => approval({ agent: b.agent }))).rejects.toThrow(fk);
    await expect(inTenant(A, () => approval({ policy: b.policy }))).rejects.toThrow(fk);
    await expect(inTenant(A, () => proposal({ agent: b.agent }))).rejects.toThrow(fk);
    await expect(inTenant(A, () => proposal({ project: b.project, device: b.device }))).rejects.toThrow(fk);
    await expect(inTenant(A, () => proposal({ session: b.session }))).rejects.toThrow(fk);
    // A project is proposed on its own device only.
    const otherDevice = randomUUID();
    await migrator.query(
      "insert into app.devices (id, organization_id, owner_user_id, name, platform, token_hash) values ($1, $2, $3, 'desktop', 'linux', $4)",
      [otherDevice, A, a.user, `dev-${otherDevice}`],
    );
    await expect(inTenant(A, () => proposal({ device: otherDevice }))).rejects.toThrow(fk);
    await expect(
      inTenant(A, () =>
        app.query(
          "insert into app.tool_approval_policies (organization_id, scope_unit_id, tool_pattern, mode) values ($1, $2, 'ocw_http_request', 'always')",
          [A, b.unit],
        ),
      ),
    ).rejects.toThrow(fk);
    await expect(
      inTenant(A, () =>
        app.query(
          "insert into app.work_prompts (organization_id, work_session_id, author_user_id, body, position, proposed_by_agent_id) values ($1, $2, $3, 'x', 9, $4)",
          [A, a.session, a.user, b.agent],
        ),
      ),
    ).rejects.toThrow(fk);

    // The two new columns exist and are nullable; the ledger's approval link has no foreign key (it outlives requests).
    const columns = await migrator.query(
      `select table_name, column_name, data_type, is_nullable from information_schema.columns
        where table_schema = 'app' and ((table_name = 'work_prompts' and column_name = 'proposed_by_agent_id')
           or (table_name = 'agent_tool_calls' and column_name = 'approval_id')) order by table_name`,
    );
    expect(columns.rows).toEqual([
      { table_name: "agent_tool_calls", column_name: "approval_id", data_type: "uuid", is_nullable: "YES" },
      {
        table_name: "work_prompts",
        column_name: "proposed_by_agent_id",
        data_type: "uuid",
        is_nullable: "YES",
      },
    ]);
    const ledgerFks = await migrator.query(
      `select count(*)::int as n from pg_constraint c join pg_attribute a on a.attrelid = c.conrelid and a.attnum = any (c.conkey)
        where c.conrelid = 'app.agent_tool_calls'::regclass and c.contype = 'f' and a.attname = 'approval_id'`,
    );
    expect(ledgerFks.rows[0].n).toBe(0);
  });

  it("Phase 07.5: the stored action and the Work Zone proposal cannot be truncated by the app role (WINDOWS #201)", async () => {
    // The immutability triggers fire on UPDATE only; TRUNCATE would erase every stored action and proposal of every
    // tenant at once (it ignores RLS), so the app role must not hold it. DELETE stays: cascades of a bot, project or
    // device remove their rows.
    for (const tbl of ["app.tool_call_approvals", "app.work_zone_proposals"]) {
      const before = await migrator.query(`select count(*)::int as n from ${tbl}`);
      await expect(
        inTenant(A, () => app.query(`truncate ${tbl}`)),
        `truncate ${tbl}`,
      ).rejects.toThrow(/permission denied/);
      const after = await migrator.query(`select count(*)::int as n from ${tbl}`);
      expect(after.rows[0].n, `${tbl} rows intact`).toBe(before.rows[0].n);
    }
    // post-migrate.sql revokes it explicitly, like the memory history tables, so a broader grant added later (or by
    // hand) is taken back on the next migrate. Checked inside a rolled-back transaction: DDL is transactional.
    await migrator.query("begin");
    try {
      await migrator.query("grant truncate on app.tool_call_approvals, app.work_zone_proposals to ocw_app");
      await migrator.query(readFileSync(new URL("../sql/post-migrate.sql", import.meta.url), "utf8"));
      const held = await migrator.query(
        `select t, has_table_privilege('ocw_app', t, 'TRUNCATE') as truncate
           from unnest(array['app.tool_call_approvals', 'app.work_zone_proposals']) as t order by t`,
      );
      expect(held.rows).toEqual([
        { t: "app.tool_call_approvals", truncate: false },
        { t: "app.work_zone_proposals", truncate: false },
      ]);
    } finally {
      await migrator.query("rollback");
    }
  });

  it("Phase 07.8: the eleven sandbox and browser tables (agent_member_data since 07.8-28) are org-scoped, forced, seeded and invisible and unwritable across tenants", async () => {
    const scoped = new Map((await orgScopedTables()).map((t) => [t.tbl, t]));
    const sessionOwner = async (org: string) =>
      (
        await migrator.query("select user_id from app.browser_sessions where organization_id = $1 limit 1", [
          org,
        ])
      ).rows[0].user_id as string;
    const ownerA = await sessionOwner(A);
    for (const tbl of SANDBOX_TABLES) {
      // browser_sessions also carries the restrictive owner-only policy (D-08, F-10): it is read here as its owner.
      const ownerOnly = tbl === "app.browser_sessions";
      expect(scoped.get(tbl), tbl).toMatchObject({ rls: true, force: true, policies: ownerOnly ? 2 : 1 });
      const asA = <T>(fn: () => Promise<T>) => inTenant(A, fn, ownerOnly ? ownerA : null);
      const seeded = await migrator.query(
        `select count(*)::int as n from ${tbl} where organization_id = $1`,
        [B],
      );
      expect(seeded.rows[0].n, `${tbl} has B rows`).toBeGreaterThan(0);
      const own = await asA(() => app.query(`select count(*)::int as n from ${tbl}`));
      expect(own.rows[0].n, `${tbl} seeded for A`).toBeGreaterThan(0);
      const cross = await asA(() =>
        app.query(`select count(*)::int as n from ${tbl} where organization_id = $1`, [B]),
      );
      expect(cross.rows[0].n, `${tbl} cross-tenant select`).toBe(0);
      for (const stmt of [
        `update ${tbl} set organization_id = organization_id where organization_id = $1`,
        `delete from ${tbl} where organization_id = $1`,
      ]) {
        const n = await asA(() => app.query(stmt, [B]).then((res) => res.rowCount));
        expect(n, `${tbl}: ${stmt}`).toBe(0);
      }
      // Moving one of A's own rows into B is refused by the tenant policy (or first by a composite foreign key, which
      // carries the organization and so finds no parent in B).
      await expect(
        asA(() => app.query(`update ${tbl} set organization_id = $1 where organization_id = $2`, [B, A])),
        `${tbl} cross-tenant move`,
      ).rejects.toThrow(/row-level security|violates foreign key constraint/);
      const row = await migrator.query(
        `select row_to_json(t) as j from ${tbl} t where organization_id = $1 limit 1`,
        [B],
      );
      const cols = (
        await migrator.query(
          `select a.attname from pg_attribute a where a.attrelid = $1::regclass and a.attnum > 0
             and not a.attisdropped and a.attgenerated = '' and a.attidentity <> 'a' order by a.attnum`,
          [tbl],
        )
      ).rows.map((r) => `"${r.attname}"`);
      await expect(
        asA(() =>
          app.query(
            `insert into ${tbl} (${cols.join(", ")}) select ${cols.join(", ")} from json_populate_record(null::${tbl}, $1::json)`,
            [JSON.stringify(row.rows[0].j)],
          ),
        ),
        `${tbl} cross-tenant insert`,
      ).rejects.toThrow(/row-level security/);
      const still = await migrator.query(`select count(*)::int as n from ${tbl} where organization_id = $1`, [
        B,
      ]);
      expect(still.rows[0].n, `${tbl} B rows intact`).toBe(seeded.rows[0].n);
    }

    // Foreign keys bypass RLS, so every reference carries the organization (composite keys): a row of A naming B's bot,
    // conversation, secret, session, context or package is refused even though the app role cannot read any of them.
    const ids = async (org: string) =>
      (
        await migrator.query(
          `select (select id from app.agents where organization_id = $1 and scope = 'personal' limit 1) as agent,
                  (select conversation_id from app.browser_contexts where organization_id = $1 limit 1) as conv,
                  (select secret_id from app.browser_sessions where organization_id = $1 limit 1) as secret,
                  (select id from app.browser_sessions where organization_id = $1 limit 1) as session,
                  (select user_id from app.browser_sessions where organization_id = $1 limit 1) as user,
                  (select id from app.browser_contexts where organization_id = $1 limit 1) as context,
                  (select id from app.sandbox_packages where organization_id = $1 limit 1) as package`,
          [org],
        )
      ).rows[0];
    const a = await ids(A);
    const b = await ids(B);
    const fk = /violates foreign key constraint/;
    const refusals: Array<[string, unknown[]]> = [
      [
        "insert into app.bot_sandboxes (organization_id, agent_id, kind, state) values ($1, $2, 'sbx', 'starting')",
        [A, b.agent],
      ],
      [
        "insert into app.sandbox_usage_daily (organization_id, agent_id, day) values ($1, $2, '2026-01-01')",
        [A, b.agent],
      ],
      [
        "insert into app.browser_contexts (organization_id, agent_id, conversation_id, requested_for_user_id, event_id, host, secure, state) values ($1, $2, $3, $4, $4, 'a.example.test', true, 'live')",
        [A, a.agent, b.conv, a.user],
      ],
      [
        "insert into app.browser_contexts (organization_id, agent_id, conversation_id, requested_for_user_id, event_id, host, secure, state, session_id) values ($1, $2, $3, $4, $4, 'a.example.test', true, 'live', $5)",
        [A, a.agent, a.conv, a.user, b.session],
      ],
      [
        "insert into app.browser_sessions (organization_id, user_id, agent_id, site_key, secret_id, expires_at) values ($1, $2, $3, 'b.example.test', $4, now() + interval '1 day')",
        [A, a.user, a.agent, b.secret],
      ],
      [
        "insert into app.browser_signin_requests (organization_id, agent_id, context_id, requester_user_id, conversation_id, event_id, host, reason, expires_at) values ($1, $2, $3, $4, $5, $4, 'a.example.test', 'x', now())",
        [A, a.agent, b.context, a.user, a.conv],
      ],
      [
        "insert into app.bot_turn_activity (event_id, organization_id, agent_id, conversation_id) values ($1, $2, $3, $4)",
        [randomUUID(), A, b.agent, a.conv],
      ],
      [
        "insert into app.sandbox_package_installs (organization_id, agent_id, package_id, status) values ($1, $2, $3, 'pending')",
        [A, a.agent, b.package],
      ],
    ];
    for (const [stmt, values] of refusals) {
      await expect(
        inTenant(A, () => app.query(stmt, values), a.user),
        stmt,
      ).rejects.toThrow(fk);
    }
  });

  it("Phase 07.8: a member's sealed browser session is hers alone; another member, an admin and a session without a user read, change and write none (D-08, F-10)", async () => {
    const ana = randomUUID();
    const sam = randomUUID();
    for (const [u, name] of [
      [ana, "Ana"],
      [sam, "Sam"],
    ] as const) {
      await migrator.query("insert into auth.user (id, name, email) values ($1, $2, $3)", [
        u,
        name,
        `${u}@example.test`,
      ]);
      await migrator.query(
        "insert into app.org_members (organization_id, user_id, display_name, role) values ($1, $2, $3, 'standard')",
        [A, u, name],
      );
    }
    const admin = (
      await migrator.query(
        "select user_id from app.org_members where organization_id = $1 and role = 'admin' limit 1",
        [A],
      )
    ).rows[0].user_id as string;
    const agent = (
      await migrator.query("select id from app.agents where organization_id = $1 and scope = 'personal'", [A])
    ).rows[0].id as string;
    const seal = async () => {
      const secret = randomUUID();
      await migrator.query(
        "insert into app.secrets (id, organization_id, name, kind, ciphertext, iv, tag) values ($1, $2, 'browser session', 'browser_session', 'c', 'i', 't')",
        [secret, A],
      );
      return secret;
    };
    const session = randomUUID();
    await migrator.query(
      "insert into app.browser_sessions (id, organization_id, user_id, agent_id, site_key, secret_id, expires_at) values ($1, $2, $3, $4, 'panel.autofy.app', $5, now() + interval '30 days')",
      [session, A, ana, agent, await seal()],
    );

    const sees = (user: string | null) =>
      inTenant(
        A,
        async () =>
          (await app.query("select id from app.browser_sessions where id = $1", [session])).rowCount,
        user,
      );
    expect(await sees(ana), "Ana reads her own session").toBe(1);
    for (const [who, user] of [
      ["another member", sam],
      ["an admin of the organization", admin],
      ["a session without a user", null],
    ] as const) {
      expect(await sees(user), `${who} reads it`).toBe(0);
      const changed = await inTenant(
        A,
        async () =>
          (await app.query("update app.browser_sessions set last_used_at = now() where id = $1", [session]))
            .rowCount,
        user,
      );
      expect(changed, `${who} updates it`).toBe(0);
      const deleted = await inTenant(
        A,
        async () => (await app.query("delete from app.browser_sessions where id = $1", [session])).rowCount,
        user,
      );
      expect(deleted, `${who} deletes it`).toBe(0);
    }
    // Writing a row for Ana while the session is Sam's fails the policy check; Ana may write her own.
    const secret = await seal();
    const insertFor = (owner: string, site: string) =>
      app.query(
        "insert into app.browser_sessions (organization_id, user_id, agent_id, site_key, secret_id, expires_at) values ($1, $2, $3, $4, $5, now() + interval '1 day')",
        [A, owner, agent, site, secret],
      );
    await expect(inTenant(A, () => insertFor(ana, "mail.autofy.app"), sam)).rejects.toThrow(
      /row-level security/,
    );
    await expect(inTenant(A, () => insertFor(ana, "mail.autofy.app"), admin)).rejects.toThrow(
      /row-level security/,
    );
    await expect(inTenant(A, () => insertFor(ana, "mail.autofy.app"))).rejects.toThrow(/row-level security/);
    expect(await inTenant(A, async () => (await insertFor(ana, "mail.autofy.app")).rowCount, ana)).toBe(1);
    // Ana cannot hand her session to Sam either (WITH CHECK on update).
    await expect(
      inTenant(
        A,
        () => app.query("update app.browser_sessions set user_id = $2 where id = $1", [session, sam]),
        ana,
      ),
    ).rejects.toThrow(/row-level security/);
    const still = await migrator.query(
      "select user_id, last_used_at from app.browser_sessions where id = $1",
      [session],
    );
    expect(still.rows).toEqual([{ user_id: ana, last_used_at: null }]);
    // The policy is the restrictive owner-only one (ANDed with tenant isolation), never a permissive widening.
    const policy = await migrator.query(
      `select polname, polpermissive, pg_get_expr(polqual, polrelid) as using, pg_get_expr(polwithcheck, polrelid) as check
         from pg_policy where polrelid = 'app.browser_sessions'::regclass and polname = 'personal_owner_only'`,
    );
    expect(policy.rows).toHaveLength(1);
    expect(policy.rows[0].polpermissive).toBe(false);
    expect(policy.rows[0].using).toMatch(/user_id = \(NULLIF\(current_setting\('app\.user_id'/);
    expect(policy.rows[0].check).toMatch(/user_id = \(NULLIF\(current_setting\('app\.user_id'/);
  });

  it("Phase 07.8: turns count sandbox calls and mark member data, and secrets accept the browser_session kind", async () => {
    const t = (
      await migrator.query(
        "select organization_id, agent_id, user_id, conversation_id from app.agent_turns where organization_id = $1 limit 1",
        [A],
      )
    ).rows[0];
    const fresh = randomUUID();
    await migrator.query(
      "insert into app.agent_turns (event_id, organization_id, agent_id, user_id, conversation_id, conversation_kind, message_id) values ($1, $2, $3, $4, $5, 'dm', $6)",
      [fresh, A, t.agent_id, t.user_id, t.conversation_id, randomUUID()],
    );
    const row = await migrator.query(
      "select sandbox_calls, member_data from app.agent_turns where event_id = $1",
      [fresh],
    );
    expect(row.rows).toEqual([{ sandbox_calls: 0, member_data: false }]);
    const kind = async (k: string) =>
      migrator.query(
        "insert into app.secrets (organization_id, name, kind, ciphertext, iv, tag) values ($1, 'k', $2, 'c', 'i', 't')",
        [A, k],
      );
    await expect(kind("browser_session")).resolves.toBeDefined();
    await expect(kind("cookie_jar")).rejects.toMatchObject({ constraint: "secrets_kind_check" });
  });

  it("Phase 07.9: the four team-project and audience tables are org-scoped, forced, seeded and invisible and unwritable across tenants", async () => {
    const scoped = new Map((await orgScopedTables()).map((t) => [t.tbl, t]));
    for (const tbl of WORK_ZONE_VISIBILITY_TABLES) {
      // Tenant isolation, plus (07.9-12) the RESTRICTIVE audience backstop on work_session_grants
      // (work-session-audience.int.test.ts proves it).
      const backstop = tbl === "app.work_session_grants";
      expect(scoped.get(tbl), tbl).toMatchObject({ rls: true, force: true, policies: backstop ? 2 : 1 });
      const seeded = await migrator.query(
        `select count(*)::int as n from ${tbl} where organization_id = $1`,
        [B],
      );
      expect(seeded.rows[0].n, `${tbl} has B rows`).toBeGreaterThan(0);
      const own = await inTenant(A, () => app.query(`select count(*)::int as n from ${tbl}`));
      expect(own.rows[0].n, `${tbl} seeded for A`).toBeGreaterThan(0);
      const cross = await inTenant(A, () =>
        app.query(`select count(*)::int as n from ${tbl} where organization_id = $1`, [B]),
      );
      expect(cross.rows[0].n, `${tbl} cross-tenant select`).toBe(0);
      for (const stmt of [
        `update ${tbl} set organization_id = organization_id where organization_id = $1`,
        `delete from ${tbl} where organization_id = $1`,
      ]) {
        const n = await inTenant(A, () => app.query(stmt, [B]).then((res) => res.rowCount));
        expect(n, `${tbl}: ${stmt}`).toBe(0);
      }
      // Moving one of A's own rows into B is refused by the tenant policy (or first by a composite foreign key, which
      // carries the organization and so finds no parent in B).
      await expect(
        inTenant(A, () =>
          app.query(`update ${tbl} set organization_id = $1 where organization_id = $2`, [B, A]),
        ),
        `${tbl} cross-tenant move`,
      ).rejects.toThrow(/row-level security|violates foreign key constraint/);
      const still = await migrator.query(`select count(*)::int as n from ${tbl} where organization_id = $1`, [
        B,
      ]);
      expect(still.rows[0].n, `${tbl} B rows intact`).toBe(seeded.rows[0].n);
    }
  });

  it("Phase 07.9: audiences, defaults, team assignments, repo links and their references are checked by the database (D-01, D-03, D-04)", async () => {
    const ids = async (org: string) =>
      (
        await migrator.query(
          `select g.subject_id as user, r.device_id as device, r.project_id as project, s.id as session,
                  s.conversation_id as conv, r.unit_id as unit, t.team_unit_id as team
           from app.work_session_grants g
           join app.work_sessions s on s.id = g.work_session_id
           join app.work_project_repos r on r.project_id = s.project_id
           join app.work_project_teams t on t.project_unit_id = r.unit_id
           where g.organization_id = $1 and g.subject_kind = 'user'`,
          [org],
        )
      ).rows[0];
    const a = await ids(A);
    const b = await ids(B);
    /** Each check runs in its own migrator transaction that is rolled back, so the seeds stay as they are. */
    const rolledBack = async <T>(fn: () => Promise<T>): Promise<T> => {
      await migrator.query("begin");
      try {
        return await fn();
      } finally {
        await migrator.query("rollback");
      }
    };
    const m = (text: string, values: unknown[]) => migrator.query(text, values);

    // A session created without an audience reads `project` (the D-06 default); other audiences are refused.
    const fresh = await rolledBack(async () => {
      const r = await m(
        "insert into app.work_sessions (organization_id, conversation_id, project_id, device_id, title, created_by) values ($1, $2, $3, $4, 'New', $5) returning visibility",
        [A, a.conv, a.project, a.device, a.user],
      );
      return r.rows[0].visibility;
    });
    expect(fresh).toBe("project");
    for (const ok of ["owner", "project", "teams", "people"]) {
      const n = await rolledBack(() =>
        m("update app.work_sessions set visibility = $2 where id = $1", [a.session, ok]).then(
          (r) => r.rowCount,
        ),
      );
      expect(n, ok).toBe(1);
    }
    await expect(
      rolledBack(() => m("update app.work_sessions set visibility = 'public' where id = $1", [a.session])),
    ).rejects.toThrow(/work_sessions_visibility_ck/);
    await expect(
      rolledBack(() =>
        m("update app.work_project_settings set default_visibility = 'teams' where unit_id = $1", [a.unit]),
      ),
    ).rejects.toThrow(/work_project_settings_default_ck/);
    await expect(
      rolledBack(() =>
        m(
          "insert into app.work_project_teams (organization_id, project_unit_id, team_unit_id, assigned_by) values ($1, $2, $2, $3)",
          [A, a.unit, a.user],
        ),
      ),
    ).rejects.toThrow(/work_project_teams_not_self_ck/);

    // Grants: a user or a unit; one active grant per subject; a revoke frees the slot and keeps the row.
    const grant = (kind: string, subject: string) =>
      m(
        "insert into app.work_session_grants (organization_id, work_session_id, subject_kind, subject_id, granted_by) values ($1, $2, $3, $4, $5)",
        [A, a.session, kind, subject, a.user],
      );
    await expect(rolledBack(() => grant("role", randomUUID()))).rejects.toThrow(
      /work_session_grants_subject_kind_ck/,
    );
    await expect(rolledBack(() => grant("user", a.user))).rejects.toThrow(/work_session_grants_active_uq/);
    await expect(rolledBack(() => grant("unit", a.team))).rejects.toThrow(/work_session_grants_active_uq/);
    const regranted = await rolledBack(async () => {
      const revoked = await m(
        "update app.work_session_grants set revoked_at = now(), revoked_by = $3 where work_session_id = $1 and subject_kind = 'user' and subject_id = $2 and revoked_at is null",
        [a.session, a.user, a.user],
      );
      expect(revoked.rowCount).toBe(1);
      const r = await grant("user", a.user);
      const n = await m(
        "select count(*)::int as n from app.work_session_grants where work_session_id = $1 and subject_id = $2",
        [a.session, a.user],
      );
      return { inserted: r.rowCount, rows: n.rows[0].n };
    });
    expect(regranted).toEqual({ inserted: 1, rows: 2 });

    // One team project per repo; a project unit with a linked repo cannot be deleted.
    await expect(
      rolledBack(async () => {
        const other = randomUUID();
        await m(
          "insert into app.org_units (id, organization_id, parent_id, kind, name, path) values ($1, $2, $3, 'project', 'Other', ARRAY[$3, $1]::uuid[])",
          [other, A, a.team],
        );
        return m(
          "insert into app.work_project_repos (organization_id, project_id, device_id, unit_id, linked_by) values ($1, $2, $3, $4, $5)",
          [A, a.project, a.device, other, a.user],
        );
      }),
    ).rejects.toThrow(/work_project_repos_pkey/);
    await expect(rolledBack(() => m("delete from app.org_units where id = $1", [a.unit]))).rejects.toThrow(
      /work_project_repos_unit_fk/,
    );

    // Every reference carries the organization (FKs bypass RLS): org B's team, repo, unit or session named from org A
    // is refused even for the migrator.
    const fk = /violates foreign key constraint/;
    const refusals: Array<[string, unknown[]]> = [
      [
        "insert into app.work_project_teams (organization_id, project_unit_id, team_unit_id, assigned_by) values ($1, $2, $3, $4)",
        [A, a.unit, b.team, a.user],
      ],
      [
        "insert into app.work_project_teams (organization_id, project_unit_id, team_unit_id, assigned_by) values ($1, $2, $3, $4)",
        [A, b.unit, a.team, a.user],
      ],
      [
        "insert into app.work_session_grants (organization_id, work_session_id, subject_kind, subject_id, granted_by) values ($1, $2, 'user', $3, $3)",
        [A, b.session, a.user],
      ],
    ];
    for (const [stmt, values] of refusals) {
      await expect(
        rolledBack(() => m(stmt, values)),
        stmt,
      ).rejects.toThrow(fk);
    }
    // Settings of A naming a project unit of B (one with no settings yet, so the primary key cannot refuse it first).
    await expect(
      rolledBack(async () => {
        const other = randomUUID();
        await m(
          "insert into app.org_units (id, organization_id, parent_id, kind, name, path) values ($1, $2, $3, 'project', 'Other', ARRAY[$3, $1]::uuid[])",
          [other, B, b.team],
        );
        return m(
          "insert into app.work_project_settings (organization_id, unit_id, default_visibility, updated_by) values ($1, $2, 'project', $3)",
          [A, other, a.user],
        );
      }),
    ).rejects.toThrow(/work_project_settings_unit_fk/);
    // A link in A naming a repo of B (an unlinked one, so the primary key cannot refuse it first).
    await expect(
      rolledBack(async () => {
        const repo = randomUUID();
        await m(
          "insert into app.projects (id, organization_id, device_id, local_id, name) values ($1, $2, $3, 'p2', 'other')",
          [repo, B, b.device],
        );
        return m(
          "insert into app.work_project_repos (organization_id, project_id, device_id, unit_id, linked_by) values ($1, $2, $3, $4, $5)",
          [A, repo, b.device, a.unit, a.user],
        );
      }),
    ).rejects.toThrow(/work_project_repos_project_fk/);
    // Org A's own repo linked to org B's project unit.
    await expect(
      rolledBack(async () => {
        await m("delete from app.work_project_repos where project_id = $1", [a.project]);
        return m(
          "insert into app.work_project_repos (organization_id, project_id, device_id, unit_id, linked_by) values ($1, $2, $3, $4, $5)",
          [A, a.project, a.device, b.unit, a.user],
        );
      }),
    ).rejects.toThrow(/work_project_repos_unit_fk/);
    // The repo link names the repo's own device: a link pairing the repo with another device is refused.
    await expect(
      rolledBack(async () => {
        const otherDevice = randomUUID();
        await m(
          "insert into app.devices (id, organization_id, owner_user_id, name, platform, token_hash) values ($1, $2, $3, 'other', 'linux', $4)",
          [otherDevice, A, a.user, `dev-${otherDevice}`],
        );
        await m("delete from app.work_project_repos where project_id = $1", [a.project]);
        return m(
          "insert into app.work_project_repos (organization_id, project_id, device_id, unit_id, linked_by) values ($1, $2, $3, $4, $5)",
          [A, a.project, otherDevice, a.unit, a.user],
        );
      }),
    ).rejects.toThrow(fk);

    // Cascades: a removed device takes its repo links; a deleted session takes its grants; a deleted project unit with
    // no linked repo takes its settings and team assignments.
    const cascades = await rolledBack(async () => {
      const count = async (sql: string, v: unknown[]) => (await m(sql, v)).rows[0].n as number;
      const links = "select count(*)::int as n from app.work_project_repos where organization_id = $1";
      const grants = "select count(*)::int as n from app.work_session_grants where work_session_id = $1";
      const settings =
        "select (select count(*)::int from app.work_project_settings where unit_id = $1) + (select count(*)::int from app.work_project_teams where project_unit_id = $1) as n";
      const before = {
        links: await count(links, [A]),
        grants: await count(grants, [a.session]),
        settings: await count(settings, [a.unit]),
      };
      await m("delete from app.work_sessions where id = $1", [a.session]);
      const grantsAfter = await count(grants, [a.session]);
      await m("delete from app.devices where id = $1", [a.device]);
      const linksAfter = await count(links, [A]);
      await m("delete from app.org_units where id = $1", [a.unit]);
      const settingsAfter = await count(settings, [a.unit]);
      return { before, after: { links: linksAfter, grants: grantsAfter, settings: settingsAfter } };
    });
    expect(cascades).toEqual({
      before: { links: 1, grants: 2, settings: 2 },
      after: { links: 0, grants: 0, settings: 0 },
    });
    // The RESTRICT guards a unit's deletion only: deleting the whole organization still removes everything.
    const orgGone = await rolledBack(async () => {
      await m("delete from auth.organization where id = $1", [A]);
      return (
        await m("select count(*)::int as n from app.work_project_repos where organization_id = $1", [A])
      ).rows[0].n;
    });
    expect(orgGone).toBe(0);
  });

  it("Phase 07.6: the ten automation, inbound, watched-record and Work Zone memory tables are org-scoped, forced, seeded and invisible and unwritable across tenants (C-02)", async () => {
    const scoped = new Map((await orgScopedTables()).map((t) => [t.tbl, t]));
    for (const tbl of AUTOMATION_TABLES) {
      // Tenant isolation, plus the RESTRICTIVE audience backstop on work_session_memory (a session's memory state
      // follows its session, as work_prompts and work_approvals do).
      const backstop = tbl === "app.work_session_memory";
      expect(scoped.get(tbl), tbl).toMatchObject({ rls: true, force: true, policies: backstop ? 2 : 1 });
      const seeded = await migrator.query(
        `select count(*)::int as n from ${tbl} where organization_id = $1`,
        [B],
      );
      expect(seeded.rows[0].n, `${tbl} has B rows`).toBeGreaterThan(0);
      const own = await inTenant(A, () => app.query(`select count(*)::int as n from ${tbl}`));
      expect(own.rows[0].n, `${tbl} seeded for A`).toBeGreaterThan(0);
      const cross = await inTenant(A, () =>
        app.query(`select count(*)::int as n from ${tbl} where organization_id = $1`, [B]),
      );
      expect(cross.rows[0].n, `${tbl} cross-tenant select`).toBe(0);
      // UPDATE / DELETE of B's rows from A affect 0 rows (watched_record_changes is append-only: not even granted).
      for (const stmt of [
        `update ${tbl} set organization_id = organization_id where organization_id = $1`,
        `delete from ${tbl} where organization_id = $1`,
      ]) {
        const n = await inTenant(A, () =>
          app.query(stmt, [B]).then(
            (res) => res.rowCount,
            (err: Error) => (/permission denied/.test(err.message) ? 0 : Promise.reject(err)),
          ),
        );
        expect(n, `${tbl}: ${stmt}`).toBe(0);
      }
      // INSERT of a copy of B's row while in A's context is refused by the tenant policy.
      const row = await migrator.query(
        `select row_to_json(t) as j from ${tbl} t where organization_id = $1 limit 1`,
        [B],
      );
      await expect(
        inTenant(A, () =>
          app.query(`insert into ${tbl} select * from json_populate_record(null::${tbl}, $1::json)`, [
            JSON.stringify(row.rows[0].j),
          ]),
        ),
        `${tbl} cross-tenant insert`,
      ).rejects.toThrow(/row-level security/);
      // Moving one of A's own rows into B is refused by the tenant policy (or first by a composite foreign key, which
      // carries the organization and so finds no parent in B), or not granted at all (append-only changes).
      await expect(
        inTenant(A, () =>
          app.query(`update ${tbl} set organization_id = $1 where organization_id = $2`, [B, A]),
        ),
        `${tbl} cross-tenant move`,
      ).rejects.toThrow(/row-level security|violates foreign key constraint|permission denied/);
      const still = await migrator.query(`select count(*)::int as n from ${tbl} where organization_id = $1`, [
        B,
      ]);
      expect(still.rows[0].n, `${tbl} B rows intact`).toBe(seeded.rows[0].n);
    }
  });

  it("Phase 07.7: the two agent chain tables are org-scoped, forced, seeded and invisible and unwritable across tenants (C-02, D-14)", async () => {
    const scoped = new Map((await orgScopedTables()).map((t) => [t.tbl, t]));
    for (const tbl of AGENT_CHAIN_TABLES) {
      expect(scoped.get(tbl), tbl).toMatchObject({ rls: true, force: true, policies: 1 });
      const seeded = await migrator.query(
        `select count(*)::int as n from ${tbl} where organization_id = $1`,
        [B],
      );
      expect(seeded.rows[0].n, `${tbl} has B rows`).toBeGreaterThan(0);
      const own = await inTenant(A, () => app.query(`select count(*)::int as n from ${tbl}`));
      expect(own.rows[0].n, `${tbl} seeded for A`).toBeGreaterThan(0);
      const cross = await inTenant(A, () =>
        app.query(`select count(*)::int as n from ${tbl} where organization_id = $1`, [B]),
      );
      expect(cross.rows[0].n, `${tbl} cross-tenant select`).toBe(0);
      for (const stmt of [
        `update ${tbl} set organization_id = organization_id where organization_id = $1`,
        `delete from ${tbl} where organization_id = $1`,
      ]) {
        const n = await inTenant(A, () => app.query(stmt, [B]).then((res) => res.rowCount));
        expect(n, `${tbl}: ${stmt}`).toBe(0);
      }
      // INSERT of a copy of B's row while in A's context is refused by the tenant policy.
      const row = await migrator.query(
        `select row_to_json(t) as j from ${tbl} t where organization_id = $1 limit 1`,
        [B],
      );
      await expect(
        inTenant(A, () =>
          app.query(`insert into ${tbl} select * from json_populate_record(null::${tbl}, $1::json)`, [
            JSON.stringify(row.rows[0].j),
          ]),
        ),
        `${tbl} cross-tenant insert`,
      ).rejects.toThrow(/row-level security/);
      // Moving one of A's own rows into B is refused by the tenant policy (or first by a composite foreign key, which
      // carries the organization and so finds no parent in B).
      await expect(
        inTenant(A, () =>
          app.query(`update ${tbl} set organization_id = $1 where organization_id = $2`, [B, A]),
        ),
        `${tbl} cross-tenant move`,
      ).rejects.toThrow(/row-level security|violates foreign key constraint/);
      const still = await migrator.query(`select count(*)::int as n from ${tbl} where organization_id = $1`, [
        B,
      ]);
      expect(still.rows[0].n, `${tbl} B rows intact`).toBe(seeded.rows[0].n);
    }
    // A's tenant cannot open a chain on B's conversation or root it at B's bot, nor add a hop to B's chain, even with
    // A's own organization id: the composite keys carry the organization (FKs bypass RLS).
    const b = (
      await migrator.query(
        "select c.id, c.conversation_id, c.root_agent_id, h.target_agent_id from app.agent_chains c join app.agent_chain_hops h on h.chain_id = c.id where c.organization_id = $1 limit 1",
        [B],
      )
    ).rows[0];
    const a = (
      await migrator.query(
        "select c.conversation_id, c.thread_root_id, c.root_agent_id, c.human_user_id, h.target_agent_id from app.agent_chains c join app.agent_chain_hops h on h.chain_id = c.id where c.organization_id = $1 limit 1",
        [A],
      )
    ).rows[0];
    const openChain = (conversation: string, rootAgent: string) =>
      inTenant(A, () =>
        app.query(
          "insert into app.agent_chains (organization_id, conversation_id, thread_root_id, root_event_id, root_agent_id, human_user_id) values ($1, $2, $3, $4, $5, $6)",
          [A, conversation, a.thread_root_id, randomUUID(), rootAgent, a.human_user_id],
        ),
      );
    await expect(openChain(b.conversation_id, a.root_agent_id)).rejects.toMatchObject({
      constraint: "agent_chains_conversation_fk",
    });
    await expect(openChain(a.conversation_id, b.root_agent_id)).rejects.toMatchObject({
      constraint: "agent_chains_root_agent_fk",
    });
    await expect(
      inTenant(A, async () => {
        const question = randomUUID();
        await app.query(
          "insert into app.messages (id, organization_id, conversation_id, seq, author_kind, author_id, body) values ($1, $2, $3, 99, 'agent', $4, 'q')",
          [question, A, a.conversation_id, a.root_agent_id],
        );
        await app.query(
          "insert into app.agent_chain_hops (organization_id, chain_id, root_agent_id, source_agent_id, target_agent_id, depth, mode, source_event_id, question_message_id, idempotency_key, deadline_at) values ($1, $2, $3, $3, $4, 1, 'consult', $5, $6, 'k', now())",
          [A, b.id, a.root_agent_id, a.target_agent_id, randomUUID(), question],
        );
      }),
    ).rejects.toMatchObject({ constraint: "agent_chain_hops_chain_fk" });
  });

  it("Phase 07.16: the four bot Work Zone tables are org-scoped, forced, seeded and invisible across tenants; the bot session also has the audience backstop (D-07, D-16)", async () => {
    const scoped = new Map((await orgScopedTables()).map((t) => [t.tbl, t]));
    for (const tbl of BOT_WORK_ZONE_TABLES) {
      expect(scoped.get(tbl), tbl).toMatchObject({
        rls: true,
        force: true,
        policies: tbl === "app.bot_work_sessions" ? 2 : 1,
      });
      const own = await inTenant(A, () => app.query(`select count(*)::int as n from ${tbl}`));
      expect(own.rows[0].n, `${tbl} seeded for A`).toBeGreaterThan(0);
      const cross = await inTenant(A, () =>
        app.query(`select count(*)::int as n from ${tbl} where organization_id = $1`, [B]),
      );
      expect(cross.rows[0].n, `${tbl} cross-tenant select`).toBe(0);
    }
    const policies = await migrator.query(
      "select policyname, permissive from pg_policies where schemaname = 'app' and tablename = 'bot_work_sessions' order by policyname",
    );
    expect(policies.rows).toEqual([
      { policyname: "audience_backstop", permissive: "RESTRICTIVE" },
      { policyname: "tenant_isolation", permissive: "PERMISSIVE" },
    ]);
  });

  it("Phase 07.17.1.1: the bot file ledger is org-scoped, forced, seeded and invisible across tenants (D-05)", async () => {
    const scoped = new Map((await orgScopedTables()).map((t) => [t.tbl, t]));
    for (const tbl of BOT_FILE_TABLES) {
      expect(scoped.get(tbl), tbl).toMatchObject({ rls: true, force: true, policies: 1 });
      for (const org of [A, B]) {
        const own = await inTenant(org, () => app.query(`select count(*)::int as n from ${tbl}`));
        expect(own.rows[0].n, `${tbl} seeded for ${org}`).toBeGreaterThan(0);
      }
      const cross = await inTenant(A, () =>
        app.query(`select count(*)::int as n from ${tbl} where organization_id = $1`, [B]),
      );
      expect(cross.rows[0].n, `${tbl} cross-tenant select`).toBe(0);
    }
  });

  it("Phase 07.17.1.1.2: the bot task tables are org-scoped, forced, seeded, invisible across tenants and never truncated by the app role (D-01, E22)", async () => {
    const scoped = new Map((await orgScopedTables()).map((t) => [t.tbl, t]));
    for (const tbl of BOT_TASK_TABLES) {
      expect(scoped.get(tbl), tbl).toMatchObject({ rls: true, force: true, policies: 1 });
      for (const org of [A, B]) {
        const own = await inTenant(org, () => app.query(`select count(*)::int as n from ${tbl}`));
        expect(own.rows[0].n, `${tbl} seeded for ${org}`).toBeGreaterThan(0);
      }
      const cross = await inTenant(A, () =>
        app.query(`select count(*)::int as n from ${tbl} where organization_id = $1`, [B]),
      );
      expect(cross.rows[0].n, `${tbl} cross-tenant select`).toBe(0);
      await expect(
        inTenant(A, () => app.query(`truncate ${tbl}`)),
        `truncate ${tbl}`,
      ).rejects.toThrow(/permission denied/);
    }
  });

  it("Phase 07.42: the connector call ledger belongs to its organization and its session's audience, is never truncated, and keeps arguments only while a person decides (ADR-0117 §3)", async () => {
    const scoped = new Map((await orgScopedTables()).map((t) => [t.tbl, t]));
    for (const tbl of CONNECTOR_LEDGER_TABLES) {
      expect(scoped.get(tbl), tbl).toMatchObject({ rls: true, force: true, policies: 2 });
      for (const [org, other] of [
        [A, B],
        [B, A],
      ] as const) {
        const { rows } = await migrator.query(
          "select id, request_id, author_user_id from app.work_connector_calls where organization_id = $1",
          [org],
        );
        expect(rows, `${tbl} seeded for ${org}`).toHaveLength(1);
        const seen = async (tenant: string, user: string | null) =>
          (await inTenant(tenant, () => app.query(`select id from ${tbl}`), user)).rows.map((r) => r.id);
        // The person who may read the session, and a system transaction.
        expect(await seen(org, rows[0].author_user_id)).toEqual([rows[0].id]);
        expect(await seen(org, null)).toEqual([rows[0].id]);
        // Someone outside the session, and the same person in another organization.
        expect(await seen(org, randomUUID())).toEqual([]);
        expect(await seen(other, rows[0].author_user_id)).toEqual([]);
        // Nobody moves a row to another organization or writes one there.
        await expect(
          inTenant(org, () => app.query(`update ${tbl} set organization_id = $1`, [other])),
        ).rejects.toThrow(/row-level security/);
        await expect(
          inTenant(org, () => app.query(`truncate ${tbl}`)),
          `truncate ${tbl}`,
        ).rejects.toThrow(/permission denied/);
      }
    }
    const change = (set: string) =>
      inTenant(A, () => app.query(`update app.work_connector_calls set ${set}`));
    const waiting = "state = 'awaiting_approval', finished_at = null, arguments_canonical = ";
    await expect(change("arguments_canonical = '{}'")).rejects.toThrow(/work_connector_calls_arguments_ck/);
    await expect(change(`${waiting} repeat('a', 32769)`)).rejects.toThrow(
      /work_connector_calls_arguments_ck/,
    );
    expect((await change(`${waiting} '{}'`)).rowCount).toBe(1);
    await expect(change("state = 'refused'")).rejects.toThrow(/work_connector_calls_code_ck/);
    await expect(change("state = 'running'")).rejects.toThrow(/work_connector_calls_finished_ck/);
    await expect(change("server_id = null")).rejects.toThrow(/work_connector_calls_tool_ck/);
    await expect(change("account_id = null")).rejects.toThrow(/work_connector_calls_account_ck/);
    const twice = `insert into app.work_connector_calls
        (organization_id, work_session_id, prompt_id, author_user_id, requester_user_id, device_id, generation,
         request_id, state, arguments_sha256)
      select organization_id, work_session_id, prompt_id, author_user_id, requester_user_id, device_id, generation,
         request_id, 'running', arguments_sha256 from app.work_connector_calls`;
    await expect(inTenant(A, () => app.query(twice))).rejects.toThrow(/work_connector_calls_request_uq/);
  });

  it("Phase 07.22: project creations and invitation units are org-scoped, forced, seeded, invisible across tenants with or without a user, creations are their requester's alone, and neither is truncated (D-14, D-21)", async () => {
    const scoped = new Map((await orgScopedTables()).map((t) => [t.tbl, t]));
    const requesterOf = async (org: string) =>
      (
        await migrator.query(
          "select requested_by from app.work_project_creations where organization_id = $1",
          [org],
        )
      ).rows[0].requested_by as string;
    const userA = await requesterOf(A);
    const userB = await requesterOf(B);
    for (const tbl of WORK_ZONE_EVERYONE_TABLES) {
      expect(scoped.get(tbl), tbl).toMatchObject({
        rls: true,
        force: true,
        policies: tbl === "app.work_project_creations" ? 2 : 1,
      });
      for (const [org, user] of [
        [A, userA],
        [B, userB],
      ] as const) {
        for (const as of [null, user]) {
          const own = await inTenant(org, () => app.query(`select count(*)::int as n from ${tbl}`), as);
          expect(own.rows[0].n, `${tbl} seeded for ${org} as ${as ?? "user-less"}`).toBe(1);
        }
      }
      for (const as of [null, userB]) {
        const cross = await inTenant(
          B,
          () => app.query(`select count(*)::int as n from ${tbl} where organization_id = $1`, [A]),
          as,
        );
        expect(cross.rows[0].n, `${tbl} cross-tenant select as ${as ?? "user-less"}`).toBe(0);
      }
      await expect(
        inTenant(A, () => app.query(`truncate ${tbl}`)),
        `truncate ${tbl}`,
      ).rejects.toThrow(/permission denied/);
    }
    // Another member of tenant A (any user but the requester) reads none of the requester's creations.
    const other = await inTenant(
      A,
      () => app.query("select count(*)::int as n from app.work_project_creations"),
      randomUUID(),
    );
    expect(other.rows[0].n).toBe(0);
  });

  it("Phase 34: personal WhatsApp tables are org-scoped, forced, seeded, their owner's alone (strict) and never truncated; the switch is tenant-wide", async () => {
    const scoped = new Map((await orgScopedTables()).map((t) => [t.tbl, t]));
    const ownerOf = async (org: string) =>
      (
        await migrator.query("select owner_user_id from app.messaging_personal where organization_id = $1", [
          org,
        ])
      ).rows[0].owner_user_id as string;
    const owners = { [A]: await ownerOf(A), [B]: await ownerOf(B) };
    const count = (org: string, tbl: string, as: string | null, where = "true", values: unknown[] = []) =>
      inTenant(
        org,
        async () =>
          (await app.query(`select count(*)::int as n from ${tbl} where ${where}`, values)).rows[0]
            .n as number,
        as,
      );
    for (const tbl of [...PERSONAL_WHATSAPP_TABLES, ...PERSONAL_WHATSAPP_TENANT_TABLES]) {
      const name = tbl.slice("app.".length);
      const owned = PERSONAL_WHATSAPP_TABLES.includes(tbl);
      expect(scoped.get(tbl), tbl).toMatchObject({ rls: true, force: true, policies: owned ? 3 : 1 });
      const policies = await migrator.query(
        "select policyname, permissive from pg_policies where schemaname = 'app' and tablename = $1 order by policyname",
        [name],
      );
      expect(policies.rows, `${tbl} policies`).toEqual([
        ...(owned
          ? [
              { policyname: `${name}_owner_only`, permissive: "PERMISSIVE" },
              { policyname: `${name}_owner_restrict`, permissive: "RESTRICTIVE" },
            ]
          : []),
        { policyname: "tenant_isolation", permissive: "PERMISSIVE" },
      ]);
      for (const org of [A, B]) {
        expect(await count(org, tbl, owners[org] as string), `${tbl} own row in ${org}`).toBe(1);
        // Strict: another member and a user-less session of the same tenant read nothing; the switch is for everyone.
        expect(await count(org, tbl, randomUUID()), `${tbl} another member in ${org}`).toBe(owned ? 0 : 1);
        expect(await count(org, tbl, null), `${tbl} user-less in ${org}`).toBe(owned ? 0 : 1);
      }
      for (const as of [null, owners[B] as string, owners[A] as string])
        expect(await count(B, tbl, as, "organization_id = $1", [A]), `${tbl} cross-tenant as ${as}`).toBe(0);
      await expect(
        inTenant(A, () => app.query(`truncate ${tbl}`)),
        `truncate ${tbl}`,
      ).rejects.toThrow(/permission denied/);
    }
  });

  it("Phase 07.23: agent chats are org-scoped, forced, seeded, invisible across tenants with or without a user, their owner's alone (row and conversation), and never truncated (D-02)", async () => {
    const scoped = new Map((await orgScopedTables()).map((t) => [t.tbl, t]));
    const chatOf = async (org: string) =>
      (
        await migrator.query(
          "select conversation_id, owner_user_id from app.agent_chats where organization_id = $1",
          [org],
        )
      ).rows[0] as { conversation_id: string; owner_user_id: string };
    const chatA = await chatOf(A);
    const chatB = await chatOf(B);
    for (const tbl of AGENT_SECTION_TABLES) {
      expect(scoped.get(tbl), tbl).toMatchObject({ rls: true, force: true, policies: 2 });
      for (const [org, user] of [
        [A, chatA.owner_user_id],
        [B, chatB.owner_user_id],
      ] as const) {
        for (const as of [null, user]) {
          const own = await inTenant(org, () => app.query(`select count(*)::int as n from ${tbl}`), as);
          expect(own.rows[0].n, `${tbl} seeded for ${org} as ${as ?? "user-less"}`).toBe(1);
        }
      }
      for (const as of [null, chatB.owner_user_id]) {
        const cross = await inTenant(
          B,
          () => app.query(`select count(*)::int as n from ${tbl} where organization_id = $1`, [A]),
          as,
        );
        expect(cross.rows[0].n, `${tbl} cross-tenant select as ${as ?? "user-less"}`).toBe(0);
      }
      await expect(
        inTenant(A, () => app.query(`truncate ${tbl}`)),
        `truncate ${tbl}`,
      ).rejects.toThrow(/permission denied/);
    }
    // Another member (or an admin) of tenant A reads neither the owner's chat row nor its conversation; the owner and a
    // user-less transaction read both.
    const read = (as: string | null) =>
      inTenant(
        A,
        async () => ({
          chats: (await app.query("select count(*)::int as n from app.agent_chats")).rows[0].n,
          conversation: (
            await app.query("select count(*)::int as n from app.conversations where id = $1", [
              chatA.conversation_id,
            ])
          ).rows[0].n,
        }),
        as,
      );
    expect(await read(randomUUID())).toEqual({ chats: 0, conversation: 0 });
    expect(await read(chatA.owner_user_id)).toEqual({ chats: 1, conversation: 1 });
    expect(await read(null)).toEqual({ chats: 1, conversation: 1 });
    // Its members are fixed: nobody else joins, user-less included.
    await expect(
      inTenant(A, () =>
        app.query(
          "insert into app.conversation_members (conversation_id, organization_id, member_kind, member_id) values ($1, $2, 'user', $3)",
          [chatA.conversation_id, A, randomUUID()],
        ),
      ),
    ).rejects.toThrow(/agent_chat_members_fixed/);
  });

  it("Phase 07.24: notices, person preferences, notice mutes and agent questions are org-scoped, forced, under the tenant policy, seeded, invisible across tenants with or without a user, owner-only or audience-bound, never truncated (D-05, D-10, D-11, D-29, D-32)", async () => {
    const scoped = new Map((await orgScopedTables()).map((t) => [t.tbl, t]));
    const ownerOf = async (org: string) =>
      (await migrator.query("select user_id from app.notices where organization_id = $1", [org])).rows[0]
        .user_id as string;
    const owners = { [A]: await ownerOf(A), [B]: await ownerOf(B) };
    for (const tbl of APPROVALS_NOTICES_TABLES) {
      const t = scoped.get(tbl);
      // tenant_isolation + the 07.24-07 owner or audience policy (RESTRICTIVE).
      expect(t, tbl).toMatchObject({ rls: true, force: true, policies: 2 });
      const tenant = await migrator.query(
        "select permissive, cmd from pg_policies where schemaname = 'app' and tablename = $1 and policyname = 'tenant_isolation'",
        [tbl.slice("app.".length)],
      );
      expect(tenant.rows, `${tbl} tenant_isolation`).toEqual([{ permissive: "PERMISSIVE", cmd: "ALL" }]);
      for (const org of [A, B]) {
        const seeded = await migrator.query(
          `select count(*)::int as n from ${tbl} where organization_id = $1`,
          [org],
        );
        expect(seeded.rows[0].n, `${tbl} seeded for ${org}`).toBe(1);
        // The owner (the person asked, for a question) reads their own row in their tenant.
        const own = await inTenant(
          org,
          () => app.query(`select count(*)::int as n from ${tbl}`),
          owners[org],
        );
        expect(own.rows[0].n, `${tbl} own row in ${org}`).toBe(1);
      }
      for (const as of [null, owners[B] as string]) {
        const cross = await inTenant(
          B,
          () => app.query(`select count(*)::int as n from ${tbl} where organization_id = $1`, [A]),
          as,
        );
        expect(cross.rows[0].n, `${tbl} cross-tenant select as ${as ?? "user-less"}`).toBe(0);
        const changed = await inTenant(
          B,
          () =>
            app
              .query(`update ${tbl} set organization_id = organization_id where organization_id = $1`, [A])
              .then(
                (r) => r.rowCount,
                (err: Error) => (/permission denied/.test(err.message) ? 0 : Promise.reject(err)),
              ),
          as,
        );
        expect(changed, `${tbl} cross-tenant update as ${as ?? "user-less"}`).toBe(0);
      }
      await expect(
        inTenant(A, () => app.query(`truncate ${tbl}`), owners[A]),
        `truncate ${tbl}`,
      ).rejects.toThrow(/permission denied/);
    }
    // 07.24-07 (D-05, D-29): a notice is its owner's alone, strictly: a user-less session (jobs go through the SECURITY
    // DEFINER functions) and another member read 0; preferences and mutes are readable user-less (the digest sweep)
    // but not by another member; the question in the owner's DM follows the DM's visibility.
    const readAs = (as: string | null) => inTenant(A, () => visibleCounts(APPROVALS_NOTICES_TABLES), as);
    expect(await readAs(null)).toEqual({
      "app.notices": 0,
      "app.person_preferences": 1,
      "app.notice_mutes": 1,
      "app.agent_questions": 1,
    });
    expect(await readAs(randomUUID())).toEqual({
      "app.notices": 0,
      "app.person_preferences": 0,
      "app.notice_mutes": 0,
      "app.agent_questions": 1,
    });
    await expect(
      inTenant(
        A,
        () =>
          app.query(
            "insert into app.notices (organization_id, user_id, kind, source, title) values ($1, $2, 'reminder', 'reminder', 'Reminder «Pay rent»')",
            [A, owners[A]],
          ),
        owners[A],
      ),
    ).rejects.toThrow(/permission denied/);
  });

  it("Phase 07.25: Saved files and message file references are org-scoped, forced, under the tenant policy, seeded, invisible across tenants with or without a user, Saved files their owner's alone, never truncated (D-03, D-07, D-20, D-38)", async () => {
    const scoped = new Map((await orgScopedTables()).map((t) => [t.tbl, t]));
    const ownerOf = async (org: string) =>
      (await migrator.query("select owner_user_id from app.saved_files where organization_id = $1", [org]))
        .rows[0].owner_user_id as string;
    const owners = { [A]: await ownerOf(A), [B]: await ownerOf(B) };
    for (const tbl of FILES_TABLES) {
      const t = scoped.get(tbl);
      // tenant_isolation (+ the 07.25-02 owner policy, RESTRICTIVE, on Saved files).
      expect(t, tbl).toMatchObject({ rls: true, force: true, policies: tbl === "app.saved_files" ? 2 : 1 });
      const policies = await migrator.query(
        "select policyname, permissive, cmd from pg_policies where schemaname = 'app' and tablename = $1 order by policyname",
        [tbl.slice("app.".length)],
      );
      expect(policies.rows, `${tbl} policies`).toEqual([
        ...(tbl === "app.saved_files"
          ? [{ policyname: "saved_files_owner_only", permissive: "RESTRICTIVE", cmd: "ALL" }]
          : []),
        { policyname: "tenant_isolation", permissive: "PERMISSIVE", cmd: "ALL" },
      ]);
      for (const org of [A, B]) {
        const seeded = await migrator.query(
          `select count(*)::int as n from ${tbl} where organization_id = $1`,
          [org],
        );
        expect(seeded.rows[0].n, `${tbl} seeded for ${org}`).toBe(1);
        // The owner reads their own row in their tenant.
        const own = await inTenant(
          org,
          () => app.query(`select count(*)::int as n from ${tbl}`),
          owners[org],
        );
        expect(own.rows[0].n, `${tbl} own row in ${org}`).toBe(1);
      }
      for (const as of [null, owners[B] as string]) {
        const cross = await inTenant(
          B,
          () => app.query(`select count(*)::int as n from ${tbl} where organization_id = $1`, [A]),
          as,
        );
        expect(cross.rows[0].n, `${tbl} cross-tenant select as ${as ?? "user-less"}`).toBe(0);
        const changed = await inTenant(
          B,
          () => app.query(`delete from ${tbl} where organization_id = $1`, [A]).then((r) => r.rowCount),
          as,
        );
        expect(changed, `${tbl} cross-tenant delete as ${as ?? "user-less"}`).toBe(0);
      }
      await expect(
        inTenant(A, () => app.query(`truncate ${tbl}`), owners[A]),
        `truncate ${tbl}`,
      ).rejects.toThrow(/permission denied/);
    }
    // 07.25-02 (D-07): a Saved file is its owner's alone, strictly: a user-less session and another member (an admin
    // included: the seeded owner is an admin, the probe below is a plain member) read 0; the message's file reference
    // follows its message (tenant only).
    const readAs = (as: string | null) => inTenant(A, () => visibleCounts(FILES_TABLES), as);
    expect(await readAs(null)).toEqual({ "app.saved_files": 0, "app.message_file_refs": 1 });
    expect(await readAs(randomUUID())).toEqual({ "app.saved_files": 0, "app.message_file_refs": 1 });
    // Another member cannot write a Saved file in the owner's name.
    await expect(
      inTenant(
        A,
        () =>
          app.query(
            "insert into app.saved_files (organization_id, owner_user_id, name, object_key, size_bytes, content_type, sha256) values ($1, $2, 'x.pdf', 'k', 1, 'application/pdf', $3)",
            [A, owners[A], "0".repeat(64)],
          ),
        randomUUID(),
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it("Phase 07.41: a connect request is its asker's alone: another member, an admin, a user-less session and another organization read and change nothing (D-02, D-03)", async () => {
    const scoped = new Map((await orgScopedTables()).map((t) => [t.tbl, t]));
    for (const tbl of CONNECT_TABLES) {
      const name = tbl.slice("app.".length);
      expect(scoped.get(tbl), tbl).toMatchObject({ rls: true, force: true, policies: 2 });
      const policies = await migrator.query(
        "select policyname, permissive, cmd from pg_policies where schemaname = 'app' and tablename = $1 order by policyname",
        [name],
      );
      expect(policies.rows, `${tbl} policies`).toEqual([
        { policyname: "personal_owner_only", permissive: "RESTRICTIVE", cmd: "ALL" },
        { policyname: "tenant_isolation", permissive: "PERMISSIVE", cmd: "ALL" },
      ]);
    }
    // The seeded request gives the agent, turn and conversation Ana's own request reuses (FKs ignore RLS).
    const seeded = (
      await migrator.query(
        "select asker_user_id, agent_id, turn_event_id, conversation_id, server_id from app.connect_requests where organization_id = $1 and work_session_id is null",
        [A],
      )
    ).rows[0];
    const [ana, ben, admin] = [randomUUID(), randomUUID(), randomUUID()];
    for (const [id, role] of [
      [ana, "standard"],
      [ben, "standard"],
      [admin, "admin"],
    ] as const) {
      await migrator.query("insert into auth.user (id, name, email) values ($1, 'P', $2)", [
        id,
        `${id}@example.test`,
      ]);
      await migrator.query(
        "insert into app.org_members (organization_id, user_id, display_name, role) values ($1, $2, 'P', $3)",
        [A, id, role],
      );
    }
    const insertAs = (as: string | null, asker: string, org = A) =>
      inTenant(
        org,
        () =>
          app.query(
            `insert into app.connect_requests (organization_id, asker_user_id, agent_id, turn_event_id, conversation_id, intent, station, widget, state, service, language, expires_at) values ($1, $2, $3, $4, $5, 'connect', 6, 'sign_in', 'idle', 'Notion', 'en', now() + interval '1 day') returning id`,
            [org, asker, seeded.agent_id, seeded.turn_event_id, seeded.conversation_id],
          ),
        as,
      );
    const count = (as: string | null, org = A, where = "true", values: unknown[] = []) =>
      inTenant(
        org,
        async () =>
          (await app.query(`select count(*)::int as n from app.connect_requests where ${where}`, values))
            .rows[0].n as number,
        as,
      );
    // Ana writes her own request and reads it back in one transaction (inTenant rolls back, so write and read together).
    const ownRead = await inTenant(
      A,
      async () => {
        const id = (
          await app.query(
            `insert into app.connect_requests (organization_id, asker_user_id, agent_id, turn_event_id, conversation_id, intent, station, widget, state, service, language, expires_at) values ($1, $2, $3, $4, $5, 'connect', 6, 'sign_in', 'idle', 'Notion', 'en', now() + interval '1 day') returning id`,
            [A, ana, seeded.agent_id, seeded.turn_event_id, seeded.conversation_id],
          )
        ).rows[0].id as string;
        return { id, seen: (await app.query("select id from app.connect_requests")).rows.map((r) => r.id) };
      },
      ana,
    );
    expect(ownRead.seen).toEqual([ownRead.id]);
    // Persist one Ana row (as the migrator) so the other readers have something to miss.
    const anaRow = (
      await migrator.query(
        `insert into app.connect_requests (organization_id, asker_user_id, agent_id, turn_event_id, conversation_id, intent, station, widget, state, service, language, expires_at) values ($1, $2, $3, $4, $5, 'connect', 6, 'sign_in', 'idle', 'Notion', 'en', now() + interval '1 day') returning id`,
        [A, ana, seeded.agent_id, seeded.turn_event_id, seeded.conversation_id],
      )
    ).rows[0].id as string;
    try {
      expect(await count(ana, A, "id = $1", [anaRow]), "Ana reads her own").toBe(1);
      for (const [who, as] of [
        ["another member", ben],
        ["an admin", admin],
        ["a user-less session", null],
      ] as const) {
        expect(await count(as, A, "id = $1", [anaRow]), who).toBe(0);
        const changed = await inTenant(
          A,
          () =>
            app
              .query("update app.connect_requests set state = 'cancelled' where id = $1", [anaRow])
              .then((r) => r.rowCount),
          as,
        );
        expect(changed, `${who} update`).toBe(0);
        const removed = await inTenant(
          A,
          () => app.query("delete from app.connect_requests where id = $1", [anaRow]).then((r) => r.rowCount),
          as,
        );
        expect(removed, `${who} delete`).toBe(0);
      }
      // Nobody writes a request in Ana's name, and Ana cannot hand hers to Ben.
      for (const as of [ben, admin, null]) {
        await expect(insertAs(as, ana), `insert as ${as ?? "user-less"}`).rejects.toThrow(
          /row-level security/,
        );
      }
      await expect(
        inTenant(
          A,
          () => app.query("update app.connect_requests set asker_user_id = $1 where id = $2", [ben, anaRow]),
          ana,
        ),
      ).rejects.toThrow(/row-level security/);
      // Another organization reads and changes none of A's rows, with or without Ana's own user id, and cannot write
      // a request into A.
      for (const as of [null, ana]) {
        expect(await count(as, B, "organization_id = $1", [A]), `cross-tenant as ${as ?? "user-less"}`).toBe(
          0,
        );
        const changed = await inTenant(
          B,
          () =>
            app
              .query("delete from app.connect_requests where organization_id = $1", [A])
              .then((r) => r.rowCount),
          as,
        );
        expect(changed, `cross-tenant delete as ${as ?? "user-less"}`).toBe(0);
      }
      await expect(
        inTenant(
          B,
          () =>
            app.query(
              `insert into app.connect_requests (organization_id, asker_user_id, agent_id, turn_event_id, conversation_id, intent, station, widget, state, service, language, expires_at) values ($1, $2, $3, $4, $5, 'connect', 6, 'sign_in', 'idle', 'Notion', 'en', now() + interval '1 day')`,
              [A, ana, seeded.agent_id, seeded.turn_event_id, seeded.conversation_id],
            ),
          ana,
        ),
      ).rejects.toThrow(/row-level security/);
      await expect(
        inTenant(A, () => app.query("truncate app.connect_requests"), ana),
        "truncate",
      ).rejects.toThrow(/permission denied/);
    } finally {
      await migrator.query("delete from app.connect_requests where id = $1", [anaRow]);
      for (const id of [ana, ben, admin]) {
        await migrator.query("delete from app.org_members where organization_id = $1 and user_id = $2", [
          A,
          id,
        ]);
        await migrator.query("delete from auth.user where id = $1", [id]);
      }
    }
  });

  it("Phase 07.41: connect_requests checks refuse an unknown widget, state, intent, way in, station or hash", async () => {
    const seeded = (
      await migrator.query(
        "select organization_id, asker_user_id, agent_id, turn_event_id, conversation_id from app.connect_requests where organization_id = $1 and work_session_id is null",
        [A],
      )
    ).rows[0];
    const insert = (over: Record<string, unknown>) => {
      const row: Record<string, unknown> = {
        ...seeded,
        intent: "connect",
        station: 6,
        widget: "sign_in",
        state: "idle",
        service: "Notion",
        language: "en",
        ...over,
      };
      const cols = Object.keys(row);
      return migrator.query(
        `insert into app.connect_requests (${cols.join(", ")}) values (${cols.map((_, i) => `$${i + 1}`).join(", ")})`,
        cols.map((c) => row[c]),
      );
    };
    await migrator.query("begin");
    try {
      for (const [over, check] of [
        [{ widget: "waiting" }, "connect_requests_widget_ck"],
        [{ state: "open" }, "connect_requests_state_ck"],
        [{ intent: "install" }, "connect_requests_intent_ck"],
        [{ way_in: "composio" }, "connect_requests_way_in_ck"],
        [{ station: 9 }, "connect_requests_station_ck"],
        [{ station: 0 }, "connect_requests_station_ck"],
        [{ action_hash: "XYZ" }, "connect_requests_hashes_ck"],
        [{ undo_hash: "d".repeat(64) }, "connect_requests_undo_ck"],
        [{ language: "fr" }, "connect_requests_language_ck"],
        [{ service: "N" }, "connect_requests_lengths_ck"],
        [{ label: "x".repeat(61) }, "connect_requests_lengths_ck"],
        [{ options: JSON.stringify({ a: 1 }) }, "connect_requests_json_ck"],
        [{ audience: JSON.stringify([1]) }, "connect_requests_json_ck"],
      ] as const) {
        await migrator.query("savepoint s");
        await expect(insert(over), check).rejects.toThrow(new RegExp(check));
        await migrator.query("rollback to savepoint s");
      }
      await migrator.query("savepoint s");
      await expect(
        insert({
          options: JSON.stringify(Array.from({ length: 51 }, (_, i) => ({ id: `o${i}`, label: "x" }))),
        }),
      ).rejects.toThrow(/connect_requests_json_ck/);
      await migrator.query("rollback to savepoint s");
    } finally {
      await migrator.query("rollback");
    }
  });

  it("Phase 07.42: a session's connect card is read by the session's readers only and written by its asker only; the request and the calls stay the asker's (ADR-0117 §6)", async () => {
    const scoped = new Map((await orgScopedTables()).map((t) => [t.tbl, t]));
    for (const tbl of CONNECT_WORK_TABLES) {
      expect(scoped.get(tbl), tbl).toMatchObject({ rls: true, force: true });
      const { rows } = await migrator.query(
        "select permissive, cmd from pg_policies where schemaname = 'app' and tablename = $1 and policyname <> 'tenant_isolation' order by cmd",
        [tbl.slice("app.".length)],
      );
      expect(
        rows.every((r) => r.permissive === "RESTRICTIVE"),
        tbl,
      ).toBe(true);
      expect(rows.length, tbl).toBeGreaterThan(0);
    }
    const seeded = (
      await migrator.query(
        "select request_id, work_session_id, asker_user_id from app.connect_session_cards where organization_id = $1",
        [A],
      )
    ).rows[0];
    const { request_id: request, work_session_id: session, asker_user_id: asker } = seeded;
    // A second admin may read the session (07.9's explicit admin relation); a plain member outside it may not.
    const [reader, outsider] = [randomUUID(), randomUUID()];
    for (const [id, role] of [
      [reader, "admin"],
      [outsider, "standard"],
    ] as const) {
      await migrator.query("insert into auth.user (id, name, email) values ($1, 'P', $2)", [
        id,
        `${id}@example.test`,
      ]);
      await migrator.query(
        "insert into app.org_members (organization_id, user_id, display_name, role) values ($1, $2, 'P', $3)",
        [A, id, role],
      );
    }
    const n = (org: string, as: string | null, text: string, values: unknown[]) =>
      inTenant(org, () => app.query(text, values).then((r) => r.rowCount), as);
    const card = "select 1 from app.connect_session_cards where request_id = $1";
    const own = "select 1 from app.connect_requests where id = $1";
    const calls = "select 1 from app.connect_work_calls where user_id = $1";
    try {
      // [who, tenant, user] → [card, request, calls] each of them reads.
      for (const [who, org, as, sees] of [
        ["the asker", A, asker, [1, 1, 1]],
        ["another reader of the session", A, reader, [1, 0, 0]],
        ["a member outside the session", A, outsider, [0, 0, 0]],
        ["a transaction without a user", A, null, [0, 0, 0]],
        ["the asker in another organization", B, asker, [0, 0, 0]],
      ] as const) {
        const read = [
          await n(org, as, card, [request]),
          await n(org, as, own, [request]),
          await n(org, as, calls, [asker]),
        ];
        expect(read, who).toEqual(sees);
        if (who === "the asker") continue;
        expect(
          await n(org, as, "update app.connect_session_cards set state = 'done' where request_id = $1", [
            request,
          ]),
          `${who} update`,
        ).toBe(0);
        expect(
          await n(org, as, "delete from app.connect_session_cards where request_id = $1", [request]),
          `${who} delete`,
        ).toBe(0);
        // Nobody writes one in the asker's name, nor a call against their day.
        await expect(
          n(
            org,
            as,
            "insert into app.connect_session_cards (request_id, organization_id, work_session_id, asker_user_id, widget, state, service) values ($1, $2, $3, $4, 'choice', 'idle', 'CRM')",
            [request, A, session, asker],
          ),
          `${who} insert`,
        ).rejects.toThrow(/row-level security/);
        await expect(
          n(
            org,
            as,
            "insert into app.connect_work_calls (organization_id, user_id, work_session_id, prompt_id, tool) values ($1, $2, $3, $3, 'connect')",
            [A, asker, session],
          ),
          `${who} call`,
        ).rejects.toThrow(/row-level security/);
      }
      expect(
        await n(A, asker, "update app.connect_session_cards set state = 'done' where request_id = $1", [
          request,
        ]),
      ).toBe(1);
      // Even in their own name, someone outside the session puts no card in it.
      await expect(
        n(
          A,
          outsider,
          "insert into app.connect_session_cards (request_id, organization_id, work_session_id, asker_user_id, widget, state, service) values ($1, $2, $3, $4, 'choice', 'idle', 'CRM')",
          [randomUUID(), A, session, outsider],
        ),
      ).rejects.toThrow(/row-level security/);
      // Who asked and lost the session since keeps the coarse copy of their own request: its last state still lands there.
      const lost = randomUUID();
      await migrator.query(
        `insert into app.connect_requests (id, organization_id, asker_user_id, work_session_id, prompt_id, idempotency_key, intent, station, widget, state, service)
         select $1, organization_id, $2, work_session_id, prompt_id, idempotency_key, 'connect', 6, 'sign_in', 'pending', 'CRM' from app.connect_requests where id = $3`,
        [lost, outsider, request],
      );
      await migrator.query(
        "insert into app.connect_session_cards (request_id, organization_id, work_session_id, asker_user_id, widget, state, service) values ($1, $2, $3, $4, 'sign_in', 'pending', 'CRM')",
        [lost, A, session, outsider],
      );
      expect(
        await n(A, outsider, "update app.connect_session_cards set state = 'done' where request_id = $1", [
          lost,
        ]),
      ).toBe(1);
      expect(await n(A, outsider, card, [request])).toBe(0);
      // A card says who asked and where as its request does, never otherwise.
      await expect(
        n(A, asker, "update app.connect_session_cards set asker_user_id = $2 where request_id = $1", [
          request,
          reader,
        ]),
      ).rejects.toThrow(/row-level security/);
      await expect(
        migrator.query("update app.connect_session_cards set asker_user_id = $2 where request_id = $1", [
          request,
          reader,
        ]),
      ).rejects.toThrow(/connect_session_cards_request_fk/);
      // The calls are append-only, and neither table is ever truncated.
      for (const stmt of [
        "update app.connect_work_calls set tool = 'connections'",
        "delete from app.connect_work_calls",
        "truncate app.connect_work_calls",
        "truncate app.connect_session_cards",
      ])
        await expect(n(A, asker, stmt, []), stmt).rejects.toThrow(/permission denied/);
    } finally {
      for (const id of [reader, outsider]) {
        await migrator.query("delete from app.org_members where organization_id = $1 and user_id = $2", [
          A,
          id,
        ]);
        await migrator.query("delete from auth.user where id = $1", [id]);
      }
    }
  });

  it("Phase 07.42: a connect request has exactly one kind of target (ADR-0117 §6)", async () => {
    const of = async (session: boolean) =>
      (
        await migrator.query(
          `select organization_id, asker_user_id, agent_id, turn_event_id, conversation_id, work_session_id, prompt_id, idempotency_key
             from app.connect_requests where organization_id = $1 and (work_session_id is not null) = $2`,
          [A, session],
        )
      ).rows[0] as Record<string, unknown>;
    const [chat, session] = [await of(false), await of(true)];
    const insert = (over: Record<string, unknown>) => {
      const row: Record<string, unknown> = {
        intent: "connect",
        station: 6,
        widget: "sign_in",
        state: "idle",
        service: "Notion",
        ...over,
      };
      const cols = Object.keys(row);
      return migrator.query(
        `insert into app.connect_requests (${cols.join(", ")}) values (${cols.map((_, i) => `$${i + 1}`).join(", ")})`,
        cols.map((c) => row[c]),
      );
    };
    const key = "e".repeat(64);
    await migrator.query("begin");
    try {
      await insert(chat);
      await insert({ ...session, idempotency_key: key });
      const { organization_id, asker_user_id } = chat;
      const nobody = { organization_id, asker_user_id };
      for (const [what, row, constraint] of [
        ["no target", nobody, "connect_requests_target_ck"],
        [
          "both targets",
          {
            ...chat,
            work_session_id: session.work_session_id,
            prompt_id: session.prompt_id,
            idempotency_key: key,
          },
          "connect_requests_target_ck",
        ],
        ["a chat without its turn", { ...chat, turn_event_id: null }, "connect_requests_target_ck"],
        ["a session without its prompt", { ...session, prompt_id: null }, "connect_requests_target_ck"],
        ["a session without a key", { ...session, idempotency_key: null }, "connect_requests_target_ck"],
        [
          "a session card in a chat",
          { ...session, card_message_id: randomUUID() },
          "connect_requests_target_ck",
        ],
        [
          "a session card in a thread",
          { ...session, thread_root_id: randomUUID() },
          "connect_requests_target_ck",
        ],
        ["an account choice", { ...session, intent: "account_choice" }, "connect_requests_target_ck"],
        ["a key that is no hash", { ...session, idempotency_key: "k" }, "connect_requests_hashes_ck"],
        ["the same key again", { ...session, idempotency_key: key }, "connect_requests_session_key_uq"],
        [
          "another organization's session",
          { ...session, idempotency_key: "f".repeat(64), work_session_id: randomUUID() },
          "connect_requests_(session|prompt)_fk",
        ],
      ] as const) {
        await migrator.query("savepoint s");
        await expect(insert(row), what).rejects.toThrow(new RegExp(constraint));
        await migrator.query("rollback to savepoint s");
      }
    } finally {
      await migrator.query("rollback");
    }
  });

  it("Phase 07.26: onboarding, imports and proposals are org-scoped, forced and seeded; owner tables strict; proposals the proposer's; never truncated (D-02, D-20, D-38, D-39, D-58; bot accounts: the 07.40 check)", async () => {
    const scoped = new Map((await orgScopedTables()).map((t) => [t.tbl, t]));
    const ownerColumn = (tbl: string) =>
      tbl === "app.connector_proposals" ? "proposer_user_id" : "owner_user_id";
    const OWNER_TABLES = ["app.agent_onboarding", "app.assistant_imports", "app.assistant_import_files"];
    /** The seeded member of `org` (the owner, proposer and connector of every seeded 07.26 row). */
    const memberOf = async (org: string) =>
      (
        await migrator.query("select owner_user_id from app.agent_onboarding where organization_id = $1", [
          org,
        ])
      ).rows[0].owner_user_id as string;
    const members = { [A]: await memberOf(A), [B]: await memberOf(B) };
    const count = (org: string, tbl: string, as: string | null, where = "true", values: unknown[] = []) =>
      inTenant(
        org,
        async () =>
          (await app.query(`select count(*)::int as n from ${tbl} where ${where}`, values)).rows[0]
            .n as number,
        as,
      );
    for (const tbl of BOOTSTRAP_TABLES) {
      const name = tbl.slice("app.".length);
      const expected = OWNER_TABLES.includes(tbl)
        ? [
            { policyname: `${name}_owner_only`, permissive: "PERMISSIVE", cmd: "ALL" },
            { policyname: `${name}_owner_restrict`, permissive: "RESTRICTIVE", cmd: "ALL" },
          ]
        : tbl === "app.connector_proposals"
          ? [{ policyname: "connector_proposals_proposer_only", permissive: "RESTRICTIVE", cmd: "ALL" }]
          : [];
      expect(scoped.get(tbl), tbl).toMatchObject({ rls: true, force: true, policies: expected.length + 1 });
      const policies = await migrator.query(
        "select policyname, permissive, cmd from pg_policies where schemaname = 'app' and tablename = $1 order by policyname",
        [name],
      );
      expect(policies.rows, `${tbl} policies`).toEqual([
        ...expected,
        { policyname: "tenant_isolation", permissive: "PERMISSIVE", cmd: "ALL" },
      ]);
      for (const org of [A, B]) {
        const seeded = await migrator.query(
          `select count(*)::int as n from ${tbl} where organization_id = $1`,
          [org],
        );
        expect(seeded.rows[0].n, `${tbl} seeded for ${org}`).toBe(1);
        // The owner (proposer, connector) reads their own row in their tenant.
        expect(await count(org, tbl, members[org] as string), `${tbl} own row in ${org}`).toBe(1);
      }
      // B reads none of A's rows, with or without a user, and with A's own user id; it changes none either.
      for (const as of [null, members[B] as string, members[A] as string]) {
        expect(
          await count(B, tbl, as, "organization_id = $1", [A]),
          `${tbl} cross-tenant select as ${as ?? "user-less"}`,
        ).toBe(0);
        const changed = await inTenant(
          B,
          () => app.query(`delete from ${tbl} where organization_id = $1`, [A]).then((r) => r.rowCount),
          as,
        );
        expect(changed, `${tbl} cross-tenant delete as ${as ?? "user-less"}`).toBe(0);
      }
      // Inside A: every table here is its owner's alone (another member, an admin and a user-less session read 0).
      for (const as of [null, randomUUID()]) {
        expect(await count(A, tbl, as), `${tbl} in A as ${as ? "another member" : "user-less"}`).toBe(0);
      }
      // Another member cannot take the row over or write one in the owner's name.
      const other = randomUUID();
      const moved = await inTenant(
        A,
        () =>
          app
            .query(`update ${tbl} set ${ownerColumn(tbl)} = $1 where organization_id = $2`, [other, A])
            .then((r) => r.rowCount),
        other,
      );
      expect(moved, `${tbl} update as another member`).toBe(0);
      await expect(
        inTenant(A, () => app.query(`truncate ${tbl} cascade`), members[A]),
        `truncate ${tbl}`,
      ).rejects.toThrow(/permission denied/);
    }
    // A member who is not the proposer cannot propose in the proposer's name.
    await expect(
      inTenant(
        A,
        () =>
          app.query(
            "insert into app.connector_proposals (organization_id, proposer_user_id, url, url_key, source, expires_at) values ($1, $2, 'https://x.example/mcp', 'https://x.example/mcp', 'url', now() + interval '1 day')",
            [A, members[A]],
          ),
        randomUUID(),
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it("07.44 stores the API draft outcome privately and only projects the update receipt", async () => {
    const [row] = (
      await migrator.query(
        "select request_id,asker_user_id from app.connect_session_cards where organization_id=$1",
        [A],
      )
    ).rows;
    const params = [row.request_id];
    await inTenant(
      A,
      async () => {
        for (const outcome of ["has_api", "updated"]) {
          expect(
            (
              await app.query("update app.connect_requests set outcome=$2 where id=$1", [
                row.request_id,
                outcome,
              ])
            ).rowCount,
          ).toBe(1);
        }
        expect(
          (
            await app.query(
              "update app.connect_session_cards set outcome='updated',change='update' where request_id=$1",
              params,
            )
          ).rowCount,
        ).toBe(1);
      },
      row.asker_user_id,
    );
    await expect(
      inTenant(
        A,
        () => app.query("update app.connect_session_cards set outcome='has_api' where request_id=$1", params),
        row.asker_user_id,
      ),
    ).rejects.toThrow(/connect_session_cards_outcome_ck/);
  });

  it("07.44 draft writes are owner-only and references never cross the tenant", async () => {
    const [row] = (
      await migrator.query("select * from app.api_connector_drafts where organization_id=$1", [A])
    ).rows;
    const { owner_user_id: owner, event_id: event, conversation_id: conversation } = row;
    const [own] = (
      await migrator.query("select server_id,id from app.api_connector_versions where organization_id=$1", [
        A,
      ])
    ).rows;
    const [other] = (
      await migrator.query("select server_id,id from app.api_connector_versions where organization_id=$1", [
        B,
      ])
    ).rows;
    const request = (
      await migrator.query("select id from app.connect_requests where organization_id=$1 limit 1", [B])
    ).rows[0].id;
    const create = (as: string | null, refs: { server?: string; version?: string; request?: string } = {}) =>
      inTenant(
        A,
        () =>
          app.query(
            `insert into app.api_connector_drafts(organization_id,owner_user_id,event_id,conversation_id,payload,draft_sha256,source,outside_content,expires_at,server_id,base_version_id,connect_request_id)
      values($1,$2,$3,$4,'{}',$5,'{"kind":"manual","host":null}',false,now()+interval '14 days',$6,$7,$8)`,
            [
              A,
              owner,
              event,
              conversation,
              "b".repeat(64),
              refs.server ?? null,
              refs.version ?? null,
              refs.request ?? null,
            ],
          ),
        as,
      );
    expect((await create(owner, { server: own.server_id, version: own.id })).rowCount).toBe(1);
    await expect(create(owner, { request })).rejects.toMatchObject({
      code: "23503",
      constraint: "api_connector_drafts_request_fk",
    });
    await expect(create(owner, { server: other.server_id, version: other.id })).rejects.toMatchObject({
      code: "23503",
    });
    await expect(create(owner, { server: own.server_id, version: other.id })).rejects.toMatchObject({
      code: "23503",
      constraint: "api_connector_drafts_version_fk",
    });
    const rename = (as: string | null) =>
      inTenant(
        A,
        () => app.query("update app.api_connector_drafts set state='superseded' where id=$1", [row.id]),
        as,
      );
    expect((await rename(owner)).rowCount).toBe(1);
    for (const as of [null, randomUUID()]) {
      expect((await rename(as)).rowCount).toBe(0);
      await expect(create(as)).rejects.toThrow(/row-level security/);
    }
    await expect(
      inTenant(
        A,
        () =>
          app.query("update app.api_connector_drafts set owner_user_id=$1 where id=$2", [
            randomUUID(),
            row.id,
          ]),
        owner,
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it("Phase 07.27 and 07.44: skills and private drafts are org-scoped, forced and seeded; personal and owner rows strict", async () => {
    const scoped = new Map((await orgScopedTables()).map((t) => [t.tbl, t]));
    const OWNER_PAIR = [
      "app.api_connector_drafts",
      "app.skill_drafts",
      "app.skill_working_copies",
      "app.skill_working_files",
      "app.skill_imports",
      "app.skill_import_items",
      "app.skill_import_files",
      "app.skill_suggestion_dismissals",
    ];
    const SKILL_PRIVATE = [
      "app.skill_versions",
      "app.skill_files",
      "app.skill_shares",
      "app.skill_installs",
      "app.skill_reviews",
      "app.skill_uses",
    ];
    /** The seeded member of `org` (owner of the personal skill and of every owner row, recipient of the offer). */
    const memberOf = async (org: string) =>
      (await migrator.query("select owner_user_id from app.skills where organization_id = $1", [org])).rows[0]
        .owner_user_id as string;
    const members = { [A]: await memberOf(A), [B]: await memberOf(B) };
    const count = (org: string, tbl: string, as: string | null, where = "true", values: unknown[] = []) =>
      inTenant(
        org,
        async () =>
          (await app.query(`select count(*)::int as n from ${tbl} where ${where}`, values)).rows[0]
            .n as number,
        as,
      );
    expect(SKILL_TABLES).toHaveLength(17);
    for (const tbl of [...SKILL_TABLES, "app.api_connector_drafts"]) {
      const name = tbl.slice("app.".length);
      const expected = OWNER_PAIR.includes(tbl)
        ? [
            { policyname: `${name}_owner_only`, permissive: "PERMISSIVE", cmd: "ALL" },
            { policyname: `${name}_owner_restrict`, permissive: "RESTRICTIVE", cmd: "ALL" },
          ]
        : SKILL_PRIVATE.includes(tbl)
          ? [{ policyname: `${name}_skill_private`, permissive: "RESTRICTIVE", cmd: "ALL" }]
          : tbl === "app.skills"
            ? [{ policyname: "skills_personal_private", permissive: "RESTRICTIVE", cmd: "ALL" }]
            : tbl === "app.skill_share_offers"
              ? [{ policyname: "skill_share_offers_recipient", permissive: "RESTRICTIVE", cmd: "ALL" }]
              : [];
      expect(scoped.get(tbl), tbl).toMatchObject({ rls: true, force: true, policies: expected.length + 1 });
      const policies = await migrator.query(
        "select policyname, permissive, cmd from pg_policies where schemaname = 'app' and tablename = $1 order by policyname",
        [name],
      );
      expect(policies.rows, `${tbl} policies`).toEqual(
        [...expected, { policyname: "tenant_isolation", permissive: "PERMISSIVE", cmd: "ALL" }].sort(
          (x, y) => (x.policyname < y.policyname ? -1 : 1),
        ),
      );
      for (const org of [A, B]) {
        const seeded = await migrator.query(
          `select count(*)::int as n from ${tbl} where organization_id = $1`,
          [org],
        );
        expect(seeded.rows[0].n, `${tbl} seeded for ${org}`).toBe(1);
        // The member reads their own row (their skill's rows, their offer) in their tenant.
        expect(await count(org, tbl, members[org] as string), `${tbl} own row in ${org}`).toBe(1);
      }
      // B reads none of A's rows as its member (an admin), user-less, or with A's own user id; it changes none either.
      for (const as of [null, members[B] as string, members[A] as string]) {
        expect(
          await count(B, tbl, as, "organization_id = $1", [A]),
          `${tbl} cross-tenant select as ${as ?? "user-less"}`,
        ).toBe(0);
        const changed = await inTenant(
          B,
          () => app.query(`delete from ${tbl} where organization_id = $1`, [A]).then((r) => r.rowCount),
          as,
        );
        expect(changed, `${tbl} cross-tenant delete as ${as ?? "user-less"}`).toBe(0);
      }
      // Inside A: the strict tables are the member's alone (a user-less session and anyone else read 0); bundles and
      // compactions are read by the tenant.
      const strict = OWNER_PAIR.includes(tbl) || SKILL_STRICT_TABLES.includes(tbl);
      for (const as of [null, randomUUID()]) {
        expect(await count(A, tbl, as), `${tbl} in A as ${as ? "another person" : "user-less"}`).toBe(
          strict ? 0 : 1,
        );
      }
      if (strict) {
        const other = randomUUID();
        const moved = await inTenant(
          A,
          () =>
            app
              .query(`update ${tbl} set organization_id = organization_id where organization_id = $1`, [A])
              .then((r) => r.rowCount),
          other,
        );
        expect(moved, `${tbl} update as another person`).toBe(0);
      }
      await expect(
        inTenant(A, () => app.query(`truncate ${tbl} cascade`), members[A]),
        `truncate ${tbl}`,
      ).rejects.toThrow(/permission denied/);
    }
    // Nobody creates a personal skill in someone else's name.
    await expect(
      inTenant(
        A,
        () =>
          app.query(
            "insert into app.skills (organization_id, owner_user_id, scope, name, title) values ($1, $2, 'personal', 'taken-over', 'Taken over')",
            [A, members[A]],
          ),
        randomUUID(),
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it("Phase 07.45: catalog skills are owner-less company rows bound by checks; dismissals are their person's alone; the catalog lister answers ids only", async () => {
    const member = (
      await migrator.query("select owner_user_id from app.skills where organization_id = $1", [A])
    ).rows[0].owner_user_id as string;
    const unit = (
      await migrator.query("select id from app.org_units where organization_id = $1 limit 1", [A])
    ).rows[0].id as string;
    const sha = "c".repeat(64);
    /** Runs `fn` on the migrator in a transaction that is always rolled back (the seeded counts stay as they are). */
    const rolledBack = async <T>(fn: () => Promise<T>): Promise<T> => {
      await migrator.query("begin");
      try {
        return await fn();
      } finally {
        await migrator.query("rollback");
      }
    };
    const skillRow = (p: {
      owner: string | null;
      key: string | null;
      keySha?: string | null;
      scope?: string;
      unitId?: string | null;
      name?: string;
    }) =>
      migrator.query(
        "insert into app.skills (organization_id, owner_user_id, scope, scope_unit_id, name, title, catalog_key, catalog_sha256) values ($1, $2, $3, $4, $5, 'Meeting notes', $6, $7) returning id",
        [
          A,
          p.owner,
          p.scope ?? "org",
          p.unitId ?? null,
          p.name ?? "meeting-notes",
          p.key,
          p.keySha === undefined ? (p.key === null ? null : sha) : p.keySha,
        ],
      );
    const refused = (fn: () => Promise<unknown>, pattern: RegExp) =>
      expect(rolledBack(fn)).rejects.toThrow(pattern);

    // Owner null exactly when the row is a catalog row; a catalog row is a company row without a unit, with its hash.
    await refused(() => skillRow({ owner: null, key: null }), /skills_catalog_owner_check/);
    await refused(() => skillRow({ owner: member, key: "meeting-notes" }), /skills_catalog_owner_check/);
    await refused(
      () => skillRow({ owner: null, key: "meeting-notes", scope: "personal" }),
      /skills_catalog_scope_check/,
    );
    await refused(
      () => skillRow({ owner: null, key: "meeting-notes", scope: "unit", unitId: unit }),
      /skills_catalog_scope_check/,
    );
    await refused(
      () => skillRow({ owner: null, key: "meeting-notes", keySha: null }),
      /skills_catalog_sha_check/,
    );
    await refused(() => skillRow({ owner: member, key: null, keySha: sha }), /skills_catalog_sha_check/);
    await refused(
      () => skillRow({ owner: null, key: "meeting-notes", keySha: "XYZ" }),
      /skills_catalog_sha_check/,
    );

    // An own company skill and the catalog row of the same name coexist; one catalog row per key and organization.
    await rolledBack(async () => {
      await skillRow({ owner: member, key: null });
      const catalog = (await skillRow({ owner: null, key: "meeting-notes" })).rows[0].id as string;
      // Only catalog versions are author-less, and a catalog version has no author.
      const version = (author: string | null, origin: string, seq: number) =>
        migrator.query(
          "insert into app.skill_versions (organization_id, skill_id, seq, semver, manifest_sha256, author_user_id, origin) values ($1, $2, $3, '1.0.0', $4, $5, $6)",
          [A, catalog, seq, String(seq).repeat(64).slice(0, 64), author, origin],
        );
      await migrator.query("savepoint v");
      await expect(version(null, "editor", 1)).rejects.toThrow(/skill_versions_catalog_author_check/);
      await migrator.query("rollback to savepoint v");
      await expect(version(member, "catalog", 1)).rejects.toThrow(/skill_versions_catalog_author_check/);
      await migrator.query("rollback to savepoint v");
      expect((await version(null, "catalog", 1)).rowCount).toBe(1);
      await expect(skillRow({ owner: null, key: "meeting-notes", name: "meeting-notes-2" })).rejects.toThrow(
        /skills_catalog_key_uq/,
      );
    });

    // Dismissals: exactly one of a skill or a pack, once per person each.
    const skill = (await migrator.query("select id from app.skills where organization_id = $1", [A])).rows[0]
      .id as string;
    const dismiss = (user: string, skillId: string | null, packKey: string | null) =>
      migrator.query(
        "insert into app.skill_suggestion_dismissals (organization_id, user_id, skill_id, pack_key) values ($1, $2, $3, $4)",
        [A, user, skillId, packKey],
      );
    await refused(() => dismiss(member, skill, "everyday-work"), /skill_suggestion_dismissals_one_check/);
    await refused(() => dismiss(member, null, null), /skill_suggestion_dismissals_one_check/);
    await refused(() => dismiss(member, null, "Not A Pack"), /skill_suggestion_dismissals_pack_check/);
    await refused(() => dismiss(member, skill, null), /skill_suggestion_dismissals_skill_uq/);
    await refused(async () => {
      await dismiss(member, null, "everyday-work");
      await dismiss(member, null, "everyday-work");
    }, /skill_suggestion_dismissals_pack_uq/);

    // Ana (the seeded member) never reads nor writes Mia's dismissals; neither does a user-less session or B.
    const mia = randomUUID();
    await dismiss(mia, null, "everyday-work");
    try {
      const count = (org: string, as: string | null) =>
        inTenant(
          org,
          async () =>
            (
              await app.query(
                "select count(*)::int as n from app.skill_suggestion_dismissals where organization_id = $1 and user_id = $2",
                [A, mia],
              )
            ).rows[0].n as number,
          as,
        );
      expect(await count(A, mia)).toBe(1);
      expect(await count(A, member)).toBe(0);
      expect(await count(A, null)).toBe(0);
      expect(await count(B, mia)).toBe(0);
      await expect(
        inTenant(
          A,
          () =>
            app.query(
              "insert into app.skill_suggestion_dismissals (organization_id, user_id, pack_key) values ($1, $2, 'sales')",
              [A, mia],
            ),
          member,
        ),
      ).rejects.toThrow(/row-level security/);
    } finally {
      await migrator.query("delete from app.skill_suggestion_dismissals where user_id = $1", [mia]);
    }

    // The catalog lister: organization ids only, keyset pages, callable by the app role outside any tenant.
    const page = await app.query("select * from app.skill_catalog_orgs(null, 500)");
    expect(page.fields.map((f) => f.name)).toEqual(["organization_id"]);
    const ids = page.rows.map((r) => r.organization_id as string);
    expect(ids).toEqual(expect.arrayContaining([A, B]));
    expect([...ids].sort()).toEqual(ids);
    const first = (await app.query("select organization_id from app.skill_catalog_orgs(null, 1)")).rows;
    expect(first).toEqual([{ organization_id: ids[0] }]);
    const rest = (await app.query("select organization_id from app.skill_catalog_orgs($1, 500)", [ids[0]]))
      .rows;
    expect(rest.map((r) => r.organization_id)).toEqual(ids.slice(1));
  });

  it("Phase 07.18: the account pool tables are org-scoped, forced, seeded, invisible across tenants and never truncated by the app role (D-03, D-13)", async () => {
    const scoped = new Map((await orgScopedTables()).map((t) => [t.tbl, t]));
    for (const tbl of ACCOUNT_POOL_TABLES) {
      expect(scoped.get(tbl), tbl).toMatchObject({ rls: true, force: true, policies: 1 });
      for (const org of [A, B]) {
        const own = await inTenant(org, () => app.query(`select count(*)::int as n from ${tbl}`));
        expect(own.rows[0].n, `${tbl} seeded for ${org}`).toBeGreaterThan(0);
      }
      const cross = await inTenant(A, () =>
        app.query(`select count(*)::int as n from ${tbl} where organization_id = $1`, [B]),
      );
      expect(cross.rows[0].n, `${tbl} cross-tenant select`).toBe(0);
      await expect(
        inTenant(A, () => app.query(`truncate ${tbl}`)),
        `truncate ${tbl}`,
      ).rejects.toThrow(/permission denied/);
    }
  });

  it("Phase 07.19: the HR tables are org-scoped, forced, seeded, invisible and unwritable across tenants with or without the HR lens, and never truncated (D-24, D-40)", async () => {
    const scoped = new Map((await orgScopedTables()).map((t) => [t.tbl, t]));
    const lens = () => app.query("select set_config('app.hr_lens', 'manage', true)");
    const memberOf = async (org: string) =>
      (await migrator.query("select user_id from app.hr_people where organization_id = $1", [org])).rows[0]
        .user_id as string;
    const userA = await memberOf(A);
    const userB = await memberOf(B);
    for (const tbl of HR_TABLES) {
      // The tenant policy plus at least one RESTRICTIVE HR policy.
      expect(scoped.get(tbl), tbl).toMatchObject({ rls: true, force: true });
      expect(scoped.get(tbl)?.policies, tbl).toBeGreaterThan(1);
      for (const org of [A, B]) {
        const own = await inTenant(org, () => app.query(`select count(*)::int as n from ${tbl}`));
        expect(own.rows[0].n, `${tbl} seeded for ${org}`).toBeGreaterThan(0);
      }
      // Another tenant reads none of A's rows: user-less, and as its own manager through the lens.
      const crossUserless = await inTenant(B, () =>
        app.query(`select count(*)::int as n from ${tbl} where organization_id = $1`, [A]),
      );
      expect(crossUserless.rows[0].n, `${tbl} cross-tenant select (user-less)`).toBe(0);
      const crossLens = await inTenant(
        B,
        async () => {
          await lens();
          return app.query(`select count(*)::int as n from ${tbl} where organization_id = $1`, [A]);
        },
        userB,
      );
      expect(crossLens.rows[0].n, `${tbl} cross-tenant select (lens)`).toBe(0);
      await expect(
        inTenant(A, () => app.query(`truncate ${tbl}`)),
        `truncate ${tbl}`,
      ).rejects.toThrow(/permission denied/);
    }
    // Writing with A's organization id from B fails even through the lens.
    await expect(
      inTenant(
        B,
        async () => {
          await lens();
          return app.query(
            "insert into app.hr_people (organization_id, display_name, start_date) values ($1, 'Person B9', '2026-01-01')",
            [A],
          );
        },
        userB,
      ),
    ).rejects.toThrow(/row-level security/);
    // 07.20: nor a clock event or a calendar, user-less or through the lens.
    const personA = (await migrator.query("select id from app.hr_people where organization_id = $1", [A]))
      .rows[0].id as string;
    for (const user of [undefined, userB]) {
      for (const [stmt, values] of [
        [
          "insert into app.hr_time_events (organization_id, person_id, kind, local_date, source) values ($1, $2, 'clock_in', '2026-12-02', 'agent')",
          [A, personA],
        ],
        ["insert into app.hr_calendars (organization_id, name) values ($1, 'Calendar X')", [A]],
        // 07.21: nor a profile version, an import, a template or an agenda run.
        [
          "insert into app.hr_person_profile (organization_id, person_id, values, state, via) values ($1, $2, '{}', 'confirmed', 'manager')",
          [A, personA],
        ],
        [
          "insert into app.hr_imports (organization_id, source, file_sha256) values ($1, 'direct', $2)",
          [A, "f".repeat(64)],
        ],
        [
          "insert into app.hr_import_templates (organization_id, name, mapping) values ($1, 'Template X', '{}')",
          [A],
        ],
        [
          "insert into app.hr_agenda_runs (organization_id, kind, ref) values ($1, 'no_agent', 'no_agent:2026-12')",
          [A],
        ],
      ] as const) {
        await expect(
          inTenant(
            B,
            async () => {
              if (user) await lens();
              return app.query(stmt, [...values]);
            },
            user,
          ),
          `${stmt} as ${user ?? "user-less"}`,
        ).rejects.toThrow(/row-level security/);
      }
    }
    // In its own tenant the seeded member reads their person but no month without the lens; with it, every month.
    const own = await inTenant(
      A,
      async () => ({
        people: (await app.query("select count(*)::int as n from app.hr_people")).rows[0].n,
        months: (await app.query("select count(*)::int as n from app.hr_months")).rows[0].n,
      }),
      userA,
    );
    expect(own).toEqual({ people: 1, months: 0 });
    const managed = await inTenant(
      A,
      async () => {
        await lens();
        return (await app.query("select count(*)::int as n from app.hr_months")).rows[0].n;
      },
      userA,
    );
    expect(managed).toBe(1);
  });

  it("Phase 07.11 schema constraints: the update history is org-scoped and checked, the policy level too (D-02, D-06, PD-04)", async () => {
    const tbl = "app.device_runtime_updates";
    const scoped = new Map((await orgScopedTables()).map((t) => [t.tbl, t]));
    expect(scoped.get(tbl), tbl).toMatchObject({ rls: true, force: true, policies: 1 });
    const seeded = async (org: string) =>
      (
        await migrator.query(
          "select u.device_id as device, u.run_id as run, d.owner_user_id as user from app.device_runtime_updates u join app.devices d on d.id = u.device_id where u.organization_id = $1",
          [org],
        )
      ).rows[0] as { device: string; run: string; user: string };
    const a = await seeded(A);
    const b = await seeded(B);

    // Tenant isolation as the app role: B reads none of A's history and cannot write a row for A's device.
    expect(
      (
        await inTenant(A, () =>
          app.query(`select count(*)::int as n from ${tbl} where device_id = $1`, [a.device]),
        )
      ).rows[0].n,
    ).toBe(1);
    expect(
      (
        await inTenant(B, () =>
          app.query(`select count(*)::int as n from ${tbl} where device_id = $1`, [a.device]),
        )
      ).rows[0].n,
    ).toBe(0);
    await expect(
      inTenant(B, () =>
        app.query(
          `insert into ${tbl} (organization_id, device_id, runtime, trigger, state) values ($1, $2, 'codex', 'manual', 'requested')`,
          [A, a.device],
        ),
      ),
    ).rejects.toThrow(/row-level security/);
    // Inside its own tenant, B naming A's device finds no parent: the device reference carries the organization.
    await expect(
      inTenant(B, () =>
        app.query(
          `insert into ${tbl} (organization_id, device_id, runtime, trigger, state) values ($1, $2, 'codex', 'manual', 'requested')`,
          [B, a.device],
        ),
      ),
    ).rejects.toThrow(/device_runtime_updates_device_fk/);

    /** Each check runs in its own migrator transaction that is rolled back, so the seeds stay as they are. */
    const rolledBack = async <T>(fn: () => Promise<T>): Promise<T> => {
      await migrator.query("begin");
      try {
        return await fn();
      } finally {
        await migrator.query("rollback");
      }
    };
    const m = (text: string, values: unknown[]) => migrator.query(text, values);
    const request = (device = a.device, runtime = "claude-code", org = A) =>
      m(
        `insert into ${tbl} (organization_id, device_id, runtime, trigger, requested_by, state, requested_at) values ($1, $2, $3, 'manual', $4, 'requested', now()) returning id`,
        [org, device, runtime, a.user],
      );

    // One pending "Update now" per device and runtime; the other runtime and an expired request leave the slot free.
    await expect(
      rolledBack(async () => {
        await request();
        return request();
      }),
    ).rejects.toThrow(/device_runtime_updates_requested_uq/);
    const freed = await rolledBack(async () => {
      const first = (await request()).rows[0].id as string;
      await request(a.device, "codex");
      await m(`update ${tbl} set state = 'expired' where id = $1`, [first]);
      return (await request()).rowCount;
    });
    expect(freed).toBe(1);

    // A replayed run id on the same device is refused.
    await expect(
      m(
        `insert into ${tbl} (organization_id, device_id, runtime, run_id, trigger, state) values ($1, $2, 'claude-code', $3, 'automatic', 'started')`,
        [A, a.device, a.run],
      ),
    ).rejects.toThrow(/device_runtime_updates_run_uq/);

    // Closed vocabularies and bounded text.
    const bad: Array<[Record<string, unknown>, RegExp]> = [
      [{ runtime: "opencode" }, /device_runtime_updates_runtime_ck/],
      [{ trigger: "cron" }, /device_runtime_updates_trigger_ck/],
      [{ state: "queued" }, /device_runtime_updates_state_ck/],
      [{ output: "x".repeat(4097) }, /device_runtime_updates_output_len_ck/],
      [{ error: "x".repeat(501) }, /device_runtime_updates_error_len_ck/],
    ];
    for (const [patch, ck] of bad) {
      const row = {
        runtime: "codex",
        trigger: "automatic",
        state: "started",
        output: null,
        error: null,
        ...patch,
      };
      await expect(
        m(
          `insert into ${tbl} (organization_id, device_id, runtime, trigger, state, output, error) values ($1, $2, $3, $4, $5, $6, $7)`,
          [A, a.device, row.runtime, row.trigger, row.state, row.output, row.error],
        ),
        JSON.stringify(Object.keys(patch)),
      ).rejects.toThrow(ck);
    }
    // At the limits it is accepted.
    const atLimit = await rolledBack(() =>
      m(
        `insert into ${tbl} (organization_id, device_id, runtime, trigger, state, output, error) values ($1, $2, 'codex', 'local', 'failed', $3, $4)`,
        [A, a.device, "x".repeat(4096), "x".repeat(500)],
      ).then((r) => r.rowCount),
    );
    expect(atLimit).toBe(1);

    // A row of org A naming org B's device fails the composite foreign key, even for the migrator.
    await expect(request(b.device)).rejects.toThrow(/device_runtime_updates_device_fk/);

    // Deleting a device deletes its history.
    const cascade = await rolledBack(async () => {
      const device = randomUUID();
      await m(
        "insert into app.devices (id, organization_id, owner_user_id, name, platform, token_hash) values ($1, $2, $3, 'spare', 'linux', $4)",
        [device, A, a.user, `dev-${device}`],
      );
      await request(device);
      const count = async () =>
        (await m(`select count(*)::int as n from ${tbl} where device_id = $1`, [device])).rows[0].n as number;
      const before = await count();
      await m("delete from app.devices where id = $1", [device]);
      return [before, await count()];
    });
    expect(cascade).toEqual([1, 0]);

    // The organization's level is checked and defaults to automatic; a device's snapshot starts empty.
    const defaults = await migrator.query(
      "select p.runtime_updates, d.runtime_maintenance from app.work_zone_policies p join app.devices d on d.organization_id = p.organization_id where d.id = $1",
      [a.device],
    );
    expect(defaults.rows[0]).toEqual({ runtime_updates: "automatic", runtime_maintenance: null });
    await expect(
      m("update app.work_zone_policies set runtime_updates = 'sometimes' where organization_id = $1", [A]),
    ).rejects.toThrow(/work_zone_policies_runtime_updates_ck/);
    for (const ok of ["automatic", "notify", "off"]) {
      const n = await rolledBack(() =>
        m("update app.work_zone_policies set runtime_updates = $2 where organization_id = $1", [A, ok]).then(
          (r) => r.rowCount,
        ),
      );
      expect(n, ok).toBe(1);
    }
  });

  it("Phase 4: accent-insensitive Spanish search, a stored tsvector and the search indexes", async () => {
    const match = await migrator.query(
      "select to_tsvector('app.ocw_es', 'migración') @@ websearch_to_tsquery('app.ocw_es', 'migracion') as ok",
    );
    expect(match.rows[0].ok).toBe(true);
    const english = await migrator.query(
      "select to_tsvector('app.ocw_en', 'Deploying migrations') @@ websearch_to_tsquery('app.ocw_en', 'deploy migration') as ok",
    );
    expect(english.rows[0].ok).toBe(true);
    const tsv = await inTenant(A, () =>
      app.query("select search_tsv::text as tsv from app.messages where body = 'hi' limit 1"),
    );
    expect(tsv.rows[0].tsv).toContain("hi");
    // Written by the app role on insert (generated column), searchable within the tenant.
    const found = await inTenant(A, async () => {
      const conv = (await app.query("select id from app.conversations where kind = 'channel' limit 1"))
        .rows[0].id;
      await app.query(
        "insert into app.messages (organization_id, conversation_id, seq, author_kind, body) values ($1, $2, 99, 'system', 'Revisión de la autenticación')",
        [A, conv],
      );
      return app.query(
        "select count(*)::int as n from app.messages where search_tsv @@ (websearch_to_tsquery('app.ocw_simple', $1) || websearch_to_tsquery('app.ocw_es', $1) || websearch_to_tsquery('app.ocw_en', $1))",
        ["autenticacion"],
      );
    });
    expect(found.rows[0].n).toBe(1);
    const idx = await migrator.query(
      "select indexname from pg_indexes where schemaname = 'app' and indexname = any($1) order by 1",
      [["messages_search_gin", "org_members_name_trgm", "conversations_name_trgm", "agents_name_trgm"]],
    );
    expect(idx.rows.map((r) => r.indexname)).toEqual([
      "agents_name_trgm",
      "conversations_name_trgm",
      "messages_search_gin",
      "org_members_name_trgm",
    ]);
    const group = await migrator.query(
      "select indexdef from pg_indexes where schemaname = 'app' and indexname = 'conversations_org_group_key_uq'",
    );
    expect(group.rows[0].indexdef).toMatch(/WHERE \(kind = 'group'::text\)/);
  });

  it("app role is denied on schema auth", async () => {
    await expect(app.query("select * from auth.user")).rejects.toThrow(/permission denied/);
    await expect(app.query("select * from auth.session")).rejects.toThrow(/permission denied/);
  });

  it("survives Postgres dropping an idle pooled connection (no crash, next query reconnects)", async () => {
    const errors: Error[] = [];
    const db: TenantDb = createTenantDb(tdb.appUrl, { max: 1, onIdleError: (e) => errors.push(e) });
    try {
      const pid = (await db.pool.query("select pg_backend_pid() as pid")).rows[0].pid as number;
      const su = new pg.Client({ connectionString: tdb.superuserUrl });
      await su.connect();
      try {
        await su.query("select pg_terminate_backend($1)", [pid]);
      } finally {
        await su.end();
      }
      await expect.poll(() => errors.length).toBeGreaterThan(0);
      const n = await db.withTenant({ organizationId: A }, async (tx) => {
        const r = await tx.execute("select count(*)::int as n from app.conversations");
        return (r.rows[0] as { n: number }).n;
      });
      // channel + work-session conversation + the 3.1 DM + the Phase 6 AI chat + the 07.1 board + the 07.23 agent chat
      expect(n).toBe(6);
    } finally {
      await db.close();
    }
  });

  it("survives Postgres killing a connection that is checked out mid-transaction (no crash)", async () => {
    const errors: Error[] = [];
    const uncaught: unknown[] = [];
    const onUncaught = (e: unknown) => uncaught.push(e);
    process.on("uncaughtException", onUncaught);
    const db: TenantDb = createTenantDb(tdb.appUrl, { max: 1, onIdleError: (e) => errors.push(e) });
    try {
      const attempt = db.withTenant({ organizationId: A }, async (tx) => {
        const pid = ((await tx.execute("select pg_backend_pid() as pid")).rows[0] as { pid: number }).pid;
        const su = new pg.Client({ connectionString: tdb.superuserUrl });
        await su.connect();
        try {
          await su.query("select pg_terminate_backend($1)", [pid]);
        } finally {
          await su.end();
        }
        await new Promise((r) => setTimeout(r, 200));
        await tx.execute("select 1");
      });
      await expect(attempt).rejects.toThrow();
      await expect.poll(() => errors.length).toBeGreaterThan(0);
      expect(uncaught).toEqual([]);
      const n = await db.withTenant({ organizationId: A }, async (tx) => {
        const r = await tx.execute("select count(*)::int as n from app.conversations");
        return (r.rows[0] as { n: number }).n;
      });
      // channel + work-session conversation + the 3.1 DM + the Phase 6 AI chat + the 07.1 board + the 07.23 agent chat
      expect(n).toBe(6);
    } finally {
      process.off("uncaughtException", onUncaught);
      await db.close();
    }
  });

  it("withTenant scopes queries and does not leak context to the pooled connection", async () => {
    const db: TenantDb = createTenantDb(tdb.appUrl, { max: 1 });
    try {
      const n = await db.withTenant({ organizationId: A }, async (tx) => {
        const r = await tx.execute("select count(*)::int as n from app.conversations");
        return (r.rows[0] as { n: number }).n;
      });
      // channel + work-session conversation + the 3.1 DM + the Phase 6 AI chat + the 07.1 board + the 07.23 agent chat
      expect(n).toBe(6);
      // Same single pooled connection, no tenant context now.
      const after = await db.pool.query("select count(*)::int as n from app.conversations");
      expect(after.rows[0].n).toBe(0);

      const hooks: string[] = [];
      await expect(
        db.withTenant({ organizationId: A }, async (_tx, afterCommit) => {
          afterCommit(() => {
            hooks.push("ran");
          });
          throw new Error("boom");
        }),
      ).rejects.toThrow("boom");
      expect(hooks).toEqual([]);

      expect(db.lookups).not.toHaveProperty("deviceByTokenHash");
      const role = await db.pool.query(`
        select current_user as actor, rolbypassrls as elevated,
               to_regprocedure('app.lookup_device_token(text)') as obsolete, pg_backend_pid() as pid
          from pg_roles where rolname=current_user`);
      expect(role.rows).toEqual([
        { actor: "ocw_app", elevated: false, obsolete: null, pid: expect.any(Number) },
      ]);
      // Keep this client for the reuse assertion. pool.query evicts the client on a SQL error.
      const client = await db.pool.connect();
      try {
        await expect(
          client.query("select * from app.lookup_device_token($1::text)", ["synthetic"]),
        ).rejects.toMatchObject({ code: "42883" });
      } finally {
        client.release();
      }
      for (const organizationId of [A, B]) {
        const rows = await db.withTenant(
          { organizationId },
          async (tx) => (await tx.execute("select distinct organization_id from app.devices")).rows,
        );
        expect(rows).toEqual([{ organization_id: organizationId }]);
      }
      const reused = await db.pool.query(
        "select pg_backend_pid() as pid, count(*)::int as n from app.devices",
      );
      expect(reused.rows).toEqual([{ pid: role.rows[0].pid, n: 0 }]);
    } finally {
      await db.close();
    }
  });
});
