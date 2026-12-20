import { randomUUID } from "node:crypto";
import { WORK_SESSION_GRAINS as G, PostArtifactResultRequest, SessionArtifactLink } from "@ocw/contracts";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildApp } from "../../app";
import { TestClient } from "../../testing";
import { completionFixture } from "../../testing-artifacts";
import { eventually } from "../../testing-device";
import { postWorkCard } from "../chat";
import { reauthorizeArtifactLink } from "./artifact-links";

let fixture: Awaited<ReturnType<typeof completionFixture>>;
let setup: pg.Client;
beforeAll(async () => {
  fixture = await completionFixture();
  setup = new pg.Client({ connectionString: fixture.f.stack.db.superuserUrl });
  await setup.connect();
}, 180000);
afterAll(async () => {
  await setup?.end();
  await fixture?.f.close();
});
const base = () => `/api/v1/work-sessions/${fixture.f.sessionId}/artifacts`;
const links = (id: string) => `${base()}/${id}/links`;
const issue = (
  client: TestClient,
  id: string,
  action: "download" | "preview",
  origin?: { messageId: string; generation: string },
) => client.request("POST", links(id), { version: 1, action, ...(origin ? { origin } : {}) });

it("issues only action-specific application links for the exact file when the viewer has both grants", async () => {
  const { f } = fixture;
  const { artifactId } = await fixture.publish();
  const preview = await issue(f.preview.client, artifactId, "preview");
  expect(preview.status).toBe(200);
  expect((await issue(f.preview.client, artifactId, "download")).status).toBe(404);
  expect((await issue(f.owner.client, artifactId, "download")).status).toBe(404);
  expect((await issue(f.collaborator.client, artifactId, "download")).status).toBe(200);
}, 30000);

type Member = typeof fixture.f.owner;
type Action = "preview" | "download";
async function viewer(member: Member) {
  const who = fixture.f.actor(member);
  const login = await setup.query(
    "select id from auth.session where user_id=$1 and active_organization_id=$2 and expires_at>now() order by created_at desc limit 1",
    [member.userId, who.organizationId],
  );
  if (!login.rowCount) throw Error("Missing synthetic login");
  return { ...who, sessionId: String(login.rows[0].id) };
}
async function authorize(member: Member, token: string, action: Action, sessionId?: string) {
  const who = await viewer(member);
  const { deps } = fixture.f;
  return deps.core.db.withTenant({ ...who, sessionId: sessionId ?? who.sessionId }, (tx) =>
    reauthorizeArtifactLink(tx, deps, token, action),
  );
}
function readLink(res: Awaited<ReturnType<typeof issue>>) {
  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control")).toBe("private, no-store");
  expect(res.headers.get("referrer-policy")).toBe("no-referrer");
  const link = SessionArtifactLink.safeParse(res.body);
  if (!link.success) throw Error("Invalid artifact link response");
  const { url, expiresAt } = link.data;
  expect(Date.parse(expiresAt)).toBeGreaterThan(Date.now());
  expect(Date.parse(expiresAt)).toBeLessThanOrEqual(Date.now() + 60_000);
  return { token: url.split("?token=")[1]!, expiresAt };
}

it("accepts only one explicit result destination and no caller-provided authority", () => {
  const base = { operationId: randomUUID(), expectedArtifactVersion: 1 };
  const conversationId = randomUUID();
  const threadRootId = randomUUID();
  const parse = (destination: unknown) =>
    PostArtifactResultRequest.safeParse({ ...base, destination }).success;
  for (const destination of [
    { kind: "channel", conversationId },
    { kind: "thread", conversationId, threadRootId },
    { kind: "ai_origin" },
  ]) {
    expect(parse(destination)).toBe(true);
    expect(PostArtifactResultRequest.safeParse({ ...base, destination, actorId: randomUUID() }).success).toBe(
      false,
    );
    expect(
      PostArtifactResultRequest.safeParse({ ...base, destination, expectedArtifactVersion: 0 }).success,
    ).toBe(false);
  }
  for (const destination of [
    { kind: "channel", conversationId, threadRootId },
    { kind: "thread", conversationId },
    { kind: "ai_origin", conversationId },
    { kind: "ai_chat", conversationId },
    { kind: "channel", conversationId, canPost: true },
    null,
  ]) {
    expect(parse(destination)).toBe(false);
  }
});

