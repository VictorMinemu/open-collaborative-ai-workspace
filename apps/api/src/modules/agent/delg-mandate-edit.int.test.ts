import { ApprovalDetail, DelegateResult } from "@ocw/contracts";
import { beforeAll, expect, it } from "vitest";
import { delegatedEvent, realMandate } from "../../testing-delegation";
import { keysFixture } from "../../testing-keys";
import { toolPost } from "../../testing-keys-channel";
import { approvalRow, decideAs, ok } from "../../testing-tool-approvals";

const setup = keysFixture();
let pair: Awaited<ReturnType<typeof realMandate>>;
beforeAll(async () => {
  const f = setup();
  await f.su.query("update app.agents set status='ready' where id=$1", [f.keeperId]);
  pair = await realMandate(f, {
    owner: { client: f.victor, userId: f.victorId },
    selection: { operation: "configure", targetId: f.keeperId },
    fields: ["description"],
  });
}, 180000);
async function edit(description: string) {
  const f = setup(),
    turn = await delegatedEvent(f, pair);
  const send = (changes: object) =>
    toolPost(f, "delegation/propose", {
      ...turn,
      proposal: { operation: "configure", targetId: f.keeperId, changes },
    });
  expect((await send({ name: "Out of scope" })).body).not.toHaveProperty("approvalId");
  const response = DelegateResult.parse((await send({ description })).body);
  if (response.status !== "proposed") throw new Error("No reviewed edit");
  const id = response.approvalId;
  const detail = ApprovalDetail.parse(await ok(f.victor.request("GET", `/api/v1/approvals/${id}`)));
  expect(detail.view).toMatchObject({
    type: "delegation",
    review: {
      targetId: f.keeperId,
      change: {
        operation: "configure",
        username: "keeper",
        unitName: null,
        ownerAssignment: "none",
        after: { description },
      },
    },
  });
  return { f, id, confirm: () => decideAs(f, f.victor, id, "approved") };
}
it("refuses a stale before-image even when an ordinary edit restored the same value", async () => {
  const { f, id, confirm } = await edit("Revise the handbook");
  const prior = (await f.su.query("select description from app.agents where id=$1", [f.keeperId])).rows[0]
    ?.description;
  for (const description of ["temporary description", prior]) {
    await f.su.query("update app.agents set description=$2 where id=$1", [f.keeperId, description]);
  }
  expect((await confirm()).status).not.toBe(200);
  expect((await approvalRow(f, id)).consumed_at).toBeNull();
});
it("rolls back the domain write, provisioning and normal audit on a late failure", async () => {
  const { f, id, confirm } = await edit("Rollback test");
  // Force a post-domain failure in this disposable database only.
  await f.su.query(`create function app.fail_delg_test() returns trigger language plpgsql as $$
  begin if NEW.action='delegation.apply' and NEW.result='success' then raise exception 'test'; end if;return NEW;end $$;
  create trigger test_rollback before insert on app.audit_events for each row execute function app.fail_delg_test()`);
  try {
    const result = await confirm();
    expect(result.body).toMatchObject({ status: "failed", resultCode: "delegation_changed" });
  } finally {
    await f.su.query("drop trigger test_rollback on app.audit_events;drop function app.fail_delg_test()");
  }
  expect((await approvalRow(f, id)).status).toBe("failed");
  expect(
    (await f.su.query("select status,description from app.agents where id=$1", [f.keeperId])).rows[0]?.status,
  ).toBe("ready");
  const counts = (
    await f.su.query(
      `select action,result from app.audit_events where metadata->>'approvalId'=$1 and action='agent.updated'
    or metadata->>'correlationId'=$1 and action='delegation.apply'`,
      [id],
    )
  ).rows;
  expect(counts).toEqual([{ action: "delegation.apply", result: "error" }]);
});
it("applies one reviewed edit and retires the pairing and other outstanding edits through provisioning", async () => {
  const pending = await edit("An independent pending edit");
  const { f, id, confirm } = await edit("Answer handbook questions");
  expect(id).not.toBe(pending.id);
  const path = `/api/v1/approvals/${pending.id}`;
  const prior = ApprovalDetail.parse(await ok(f.victor.request("GET", path)));
  expect(prior.viewerCan).toContain("decide");
  expect((await confirm()).body).toMatchObject({ status: "applied" });
  expect((await confirm()).status).not.toBe(200);
  expect((await approvalRow(f, id)).decided_by).toBe(f.victorId);
  const [target] = (
    await f.su.query("select name,description,status from app.agents where id=$1", [f.keeperId])
  ).rows;
  expect(target).toEqual({
    name: "Keeper",
    description: "Answer handbook questions",
    status: "provisioning",
  });
  const results = await f.su.query<{ approval_id: string; result: string; status: string }>(
    `select a.approval_id,a.result,m.status from app.delegated_actions a
     join app.delegated_mandates m on m.id=a.mandate_id and m.organization_id=a.organization_id
     where a.organization_id=$1 and m.id=$2 and a.approval_id=any($3::uuid[]) and a.settled_at is not null`,
    [f.orgA, pair.mandate.id, [pending.id, id]],
  );
  expect(results.rows).toHaveLength(2);
  expect(results.rows).toContainEqual({ approval_id: id, result: "applied", status: "revoked" });
  expect(results.rows).toContainEqual({ approval_id: pending.id, result: "revoked", status: "revoked" });
  // A normal ready acknowledgement must never restore the comparison.
  const ready = await f.su.query(
    "update app.agents set status='ready' where organization_id=$1 and id=$2 and status='provisioning'",
    [f.orgA, f.keeperId],
  );
  expect(ready.rowCount).toBe(1);
  expect((await f.victor.request("GET", path)).status).toBe(404);
  expect([403, 404, 409]).toContain((await pending.confirm()).status);
  expect((await approvalRow(f, pending.id)).consumed_at).toBeNull();
  expect((await f.su.query("select description from app.agents where id=$1", [f.keeperId])).rows).toEqual([
    { description: "Answer handbook questions" },
  ]);
});
