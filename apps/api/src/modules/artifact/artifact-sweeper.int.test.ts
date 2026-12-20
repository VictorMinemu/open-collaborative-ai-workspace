import { randomBytes, randomUUID } from "node:crypto";
import { SessionArtifactCompletion } from "@ocw/contracts";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { buildApp } from "../../app";
import { completionFixture } from "../../testing-artifacts";
import { eventually } from "../../testing-device";
import type { DeviceReplicas } from "../../testing-device-replicas";
import { deviceBarrier } from "../../testing-work-session-core";
import { createArtifactSweeper } from "./artifact-sweeper";
import * as backend from "./storage";

let fixture: Awaited<ReturnType<typeof completionFixture>>;
let setup: pg.Client;
let objects: backend.ObjectStorage;
let live: string;
let attachment: string;
const attachmentId = randomUUID();
const foreignAttachmentId = randomUUID();
let foreignKey: string;

async function publish() {
  const e = await fixture.begin();
  await e.put();
  const result = await e.complete();
  expect(result.status).toBe(200);
  const { receiptId } = SessionArtifactCompletion.parse(await result.json());
  const { peer } = fixture.f;
  peer.send({ type: "ack", commandId: e.id, ok: true, artifactReceipt: { transferId: e.id, receiptId } });
  await deviceBarrier(peer);
  expect(await fixture.inspect(e.id)).toMatchObject({ status: "published", active: 2, items: 1 });
  return e;
}

beforeAll(async () => {
  fixture = await completionFixture();
  const { f } = fixture;
  objects = f.storage!.objects();
  setup = new pg.Client({ connectionString: f.stack.db.superuserUrl });
  await setup.connect();
  await setup.query("set lock_timeout='1s'");
  live = (await publish()).id;
  const {
    rows: [row],
  } = await setup.query<{ conversation_id: string }>(
    `insert into app.attachments
  (id,organization_id,conversation_id,uploader_id,filename,declared_type,size_bytes)
  select $1,organization_id,conversation_id,$2,'independent.txt','text/plain',4 from app.work_sessions where id=$3
  returning conversation_id`,
    [attachmentId, f.owner.userId, f.sessionId],
  );
  attachment = backend.attachmentKey(f.group.organizationId, row!.conversation_id, attachmentId, "original");
  await objects.put(attachment, Buffer.from("safe"), "text/plain");
  const conversation = randomUUID();
  await setup.query(
    "insert into app.conversations(id,organization_id,kind,name) values ($1,$2,'work_session','Fixture')",
    [conversation, f.group.foreignOrg],
  );
  await setup.query(
    `insert into app.attachments
    (id,organization_id,conversation_id,uploader_id,filename,declared_type,size_bytes)
    values ($1,$2,$3,$4,'other.txt','text/plain',5)`,
    [foreignAttachmentId, f.group.foreignOrg, conversation, f.group.outsider.userId],
  );
  foreignKey = backend.attachmentKey(f.group.foreignOrg, conversation, foreignAttachmentId, "original");
  await objects.put(foreignKey, Buffer.from("other"), "text/plain");
  await untouched();
}, 180000);
afterEach(async () => {
  vi.restoreAllMocks();
  await fixture?.release();
});
afterAll(async () => {
  await setup?.end();
  await fixture?.f.close();
});

const stage = (id: string) => `session-artifacts/staging/${id}`;
const candidate = (id: string) => `session-artifacts/candidate/${id}`;
async function untouched() {
  const { f } = fixture;
  const item = await fixture.inspect(live);
  expect(item).toMatchObject({ status: "published", items: 1, active: 2 });
  expect(await objects.head(candidate(item.candidate_id))).not.toBeNull();
  expect(await objects.head(attachment)).toEqual({ size: 4 });
  expect(await objects.head(foreignKey)).toEqual({ size: 5 });
  const { core } = (f.stack as DeviceReplicas).peer.built;
  await core.db.withTenant(f.actor(), async (tx) => {
    expect(
      (
        await tx.execute(
          sql`select status from app.attachments where id=${attachmentId} and purged_at is null`,
        )
      ).rows,
    ).toEqual([{ status: "pending" }]);
  });
  const other = { organizationId: f.group.foreignOrg, userId: f.group.outsider.userId };
  await core.db.withTenant(other, async (tx) => {
    expect(
      (
        await tx.execute(
          sql`select status from app.attachments where id=${foreignAttachmentId} and purged_at is null`,
        )
      ).rows,
    ).toEqual([{ status: "pending" }]);
    expect(
      (await tx.execute(sql`select role from app.org_members where user_id=${other.userId}`)).rows,
    ).toEqual([{ role: "standard" }]);
    expect(
      (await tx.execute(sql`select id from app.session_artifacts where transfer_id=${live}`)).rows,
    ).toEqual([]);
    expect((await tx.execute(sql`select * from app.due_session_artifact_cleanup(10)`)).rows).toEqual([]);
  });
}

