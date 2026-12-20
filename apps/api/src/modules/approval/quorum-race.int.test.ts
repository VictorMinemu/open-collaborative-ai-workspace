import { randomUUID } from "node:crypto";
import { beforeAll, expect, it } from "vitest";
import { keysFixture } from "../../testing-keys";
import { govern } from "../../testing-quorum";
import { approvalRow, callFor, decideAs, requiredId, seedTurn } from "../../testing-tool-approvals";

const setup = keysFixture();
beforeAll(async () => {
  await govern(setup());
});
async function request(owner = false) {
  const f = setup(),
    turn = await seedTurn(f),
    args = { note: randomUUID() };
  const id = requiredId(await callFor(f, turn, args, owner ? { floor: "always" } : {}));
  return { f, turn, args, id };
}
it("serializes two last votes with one terminal owner and no duplicate seat", async () => {
  const { f, id } = await request();
  expect((await decideAs(f, f.sam, id, "approved")).status).not.toBe(200);
  expect((await decideAs(f, f.eve, id, "approved")).status).not.toBe(200);
  const duplicates = await Promise.all([1, 2].map(() => decideAs(f, f.marta, id, "approved")));
  expect(duplicates.map((r) => r.status).sort()).toEqual([200, 409]);
  expect((await approvalRow(f, id)).status).toBe("pending");
  const results = await Promise.all([f.luis, f.dana].map((client) => decideAs(f, client, id, "approved")));
  expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  const row = await approvalRow(f, id);
  expect(row.status).toBe("approved");
  expect([f.luisId, f.danaId]).toContain(row.decided_by);
  expect((await f.su.query("select * from app.approval_votes where approval_id=$1", [id])).rows).toHaveLength(
    2,
  );
});
it("quorum first still waits for the owner's separate confirmation and accepts a veto", async () => {
  for (const outcome of ["denied", "approved"] as const) {
    const { f, id } = await request(true);
    for (const client of [f.luis, f.marta])
      expect((await decideAs(f, client, id, "approved")).status).toBe(200);
    expect((await approvalRow(f, id)).status).toBe("pending");
    expect((await decideAs(f, f.sam, id, outcome)).status).toBe(200);
    expect((await approvalRow(f, id)).status).toBe(outcome);
    expect(
      (await f.su.query("select count(*)::int n from app.approval_votes where approval_id=$1", [id])).rows[0]
        .n,
    ).toBe(2);
  }
});
it("one valid rejection wins immediately or loses to an already completed request", async () => {
  const { f, id } = await request();
  await decideAs(f, f.marta, id, "approved");
  const [yes, no] = await Promise.all([
    decideAs(f, f.luis, id, "approved"),
    decideAs(f, f.dana, id, "denied"),
  ]);
  expect([yes.status, no.status].sort()).toEqual([200, 409]);
  expect((await approvalRow(f, id)).status).toBe(yes.status === 200 ? "approved" : "denied");
});
