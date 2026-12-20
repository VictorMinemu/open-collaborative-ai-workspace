import { randomUUID } from "node:crypto";
import {
  WORK_SESSION_GRAINS as G,
  type SessionArtifactPublishRequest,
  SessionArtifactTransferStatus,
} from "@ocw/contracts";
import { createTenantDb, type TenantCtx, type TenantDb } from "@ocw/db";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { artifactFixture } from "../../testing-artifacts";
import { type ArtifactSelection, resolveArtifactSelection } from "../work-session";
import { reserveSessionArtifact } from "./index";

let f: Awaited<ReturnType<typeof artifactFixture>>;
let db: TenantDb;
let revision = 1;
const policy = async (mode: "encrypted_only" | "disabled" | "enabled") => {
  const result = await f.admin.request("PUT", "/api/v1/work-zone-policy", {
    artifactStorageMode: mode,
    expectedArtifactPolicyRevision: revision,
  });
  expect(result.status).toBe(200);
  revision++;
};
beforeAll(async () => {
  f = await artifactFixture();
  db = f.deps.core.db;
  await policy("encrypted_only");
}, 180000);
afterAll(async () => {
  await f?.close();
});
afterEach(async () => {
  expect(await f.effects()).toEqual({ transfers: 0, commands: 0 });
  expect(f.peer.pending("session.artifact.publish").length).toBe(0);
  expect(f.peer.frames.some((frame) => frame.type === "session.files.query")).toBe(false);
});

type Choice = Awaited<ReturnType<typeof f.select>>[number];
async function select(choice: Choice, request: SessionArtifactPublishRequest = choice.request) {
  const pending = resolveArtifactSelection(f.deps, f.actor(), f.sessionId, request);
  const result = await f.answer(pending, [choice.file]);
  if (!result) throw new Error("The synthetic host refused the selected document");
  return result;
}
const control = () => ({ sensitive: false, protectedStorage: true, policyRevision: revision });
const reserve = (
  selection: ArtifactSelection,
  connection = db,
  actor: TenantCtx = f.actor(),
  facts = control(),
) => connection.withTenant(actor, (tx) => reserveSessionArtifact(tx, f.deps, selection, facts));

async function inventory(actor: TenantCtx = f.actor()) {
  return db.withTenant(
    actor,
    async (tx) =>
      (
        await tx.execute(sql`
    select current_user as role,
       (select count(*)::int from app.session_artifact_transfers) transfers,
       (select count(*)::int from app.session_artifact_shares) shares,
       (select count(*)::int from app.session_artifacts) artifacts,
       (select count(*)::int from app.session_artifact_links) links,
       (select count(*)::int from app.session_artifact_cleanup) objects`)
      ).rows[0],
  );
}

it("converges on a single operation across independent writers, retaining both cleanup intents before dispatch", async () => {
  const choice = (await f.select())[0]!;
  const selection = await select(choice);
  const reordered = await select(choice, {
    ...choice.request,
    recipientIds: [...choice.request.recipientIds].reverse(),
  });
  const other = createTenantDb(f.stack.db.appUrl);
  try {
    const writers = await Promise.all([reserve(selection), reserve(reordered, other)]);
    expect(writers.map((w) => w.created).sort()).toEqual([false, true]);
    expect(writers[0]!.transfer).toEqual(writers[1]!.transfer);
    const result = SessionArtifactTransferStatus.parse(writers[0]!.transfer);
    expect(result).toMatchObject({ status: "pending", expiresAt: choice.file.expiresAt });
    const proof = await db.withTenant(
      f.actor(),
      async (tx) =>
        (
          await tx.execute(sql`
      select t.id as id, t.status, t.command_id is null as unqueued, t.staging_id<>t.candidate_id as distinct_ids,
      t.attempt_state as attempt,t.policy_revision as revision,
      t.request_hash~'^[0-9a-f]{64}$' as hashed,
      (select array_agg(s.recipient_id order by s.recipient_id) from app.session_artifact_shares s
        where s.transfer_id=t.id and s.state='pending') recipients,
      (select count(*)::int from app.session_artifact_cleanup c where c.transfer_id=t.id
        and c.due_at=t.expires_at and c.deleted_at is null
        and ((c.kind='staging' and c.object_id=t.staging_id) or (c.kind='candidate' and c.object_id=t.candidate_id))) owned
      from app.session_artifact_transfers t`)
        ).rows,
    );
    expect(proof).toEqual([
      {
        id: result.transferId,
        status: "pending",
        unqueued: true,
        distinct_ids: true,
        attempt: "reserved",
        revision,
        hashed: true,
        recipients: [...choice.request.recipientIds].sort(),
        owned: 2,
      },
    ]);
    expect(await inventory()).toEqual({
      role: "ocw_app",
      transfers: 1,
      shares: 2,
      artifacts: 0,
      links: 0,
      objects: 2,
    });
    for (const actor of [
      f.actor(f.collaborator),
      f.actor(f.preview),
      f.actor(f.host),
      { organizationId: f.group.organizationId, userId: null },
    ]) {
      expect(await inventory(actor)).toEqual({
        role: "ocw_app",
        transfers: 0,
        shares: 0,
        artifacts: 0,
        links: 0,
        objects: 0,
      });
    }
  } finally {
    await other.close();
  }
}, 30000);

