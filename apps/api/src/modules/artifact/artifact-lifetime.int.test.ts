import { randomBytes } from "node:crypto";
import { SessionArtifactCompletion } from "@ocw/contracts";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildApp } from "../../app";
import { completionFixture } from "../../testing-artifacts";
import type { DeviceReplicas } from "../../testing-device-replicas";
import { deviceBarrier } from "../../testing-work-session-core";

let fixture: Awaited<ReturnType<typeof completionFixture>>;
beforeAll(async () => {
  fixture = await completionFixture();
}, 180000);
afterAll(async () => {
  if (fixture) {
    await fixture.release();
    await fixture.f.close();
  }
});

async function publish() {
  const e = await fixture.begin();
  await e.put();
  const result = await e.complete();
  expect(result.status).toBe(200);
  const { receiptId } = SessionArtifactCompletion.parse(await result.json());
  const { peer } = fixture.f;
  peer.send({ type: "ack", commandId: e.id, ok: true, artifactReceipt: { transferId: e.id, receiptId } });
  await deviceBarrier(peer);
  expect(await fixture.inspect(e.id)).toMatchObject({ status: "published", items: 1, active: 2 });
  return e.id;
}

async function change(
  revision: number,
  patch: { artifactRetentionDays?: number; artifactStorageMode?: "enabled" | "disabled" | "encrypted_only" },
) {
  const response = await fixture.f.admin.request("PUT", "/api/v1/work-zone-policy", {
    expectedArtifactPolicyRevision: revision,
    ...patch,
  });
  expect(response.status).toBe(200);
  return response.body?.artifactPolicyRevision;
}

async function deadline(id: string) {
  const { f } = fixture;
  const { core } = (f.stack as DeviceReplicas).peer.built;
  return core.db.withTenant(
    f.actor(),
    async (tx) =>
      (
        await tx.execute<{
          days: number;
          scheduled: boolean;
          retired: boolean;
        }>(sql`select floor(extract(epoch from t.retire_at-a.published_at)/86400)::int days,
  q.due_at<=t.retire_at scheduled,t.retire_at<=clock_timestamp() retired
  from app.session_artifact_transfers t join app.session_artifact_cleanup q
  on q.transfer_id=t.id and q.kind='candidate' and q.object_id=t.candidate_id
  left join app.session_artifacts a on a.transfer_id=t.id where t.id=${id}`)
      ).rows[0],
  );
}

it("keeps a shorter publication cutoff after a longer policy and retires pending attempts and receipts on change", async () => {
  const { f } = fixture;
  const { core } = (f.stack as DeviceReplicas).peer.built;
  const live = await publish();
  const expired = await publish();
  const pending = await fixture.begin();
  // Seed a synthetic receipt before the link issuer lands. Observe it only as its reader.
  const setup = new pg.Client({ connectionString: f.stack.db.superuserUrl });
  await setup.connect();
  try {
    const link = await setup.query<{ id: string }>(
      `insert into app.session_artifact_links
      (organization_id,work_session_id,artifact_id,version,recipient_id,share_id,generation,token_hash,purpose,expires_at)
      select organization_id,work_session_id,artifact_id,version,recipient_id,id,generation,$3,'preview',clock_timestamp()+interval '60 seconds'
      from app.session_artifact_shares where transfer_id=$1 and recipient_id=$2 returning id`,
      [live, f.preview.userId, randomBytes(32).toString("hex")],
    );
    const linkId = link.rows[0]!.id;
    const receipt = () =>
      core.db.withTenant(
        f.actor(f.preview),
        async (tx) =>
          (await tx.execute(sql`select id from app.session_artifact_links where id=${linkId}`)).rows,
      );
    const other = { organizationId: f.group.foreignOrg, userId: f.group.outsider.userId };
    const foreign = () =>
      core.db.withTenant(other, async (tx) => ({
        publications: (await tx.execute(sql`select id from app.session_artifacts where transfer_id=${live}`))
          .rows,
        policy: (await tx.execute(sql`select artifact_policy_revision from app.work_zone_policies`)).rows,
        cleanup: (await tx.execute(sql`select * from app.due_session_artifact_cleanup(100)`)).rows,
      }));
    const before = await foreign();
    expect(before).toMatchObject({ publications: [], cleanup: [] });
    expect(await change(2, { artifactRetentionDays: 30 })).toBe(2);
    expect(await receipt()).toEqual([{ id: linkId }]);
    expect(await fixture.inspect(pending.id)).toMatchObject({ status: "pending" });
    expect(await change(2, { artifactRetentionDays: 7 })).toBe(3);
    expect(await deadline(live)).toMatchObject({ days: 7, scheduled: true, retired: false });
    expect(await receipt()).toEqual([]);
    expect(await fixture.inspect(pending.id)).toMatchObject({
      status: "failed",
      failure: "policy_changed",
      state: "abandoned",
    });
    expect((await pending.complete(true)).status).not.toBe(200);
    expect(await change(3, { artifactRetentionDays: 90, artifactStorageMode: "enabled" })).toBe(4);
    expect(await deadline(live)).toMatchObject({ days: 7, scheduled: true });
    expect(await change(4, { artifactRetentionDays: 3, artifactStorageMode: "encrypted_only" })).toBe(5);
    expect(await deadline(live)).toMatchObject({ days: 3, scheduled: true, retired: false });
    // Bring one stored deadline to the exact database clock boundary. No scheduler is required.
    await setup.query("update app.session_artifact_transfers set retire_at=clock_timestamp() where id=$1", [
      expired,
    ]);
    expect((await fixture.inspect(expired)).items).toBe(0);
    expect(await change(5, { artifactRetentionDays: 30 })).toBe(6);
    expect((await fixture.inspect(expired)).items).toBe(0);
    expect((await fixture.inspect(live)).items).toBe(1);
    expect(await change(6, { artifactStorageMode: "disabled" })).toBe(7);
    expect(await deadline(live)).toMatchObject({ scheduled: true, retired: true });
    expect(await change(7, { artifactStorageMode: "enabled" })).toBe(8);
    expect((await fixture.inspect(live)).items).toBe(0);
    expect(await foreign()).toEqual(before);
    const fresh = await buildApp(f.stack.env, { logger: false, secretStore: f.deps.core.secretStore });
    try {
      await fresh.app.ready();
      await fresh.core.db.withTenant(f.actor(), async (tx) => {
        expect(
          (
            await tx.execute(
              sql`select id from app.session_artifacts where transfer_id in (${live},${expired})`,
            )
          ).rows,
        ).toEqual([]);
      });
    } finally {
      await fresh.close();
    }
    expect(await receipt()).toEqual([]);
    expect(await foreign()).toEqual(before);
  } finally {
    await setup.end();
  }
}, 60000);
