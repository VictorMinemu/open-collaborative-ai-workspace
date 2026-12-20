import { expect, it } from "vitest";
import { adaptiveFixture, prepareLookup } from "../../testing-adaptive";
import { decideAs, ok } from "../../testing-tool-approvals";

const get = adaptiveFixture();
it("one manual retry wins the transactional claim and no matching sibling can spend it", async () => {
  const f = get(),
    s = await prepareLookup(f);
  await s.consent();
  const event = await s.next();
  expect((await s.call(event)).code).toBe("approval_required");
  const proof = await s.request(event);
  await ok(decideAs(f, f.luis, proof.id, "approved"));
  const returned = await s.returned(proof.card_message_id);
  const result = await Promise.all([s.call(returned), s.call(returned)]);
  expect(result.filter((v) => v.status === 200)).toHaveLength(1);
  expect(await f.stats()).toBe(1);
  const [state] = (
    await f.su.query(
      "select tool_calls,tainted,(select count(*)::int from app.agent_tool_calls c where c.event_id=t.event_id and decision='allowed') as allowed from app.agent_turns t where event_id=$1",
      [returned],
    )
  ).rows;
  expect(state).toEqual({ tool_calls: 1, tainted: true, allowed: 1 });
  expect(
    (await f.su.query("select id from app.adaptive_claims where event_id=$1", [returned])).rowCount,
  ).toBe(0);
}, 120000);
