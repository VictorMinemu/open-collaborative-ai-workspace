import { randomUUID } from "node:crypto";
import { sampleVisit } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { SkillsStack } from "../../testing-skills";
import { lockApp } from "./access";
import { stageMiniAppVersion } from "./drafts";
import { fixtureContext, grantedRelease, miniAppStack, privateInput } from "./fixtures";
import { previewMiniAppChange } from "./impact";
import { freshRelease } from "./release";
import { mutateMiniApp } from "./write";

let s: SkillsStack;
beforeAll(async () => {
  s = await miniAppStack();
});
afterAll(async () => s?.stop());
it("waits for a competing writer, then re-reads all facts and rejects the stale preview", async () => {
  const { scope } = await grantedRelease(s);
  const ctx = fixtureContext(s);
  const { db } = ctx.core;
  const user = { userId: s.anaId, organizationId: s.orgA };
  const actor = { userId: user.userId };
  const draft = await stageMiniAppVersion(ctx, user, {
    ...privateInput(),
    base: scope,
    source: privateInput().source + "\n",
  });
  const preview = await db.withTenant(user, (tx) =>
    previewMiniAppChange(tx, ctx, s.anaId, scope.appId, {
      kind: "release",
      versionId: draft.versionId,
      transforms: [],
    }),
  );
  const release = Promise.withResolvers<void>(),
    waiting = Promise.withResolvers<void>();
  const writer = db.withTenant(user, async (tx) => {
    await lockApp(tx, scope.appId);
    waiting.resolve();
    await release.promise;
    await mutateMiniApp(
      tx,
      ctx,
      actor,
      scope,
      { op: "ocw.db.create", alias: "visits", values: sampleVisit },
      { id: randomUUID(), issuedAt: new Date().toISOString() },
    );
  });
  await waiting.promise;
  const blocked = Promise.withResolvers<void>();
  const check = db.withTenant(user, async (tx) => {
    blocked.resolve();
    return freshRelease(tx, ctx, preview.previewId);
  });
  await blocked.promise;
  release.resolve();
  await writer;
  await expect(check).rejects.toThrow("changed");
  expect(
    (await s.su.query("select generation from app.mini_app_heads where app_id=$1", [scope.appId])).rows,
  ).toEqual([{ generation: 1 }]);
});
