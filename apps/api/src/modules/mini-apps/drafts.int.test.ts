import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { SkillsStack } from "../../testing-skills";
import { readMiniAppSource, stageMiniAppVersion } from "./drafts";
import { fixtureContext, miniAppStack, privateInput } from "./fixtures";
import { appObjectKeys } from "./objects";

let s: SkillsStack;
beforeAll(async () => {
  s = await miniAppStack();
});
afterAll(async () => s?.stop());
it("binds a retry to one owner, request and digest, audits ids and never shares a private draft", async () => {
  const ctx = fixtureContext(s);
  const user = { organizationId: s.orgA, userId: s.anaId };
  const input = privateInput();
  const [a, b] = await Promise.all([
    stageMiniAppVersion(ctx, user, input),
    stageMiniAppVersion(ctx, user, input),
  ]);
  expect(a.versionId).toBe(b.versionId);
  await expect(stageMiniAppVersion(ctx, user, { ...input, source: input.source + " " })).rejects.toThrow();
  const c = await stageMiniAppVersion(ctx, user, {
    ...input,
    requestId: randomUUID(),
    source: input.source + " ",
  });
  expect(c.digest).not.toBe(a.digest);
  const read = (userId: string, organizationId = s.orgA) =>
    readMiniAppSource(ctx, { userId, organizationId }, a.versionId);
  expect(await read(s.anaId)).toBe(input.source);
  expect(await readMiniAppSource(ctx, user, c.versionId)).toBe(input.source + " ");
  await expect(read(s.samId)).rejects.toThrow();
  await expect(read(s.leoId, s.orgB)).rejects.toThrow();
  const stages = await s.su.query(
    'select s.id,s.organization_id as "organizationId",s.app_id as "appId",s.source_hash as "sourceHash" from app.mini_app_stages s join app.mini_app_versions v on v.stage_id=s.id where v.id=$1',
    [a.versionId],
  );
  await ctx.storage.remove([appObjectKeys(stages.rows[0]).version]);
  await expect(read(s.anaId)).rejects.toThrow();
  expect(s.logs.join("")).not.toContain(input.source);
});

it("does not create a version after a failed put or unsupported document", async () => {
  const ctx = fixtureContext(s);
  const user = { organizationId: s.orgA, userId: s.miaId };
  const offline = {
    ...ctx,
    storage: {
      ...ctx.storage,
      put: async () => {
        throw new Error("offline");
      },
    },
  };
  await expect(stageMiniAppVersion(offline, user, privateInput())).rejects.toThrow("Mini app unavailable");
  await expect(
    stageMiniAppVersion(ctx, user, { ...privateInput(), source: "<script>bad</script>" }),
  ).rejects.toThrow();
  expect(
    (await s.su.query("select id from app.mini_app_versions where author_id=$1", [user.userId])).rows,
  ).toHaveLength(0);
});

it("enforces the tenth draft atomically for competing requests", async () => {
  const ctx = fixtureContext(s);
  const user = { organizationId: s.orgA, userId: s.liaId };
  const draft = () => stageMiniAppVersion(ctx, user, privateInput());
  for (let i = 0; i < 9; i++) await draft();
  const competing = await Promise.allSettled([draft(), draft()]);
  expect(competing.filter((v) => v.status === "fulfilled")).toHaveLength(1);
  expect(
    (await s.su.query("select id from app.mini_apps where created_by=$1", [user.userId])).rows,
  ).toHaveLength(10);
});