it("replays after replacing the pool but rejects a different checked sibling or recipient set", async () => {
  const choices = await f.select();
  const original = choices[0]!;
  const expected = await reserve(await select(original));
  const next = createTenantDb(f.stack.db.appUrl);
  try {
    expect(await reserve(await select(original), next)).toEqual({ ...expected, created: false });
    const changed = await select(choices[1]!, {
      ...choices[1]!.request,
      operationId: original.request.operationId,
    });
    const fewer = await select(original, { ...original.request, recipientIds: [f.collaborator.userId] });
    for (const binding of [changed, fewer]) {
      await expect(reserve(binding, next)).rejects.toMatchObject({
        statusCode: 409,
        code: "artifact_operation_changed",
      });
    }
    expect(await reserve(await select(original), next)).toEqual({ ...expected, created: false });
  } finally {
    await next.close();
  }
}, 30000);

it("rolls back a reservation with its caller and rejects swapped identities and unverified storage", async () => {
  const checked = await select((await f.select())[1]!);
  const before = await inventory();
  const stop = new Error("Synthetic dispatch rollback");
  await expect(
    db.withTenant(f.actor(), async (tx) => {
      expect((await reserveSessionArtifact(tx, f.deps, checked, control())).created).toBe(true);
      throw stop;
    }),
  ).rejects.toBe(stop);
  for (const actor of [
    f.actor(f.collaborator),
    f.actor(f.host),
    { organizationId: f.group.foreignOrg, userId: f.group.outsider.userId },
    { ...f.actor(), userId: null },
  ]) {
    await expect(reserve(checked, db, actor)).rejects.toMatchObject({ statusCode: 404 });
  }
  for (const facts of [
    { ...control(), sensitive: true },
    { ...control(), protectedStorage: false },
  ]) {
    await expect(reserve(checked, db, f.actor(), facts)).rejects.toMatchObject({ statusCode: 404 });
  }
  await expect(reserve({ ...checked, operationId: randomUUID() })).rejects.toMatchObject({ statusCode: 404 });
  checked.selection.identity = "z".repeat(43);
  await expect(reserve(checked)).rejects.toMatchObject({ statusCode: 404 });
  expect(await inventory()).toEqual(before);
}, 30000);

