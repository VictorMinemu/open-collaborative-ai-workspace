import { afterAll, beforeAll, expect, it } from "vitest";
import { fails, ok, type SkillsStack } from "../../testing-skills";
import { appSession, fixtureContext, grantFixture, miniAppStack } from "./fixtures";
import { openMiniAppMount, recheckDelivery } from "./mounts";
import {
  adminFixture,
  appRoute,
  currentRelease,
  decideAs,
  impactAs,
  proposeAs,
  requestAs,
} from "./review-fixtures";

let s: SkillsStack;
beforeAll(async () => {
  s = await miniAppStack();
});
afterAll(async () => s?.stop());
it("scopes history to eligible managers, lists granted apps and unpublishes without deleting records", async () => {
  const review = await proposeAs(s.ana);
  await decideAs(s.sam, review);
  const base = appRoute(review.appId);
  const { scope, compiled } = await currentRelease(s, review.appId);
  const ctx = fixtureContext(s);
  const ana = await appSession(s);
  const mia = await appSession(s, "mia");
  await fails(s.mia.request("GET", base), 404);
  await fails(s.leo.request("GET", base), 404);
  await fails(s.mia.request("GET", base + "/releases"), 404);
  expect((await ok(s.sam.request("GET", base))).summary.audience).toBe("management");
  await expect(openMiniAppMount(ctx, await appSession(s, "sam"), scope)).rejects.toThrow();
  await grantFixture(s, review.appId, { kind: "team", id: s.sales }, compiled.manifest.collections);
  expect((await ok(s.mia.request("GET", base))).summary.scope).toEqual(scope);
  expect((await ok(s.mia.request("GET", "/api/v1/mini-apps?q=inspection"))).apps).toHaveLength(1);
  expect((await ok(s.mia.request("GET", "/api/v1/mini-apps?q=other"))).apps).toHaveLength(0);
  const history = await ok(s.sam.request("GET", base + "/releases"));
  expect(history.releases[0].scope).toEqual(scope);
  expect(JSON.stringify(history)).not.toContain(compiled.manifest.title);
  const a = await openMiniAppMount(ctx, ana, scope);
  const b = await openMiniAppMount(ctx, mia, scope);
  await fails(s.ana.request("POST", base + "/unpublish", { scope }), 403);
  await fails(s.sam.request("POST", base + "/unpublish", { scope: { ...scope, generation: 2 } }), 409);
  await ok(s.sam.request("POST", base + "/unpublish", { scope }));
  await expect(recheckDelivery(ctx, ana, a)).rejects.toThrow();
  await expect(recheckDelivery(ctx, mia, b)).rejects.toThrow();
  await fails(s.mia.request("GET", base), 404);
  expect((await ok(s.sam.request("GET", base + "/releases"))).releases[0]).toMatchObject({
    active: false,
    recoverable: true,
  });
  expect((await ok(s.sam.request("GET", "/api/v1/mini-apps"))).apps[0]).toMatchObject({ active: false });
  expect((await ok(s.mia.request("GET", "/api/v1/mini-apps"))).apps).toEqual([]);
  await adminFixture(s);
  const prior = await impactAs(s.sam, review.appId, {
    kind: "recovery",
    releaseId: scope.releaseId,
    transforms: [],
  });
  const pending = await requestAs(s.sam, prior);
  expect((await currentRelease(s, review.appId)).active).toBe(false);
  expect((await decideAs(s.mia, pending)).status).toBe("applied");
  const restored = await currentRelease(s, review.appId);
  expect(restored.active).toBe(true);
  expect(restored.scope.generation).toBe(2);
  expect(restored.scope.releaseId).not.toBe(scope.releaseId);
  await expect(recheckDelivery(ctx, ana, a)).rejects.toThrow();
});
