import { randomBytes } from "node:crypto";
import { MiniAppLinkReveal, type MiniAppPublicAction, MiniAppPublicResponse } from "@ocw/contracts";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { ok, type SkillsStack } from "../../testing-skills";
import { fixtureContext, seedDocument } from "./fixtures";
import { resolvePublicMiniApp } from "./public-access";
import { activePublic, approvePublic, publicPath, publicStack } from "./public-fixtures";
import { reservePublicRequest } from "./public-limits";
import { publicHandleHash } from "./public-links";
import { currentPublicPolicy } from "./public-policy";

let s: SkillsStack;
beforeAll(async () => {
  s = await publicStack();
});
afterAll(async () => s?.stop());

async function exchange(action: MiniAppPublicAction) {
  const ctx = fixtureContext(s);
  const client = await reservePublicRequest(ctx, "192.0.2.4");
  return MiniAppPublicResponse.parse(await resolvePublicMiniApp(ctx, action, client));
}

it("opens only the immutable reviewed bytes and checks the current authority again after rotation and revocation", async () => {
  const { appId, collectionId, handle, control, review } = await activePublic(s);
  const initial = await exchange({ op: "open", handle });
  expect(initial).toEqual({ approvedAt: expect.any(String), projection: review.projection });
  expect(JSON.stringify(initial)).not.toMatch(/PRIVATE|UNSELECTED|userId|releaseId|attempt|handle/);
  await seedDocument(s, appId, collectionId, s.anaId, { site: "Never in the copy", due: "2027-03-20" });
  expect(await exchange({ op: "open", handle })).toEqual(initial);
  expect(await exchange({ op: "check", handle })).toEqual({ active: true });
  await expect(
    exchange({ op: "submit", handle, attempt: handle, values: { site: "ignored" } }),
  ).rejects.toThrow("Mini app unavailable");
  const path = publicPath(appId);
  const rotated = MiniAppLinkReveal.parse(await ok(s.sam.request("POST", path + "/rotate", control)));
  await expect(exchange({ op: "check", handle })).rejects.toThrow("Mini app unavailable");
  const replacement = new URL(rotated.url).hash.slice(1);
  expect(await exchange({ op: "open", handle: replacement })).toEqual(initial);
  await ok(s.mia.request("POST", path + "/revoke", { ...control, revision: rotated.link.revision }));
  await expect(exchange({ op: "check", handle: replacement })).rejects.toThrow("Mini app unavailable");
});

it("resolves only three identifiers outside a tenant and refuses cross-tenant, member and epoch substitutions", async () => {
  const { appId, handle, link } = await activePublic(s);
  const ctx = fixtureContext(s);
  const { db } = ctx.core;
  const hash = publicHandleHash(handle);
  const found = await db.lookups.miniAppByDigest(hash);
  expect(found).toEqual({ organizationId: s.orgA, appId, linkId: link.id });
  expect(await db.lookups.miniAppByDigest(handle)).toBeNull();
  expect(await db.lookups.miniAppByDigest("0".repeat(64))).toBeNull();
  for (const tenant of [
    { organizationId: s.orgA, userId: s.samId },
    { organizationId: s.orgB },
    { organizationId: s.orgA },
  ]) {
    await db.withTenant(tenant, async (tx) => {
      const policy = await currentPublicPolicy(tx, ctx);
      if (!policy) throw new Error("Missing installation policy");
      expect((await tx.execute(sql`select * from app.lookup_mini_app_public(${hash})`)).rows).toEqual([]);
      const generation = policy.generation + (tenant.organizationId === s.orgA && !tenant.userId ? 1 : 0);
      expect(
        (
          await tx.execute(sql`select * from app.mini_app_public_payload(
        ${appId}::uuid,${link.id}::uuid,${hash},${generation},${policy.hash})`)
        ).rows,
      ).toEqual([]);
      expect(
        (await tx.execute(sql`select * from app.mini_app_snapshots where app_id=${appId}::uuid`)).rows,
      ).toEqual([]);
    });
  }
  const digest = randomBytes(32).toString("base64url");
  for (const missing of ["invalid", digest]) {
    await expect(exchange({ op: "open", handle: missing })).rejects.toThrow("Mini app unavailable");
  }
  // A historical fixture preserves the production rule that a link's window is immutable.
  const expired = await approvePublic(s);
  await s.su.query(
    `insert into app.mini_app_links(
    organization_id,app_id,review_id,release_id,collection_id,mode,handle_hash,activated_by,
    access_hash,audience_revision,created_at,expires_at)
    select s.organization_id,s.app_id,s.review_id,s.release_id,s.collection_id,s.mode,$1,r.requested_by,
      r.bindings->'public'->>'accessHash',r.audience_revision,now()-interval '2 days',now()-interval '1 day'
    from app.mini_app_snapshots s join app.mini_app_reviews r on r.id=s.review_id
    where s.review_id=$2`,
    [publicHandleHash(digest), expired.review.previewId],
  );
  expect(await db.lookups.miniAppByDigest(publicHandleHash(digest))).toBeNull();
  await expect(exchange({ op: "check", handle: digest })).rejects.toThrow("Mini app unavailable");
});

it("refuses a missing source right even when the epoch and the opaque identifier still match", async () => {
  const { handle, appId } = await activePublic(s);
  await s.su.query("delete from app.mini_app_rights where app_id=$1", [appId]);
  await expect(exchange({ op: "open", handle })).rejects.toThrow("Mini app unavailable");
});
