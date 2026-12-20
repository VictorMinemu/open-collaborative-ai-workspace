import { afterAll, beforeAll, expect, it } from "vitest";
import type { SkillsStack } from "../../testing-skills";
import { resolveMiniAppAccess } from "./access";
import { fixtureContext, grantFixture, miniAppStack, seedRelease } from "./fixtures";

let s: SkillsStack;
beforeAll(async () => {
  s = await miniAppStack();
});
afterAll(async () => s?.stop());

it("intersects active team and person rights with declared operations and the current organization", async () => {
  const ctx = fixtureContext(s);
  const { scope, manifest } = await seedRelease(s);
  const access = (userId: string, organizationId = s.orgA) =>
    ctx.core.db.withTenant({ organizationId, userId }, (tx) =>
      resolveMiniAppAccess(tx, ctx, { userId }, scope),
    );
  for (const user of [s.samId, s.miaId, s.anaId]) await expect(access(user)).rejects.toThrow();
  await grantFixture(s, scope.appId, { kind: "team", id: s.sales }, [manifest.collections[0]!], {
    write: false,
    export: true,
  });
  await grantFixture(s, scope.appId, { kind: "person", id: s.anaId }, manifest.collections, {
    write: true,
    export: false,
  });
  const ana = await access(s.anaId);
  expect(ana.collections.get("visits")?.operations).toEqual(expect.arrayContaining(["update", "export"]));
  expect(ana.collections.get("notes")?.operations).not.toContain("export");
  expect((await access(s.miaId)).collections.get("visits")?.operations).not.toContain("update");
  expect((await access(s.miaId)).collections.has("notes")).toBe(false);
  await expect(access(s.leoId, s.orgB)).rejects.toThrow();
  await expect(access(s.leoId)).rejects.toThrow();
  await s.su.query("delete from app.unit_memberships where user_id=$1 and unit_id=$2", [s.miaId, s.sales]);
  await expect(access(s.miaId)).rejects.toThrow();
  await grantFixture(s, scope.appId, { kind: "organization", id: s.orgA }, manifest.collections, {
    write: false,
    export: false,
  });
  expect((await access(s.miaId)).collections.has("notes")).toBe(true);
  await s.su.query(
    "update app.org_members set deactivated_at=now() where user_id=$1 and organization_id=$2",
    [s.miaId, s.orgA],
  );
  await expect(access(s.miaId)).rejects.toThrow();
  expect((await access(s.anaId)).accessHash).not.toBe(ana.accessHash);
});
