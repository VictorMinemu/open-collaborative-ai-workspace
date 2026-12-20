import { afterAll, beforeAll, expect, it } from "vitest";
import { type SearchWorld, startSearchWorld } from "../../testing-search";
import { ok } from "../../testing-skills";
import { readableSet } from "./readable";

let s: SearchWorld;
beforeAll(async () => {
  s = await startSearchWorld();
});
afterAll(async () => {
  await s?.stop();
});

function read(userId: string, organizationId = s.orgA) {
  const { core, memory } = s.stack.built;
  return core.db.withTenant({ organizationId, userId }, (tx) => readableSet(tx, core, { userId, memory }));
}
it("returns the resolver's conversation ids, readable memory scope and file ids, and the Saved owner", async () => {
  const a = await read(s.anaId);
  expect(a.conversationIds).toEqual(
    expect.arrayContaining([
      s.conv.dm,
      s.conv.agent,
      s.conv.group,
      s.conv.ventas,
      s.conv.general,
      s.conv.ai,
      s.conv.board,
    ]),
  );
  expect(a.conversationIds).not.toContain(s.conv.direction);
  expect(a.conversationIds).not.toContain(s.conv.miaDm);
  expect(a.ownerUserId).toBe(s.anaId);
  expect(a.memoryScopeIds).toContain(s.ids.anaScope);
  expect(a.memoryFileIds).toContain(s.ids.anaMemory);
  expect(a.memoryFileIds).not.toContain(s.ids.miaMemory);
});
it("Leo gets none of Ana's organization, and Sam the admin gets neither Mia's DM nor her private scope", async () => {
  const other = await read(s.leoId, s.orgB);
  expect(other.conversationIds).toEqual([s.conv.other]);
  expect(other.memoryFileIds).not.toContain(s.ids.anaMemory);
  const admin = await read(s.samId);
  expect(admin.conversationIds).not.toContain(s.conv.miaDm);
  expect(admin.conversationIds).not.toContain(s.conv.agent);
  expect(admin.memoryScopeIds).not.toContain(s.ids.miaScope);
});
it("a folder deny wins even though another file in the same scope is readable", async () => {
  await ok(
    s.sam.request("POST", "/api/v1/permission-rules", {
      scopeUnitId: s.sales,
      subjectKind: "user",
      subjectId: s.anaId,
      permission: "memory.read",
      effect: "deny",
      pathPrefix: "hr/",
    }),
  );
  const a = await read(s.anaId);
  expect(a.memoryFileIds).toContain(s.ids.teamMemory);
  expect(a.memoryFileIds).not.toContain(s.ids.hrMemory);
});
