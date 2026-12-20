import { randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";

export async function seedMiniAppTenant(m: pg.Client, org: string, user: string) {
  await m.query("insert into auth.organization(id,name,slug) values($1,'Mini apps',$2)", [org, org]);
  await m.query("insert into auth.user(id,name,email) values($1,'Author',$2)", [
    user,
    user + "@example.test",
  ]);
  await m.query(
    "insert into app.org_members(organization_id,user_id,display_name,role) values($1,$2,'Author','standard')",
    [org, user],
  );
}
/** Synthetic migration and policy fixtures. Real workflows use the API and the approval registry. */
export async function seedMiniAppTables(m: pg.Client, org: string, user: string, message?: string) {
  const app = randomUUID(),
    collection = randomUUID(),
    release = randomUUID();
  await m.query("insert into app.mini_apps(organization_id,id,created_by) values($1,$2,$3)", [
    org,
    app,
    user,
  ]);
  const q = (sql: string, ...v: string[]) => m.query(sql, [org, app, ...v]);
  const hash = () => randomBytes(32).toString("hex");
  const source = hash(),
    stage = randomUUID(),
    version = randomUUID(),
    approval = randomUUID(),
    review = randomUUID();
  const grant = randomUUID(),
    row = randomUUID(),
    inbox = randomUUID(),
    publicReview = randomUUID(),
    link = randomUUID(),
    attempt = hash();
  await q(
    "insert into app.mini_app_stages(organization_id,app_id,id,author_id,source_hash,bytes) values($1,$2,$3,$4,$5,26)",
    stage,
    user,
    source,
  );
  await q(
    "insert into app.mini_app_versions(organization_id,app_id,id,author_id,stage_id,source_hash,digest,schema_hash,binding_hash,manifest,view,bytes) values($1,$2,$3,$4,$5,$6,$7,$8,$9,'{}','[]',40)",
    version,
    user,
    stage,
    source,
    hash(),
    hash(),
    hash(),
  );
  await q(
    "insert into app.mini_app_drafts(organization_id,app_id,version_id,author_id,request_id,state) values($1,$2,$3,$4,$5,'published')",
    version,
    user,
    randomUUID(),
  );
  await m.query(
    "insert into app.approval_requests(organization_id,id,kind,mode,resource_type,resource_id,action_hash,requested_for_user_id,status,expires_at) values($1,$2,'mini_app.publish','server_apply','mini_app_review',$3,$4,$5,'applied',now()+interval '1 day')",
    [org, approval, review, hash(), user],
  );
  await q(
    "insert into app.mini_app_reviews(organization_id,app_id,id,version_id,requested_by,approval_id,kind,status,request,impact,plan_hash,policy_hash,data_revision,audience_revision,expires_at) values($1,$2,$3,$4,$5,$6,'publish','approved','{}','{}',$7,$8,0,0,now()+interval '1 day')",
    review,
    version,
    user,
    approval,
    hash(),
    hash(),
  );
  await q(
    "insert into app.mini_app_releases(organization_id,app_id,id,version_id,approval_id,published_by,generation) values($1,$2,$3,$4,$5,$6,1)",
    release,
    version,
    approval,
    user,
  );
  await q(
    "insert into app.mini_app_heads(organization_id,app_id,release_id,generation) values($1,$2,$3,1)",
    release,
  );
  await q(
    "insert into app.mini_app_collections(organization_id,app_id,id,source,mode) values($1,$2,$3,'documents','personal'),($1,$2,$4,'submissions','shared')",
    collection,
    inbox,
  );
  await q(
    "insert into app.mini_app_grants(organization_id,app_id,id,target_kind,target_id,granted_by) values($1,$2,$3,'person',$4,$4)",
    grant,
    user,
  );
  await q(
    "insert into app.mini_app_rights(organization_id,app_id,grant_id,collection_id,can_write,can_export,recipient) values($1,$2,$3,$4,true,false,false),($1,$2,$3,$5,false,false,true)",
    grant,
    collection,
    inbox,
  );
  await q(
    "insert into app.mini_app_documents(organization_id,app_id,collection_id,id,author_id,body,bytes) values($1,$2,$3,$4,$5,'{}',2)",
    collection,
    row,
    user,
  );
  await q(
    "insert into app.mini_app_retained(organization_id,app_id,collection_id,row_id,author_id,release_id,before,after,bytes) values($1,$2,$3,$4,$5,$6,'{}','{}',4)",
    collection,
    row,
    user,
    release,
  );
  await q(
    "insert into app.mini_app_mounts(organization_id,app_id,release_id,user_id,session_id,handle_hash,access_hash,audience_revision,expires_at) values($1,$2,$3,$4,$5,$6,$7,0,now()+interval '5 minutes')",
    release,
    user,
    randomUUID(),
    hash(),
    hash(),
  );
  await q(
    "insert into app.mini_app_cursors(organization_id,app_id,release_id,collection_id,user_id,handle_hash,query_hash,last_row_id,expires_at) values($1,$2,$3,$4,$5,$6,$7,$8,now()+interval '5 minutes')",
    release,
    collection,
    user,
    hash(),
    hash(),
    row,
  );
  await q(
    "insert into app.mini_app_receipts(organization_id,app_id,release_id,collection_id,user_id,actor_hash,request_id,operation_hash,row_id,version,expires_at) values($1,$2,$3,$4,$5,$6,$7,$8,$9,1,now()+interval '1 hour')",
    release,
    collection,
    user,
    hash(),
    randomUUID(),
    hash(),
    row,
  );
  await m.query(
    "insert into app.mini_app_policies(singleton,policy_hash,enabled) values(true,$1,true) on conflict do nothing",
    [hash()],
  );
  await q(
    "insert into app.mini_app_reviews(organization_id,app_id,id,version_id,requested_by,kind,status,request,impact,plan_hash,policy_hash,data_revision,audience_revision,expires_at) values($1,$2,$3,$4,$5,'public','approved','{}','{}',$6,$7,1,0,now()+interval '1 day')",
    publicReview,
    version,
    user,
    hash(),
    hash(),
  );
  await q(
    "insert into app.mini_app_snapshots(organization_id,app_id,review_id,release_id,collection_id,mode,payload,payload_hash,installation) values($1,$2,$3,$4,$5,'submit','{}',$6,1)",
    publicReview,
    release,
    inbox,
    hash(),
  );
  await q(
    "insert into app.mini_app_links(organization_id,app_id,id,review_id,release_id,collection_id,mode,handle_hash,activated_by,access_hash,audience_revision,expires_at) values($1,$2,$3,$4,$5,$6,'submit',$7,$8,$9,0,now()+interval '1 day')",
    link,
    publicReview,
    release,
    inbox,
    hash(),
    user,
    hash(),
  );
  await q(
    "insert into app.mini_app_attempts(organization_id,app_id,link_id,collection_id,attempt_hash,payload_hash,submitted_at,expires_at) values($1,$2,$3,$4,$5,$6,now(),now()+interval '1 hour')",
    link,
    inbox,
    attempt,
    hash(),
  );
  await q(
    "insert into app.mini_app_submissions(organization_id,app_id,link_id,collection_id,attempt_hash,body,bytes) values($1,$2,$3,$4,$5,'{}',2)",
    link,
    inbox,
    attempt,
  );
  if (message)
    await q(
      "insert into app.mini_app_cards(organization_id,app_id,message_id,version_id,release_id,kind) values($1,$2,$3,$4,$5,'mini_app')",
      message,
      version,
      release,
    );
  return { app, collection, release, message, version, stage, grant, row, approval, review, inbox };
}
