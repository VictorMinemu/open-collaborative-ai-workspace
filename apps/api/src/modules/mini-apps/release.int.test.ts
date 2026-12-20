import { randomUUID } from "node:crypto";
import { inspectionExample, sampleVisit } from "@ocw/contracts";
import { miniAppHeads, miniAppRetained } from "@ocw/db";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { SkillsStack } from "../../testing-skills";
import { fixtureContext, grantFixture, miniAppStack, seedDocument } from "./fixtures";
import { adminFixture, currentRelease, decideAs, impactAs, proposeAs, requestAs } from "./review-fixtures";
import { mutateMiniApp } from "./write";

let s: SkillsStack;
beforeAll(async () => {
  s = await miniAppStack();
  await adminFixture(s);
});
afterAll(async () => s?.stop());

it("requires the platform decision even for an administrator and creates a new reviewed release on recovery", async () => {
  const ctx = fixtureContext(s);
  const draft = await proposeAs(s.ana);
  const { appId } = draft;
  const sam = { organizationId: s.orgA, userId: s.samId };
  await expect(
    ctx.core.db.withTenant(sam, (tx) =>
      tx
        .insert(miniAppHeads)
        .values({ organizationId: s.orgA, appId, generation: 1, releaseId: randomUUID() }),
    ),
  ).rejects.toThrow();
  expect((await decideAs(s.sam, draft)).status).toBe("applied");
  const first = await currentRelease(s, appId);
  const next = structuredClone(inspectionExample);
  const visits = next.manifest.collections[0]!;
  const row = await seedDocument(s, appId, visits.id, s.anaId, sampleVisit);
  await grantFixture(s, appId, { kind: "person", id: s.anaId }, [visits]);
  visits.fields.splice(3, 1);
  const migration = await proposeAs(s.ana, { ...next, requestId: randomUUID(), base: first.scope }, [
    { kind: "retain", collectionId: visits.id, field: "priority" },
  ]);
  expect(migration.impact).toMatchObject({ kind: "migration", retained: 1, rejected: 0 });
  expect((await decideAs(s.mia, migration)).status).toBe("applied");
  const second = await currentRelease(s, appId);
  const data = async () =>
    (await s.su.query("select id,body from app.mini_app_documents where app_id=$1 order by id", [appId]))
      .rows;
  expect((await data())[0].body.priority).toBeUndefined();
  expect(await ctx.core.db.withTenant(sam, (tx) => tx.select().from(miniAppRetained))).toHaveLength(0);
  const newRecord = await ctx.core.db.withTenant({ organizationId: s.orgA, userId: s.anaId }, async (tx) => {
    const ticket = () => ({ id: randomUUID(), issuedAt: new Date().toISOString() });
    await mutateMiniApp(
      tx,
      ctx,
      { userId: s.anaId },
      second.scope,
      {
        op: "ocw.db.update",
        alias: "visits",
        id: row,
        version: 2,
        values: { site: "After migration" },
        unset: [],
      },
      ticket(),
    );
    return mutateMiniApp(
      tx,
      ctx,
      { userId: s.anaId },
      second.scope,
      { op: "ocw.db.create", alias: "visits", values: { site: "New", due: "2026-12-26" } },
      ticket(),
    );
  });
  const recovery = await requestAs(
    s.sam,
    await impactAs(s.sam, appId, { kind: "recovery", releaseId: first.scope.releaseId, transforms: [] }),
  );
  expect((await decideAs(s.mia, recovery)).status).toBe("applied");
  const restored = await currentRelease(s, appId);
  expect(restored.scope.generation).toBe(3);
  expect(restored.scope.digest).toBe(first.scope.digest);
  expect(restored.scope.releaseId).not.toBe(first.scope.releaseId);
  expect(await data()).toEqual(
    expect.arrayContaining([
      { id: row, body: { ...sampleVisit, site: "After migration" } },
      { id: newRecord.id, body: { site: "New", due: "2026-12-26" } },
    ]),
  );
});

it("rolls back quota, private history and the active pointer if the release audit fails", async () => {
  const ctx = fixtureContext(s);
  const proposal = await proposeAs(s.ana);
  await decideAs(s.sam, proposal);
  const first = await currentRelease(s, proposal.appId);
  const next = structuredClone(inspectionExample);
  const c = next.manifest.collections[0]!;
  await seedDocument(s, proposal.appId, c.id, s.miaId, sampleVisit);
  c.fields.splice(3, 1);
  const migration = await proposeAs(s.ana, { ...next, requestId: randomUUID(), base: first.scope }, [
    { kind: "retain", collectionId: c.id, field: "priority" },
  ]);
  const previous = ctx.core.audit.record.bind(ctx.core.audit);
  const fail = vi.spyOn(ctx.core.audit, "record").mockImplementation(async (tx, input) => {
    if (input.action === "mini_app.migrated") throw new Error("Injected release audit failure");
    return previous(tx, input);
  });
  try {
    expect((await decideAs(s.sam, migration)).status).toBe("failed");
  } finally {
    fail.mockRestore();
  }
  expect((await currentRelease(s, proposal.appId)).scope).toEqual(first.scope);
  expect(
    (await s.su.query("select body from app.mini_app_documents where app_id=$1", [proposal.appId])).rows,
  ).toEqual([{ body: sampleVisit }]);
  expect(
    (await s.su.query("select recovery_bytes from app.mini_app_usage where app_id=$1", [proposal.appId]))
      .rows[0].recovery_bytes,
  ).toBe(0);
});