// Advance only the disposable rows against the database clock, including the
// write horizon. Never replace either worker's time or run privileged sweeps.
async function due(id: string, final = true) {
  if (final)
    await setup.query(
      `update app.session_artifact_transfers set expires_at=clock_timestamp(),
    upload_until=clock_timestamp()-interval '2 minutes',retire_at=clock_timestamp() where id=$1`,
      [id],
    );
  await setup.query(
    `update app.session_artifact_cleanup set due_at=clock_timestamp()
    where transfer_id=$1 and deleted_at is null`,
    [id],
  );
}
async function privateState(id: string) {
  const { f } = fixture;
  return f.deps.core.db.withTenant(
    f.actor(),
    async (tx) =>
      (
        await tx.execute<{
          key_ref: string | null;
          scrubbed: boolean;
          receipts: number;
          actual: number;
          pending: number;
          claims: number;
          attempts: number;
        }>(sql`select t.key_ref,
    t.manifest is null and t.selection->>'path'='' and t.source='{}'::jsonb and t.receipt_id is null
      and t.ack_receipt_id is null and t.recipient_ids=array[t.actor_id] as scrubbed,
    (select count(*)::int from app.session_artifact_shares s where s.transfer_id=t.id) receipts,
    (select count(*)::int from app.session_artifact_cleanup q where q.transfer_id=t.id) actual,
    (select count(*)::int from app.session_artifact_cleanup q where q.transfer_id=t.id and q.deleted_at is null) pending,
    (select count(*)::int from app.session_artifact_cleanup q where q.transfer_id=t.id and q.claim_id is not null) claims,
    (select sum(attempts)::int from app.session_artifact_cleanup q where q.transfer_id=t.id) attempts
    from app.session_artifact_transfers t where t.id=${id} and t.request_hash is not null`)
      ).rows[0]!,
  );
}
async function cleaned(id: string, stagingId: string, candidateId: string, keyRef: string | null) {
  const { f } = fixture;
  expect(keyRef).not.toBeNull();
  expect(await privateState(id)).toMatchObject({
    key_ref: null,
    scrubbed: true,
    receipts: 0,
    actual: 2,
    pending: 0,
    claims: 0,
  });
  expect(await objects.head(stage(stagingId))).toBeNull();
  expect(await objects.head(candidate(candidateId))).toBeNull();
  await f.deps.core.db.withTenant(f.actor(), async (tx) => {
    expect((await tx.execute(sql`select id from app.secrets where id=${keyRef}`)).rows).toEqual([]);
    expect(
      (
        await tx.execute(sql`select actor_kind, actor_id, metadata from app.audit_events
      where action='work_session.artifact_purged' and resource_id=${id} and session_id=${f.sessionId}`)
      ).rows,
    ).toEqual([{ actor_kind: "system", actor_id: null, metadata: {} }]);
  });
  await untouched();
}

it("retires a published object and its private receipts on API startup while retaining idempotency and audit", async () => {
  const { f } = fixture;
  const e = await publish();
  const { candidate_id } = await fixture.inspect(e.id);
  const { key_ref } = await privateState(e.id);
  await setup.query(
    `insert into app.session_artifact_links
    (organization_id,work_session_id,artifact_id,version,recipient_id,share_id,generation,token_hash,purpose,expires_at)
    select organization_id,work_session_id,artifact_id,version,recipient_id,id,generation,$2,'download',clock_timestamp()+interval '1 minute'
    from app.session_artifact_shares where transfer_id=$1 limit 1`,
    [e.id, randomBytes(32).toString("hex")],
  );
  await due(e.id);
  expect((await fixture.inspect(e.id)).items).toBe(0);
  const restart = await buildApp(f.stack.env, { logger: false, secretStore: f.deps.core.secretStore });
  try {
    await restart.app.ready();
    await eventually(async () => (await privateState(e.id)).pending === 0);
    expect((await fixture.inspect(e.id)).status).toBe("retired");
    await cleaned(e.id, e.stagingId, candidate_id, key_ref);
    await restart.core.db.withTenant(f.actor(), async (tx) => {
      expect(
        (
          await tx.execute(sql`select action from app.audit_events where session_id=${f.sessionId}
        and action='work_session.artifact_published' and metadata->>'transferId'=${e.id}`)
        ).rows,
      ).toHaveLength(1);
    });
  } finally {
    await restart.close();
  }
}, 30000);

