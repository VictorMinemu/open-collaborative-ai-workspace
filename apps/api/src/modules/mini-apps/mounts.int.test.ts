import { randomUUID } from "node:crypto";
import { MiniAppMount, sampleVisit } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { SkillsStack } from "../../testing-skills";
import {
  appSession,
  fixtureContext,
  grantedRelease,
  miniAppStack,
  secondAna,
  seedDocument,
} from "./fixtures";
import { closeMiniAppMount, openMiniAppMount, renewMiniAppMount } from "./mounts";

let s: SkillsStack;
beforeAll(async () => {
  s = await miniAppStack();
});
afterAll(async () => s?.stop());

it("binds the mount to the authenticated member session, device, release, opaque handle and generation", async () => {
  const ctx = fixtureContext(s);
  const { scope, manifest } = await grantedRelease(s);
  const owner = await appSession(s);
  await seedDocument(s, scope.appId, manifest.collections[0]!.id, s.anaId, sampleVisit);
  const mount = MiniAppMount.parse(await openMiniAppMount(ctx, owner, scope));
  expect(mount.lastSeq).toBe(0);
  expect(mount.snapshot.pages.visits?.rows[0]?.values).toEqual(sampleVisit);
  const { mountId, handle } = mount;
  const ref = { mountId, scope, handle };
  for (const token of [handle, owner.sessionId, owner.userId, s.orgA, manifest.collections[0]!.id])
    expect(JSON.stringify(mount.snapshot)).not.toContain(token);
  expect(s.logs.join("")).not.toContain(handle);
  for (const user of [
    await appSession(s, "ana", await secondAna(s)),
    await appSession(s, "mia"),
    await appSession(s, "leo"),
    { ...owner, clientKind: "desktop" },
    { ...owner, sessionId: randomUUID() },
  ]) {
    await expect(renewMiniAppMount(ctx, user, ref)).rejects.toThrow();
    await expect(closeMiniAppMount(ctx, user, ref)).rejects.toThrow();
  }
  for (const bad of [
    { ...ref, handle: "b".repeat(43) },
    { ...ref, scope: { ...scope, generation: 2 } },
    { ...ref, mountId: randomUUID() },
  ])
    await expect(renewMiniAppMount(ctx, owner, bad)).rejects.toThrow();
  expect(Date.parse((await renewMiniAppMount(ctx, owner, ref)).expiresAt)).toBeGreaterThan(Date.now());
  await closeMiniAppMount(ctx, owner, ref);
  await expect(renewMiniAppMount(ctx, owner, ref)).rejects.toThrow();
});

it("refuses expired, logged out and missing sessions without receiving a new snapshot", async () => {
  const ctx = fixtureContext(s);
  const { scope } = await grantedRelease(s);
  const user = await appSession(s, "mia");
  const first = await openMiniAppMount(ctx, user, scope);
  await s.su.query("update app.mini_app_mounts set expires_at=now()-interval '5 seconds' where id=$1", [
    first.mountId,
  ]);
  await expect(renewMiniAppMount(ctx, user, first)).rejects.toThrow();
  const next = await openMiniAppMount(ctx, user, scope);
  await s.su.query("delete from auth.session where id=$1", [user.sessionId]);
  await expect(renewMiniAppMount(ctx, user, next)).rejects.toThrow();
  await expect(openMiniAppMount(ctx, user, scope)).rejects.toThrow();
});
