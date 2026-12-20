import { AdaptiveList } from "@ocw/contracts";
import { expect, it } from "vitest";
import { adaptiveFixture, adaptivePath, prepareLookup } from "../../testing-adaptive";
import { decideAs, ok } from "../../testing-tool-approvals";

const setup = adaptiveFixture();
it("an upstream error holds the operation family through closing and resubmitting the exact selection", async () => {
  const f = setup(),
    s = await prepareLookup(f, 21);
  const active = await s.consent();
  const event = await s.next();
  expect((await s.call(event)).code).toBe("approval_required");
  const approval = await s.request(event);
  await ok(decideAs(f, f.marta, approval.id, "approved"));
  const returned = await s.returned(approval.card_message_id);
  expect((await s.call(returned)).status).toBe(502);
  expect((await s.call(returned)).status).not.toBe(200);
  expect(await f.stats()).toBe(1);
  const history = AdaptiveList.parse(await ok(f.sam.request("GET", adaptivePath)));
  expect(history.items[0]).toMatchObject({ state: "held", holdReason: "failed", evidence: { cases: 0 } });
  const family = async () =>
    (
      await f.su.query(
        "select f.id,f.epoch,(select count(*)::int from app.adaptive_holds h where h.family_id=f.id) as incidents from app.adaptive_families f where f.agent_id=$1",
        [s.agentId],
      )
    ).rows[0];
  const prior = await family();
  expect(prior).toMatchObject({ epoch: 2, incidents: 1 });
  await ok(f.sam.request("POST", `${adaptivePath}/end`, { ruleId: s.ruleId, revision: active.revision }));
  await ok(
    f.sam.request("POST", `${adaptivePath}/nominate`, {
      agentId: s.agentId,
      installationId: s.server.id,
      descriptor: "inventory_availability",
      arguments: { id: s.recordId },
    }),
  );
  expect(await family()).toEqual(prior);
  expect((await s.call(await s.next())).code).toBe("approval_required");
  expect(await f.stats()).toBe(1);
}, 120000);
