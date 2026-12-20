import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { SkillsStack } from "../../testing-skills";
import { sweepMiniAppStaging } from "./cleanup";
import { prepareDraft, stageMiniAppVersion } from "./drafts";
import { fixtureContext, miniAppStack, privateInput, seedRelease } from "./fixtures";
import { appObjectKeys } from "./objects";

let s: SkillsStack;
beforeAll(async () => {
  s = await miniAppStack();
});
afterAll(async () => s?.stop());
it("reclaims only expired, unreferenced uploads, retries storage failure and refuses a late promotion", async () => {
  const ctx = fixtureContext(s);
  const user = { organizationId: s.orgA, userId: s.anaId };
  const kept = await stageMiniAppVersion(ctx, user, privateInput());
  const promote = await prepareDraft(ctx, user, privateInput());
  const rows = await s.su.query(
    'select id,organization_id as "organizationId",app_id as "appId",source_hash as "sourceHash" from app.mini_app_stages',
  );
  const live = rows.rows.find((r) => r.appId === kept.appId);
  const orphan = rows.rows.find((r) => r.appId !== kept.appId);
  const key = appObjectKeys(orphan).version;
  expect(await sweepMiniAppStaging(ctx, s.orgA)).toBe(0);
  await s.su.query("update app.mini_app_stages set created_at=now()-interval '25 hours'");
  expect(await sweepMiniAppStaging(ctx, s.orgB)).toBe(0);
  const unavailable = {
    ...ctx,
    storage: {
      ...ctx.storage,
      remove: async () => {
        throw new Error("offline");
      },
    },
  };
  await expect(sweepMiniAppStaging(unavailable, s.orgA)).rejects.toThrow();
  expect(await ctx.storage.head(key)).not.toBeNull();
  await expect(ctx.core.db.withTenant(user, promote)).rejects.toThrow();
  expect(await sweepMiniAppStaging(ctx, s.orgA)).toBe(1);
  expect(await sweepMiniAppStaging(ctx, s.orgA)).toBe(0);
  expect(await ctx.storage.head(key)).toBeNull();
  expect(await ctx.storage.head(appObjectKeys(live).version)).not.toBeNull();
  expect((await s.su.query("select id from app.mini_app_stages")).rows).toEqual([{ id: live.id }]);
  expect(await sweepMiniAppStaging(ctx, randomUUID())).toBe(0);
});

it("sweeps expired cursors, mounts, receipts and unsubmitted previews only from a system task in that tenant", async () => {
  const { scope, versionId, manifest } = await seedRelease(s);
  const collection = manifest.collections[0]!;
  const args = [s.orgA, scope.appId, scope.releaseId, s.anaId, scope.digest];
  const session = randomUUID();
  // Expiry is fixture data. The runner and app have no time-travel or privilege flags.
  for (const [letter, seconds] of [
    ["c", -10],
    ["d", 60],
  ] as const) {
    const key = letter.repeat(64);
    await s.su.query(
      `insert into app.mini_app_mounts
      (organization_id,app_id,release_id,user_id,access_hash,handle_hash,session_id,audience_revision,created_at,expires_at)
      values($1,$2,$3,$4,$5,$6,$7,0,now()-interval '1 minute',now()+$8*interval '1 second')`,
      [...args, key, session, seconds],
    );
    await s.su.query(
      `insert into app.mini_app_cursors
      (organization_id,app_id,release_id,user_id,query_hash,handle_hash,collection_id,last_row_id,created_at,expires_at)
      values($1,$2,$3,$4,$5,$6,$7,$8,now()-interval '1 minute',now()+$9*interval '1 second')`,
      [...args, key, collection.id, randomUUID(), seconds],
    );
    await s.su.query(
      `insert into app.mini_app_receipts
      (organization_id,app_id,release_id,user_id,actor_hash,operation_hash,collection_id,request_id,row_id,version,created_at,expires_at)
      values($1,$2,$3,$4,$5,$6,$7,$8,$9,1,now()-interval '1 minute',now()+interval '2 minutes')`,
      [...args, key, collection.id, randomUUID(), randomUUID()],
    );
    await s.su.query(
      `insert into app.mini_app_reviews
      (organization_id,app_id,base_release_id,requested_by,plan_hash,policy_hash,version_id,kind,status,request,impact,data_revision,audience_revision,created_at,expires_at)
      values($1,$2,$3,$4,$5,$6,$7,'publish','preview','{}','{}',0,0,now()-interval '1 minute',now()+$8*interval '1 second')`,
      [...args, key, versionId, seconds],
    );
  }
  // Receipt admission rejects expired input and clears expired siblings on insert.
  // Model time passing only after both valid receipts have been admitted.
  await s.su.query(
    "update app.mini_app_receipts set expires_at=now()-interval '10 seconds' where app_id=$1 and operation_hash=$2",
    [scope.appId, "c".repeat(64)],
  );
  const { core } = fixtureContext(s);
  const expire = (organizationId: string, userId: string | null) =>
    core.db.withTenant(
      { organizationId, userId },
      async (tx) =>
        (await tx.execute<{ removed: number }>(sql`select app.sweep_mini_app_metadata() as removed`)).rows[0]
          ?.removed,
    );
  expect(await expire(s.orgA, s.anaId)).toBe(0);
  expect(await expire(s.orgB, null)).toBe(0);
  expect(await expire(s.orgA, null)).toBe(4);
  expect(await expire(s.orgA, null)).toBe(0);
  const rows = await s.su.query(
    `select
    (select count(*)::int from app.mini_app_mounts where app_id=$1) mounts,
    (select count(*)::int from app.mini_app_cursors where app_id=$1) cursors,
    (select count(*)::int from app.mini_app_receipts where app_id=$1) receipts,
    (select count(*)::int from app.mini_app_reviews where app_id=$1 and status='preview') previews,
    (select count(*)::int from app.mini_app_reviews where app_id=$1 and approval_id is not null) reviews,
    (select count(*)::int from app.mini_app_releases where app_id=$1) releases`,
    [scope.appId],
  );
  expect(rows.rows).toEqual([{ mounts: 1, cursors: 1, receipts: 1, previews: 1, reviews: 1, releases: 1 }]);
});
