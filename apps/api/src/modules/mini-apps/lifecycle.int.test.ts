import { afterAll, beforeAll, expect, it } from "vitest";
import { ok, type SkillsStack } from "../../testing-skills";
import { readMiniAppSource, stageMiniAppVersion } from "./drafts";
import { fixtureContext, miniAppStack, privateInput } from "./fixtures";
import { invalidateAppAuthority } from "./lifecycle";

let s: SkillsStack;
beforeAll(async () => {
  s = await miniAppStack();
});
afterAll(async () => s?.stop());

it("binds authority loss to this tenant and never hands a disabled person's source to administrators", async () => {
  const ctx = fixtureContext(s);
  const user = { organizationId: s.orgA, userId: s.anaId };
  const input = privateInput();
  const draft = await stageMiniAppVersion(ctx, user, input);
  const prune = (organizationId: string, userId: string) =>
    ctx.core.db.withTenant({ organizationId, userId }, (tx) =>
      invalidateAppAuthority(tx, ctx, { userId: s.anaId, disabled: true }),
    );
  await prune(s.orgB, s.leoId);
  expect(await readMiniAppSource(ctx, user, draft.versionId)).toBe(input.source);
  await ok(s.sam.request("POST", "/api/v1/members/" + s.anaId + "/deactivate", {}));
  await prune(s.orgA, s.samId);
  await prune(s.orgA, s.samId);
  for (const userId of [s.anaId, s.samId, s.leoId])
    await expect(readMiniAppSource(ctx, { ...user, userId }, draft.versionId)).rejects.toThrow();
  expect(
    (await s.su.query("select author_id from app.mini_app_versions where id=$1", [draft.versionId])).rows,
  ).toEqual([{ author_id: s.anaId }]);
});
