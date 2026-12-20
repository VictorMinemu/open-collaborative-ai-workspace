import { afterAll, beforeAll, expect, it } from "vitest";
import { type GrowthWorld, startGrowthWorld } from "../../testing-memory-growth";
import { ok } from "../../testing-skills";

let s: GrowthWorld;
beforeAll(async () => {
  s = await startGrowthWorld();
});
afterAll(async () => {
  await s?.stop();
});
const create = (path: string, content: string) =>
  s.ana.request("POST", `/api/v1/memory/scopes/${s.ids.anaScope}/files`, { path, content });
const disable = () =>
  s.su.query("update app.org_members set deactivated_at=now() where user_id=$1", [s.miaId]);

import { randomUUID } from "node:crypto";

it("binds canonical cards to live people and keeps legacy names ordinary", async () => {
  const named = await ok(create("people/Ana Pe\u0301rez.md", "Historical notes"));
  expect(named.path).toBe("people/Ana Pérez.md");
  const path = `PEOPLE/${s.miaId.toUpperCase()}.md`;
  const live = await ok(create(path, "Contact Mia"));
  const route = `/api/v1/memory/files/${live.id}`;
  const gone = await create(`people/${randomUUID()}.md`, "Missing");
  const other = await create(`people/${s.leoId}.md`, "Cross-tenant");
  expect(gone.status).toBe(404);
  expect(other).toEqual(gone);
  expect((await ok(s.ana.request("GET", route))).id).toBe(live.id);
  expect((await s.sam.request("GET", route)).status).toBe(404);
  const { core, memory } = s.stack.built;
  const decide = (unbounded: boolean) =>
    core.db.withTenant({ organizationId: s.orgA, userId: s.anaId }, (tx) =>
      memory.decideAgentRead(tx, {
        agentId: s.nova,
        onBehalfOfUserId: s.anaId,
        scopeId: s.ids.anaScope,
        audience: { userIds: [s.anaId], unbounded },
        path,
      }),
    );
  expect((await decide(false)).allowed).toBe(true);
  expect((await decide(true)).allowed).toBe(false);
  await disable();
  for (const suffix of ["", "/revisions", "/revisions/1"])
    expect((await s.ana.request("GET", route + suffix)).status).toBe(404);
  expect((await decide(false)).allowed).toBe(false);
  const list = await ok(s.ana.request("GET", `/api/v1/memory/scopes/${s.ids.anaScope}/files`));
  expect(JSON.stringify(list)).not.toContain(live.id);
  expect(JSON.stringify(list)).toContain(named.id);
  const ana = await ok(create(`people/${s.anaId}.md`, "Ana"));
  await ok(
    s.sam.request("POST", "/api/v1/permission-rules", {
      scopeUnitId: null,
      subjectKind: "user",
      subjectId: s.anaId,
      permission: "member.read",
      effect: "deny",
    }),
  );
  expect((await s.ana.request("GET", `/api/v1/memory/files/${ana.id}`)).status).toBe(404);
});
