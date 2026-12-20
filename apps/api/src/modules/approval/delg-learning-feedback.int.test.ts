import { AdaptiveList, AdaptiveOutcomes } from "@ocw/contracts";
import { expect, it } from "vitest";
import { adaptiveFixture, adaptivePath, prepareLookup } from "../../testing-adaptive";
import { decideAs, ok } from "../../testing-tool-approvals";

const setup = adaptiveFixture();
it("commits a matching negative reaction and the owner's edit once, without a new turn or a release on removal", async () => {
  const f = setup(),
    s = await prepareLookup(f);
  await s.consent();
  const event = await s.next();
  expect((await s.call(event)).code).toBe("approval_required");
  const approval = await s.request(event);
  await ok(decideAs(f, f.marta, approval.id, "approved"));
  expect((await s.call(await s.returned(approval.card_message_id))).status).toBe(200);
  const history = AdaptiveOutcomes.parse(
    await ok(f.sam.request("GET", `${adaptivePath}/outcomes?ruleId=${s.ruleId}`)),
  );
  const effect = history.items[0];
  if (!effect) throw new Error("Missing owner history");
  const report = {
    ruleId: s.ruleId,
    revision: effect.revision,
    occurrenceId: effect.occurrenceId,
    actionHash: effect.actionHash,
  };
  for (const actor of [f.sam, f.marta, f.eve, f.victor])
    expect((await actor.request("POST", `${adaptivePath}/report`, report)).status).not.toBe(200);
  const counts = async () =>
    (
      await f.su.query(
        "select (select count(*)::int from app.agent_turns where agent_id=$1) as turns,(select count(*)::int from app.adaptive_feedback where prediction_id=$2) as feedback,(select count(*)::int from app.adaptive_holds where prediction_id=$2) as holds",
        [s.agentId, effect.occurrenceId],
      )
    ).rows[0];
  const { turns } = await counts();
  const reaction = `/api/v1/messages/${approval.card_message_id}/reactions/${encodeURIComponent("👎")}`;
  await ok(f.sam.request("PUT", reaction));
  expect(await counts()).toEqual({ turns, feedback: 1, holds: 1 });
  await ok(f.sam.request("DELETE", reaction));
  expect(await counts()).toEqual({ turns, feedback: 1, holds: 1 });
  const edit = `/api/v1/approvals/${approval.id}/feedback`;
  const body = { actionHash: approval.action_hash, kind: "edited" };
  await ok(f.sam.request("POST", edit, body));
  expect((await f.sam.request("POST", edit, body)).status).toBe(409);
  expect(await counts()).toEqual({ turns, feedback: 2, holds: 2 });
  const state = AdaptiveList.parse(await ok(f.sam.request("GET", adaptivePath)));
  expect(state.items[0]).toMatchObject({ state: "held", holdReason: "changed", evidence: { cases: 0 } });
  expect((await s.call(await s.next())).code).toBe("approval_required");
  expect(await f.stats()).toBe(1);
}, 120000);
