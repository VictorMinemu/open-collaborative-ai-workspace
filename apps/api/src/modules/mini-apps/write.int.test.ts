import { randomUUID } from "node:crypto";
import { inspectionExample, type MiniAppChange, sampleVisit } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { SkillsStack } from "../../testing-skills";
import { fixtureContext, grantedRelease, miniAppStack } from "./fixtures";
import { mutateMiniApp } from "./write";

let s: SkillsStack;
beforeAll(async () => {
  s = await miniAppStack();
});
afterAll(async () => s?.stop());

const confirm = () => ({ id: randomUUID(), issuedAt: new Date().toISOString() });
for (const mode of ["personal", "shared", "edit_own"] as const)
  it("decides " + mode + " before a receipt, conflict or mutation", async () => {
    const ctx = fixtureContext(s);
    const example = structuredClone(inspectionExample);
    const c = example.manifest.collections[0]!;
    c.mode = mode;
    c.source = { kind: "documents", publicFields: [] };
    const { scope, grantId } = await grantedRelease(s, example);
    const save = (userId: string, call: MiniAppChange, receipt = confirm(), organizationId = s.orgA) =>
      ctx.core.db.withTenant({ organizationId, userId }, (tx) =>
        mutateMiniApp(tx, ctx, { userId }, scope, call, receipt),
      );
    const create = { op: "ocw.db.create", alias: "visits", values: sampleVisit } as const;
    const ticket = confirm();
    const made = await save(s.anaId, create, ticket);
    expect(await save(s.anaId, create, ticket)).toEqual(made);
    await expect(
      save(s.anaId, { ...create, values: { ...sampleVisit, priority: 1 } }, ticket),
    ).rejects.toThrow();
    await expect(
      save(s.anaId, create, { ...confirm(), issuedAt: "2001-01-01T00:00:00.000Z" }),
    ).rejects.toThrow();
    await expect(save(s.anaId, { ...create, values: { site: "Missing date" } })).rejects.toThrow();
    await expect(save(s.samId, create)).rejects.toThrow("Mini app unavailable");
    await expect(save(s.leoId, create, confirm(), s.orgB)).rejects.toThrow("Mini app unavailable");
    const update = {
      op: "ocw.db.update" as const,
      alias: "visits",
      id: made.id,
      version: 1,
      values: { site: "Second visit" },
      unset: [],
    };
    if (mode !== "shared") await expect(save(s.miaId, update)).rejects.toThrow("Mini app unavailable");
    const writes = await Promise.allSettled([
      save(s.anaId, update),
      save(mode === "shared" ? s.miaId : s.anaId, { ...update, values: { priority: 4 } }),
    ]);
    expect(writes.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    await expect(save(s.anaId, update)).rejects.toMatchObject({
      statusCode: 409,
      code: "mini_app_conflict",
      details: undefined,
    });
    const del = { op: "ocw.db.delete", alias: "visits", id: made.id, version: 2 } as const;
    if (mode !== "shared") await expect(save(s.miaId, del)).rejects.toThrow("Mini app unavailable");
    const removed = confirm();
    const actor = mode === "shared" ? s.miaId : s.anaId;
    const receipt = await save(actor, del, removed);
    expect(await save(actor, del, removed)).toEqual(receipt);
    expect(
      (await s.su.query("select count(*)::int n from app.mini_app_receipts where app_id=$1", [scope.appId]))
        .rows[0].n,
    ).toBe(3);
    await s.su.query("delete from app.mini_app_grants where id=$1", [grantId]);
    await expect(save(actor, del, removed)).rejects.toThrow("Mini app unavailable");
  });