it("binds the login, exact download rule, audience and action without retaining the capability", async () => {
  const { f } = fixture;
  const { artifactId } = await fixture.publish();
  const alex = f.collaborator;
  const { token } = readLink(await issue(alex.client, artifactId, "download"));
  const first = await authorize(alex, token, "download");
  expect(first).toMatchObject({
    sessionId: f.sessionId,
    item: { artifactId, version: 1 },
    action: "download",
  });
  expect(await authorize(alex, token, "preview")).toBeNull();
  expect(await authorize(alex, token, "download", randomUUID())).toBeNull();
  expect(await authorize(alex, `${token.slice(0, 63)}!`, "download")).toBeNull();
  expect(await authorize(f.preview, token, "download")).toBeNull();
  expect(await authorize(f.owner, token, "download")).toBeNull();
  for (const other of [f.group.denied, f.group.outsider, f.group.inactive, f.host]) {
    const res = await issue(other.client, artifactId, "preview");
    expect([401, 403, 404]).toContain(res.status);
    expect(JSON.stringify(res.body)).not.toMatch(/result\.md|token|files_download/i);
  }
  expect((await issue(new TestClient(f.stack.baseUrl), artifactId, "preview")).status).toBe(401);
  for (const body of [
    { version: 1, action: "download", shareId: first!.shareId },
    { version: 1, action: "preview", origin: { unknown: true } },
    { version: 1, action: "read" },
  ]) {
    expect((await alex.client.request("POST", links(artifactId), body)).status).toBe(400);
  }
  expect(
    (await alex.client.request("POST", links(artifactId), { action: "download", version: 2 })).status,
  ).toBe(404);
  const storage = await f.deps.core.db.withTenant(
    await viewer(alex),
    async (tx) =>
      (
        await tx.execute(sql`
      select id,token_hash,share_id,generation,purpose,recipient_id,version,
        expires_at<=created_at+interval '60 seconds' as bounded from app.session_artifact_links where artifact_id=${artifactId}
    `)
      ).rows,
  );
  expect(storage).toEqual([
    {
      id: first!.linkId,
      token_hash: expect.stringMatching(/^[a-f0-9]{64}$/),
      share_id: first!.shareId,
      generation: first!.generation,
      purpose: "download",
      recipient_id: alex.userId,
      version: 1,
      bounded: true,
    },
  ]);
  expect(JSON.stringify(storage).includes(token)).toBe(false);
  const { token: preview } = readLink(await issue(alex.client, artifactId, "preview"));
  const wildcard = await f.admin.request("POST", "/api/v1/permission-rules", {
    subjectKind: "user",
    subjectId: alex.userId,
    permission: "work_session.*",
    effect: "allow",
    scopeUnitId: f.group.unitId,
  });
  expect(wildcard.status).toBe(200);
  await f.revoke(f.collaboratorRules.get(G.FILES_DOWNLOAD)!);
  expect((await issue(alex.client, artifactId, "download")).status).toBe(404);
  expect(await authorize(alex, token, "download")).toBeNull();
  expect(await authorize(alex, preview, "preview")).toBeTruthy();
  await f.revoke(String(wildcard.body?.id));
  await f.grant(alex.userId, [G.FILES_DOWNLOAD]);
  expect(await authorize(alex, token, "download")).toBeNull();
  const current = readLink(await issue(alex.client, artifactId, "download"));
  const parentDeny = await f.admin.request("POST", "/api/v1/permission-rules", {
    subjectKind: "user",
    subjectId: alex.userId,
    permission: G.FILES_DOWNLOAD,
    effect: "deny",
  });
  expect(parentDeny.status).toBe(200);
  try {
    expect(await authorize(alex, current.token, "download")).toBeNull();
    expect((await issue(alex.client, artifactId, "download")).status).toBe(404);
    expect(await authorize(alex, preview, "preview")).toBeTruthy();
  } finally {
    await f.revoke(String(parentDeny.body?.id));
  }
  for (const [userId, permission] of [
    [alex.userId, G.VIEW],
    [alex.userId, G.FILES_VIEW],
    [f.owner.userId, G.FILES_SHARE],
  ] as const) {
    const loss = await f.admin.request("POST", "/api/v1/permission-rules", {
      subjectKind: "user",
      subjectId: userId,
      permission,
      effect: "deny",
    });
    expect(loss.status).toBe(200);
    try {
      expect((await issue(alex.client, artifactId, "preview")).status).toBe(404);
      expect(await authorize(alex, preview, "preview")).toBeNull();
      expect(await authorize(alex, current.token, "download")).toBeNull();
    } finally {
      await f.revoke(String(loss.body?.id));
    }
  }
  const sharePath = `${base()}/${artifactId}/shares`;
  const grant = { version: 1, shareId: first!.shareId, expectedGeneration: first!.generation };
  expect((await f.remote!.request("DELETE", sharePath, grant)).status).toBe(200);
  expect(await authorize(alex, current.token, "download")).toBeNull();
  expect((await issue(alex.client, artifactId, "download")).status).toBe(404);
  expect(await authorize(alex, preview, "preview")).toBeNull();
  expect(
    (await f.owner.client.request("POST", sharePath, { ...grant, recipientId: alex.userId })).status,
  ).toBe(200);
  expect(await authorize(alex, current.token, "download")).toBeNull();
  expect(await authorize(alex, preview, "preview")).toBeNull();
  const fresh = readLink(await issue(alex.client, artifactId, "download"));
  expect(await authorize(alex, fresh.token, "download")).toMatchObject({ generation: first!.generation + 1 });
  const receipt = readLink(await issue(f.remote!, artifactId, "preview"));
  expect(await authorize(f.owner, receipt.token, "preview")).toMatchObject({ publisherId: f.owner.userId });
  expect((await issue(f.owner.client, artifactId, "download")).status).toBe(404);
  const audits = await f.deps.core.db.withTenant(
    f.actor(),
    async (tx) =>
      (
        await tx.execute(sql`
    select action,result,metadata from app.audit_events where session_id=${f.sessionId} and resource_id=${artifactId}
      and action in ('work_session.artifact_preview_link','work_session.artifact_download_link')
  `)
      ).rows,
  );
  for (const action of ["work_session.artifact_preview_link", "work_session.artifact_download_link"])
    for (const result of ["success", "denied"])
      expect(audits).toContainEqual(expect.objectContaining({ action, result }));
  expect(JSON.stringify(audits).includes(token)).toBe(false);
  expect(JSON.stringify(audits)).not.toMatch(/result\.md|token|sha256|candidate|url|path/i);
}, 30000);

