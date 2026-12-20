import { expect, it } from "vitest";
import { adaptiveFixture, prepareLookup } from "../../testing-adaptive";
import { decideAs, ok } from "../../testing-tool-approvals";

const get = adaptiveFixture();
it("offers only the disclosed lookup to an independent reviewer and accepts exactly one decision", async () => {
  const f = get(),
    s = await prepareLookup(f);
  await s.consent();
  const event = await s.next();
  expect((await s.call(event)).code).toBe("approval_required");
  const r = await s.request(event);
  const url = `/api/v1/approvals/${r.id}`;
  for (const other of [f.victor, f.dana, f.eve]) expect((await other.request("GET", url)).status).toBe(404);
  const owner = await ok(f.sam.request("GET", url));
  expect(owner).toMatchObject({ viewerCan: [] });
  expect((await decideAs(f, f.sam, r.id, "approved")).status).toBe(403);
  for (const actor of [f.marta, f.luis]) {
    const detail = await ok(actor.request("GET", url));
    expect(detail).toMatchObject({
      viewerCan: ["decide"],
      requestedBy: { userId: null, agentId: null },
      view: { type: "adaptive", review: { operation: "read_record", arguments: { id: 17 } } },
    });
    const text = JSON.stringify(detail);
    for (const hidden of [s.agentId, s.dmId, r.card_message_id, event, f.samId, "Please review"])
      expect(text).not.toContain(hidden);
    for (const change of [
      { scope: "always" },
      { scope: "hour" },
      { scope: "task" },
      { note: "Extra note" },
    ]) {
      const v = await actor.request("POST", `${url}/decision`, {
        actionHash: r.action_hash,
        outcome: "approved",
        ...change,
      });
      expect(v.status).toBe(409);
    }
  }
  const votes = await Promise.all([f.marta, f.luis].map((actor) => decideAs(f, actor, r.id, "approved")));
  expect(votes.map((v) => v.status).sort()).toEqual([200, 409]);
  for (const v of votes) expect(JSON.stringify(v.body)).not.toContain(s.dmId);
  const decisions = (
    await f.su.query(
      "select d.*, p.created_at<=d.created_at in_order,p.action_digest=d.action_digest same from app.adaptive_predictions p join app.adaptive_decisions d on d.prediction_id=p.id where p.approval_id=$1",
      [r.id],
    )
  ).rows;
  expect(decisions).toHaveLength(1);
  expect(decisions[0]).toMatchObject({ in_order: true, same: true, rule_id: s.ruleId, outcome: "approved" });
  expect([f.martaId, f.luisId]).toContain(decisions[0].reviewer_id);
  expect(await f.stats()).toBe(0);
}, 120000);
