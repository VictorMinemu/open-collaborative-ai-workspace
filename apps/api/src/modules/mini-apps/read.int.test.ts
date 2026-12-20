import { randomUUID } from "node:crypto";
import { inspectionExample, type MiniAppQuery, type MiniAppRead, sampleVisit } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { SkillsStack } from "../../testing-skills";
import { fixtureContext, grantedRelease, miniAppStack, seedDocument } from "./fixtures";
import { queryMiniApp } from "./read";

let s: SkillsStack;
beforeAll(async () => {
  s = await miniAppStack();
});
afterAll(async () => s?.stop());

it("filters personal rows before a stable page and count, withholding sort values and cursor details", async () => {
  const ctx = fixtureContext(s);
  const custom = structuredClone(inspectionExample);
  const c = custom.manifest.collections[0]!;
  c.mode = "personal";
  c.source = { kind: "documents", publicFields: [] };
  const { scope, grantId } = await grantedRelease(s, custom);
  const insert = (userId: string, site: string, priority: number) =>
    seedDocument(s, scope.appId, c.id, userId, { ...sampleVisit, site, priority });
  const privateId = await insert(s.miaId, "Private record", 2);
  const mine = [await insert(s.anaId, "First", 2), await insert(s.anaId, "Second", 2)].sort();
  await insert(s.anaId, "Third", 4);
  const read = (userId: string, call: MiniAppRead, organizationId = s.orgA) =>
    ctx.core.db.withTenant({ userId, organizationId }, (tx) =>
      queryMiniApp(tx, ctx, { userId }, scope, call),
    );
  const query: MiniAppQuery = {
    count: true,
    fields: ["site"],
    where: [
      { field: "due", op: "month", value: "2026-12" },
      { field: "priority", op: "gte", value: 2 },
    ],
    sort: { field: "priority", direction: "asc" },
    limit: 1,
  };
  const get = (id: string): MiniAppRead => ({ op: "ocw.db.get", alias: "visits", id, fields: ["site"] });
  const page = (q: MiniAppQuery = query): MiniAppRead => ({ op: "ocw.db.query", alias: "visits", query: q });
  const first = await read(s.anaId, page());
  expect(first.count).toBe(3);
  expect(first.cursor).toHaveLength(43);
  expect(first.rows.map((r) => r.id)).toEqual(mine.slice(0, 1));
  expect(JSON.stringify(first)).not.toMatch(/Private record|priority|West annex|generation|dataRevision/);
  const second = { ...query, cursor: first.cursor! };
  expect((await read(s.anaId, page(second))).rows.map((r) => r.id)).toEqual(mine.slice(1));
  await expect(read(s.miaId, page(second))).rejects.toThrow();
  await expect(read(s.anaId, page({ ...second, fields: ["priority"] }))).rejects.toThrow();
  expect((await read(s.anaId, get(mine[0]!))).rows[0]?.own).toBe(true);
  for (const id of [privateId, randomUUID()])
    await expect(read(s.anaId, get(id))).rejects.toThrow("Mini app unavailable");
  await expect(read(s.samId, page())).rejects.toThrow("Mini app unavailable");
  await expect(read(s.leoId, page(), s.orgB)).rejects.toThrow("Mini app unavailable");
  await s.su.query("delete from app.mini_app_grants where id=$1", [grantId]);
  await expect(read(s.anaId, page(second))).rejects.toThrow("Mini app unavailable");
});

it("returns no more than fifty untrusted rows and only grants own edits in edit-your-own mode", async () => {
  const ctx = fixtureContext(s);
  const { scope, manifest } = await grantedRelease(s);
  const notes = manifest.collections[1]!;
  for (let i = 0; i < 51; i++)
    await seedDocument(s, scope.appId, notes.id, i % 2 ? s.anaId : s.miaId, { note: "Call " + i });
  const page = await ctx.core.db.withTenant({ organizationId: s.orgA, userId: s.anaId }, (tx) =>
    queryMiniApp(tx, ctx, { userId: s.anaId }, scope, { op: "ocw.db.query", alias: "notes", query: {} }),
  );
  expect(page.rows).toHaveLength(50);
  expect(page.cursor).toHaveLength(43);
  expect(page.count).toBeUndefined();
  expect(page.rows.every((row) => row.untrusted && row.own === row.editable)).toBe(true);
});