it("uses the exact live result thread and retires only that receipt after an interrupted purge", async () => {
  const { f } = fixture;
  const one = await fixture.publish(),
    other = await fixture.publish();
  const owner = f.owner.client,
    alex = f.collaborator;
  const created = await owner.request("POST", "/api/v1/channels", {
    name: randomUUID(),
    visibility: "private",
  });
  const conversationId = String(created.body?.id);
  const path = `/api/v1/channels/${conversationId}/members`;
  const grant = () => owner.request("POST", path, { kind: "user", id: alex.userId });
  expect((await grant()).status).toBe(200);
  const msg = await owner.request("POST", `/api/v1/conversations/${conversationId}/messages`, {
    body: "Test result thread",
  });
  const threadRootId = String(msg.body?.id);
  const source = { kind: "thread", conversationId, threadRootId } as const;
  const result = {
    kind: "result",
    source,
    sessionId: f.sessionId,
    operationId: randomUUID(),
    artifactId: one.artifactId,
    artifactVersion: one.version,
  } as const;
  const post = (artifactId = one.artifactId) =>
    f.deps.core.db.withTenant(f.actor(), (tx) => postWorkCard(f.deps.core, tx, { ...result, artifactId }));
  const { messageId, generation } = await post();
  const origin = { messageId, generation };
  const read = () => issue(alex.client, one.artifactId, "preview", origin);
  for (const invalid of [
    { messageId: threadRootId, generation },
    { messageId, generation: randomUUID() },
    { messageId: randomUUID(), generation },
  ]) {
    expect((await issue(alex.client, one.artifactId, "preview", invalid)).status).toBe(404);
  }
  expect((await issue(alex.client, other.artifactId, "preview", origin)).status).toBe(404);
  const original = readLink(await read());
  expect(await authorize(alex, original.token, "preview")).toBeTruthy();
  const unrelated = readLink(await issue(alex.client, other.artifactId, "preview"));
  expect((await owner.request("DELETE", `${path}/user/${alex.userId}`)).status).toBe(200);
  expect((await read()).status).toBe(404);
  expect(await authorize(alex, original.token, "preview")).toBeNull();
  expect((await issue(alex.client, one.artifactId, "preview")).status).toBe(200);
  expect((await grant()).status).toBe(200);
  expect(await authorize(alex, original.token, "preview")).toBeNull();
  const renewed = readLink(await read());
  const current = await authorize(alex, renewed.token, "preview");
  expect(current).toBeTruthy();
  const share = { version: 1, shareId: current!.shareId, expectedGeneration: current!.generation };
  const sharePath = `${base()}/${one.artifactId}/shares`;
  expect((await owner.request("DELETE", sharePath, share)).status).toBe(200);
  expect((await read()).status).toBe(404);
  expect(await authorize(alex, renewed.token, "preview")).toBeNull();
  expect((await owner.request("POST", sharePath, { ...share, recipientId: alex.userId })).status).toBe(200);
  expect(await authorize(alex, renewed.token, "preview")).toBeNull();
  const last = readLink(await read());
  const { candidate_id } = await fixture.inspect(one.transferId);
  const objects = f.storage!.objects();
  // Model a process exit after the object delete but before its leased row was settled.
  await setup.query(
    `update app.session_artifact_transfers set expires_at=clock_timestamp(),
    upload_until=clock_timestamp()-interval '2 minutes',retire_at=clock_timestamp() where id=$1`,
    [one.transferId],
  );
  await setup.query(
    `update app.session_artifact_cleanup set due_at=clock_timestamp(),
      claim_id=uuidv7(),claim_until=clock_timestamp()-interval '1 second'
      where transfer_id=$1 and deleted_at is null`,
    [one.transferId],
  );
  await objects.remove([`session-artifacts/candidate/${candidate_id}`]);
  expect(await authorize(alex, last.token, "preview")).toBeNull();
  const restart = await buildApp(f.stack.env, { logger: false, secretStore: f.deps.core.secretStore });
  try {
    await restart.app.ready();
    await eventually(async () => (await fixture.inspect(one.transferId)).objects === 0);
  } finally {
    await restart.close();
  }
  expect(await fixture.inspect(one.transferId)).toMatchObject({
    status: "retired",
    items: 0,
    active: 0,
    objects: 0,
  });
  const receipt = await setup.query(
    `select c.retired_at is not null as retired,c.operation_id,c.generation,m.body,
    a.filename,a.size_bytes,a.sha256,t.key_ref,t.manifest,
    (select count(*)::int from app.session_artifact_links l where l.artifact_id=a.id) as links
    from app.work_result_cards c join app.messages m on c.message_id=m.id
      join app.session_artifacts a on c.artifact_id=a.id and a.version=c.artifact_version
      join app.session_artifact_transfers t on t.id=a.transfer_id where c.message_id=$1`,
    [messageId],
  );
  expect(receipt.rows).toEqual([
    {
      retired: true,
      operation_id: result.operationId,
      generation,
      body: "Work Zone update",
      filename: "retired",
      size_bytes: 0,
      sha256: "0".repeat(64),
      key_ref: null,
      manifest: null,
      links: 0,
    },
  ]);
  expect((await read()).status).toBe(404);
  await expect(post()).rejects.toMatchObject({ statusCode: 404 });
  await expect(post(other.artifactId)).rejects.toMatchObject({ statusCode: 404 });
  expect(await authorize(alex, unrelated.token, "preview")).toMatchObject({
    item: { artifactId: other.artifactId },
  });
}, 45000);

