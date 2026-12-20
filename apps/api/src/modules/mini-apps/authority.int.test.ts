import { afterAll, beforeAll, expect, it } from "vitest";
import { type SkillsStack, startSkillsStack } from "../../testing-skills";
import { createPermissionService } from "../organization";
import { appAuthority } from "./authority";

let s: SkillsStack;
beforeAll(async () => {
  s = await startSkillsStack();
});
afterAll(async () => s?.stop());
it("rechecks the active tenant member in a fresh statement after an independent membership change", async () => {
  const { db } = s.stack.built.core;
  const perms = createPermissionService(s.stack.built.core);
  const as = (userId: string) =>
    db.withTenant({ organizationId: s.orgA, userId }, (tx) => appAuthority(tx, perms, { userId }));
  expect(await as(s.samId)).toEqual({ use: true, draft: true, publish: true, share: true });
  expect(await as(s.liaId)).toEqual({ use: true, draft: true, publish: false, share: false });
  expect(await as(s.leoId)).toEqual({ use: false, draft: false, publish: false, share: false });
  await db.withTenant({ organizationId: s.orgA, userId: s.anaId }, async (tx) => {
    expect((await appAuthority(tx, perms, { userId: s.anaId })).use).toBe(true);
    await s.su.query(
      "update app.org_members set deactivated_at=now() where user_id=$1 and organization_id=$2",
      [s.anaId, s.orgA],
    );
    expect((await appAuthority(tx, perms, { userId: s.anaId })).use).toBe(false);
  });
});
