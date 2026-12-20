import { randomUUID } from "node:crypto";
import { beforeAll, expect, it } from "vitest";
import { keysFixture } from "../../testing-keys";
import { govern } from "../../testing-quorum";
import { approvalRow, callFor, decideAs, requiredId, seedTurn } from "../../testing-tool-approvals";

const setup = keysFixture();
beforeAll(async () => {
  await govern(setup());
});
async function granted() {
  const f = setup(),
    t = await seedTurn(f),
    args = { note: randomUUID() };
  const id = requiredId(await callFor(f, t, args));
  for (const person of [f.marta, f.luis])
    expect((await decideAs(f, person, id, "approved")).status).toBe(200);
  expect((await approvalRow(f, id)).status).toBe("approved");
  return { f, t, id, args };
}
it("never double spends a quorum grant", async () => {
  const { f, t, id, args } = await granted();
  const both = await Promise.all([1, 2].map(() => callFor(f, t, args)));
  expect(both.map((x) => x.kind).sort()).toEqual(["grant", "refused"]);
  expect((await approvalRow(f, id)).consumed_at).not.toBeNull();
});
it("refuses stopped turns, removed voters and their later reactivation", async () => {
  const { f, t, args, id } = await granted();
  await f.su.query(
    "update app.agent_turns set stopped_at=now(),stopped_by_user_id=user_id where event_id=$1",
    [t.eventId],
  );
  expect((await callFor(f, t, args)).kind).toBe("refused");
  expect((await approvalRow(f, id)).consumed_at).toBeNull();
  const other = await granted();
  await f.su.query(
    "update app.org_members set deactivated_at=now() where user_id=$1 and organization_id=$2",
    [f.martaId, f.orgA],
  );
  expect((await callFor(f, other.t, other.args)).kind).not.toBe("grant");
  await f.su.query("update app.org_members set deactivated_at=null where user_id=$1 and organization_id=$2", [
    f.martaId,
    f.orgA,
  ]);
  expect((await callFor(f, other.t, other.args)).kind).not.toBe("grant");
  expect((await approvalRow(f, other.id)).consumed_at).toBeNull();
});