it("bounds the capability by shorter deadlines and rejects a foreign or stale binding as the application role", async () => {
  const { f } = fixture;
  const item = await fixture.publish();
  const who = await viewer(f.preview);
  const {
    rows: [row],
  } = await setup.query(
    `update app.session_artifact_transfers set expires_at=now(),
    upload_until=now()-interval '2 minutes',retire_at=now()+interval '30 seconds' where id=$1 returning retire_at`,
    [item.transferId],
  );
  const { token, expiresAt } = readLink(await issue(f.preview.client, item.artifactId, "preview"));
  expect(Date.parse(expiresAt)).toBeLessThanOrEqual(row.retire_at.getTime());
  const access = await authorize(f.preview, token, "preview");
  expect(access).toBeTruthy();
  const { core } = f.deps;
  const issueDirect = (ctx: typeof who, generation: number) =>
    core.db.withTenant(
      ctx,
      async (tx) =>
        (
          await tx.execute(sql`select
    app.issue_session_artifact_link(uuidv7(),${f.sessionId},${item.artifactId},1,${access!.shareId},${generation},
      repeat('c',64),'preview',now()+interval '1 hour',null,null,null) as issued`)
        ).rows,
    );
  expect(await issueDirect(who, access!.generation + 1)).toEqual([{ issued: null }]);
  expect(await issueDirect({ ...who, sessionId: randomUUID() }, access!.generation)).toEqual([
    { issued: null },
  ]);
  expect(
    await issueDirect(
      { ...who, organizationId: f.group.foreignOrg, userId: f.group.outsider.userId },
      access!.generation,
    ),
  ).toEqual([{ issued: null }]);
  expect(
    await core.db.withTenant(
      { ...who, organizationId: f.group.foreignOrg, userId: f.group.outsider.userId },
      (tx) => reauthorizeArtifactLink(tx, f.deps, token),
    ),
  ).toBeNull();
  await setup.query(
    "update app.session_artifact_links set created_at=now()-interval '2 minutes',expires_at=now()-interval '1 minute' where id=$1",
    [access!.linkId],
  );
  expect(await authorize(f.preview, token, "preview")).toBeNull();
}, 30000);