function worker(remote = false, store = objects) {
  const { f } = fixture;
  const { core } = remote ? (f.stack as DeviceReplicas).peer.built : f.stack.built;
  return createArtifactSweeper(core, store);
}

it("keeps a tombstone across an in-flight repeated PUT and verifies absence after the last write", async () => {
  const { f } = fixture;
  const e = await fixture.begin();
  await e.put();
  const { candidate_id } = await fixture.inspect(e.id);
  const { key_ref } = await privateState(e.id);
  const hold = f.storage!.holdNextPut();
  const upload = e.put();
  try {
    await hold.reached;
    await fixture.release();
    await due(e.id, false);
    await worker().runOnce();
    expect(await objects.head(stage(e.stagingId))).toBeNull();
    expect(await privateState(e.id)).toMatchObject({ pending: 2, claims: 0, key_ref, attempts: 2 });
    await untouched();
  } finally {
    hold.resume();
    await upload;
  }
  expect(await objects.head(stage(e.stagingId))).not.toBeNull();
  await worker(true).runOnce();
  expect((await privateState(e.id)).attempts).toBe(2);
  await untouched();
  await due(e.id);
  await worker(true).runOnce();
  await cleaned(e.id, e.stagingId, candidate_id, key_ref);
  expect((await privateState(e.id)).attempts).toBe(4);
}, 30000);

it.each(["before", "after"] as const)(
  "cleans a stopped verifier %s copy without disturbing live or unrelated objects",
  async (phase) => {
    const e = await fixture.begin();
    await e.put();
    const { candidate_id } = await fixture.inspect(e.id);
    const { key_ref } = await privateState(e.id);
    const factory = backend.createObjectStorage;
    const stop = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const hook = vi.spyOn(backend, "createObjectStorage").mockImplementation((...args) => {
      const api = factory(...args);
      if (!api) return null;
      return {
        ...api,
        async copy(...params) {
          if (phase === "after") await api.copy(...params);
          stop.resolve();
          await resume.promise;
          throw Error("Interrupted verification");
        },
      };
    });
    const completion = e.complete(true);
    try {
      await Promise.race([
        stop.promise,
        completion.then(() => {
          throw Error("Missing copy");
        }),
      ]);
      expect(!!(await objects.head(candidate(candidate_id)))).toBe(phase === "after");
      await fixture.release();
      await due(e.id);
      await worker().runOnce();
      await cleaned(e.id, e.stagingId, candidate_id, key_ref);
    } finally {
      hook.mockRestore();
      resume.resolve();
      expect((await completion).ok).toBe(false);
    }
    expect((await fixture.inspect(e.id)).items).toBe(0);
    await untouched();
  },
  30000,
);

it("admits a single replica without retaining a row lock over storage and refuses a replaced cleanup claim", async () => {
  const e = await publish();
  const { candidate_id } = await fixture.inspect(e.id);
  const { key_ref } = await privateState(e.id);
  await due(e.id);
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const replacement = randomUUID();
  const first = worker(false, {
    ...objects,
    async remove(...args) {
      entered.resolve();
      await resume.promise;
      await objects.remove(...args);
    },
  });
  const pass = first.runOnce();
  try {
    await Promise.race([
      entered.promise,
      pass.then(() => {
        throw Error("No removal");
      }),
    ]);
    expect(await worker(true).runOnce()).toBe(0);
    // Replacing the claim would block here if the worker still held an open transaction.
    const swapped = await setup.query(
      `update app.session_artifact_cleanup set claim_id=$2,claim_until=clock_timestamp()+interval '1 minute'
      where transfer_id=$1 and claim_id is not null`,
      [e.id, replacement],
    );
    expect(swapped.rowCount).toBe(1);
    await untouched();
  } finally {
    resume.resolve();
    await pass;
  }
  expect(await privateState(e.id)).toMatchObject({ pending: 1, claims: 1, key_ref });
  await untouched();
  await setup.query(
    "update app.session_artifact_cleanup set claim_until=clock_timestamp() where transfer_id=$1 and claim_id=$2",
    [e.id, replacement],
  );
  await worker(true).runOnce();
  await cleaned(e.id, e.stagingId, candidate_id, key_ref);
}, 30000);

