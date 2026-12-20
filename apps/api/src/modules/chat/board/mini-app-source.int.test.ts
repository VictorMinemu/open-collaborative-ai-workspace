import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { boardContext, inspectionBoard } from "../../../testing-mini-app-boards";
import { type SkillsStack, startSkillsStack } from "../../../testing-skills";
import { projectMiniAppBoard, readMiniAppBoard } from "./mini-app-projection";

let s: SkillsStack;
beforeAll(async () => {
  s = await startSkillsStack();
});
afterAll(async () => s?.stop());
it("projects only a current authorized template and intersects masks before filter, order, count and editable state", async () => {
  const { id, collection, cardId } = await inspectionBoard(s, false);
  const ctx = boardContext(s);
  const ana = { organizationId: s.orgA, userId: s.anaId };
  const limited: typeof collection = {
    ...collection,
    operations: [...collection.operations, "count"],
    fields: collection.fields.filter((f) => f.id !== "report"),
  };
  const { fingerprint } = await ctx.core.db.withTenant(ana, (tx) =>
    projectMiniAppBoard(tx, ctx, ana, limited),
  );
  const query = (input: unknown, who = ana) =>
    ctx.core.db.withTenant(who, (tx) =>
      readMiniAppBoard(tx, ctx, who, limited, fingerprint, { query: input }),
    );
  const page = await query({ count: true, where: [{ field: "due", op: "month", value: "2026-12" }] });
  expect(page.rows[0]).toMatchObject({
    id: cardId,
    editable: true,
    own: true,
    values: { site: "West annex", status: "Scheduled" },
  });
  expect(page.total).toBe(1);
  expect(JSON.stringify(page)).not.toMatch(/Draft|description|CANARY|private_note|report|title/);
  await expect(query({ fields: ["report"] })).rejects.toThrow();
  await expect(query({ where: [{ field: "report", op: "missing" }] })).rejects.toThrow();
  await expect(query({ sort: { field: "private_note", direction: "asc" } })).rejects.toThrow();
  await expect(query({}, { ...ana, userId: s.miaId })).rejects.toThrow();
  await expect(query({}, { organizationId: s.orgB, userId: s.leoId })).rejects.toThrow();
  await expect(
    ctx.core.db.withTenant(ana, (tx) =>
      projectMiniAppBoard(
        tx,
        ctx,
        { userId: s.anaId, agentId: randomUUID(), turnBoardId: randomUUID() },
        limited,
      ),
    ),
  ).rejects.toThrow();
  await s.su.query(
    "update app.boards set fields=jsonb_set(fields,'{0,label}',to_jsonb('Location'::text)) where conversation_id=$1",
    [id],
  );
  await expect(query({})).rejects.toThrow();
});