it("checks the AI result against its exact active launch in the original chat", async () => {
  const { f } = fixture;
  const { host } = f;
  const { deviceId, projectId, organizationId } = f.group;
  const who = await viewer(host);
  const user = host.userId;
  await f.grant(user, [G.FILES_REQUEST, G.FILES_SHARE, G.FULL_CONTROL]);
  const draft = await host.client.request("POST", "/api/v1/ai-chats/drafts", {});
  expect(draft.status).toBe(201);
  const chat = String(draft.body?.id);
  const other = await host.client.request("POST", "/api/v1/ai-chats/drafts", {});
  const otherChat = String(other.body?.id);
  const session = randomUUID(),
    review = randomUUID(),
    launch = randomUUID(),
    conversation = randomUUID();
  const readers = [
    {
      userId: user,
      sourceAccess: "owner",
      template: "owner",
      permissions: [G.VIEW, G.FILES_VIEW, G.FILES_REQUEST, G.FILES_SHARE, G.FULL_CONTROL],
    },
  ];
  // Reserve a separate session on the publisher's own device. The real SQL
  // operations consume the review and bind both system messages as this user.
  const { core } = f.deps;
  const { transfer, generation } = await core.db.withTenant(who, async (tx) => {
    await tx.execute(sql`insert into app.work_launch_reviews
      (organization_id,requester_id,operation_id,id,session_id,source_kind,conversation_id,project_id,device_id,
        host_generation,runtime,settings,source_revision,fingerprint,readers,protected_input,client_kind,expires_at)
      select d.organization_id,${user},uuidv7(),${review},${session},'ai_chat',${chat},${projectId},d.id,
        d.key_generation,'claude-code','{}',repeat('a',64),repeat('b',64),${JSON.stringify(readers)}::jsonb,
        '{"ciphertext":"opaque","tag":"fixture","iv":"fixture"}','web',now()+interval '9 minutes'
        from app.devices d where d.id=${deviceId}`);
    await tx.execute(sql`update app.work_launch_reviews set state='consumed' where id=${review}`);
    await tx.execute(sql`insert into app.conversations(id,organization_id,kind,name)
      values(${conversation},${organizationId},'work_session','Launch')`);
    await tx.execute(sql`insert into app.work_sessions(id,organization_id,conversation_id,project_id,device_id,title,visibility,created_by)
      values(${session},${organizationId},${conversation},${projectId},${deviceId},'Launch','owner',${user})`);
    const {
      rows: [receipt],
    } = await tx.execute<{ generation: string }>(
      sql`select app.post_work_launch(${review},${launch},1) as generation`,
    );
    const {
      rows: [transfer],
    } = await tx.execute<{ id: string; artifact_id: string }>(sql`
      insert into app.session_artifact_transfers
      (organization_id,work_session_id,device_id,project_id,actor_id,operation_id,request_hash,recipient_ids,
       checkout_generation,device_generation,connection_id,selection,source,policy_revision,retention_days,expires_at,retire_at)
      select d.organization_id,${session},d.id,${projectId},${user},uuidv7(),repeat('a',64),array[${user}::uuid],
        uuidv7(),d.key_generation,d.current_connection_id,
        jsonb_build_object('path','receipt.txt','identity',repeat('a',43),'expiresAt',now()+interval '1 minute'),
        '{}'::jsonb,p.artifact_policy_revision,p.artifact_retention_days,now()+interval '1 minute',
        now()+p.artifact_retention_days*interval '24 hours' from app.devices d
        join app.work_zone_policies p on p.organization_id=d.organization_id where d.id=${deviceId}
        returning id,artifact_id`);
    return { transfer: transfer!, generation: receipt!.generation };
  });
  // Seed only the device receipt for this isolated launch. The preceding
  // tests published and verified actual bytes through both APIs and Garage.
  const seal = randomUUID();
  await setup.query(
    `insert into app.device_commands(id,organization_id,work_session_id,device_id,kind,status)
    values($1,$2,$3,$4,'session.artifact.publish','acked')`,
    [transfer.id, organizationId, session, deviceId],
  );
  await setup.query(
    `insert into app.secrets(id,organization_id,name,kind,ciphertext,iv,tag,created_by)
    values($1,$2,$3,'session_artifact_key','c','i','t',$4)`,
    [seal, organizationId, randomUUID(), user],
  );
  await setup.query(
    `update app.session_artifact_transfers set command_id=id,key_ref=$2,attempt_id=uuidv7(),
    attempt_state='complete',attempt_generation=1,verification='verified',receipt_id=$3,ack='accepted',ack_receipt_id=$3,
    manifest=jsonb_build_object('sizeBytes',2,'contentType','text/plain','sha256',repeat('a',64),
      'checks','passed','policyRevision',policy_revision),status='published' where id=$1`,
    [transfer.id, seal, randomUUID()],
  );
  await setup.query(
    `insert into app.session_artifacts
    (organization_id,id,version,work_session_id,transfer_id,actor_id,filename,content_type,size_bytes,sha256)
    select organization_id,artifact_id,version,work_session_id,id,actor_id,'receipt.txt','text/plain',2,repeat('a',64)
    from app.session_artifact_transfers where id=$1`,
    [transfer.id],
  );
  await setup.query(
    `update app.session_artifact_shares set state='active',activated_at=now(),published_id=artifact_id
    where transfer_id=$1`,
    [transfer.id],
  );
  const messageId = randomUUID();
  const post = (id: string) =>
    core.db.withTenant(who, (tx) =>
      tx.execute<{ generation: string }>(sql`
    select app.post_work_result(uuidv7(),${session},${transfer.artifact_id},1,${id},null,${launch},${generation},${messageId},2) as generation`),
    );
  await expect(post(otherChat)).rejects.toThrow();
  const result = (await post(chat)).rows[0]!;
  const open = (origin: { messageId: string; generation: string }) =>
    host.client.request("POST", `/api/v1/work-sessions/${session}/artifacts/${transfer.artifact_id}/links`, {
      version: 1,
      action: "preview",
      origin,
    });
  const origin = { messageId, generation: result.generation };
  expect((await open({ messageId: launch, generation })).status).toBe(404);
  const { token } = readLink(await open(origin));
  expect(await authorize(host, token, "preview")).toMatchObject({ sessionId: session });
  await core.db.withTenant(who, (tx) =>
    tx.execute(sql`update app.messages set body='',deleted_at=now() where id=${launch}`),
  );
  expect((await open(origin)).status).toBe(404);
  expect(await authorize(host, token, "preview")).toBeNull();
}, 30000);