it("runs another bounded pass on the timer and stops when closed", async () => {
  const { f } = fixture;
  const e = await publish();
  const { candidate_id } = await fixture.inspect(e.id);
  const { key_ref } = await privateState(e.id);
  const timer = createArtifactSweeper(f.deps.core, objects, 100);
  timer.start();
  try {
    await timer.runOnce();
    await due(e.id);
    await eventually(async () => (await privateState(e.id)).pending === 0);
  } finally {
    await timer.close();
  }
  expect(await timer.runOnce()).toBe(0);
  await cleaned(e.id, e.stagingId, candidate_id, key_ref);
}, 30000);

it("persists retries after storage errors, a lost delete and a failed key removal", async () => {
  const e = await publish();
  const { candidate_id } = await fixture.inspect(e.id);
  const { key_ref } = await privateState(e.id);
  await due(e.id);
  const remove = vi
    .fn<backend.ObjectStorage["remove"]>()
    .mockRejectedValueOnce(Error("unavailable"))
    .mockResolvedValueOnce(undefined);
  const unavailable = worker(true, { ...objects, remove });
  await unavailable.runOnce();
  expect(remove).toHaveBeenCalledTimes(2);
  await unavailable.runOnce();
  expect(remove).toHaveBeenCalledTimes(2);
  expect(await privateState(e.id)).toMatchObject({ pending: 2, claims: 0, attempts: 2, key_ref });
  await untouched();
  await due(e.id, false);
  const refuse = vi.spyOn(fixture.f.deps.core.secrets, "remove").mockRejectedValueOnce(Error("unavailable"));
  await worker().runOnce();
  expect(refuse).toHaveBeenCalledOnce();
  expect(await privateState(e.id)).toMatchObject({
    pending: 1,
    claims: 0,
    attempts: 4,
    key_ref,
    scrubbed: false,
  });
  await untouched();
  await due(e.id, false);
  await worker(true).runOnce();
  await cleaned(e.id, e.stagingId, candidate_id, key_ref);
  expect((await privateState(e.id)).attempts).toBe(5);
}, 30000);

it("does not expose pre-tenant due work or claim another organization's transfer from an actor transaction", async () => {
  const { f } = fixture;
  const e = await publish();
  const { candidate_id } = await fixture.inspect(e.id);
  const { key_ref } = await privateState(e.id);
  await due(e.id);
  for (const actor of [f.actor(), f.actor(f.preview), { organizationId: f.group.foreignOrg }]) {
    await f.deps.core.db.withTenant(actor, async (tx) => {
      expect((await tx.execute(sql`select * from app.due_artifact_sweeps(100)`)).rows).toEqual([]);
      expect(
        (
          await tx.execute(
            sql`select * from app.claim_artifact_sweep(${e.id},'candidate',${candidate_id},${randomUUID()})`,
          )
        ).rows,
      ).toEqual([]);
      expect(
        (
          await tx.execute(
            sql`select has_function_privilege(current_user,'app.retire_artifact_policy()','execute') AS granted`,
          )
        ).rows,
      ).toEqual([{ granted: false }]);
    });
  }
  expect((await privateState(e.id)).attempts).toBe(0);
  const system = { organizationId: f.group.organizationId };
  const nonce = randomUUID();
  const claim = await f.deps.core.db.withTenant(
    system,
    async (tx) =>
      (
        await tx.execute<{ version: number }>(
          sql`select * from app.claim_artifact_sweep(${e.id},'candidate',${candidate_id},${nonce})`,
        )
      ).rows[0]!,
  );
  await f.deps.core.db.withTenant(f.actor(), async (tx) => {
    const receipt = (
      await tx.execute<{ claim_id: string }>(sql`select claim_id from app.session_artifact_cleanup
      where transfer_id=${e.id} and kind='candidate'`)
    ).rows[0]!;
    expect(receipt.claim_id).not.toBe(nonce);
    for (const [token, version] of [
      [nonce, claim.version + 1],
      [receipt.claim_id, claim.version],
    ] as const) {
      expect(
        (
          await tx.execute(sql`select * from app.artifact_sweep_step(
        ${e.id},'candidate',${candidate_id},${token},${version},'settle')`)
        ).rows,
      ).toEqual([]);
    }
  });
  expect(await privateState(e.id)).toMatchObject({ attempts: 1, claims: 1, pending: 2 });
  await untouched();
  await setup.query(
    "update app.session_artifact_cleanup set claim_until=clock_timestamp() where transfer_id=$1 and claim_id is not null",
    [e.id],
  );
  await worker().runOnce();
  await cleaned(e.id, e.stagingId, candidate_id, key_ref);
}, 30000);
