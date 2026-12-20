import { randomUUID } from "node:crypto";
import { inspectionExample, type MiniAppImpactRequest, sampleVisit } from "@ocw/contracts";
import { miniAppDocuments, miniAppReviews } from "@ocw/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { SkillsStack } from "../../testing-skills";
import { stageMiniAppVersion } from "./drafts";
import { fixtureContext, miniAppStack, seedDocument, seedRelease } from "./fixtures";
import { previewMiniAppChange, recheckMiniAppImpact } from "./impact";

let s: SkillsStack;
beforeAll(async () => {
  s = await miniAppStack();
});
afterAll(async () => s?.stop());
it("computes impact against the exact private rows without returning values to the author or a foreign tenant", async () => {
  const ctx = fixtureContext(s);
  const base = structuredClone(inspectionExample);
  const c = base.manifest.collections[0]!;
  c.mode = "personal";
  c.source = { kind: "documents", publicFields: [] };
  const { scope } = await seedRelease(s, base);
  const { appId } = scope;
  const canary = "Only_Mia_can_read";
  await seedDocument(s, appId, c.id, s.miaId, { ...sampleVisit, site: canary });
  await seedDocument(s, appId, c.id, s.anaId, { ...sampleVisit, site: "Short" });
  const field = c.fields[0]!;
  if (field.type !== "text") throw new Error("fixture");
  field.maxLength = 6;
  const actor = { userId: s.samId, organizationId: s.orgA };
  const foreign = { userId: s.leoId, organizationId: s.orgB };
  const draft = await stageMiniAppVersion(ctx, actor, { ...base, base: scope, requestId: randomUUID() });
  const input: MiniAppImpactRequest = { kind: "release", versionId: draft.versionId, transforms: [] };
  const db = ctx.core.db;
  const view = await db.withTenant(actor, (tx) => previewMiniAppChange(tx, ctx, s.samId, appId, input));
  expect(view.impact).toMatchObject({
    kind: "migration",
    affected: 2,
    rejected: 1,
    retained: 0,
    reversible: false,
  });
  expect(JSON.stringify(view)).not.toContain(canary);
  await db.withTenant(actor, async (tx) => {
    expect(await tx.select().from(miniAppDocuments)).toHaveLength(0);
    const rows = await tx.select().from(miniAppReviews).where(eq(miniAppReviews.id, view.previewId));
    expect(JSON.stringify(rows)).not.toContain(canary);
  });
  expect(s.logs.join("")).not.toContain(canary);
  await db.withTenant(foreign, async (tx) => {
    const count = await tx.execute(
      sql`select * from app.mini_app_impact(${appId}::uuid,${draft.versionId}::uuid,${scope.releaseId}::uuid,null,'[]'::jsonb,null)`,
    );
    expect(count.rows).toEqual([]);
    expect(await tx.select().from(miniAppReviews)).toHaveLength(0);
  });
  await expect(
    db.withTenant(foreign, (tx) => previewMiniAppChange(tx, ctx, s.leoId, appId, input)),
  ).rejects.toThrow();
});

it("binds typed defaults, validation, quota and the locked data revision into a stale-safe preview", async () => {
  const ctx = fixtureContext(s);
  const { scope } = await seedRelease(s);
  const { appId } = scope;
  const base = structuredClone(inspectionExample);
  const c = base.manifest.collections[0]!;
  await seedDocument(s, appId, c.id, s.miaId, sampleVisit);
  c.fields.push({ id: "team", type: "text", maxLength: 20, writable: true, label: "Team", required: true });
  const actor = { userId: s.anaId, organizationId: s.orgA };
  const draft = await stageMiniAppVersion(ctx, actor, { ...base, base: scope, requestId: randomUUID() });
  const input: MiniAppImpactRequest = {
    kind: "release",
    versionId: draft.versionId,
    transforms: [{ kind: "default", collectionId: c.id, field: "team", value: "Operations" }],
  };
  const { db } = ctx.core;
  const view = await db.withTenant(actor, (tx) => previewMiniAppChange(tx, ctx, s.anaId, appId, input));
  expect(view.impact).toMatchObject({
    kind: "migration",
    affected: 1,
    rejected: 0,
    retained: 1,
    reversible: true,
  });
  const verify = () => db.withTenant(actor, (tx) => recheckMiniAppImpact(tx, ctx, view.previewId));
  expect((await verify()).review.id).toBe(view.previewId);
  await seedDocument(s, appId, c.id, s.anaId, sampleVisit);
  await expect(verify()).rejects.toThrow("changed");
});
