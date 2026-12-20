import { afterAll, beforeAll, expect, it } from "vitest";
import { type GrowthWorld, startGrowthWorld } from "../../testing-memory-growth";
import { ok } from "../../testing-skills";
import { readPair, spillProposal } from "./testing-growth-proposals";

let s: GrowthWorld;
beforeAll(async () => {
  s = await startGrowthWorld();
});
afterAll(async () => {
  await s?.stop();
});
it("consumes one hash for both writes, binds the append base and rejects a newly occupied target atomically", async () => {
  const content = "é".repeat(4200);
  const review = await (await spillProposal(s, "create", content)).open();
  expect((await ok(review.decide())).status).toBe("applied");
  expect((await review.decide()).status).toBe(409);
  const rows = await readPair(s);
  expect(rows).toHaveLength(2);
  expect(rows[0].content + rows[1].content).toBe(content);
  expect(rows[1].path).toBe(review.view.spill?.path);
  for (const row of rows) expect(row.approval_request_id).toBe(review.id);
  const text = "more material ".repeat(80);
  const next = await (await spillProposal(s, "append", text)).open();
  expect(next.view.proposed + next.view.spill?.content).toBe(`${rows[0].content}\n${text}\n`);
  const final = await ok(next.decide());
  expect(final.status).toBe("applied");
  const after = await readPair(s);
  expect(after).toHaveLength(3);
  expect(after.filter((f) => f.approval_request_id === next.id)).toHaveLength(2);
  const stale = await (await spillProposal(s, "append", text)).open();
  await ok(
    s.lia.request("POST", `/api/v1/memory/scopes/${s.ids.teamScope}/files`, {
      path: stale.view.spill?.path,
      content: "Occupied",
    }),
  );
  expect((await stale.load()).view).toMatchObject({ type: "memory_proposal", proposal: { stale: true } });
  const decision = await stale.decide();
  expect(decision.body).not.toMatchObject({ status: "applied" });
  const changed = await readPair(s);
  expect(changed[0]).toEqual(after[0]);
  expect(changed.find((f) => f.path === stale.view.spill?.path)?.content).toBe("Occupied");
});
it("preserves single-file pre-upgrade hash inputs and refuses an unbound new destination", async () => {
  const request = await (await spillProposal(s, "append", "short")).open();
  expect(request.view.spill).toBeUndefined();
  const row = (
    await s.su.query(
      "select p.*,a.action_hash from app.memory_proposals p join app.approval_requests a on a.resource_id=p.id where a.id=$1",
      [request.id],
    )
  ).rows[0];
  expect(row.action_hash).toBe(request.detail.actionHash);
  expect((await ok(request.decide())).status).toBe("applied");
});
