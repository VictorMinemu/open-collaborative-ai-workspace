import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { keysFixture, keysTask } from "../../testing-keys";
import { govern, policyPath } from "../../testing-quorum";
import {
  approvalRow,
  callFor,
  decideAs,
  ok,
  requiredId,
  SAFE,
  seedTurn,
  storedAction,
} from "../../testing-tool-approvals";
import { paymentSchema } from "./quorum-policy";

const setup = keysFixture();
it("freezes exact arguments, task, reviewer identities and the policy revision", async () => {
  const f = setup(),
    rule = await govern(f);
  const turn = await seedTurn(f);
  const args = { note: "synthetic" };
  const id = requiredId(await callFor(f, turn, args));
  const first = await approvalRow(f, id);
  expect(first.action_hash).toBe((await storedAction(f, id)).action_hash);
  const { rows } = await f.su.query("select * from app.approval_review_bindings where approval_id=$1", [id]);
  expect(rows[0]?.eligible_ids.sort()).toEqual([f.luisId, f.martaId, f.danaId].sort());
  expect(rows[0]?.requester_required).toBe(false);
  expect(JSON.stringify(rows[0])).not.toContain("synthetic");
  expect(requiredId(await callFor(f, turn, args))).toBe(id);
  expect(requiredId(await callFor(f, turn, { note: "different" }))).not.toBe(id);
  const next = await seedTurn(f);
  await keysTask(f, next);
  expect(requiredId(await callFor(f, next, args))).not.toBe(id);
  await ok(
    f.victor.request("PATCH", `${policyPath}/${rule.id}`, { expectedVersion: 1, quorum: rule.quorum }),
  );
  expect((await decideAs(f, f.luis, id, "approved")).status).not.toBe(200);
  const fresh = requiredId(await callFor(f, turn, args));
  expect((await approvalRow(f, fresh)).action_hash).not.toBe(first.action_hash);
});
it("rejects alternate payments before approval, binds exact equality and refuses a changed descriptor", async () => {
  const f = setup(),
    tool = `${SAFE}__submit_payment`;
  await govern(f, { tool, amount: paymentSchema });
  const turn = await seedTurn(f);
  const args = { amountMinor: 100, currency: "USD", recipientId: randomUUID() };
  for (const bad of [{ amountMinor: -1 }, { currency: "EUR" }, { amountMinor: "100" }, { total: 0 }]) {
    expect((await callFor(f, turn, { ...args, ...bad }, { tool })).kind).toBe("refused");
  }
  const id = requiredId(await callFor(f, turn, args, { tool }));
  expect((await decideAs(f, f.marta, id, "approved")).status).toBe(200);
  expect((await decideAs(f, f.luis, id, "approved")).status).toBe(200);
  expect((await approvalRow(f, id)).status).toBe("pending");
  await f.su.query(
    "update app.mcp_server_tools set input_schema='{}'::jsonb where organization_id=$1 and openclaw_name=$2",
    [f.orgA, tool],
  );
  expect((await decideAs(f, f.dana, id, "approved")).status).not.toBe(200);
  expect((await callFor(f, turn, args, { tool })).kind).toBe("refused");
});
