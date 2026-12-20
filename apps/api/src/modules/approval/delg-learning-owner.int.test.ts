import { AdaptiveList, AdaptiveOutcomes } from "@ocw/contracts";
import { expect, it } from "vitest";
import { adaptiveFixture, adaptivePath as path, prepareLookup } from "../../testing-adaptive";
import { decideAs, ok } from "../../testing-tool-approvals";

const get = adaptiveFixture();
it("keeps personal history and outcome IDs private even from the administrator who invited this member", async () => {
  const f = get(),
    s = await prepareLookup(f);
  const target = `${path}/outcomes?ruleId=${s.ruleId}`;
  const before = AdaptiveList.parse(await ok(f.sam.request("GET", path)));
  expect(before.items).toMatchObject([{ ruleId: s.ruleId, state: "proposed", enrolledAt: null }]);
  await s.consent();
  const event = await s.next();
  expect((await s.call(event)).code).toBe("approval_required");
  const approval = await s.request(event);
  await ok(decideAs(f, f.marta, approval.id, "approved"));
  expect((await s.call(await s.returned(approval.card_message_id))).status).toBe(200);
  for (const actor of [f.victor, f.marta, f.luis, f.eve]) {
    expect((await actor.request("GET", target)).status).toBe(404);
    expect(AdaptiveList.parse(await ok(actor.request("GET", path))).items).toHaveLength(0);
  }
  const history = AdaptiveOutcomes.parse(await ok(f.sam.request("GET", target)));
  expect(history.items).toMatchObject([
    { ruleId: s.ruleId, mode: "manual", result: "succeeded", reported: false },
  ]);
  for (const hidden of [f.martaId, f.luisId, event, s.dmId, approval.card_message_id, approval.id])
    expect(JSON.stringify(history)).not.toContain(hidden);
  const stats = AdaptiveList.parse(await ok(f.victor.request("GET", `${path}/review/rules`)));
  expect(stats.items[0]?.evidence).toMatchObject({
    cases: 0,
    reviewers: 0,
    lowerBound: null,
    firstAt: null,
    lastAt: null,
  });
}, 120000);