it("replays exactly the committed publication across two pools and hides a subsequently retired version", async () => {
  const choice = (await f.select())[0]!;
  const {
    transfer: { transferId },
  } = await reserve(await select(choice));
  const next = createTenantDb(f.stack.db.appUrl);
  const seed = new pg.Client({ connectionString: f.stack.db.migratorUrl });
  const seal = randomUUID(),
    receipt = randomUUID();
  await seed.connect();
  try {
    // Supply the later finalizer's committed state. Reservation itself never sends a command,
    // calls storage, creates a key, promotes a recipient or publishes a version.
    await seed.query(
      `insert into app.device_commands(id,organization_id,work_session_id,device_id,kind,status)
      select id,organization_id,work_session_id,device_id,'session.artifact.publish','acked'
      from app.session_artifact_transfers where id=$1`,
      [transferId],
    );
    await seed.query(
      `insert into app.secrets(id,organization_id,name,kind,ciphertext,iv,tag)
      values ($1,$2,'fixture','session_artifact_key','c','i','t')`,
      [seal, f.group.organizationId],
    );
    await seed.query(
      `update app.session_artifact_transfers set command_id=id,key_ref=$2,attempt_id=uuidv7(),
      attempt_state='complete',attempt_generation=1,verification='verified',receipt_id=$3,ack='accepted',ack_receipt_id=$3,
      manifest=jsonb_build_object('sizeBytes',2,'contentType','text/markdown','sha256',repeat('a',64),
        'checks','passed','policyRevision',policy_revision),status='published' where id=$1`,
      [transferId, seal, receipt],
    );
    const published = await seed.query<{ id: string }>(
      `insert into app.session_artifacts
      (organization_id,id,version,work_session_id,transfer_id,actor_id,filename,content_type,size_bytes,sha256)
      select organization_id,artifact_id,version,work_session_id,id,actor_id,'result.md','text/markdown',2,repeat('a',64)
      from app.session_artifact_transfers where id=$1 returning id`,
      [transferId],
    );
    await seed.query(
      `update app.session_artifact_shares set state='active',published_id=artifact_id,activated_at=now()
      where transfer_id=$1`,
      [transferId],
    );
    const before = await inventory();
    const checked = await select(choice);
    const expected = {
      created: false,
      transfer: { status: "published", transferId, artifactId: published.rows[0]!.id },
    };
    expect(await Promise.all([reserve(checked), reserve(checked, next)])).toEqual([expected, expected]);
    expect(await inventory()).toEqual(before);
    await seed.query("update app.session_artifact_transfers set retire_at=now() where id=$1", [transferId]);
    await expect(reserve(checked, next)).rejects.toMatchObject({ statusCode: 404 });
  } finally {
    try {
      // Leave the suite's zero-command invariant intact. Remove only this synthetic fixture.
      for (const cleanup of [
        "delete from app.session_artifact_shares where transfer_id=$1",
        "delete from app.session_artifact_cleanup where transfer_id=$1",
        "delete from app.session_artifacts where transfer_id=$1",
        "delete from app.session_artifact_transfers where id=$1",
        "delete from app.device_commands where id=$1 and kind='session.artifact.publish'",
      ])
        await seed.query(cleanup, [transferId]);
      await seed.query("delete from app.secrets where id=$1 and kind='session_artifact_key'", [seal]);
    } finally {
      await seed.end();
      await next.close();
    }
  }
}, 30000);

it("rechecks every recipient before replay or first insertion and refuses stale policy and signed leases", async () => {
  const choices = await f.select();
  const first = await select(choices[0]!);
  const pending = await select(choices[1]!);
  const created = await reserve(first);
  const before = await inventory();
  const rule = await f.admin.request("POST", "/api/v1/permission-rules", {
    subjectKind: "user",
    subjectId: f.preview.userId,
    permission: G.FILES_VIEW,
    effect: "deny",
  });
  expect(rule.status).toBe(200);
  try {
    for (const checked of [first, pending])
      await expect(reserve(checked)).rejects.toMatchObject({ statusCode: 404 });
  } finally {
    await f.revoke(String(rule.body!.id));
  }
  expect(await reserve(first)).toEqual({ ...created, created: false });
  const stale = control();
  await policy("disabled");
  await expect(reserve(first)).rejects.toMatchObject({ statusCode: 404 });
  await policy("encrypted_only");
  await expect(reserve(pending, db, f.actor(), stale)).rejects.toMatchObject({
    statusCode: 409,
    code: "artifact_policy_changed",
  });
  await expect(reserve(first)).rejects.toMatchObject({ statusCode: 409, code: "artifact_operation_changed" });
  await f.reconnect(randomUUID());
  await expect(reserve(pending)).rejects.toMatchObject({ statusCode: 404 });
  expect(await inventory()).toEqual(before);
}, 40000);
