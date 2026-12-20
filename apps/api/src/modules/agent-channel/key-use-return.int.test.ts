import { BUILTIN_TOOLS } from "@ocw/contracts";
import { expect, it } from "vitest";
import { toolPost, useChannel } from "../../testing-keys-channel";
import { govern } from "../../testing-quorum";
import { decideAs } from "../../testing-tool-approvals";

const fixture = useChannel();
it("waits for the second gate in either order, re-enters exactly once as the owner with no personal decision attached", async () => {
  const f = fixture.setup();
  await govern(f, { tool: BUILTIN_TOOLS.httpRequest });
  for (const first of ["policy", "owner"]) {
    const { call, authorize, state, turn } = await fixture.start();
    expect((await call()).code).toBe("key_use_pending");
    // The plugin always ends the triggering turn before either private decision arrives.
    expect(
      (await toolPost(f, `turns/${turn.eventId}/done`, { agentId: turn.agentId, outcome: "replied" })).status,
    ).toBe(200);
    expect((await call()).status).toBe(409);
    const id = (await state())?.approval_id;
    if (!id) throw new Error("Missing corresponding approval");
    const vote = async () => {
      for (const voter of [f.marta, f.luis])
        expect((await decideAs(f, voter, id, "approved")).status).toBe(200);
    };
    if (first === "policy") await vote();
    else await authorize();
    expect((await state())?.continuation_id).toBeNull();
    const returns = async () =>
      (
        await f.su.query(
          "select event_id,user_id,agent_id from app.agent_turns where message_id=(select card_message_id from app.approval_requests where id=$1)",
          [id],
        )
      ).rows;
    expect(await returns()).toHaveLength(0);
    if (first === "policy") await authorize();
    else await vote();
    const eventId = (await state())?.continuation_id;
    expect(eventId).toBeTruthy();
    expect(await returns()).toEqual([{ event_id: eventId, user_id: turn.userId, agent_id: turn.agentId }]);
    expect((await call()).status).toBe(409);
    expect((await call({ eventId })).status).toBe(200);
    expect((await call({ eventId })).status).toBe(409);
    expect(await returns()).toHaveLength(1);
  }
  expect(fixture.hits()).toBe(2);
});
it("never restarts a stopped source, reuses the wrong path or proceeds after a veto", async () => {
  const { f, call, state, turn, authorize } = await fixture.start();
  const before = fixture.hits();
  expect((await call()).code).toBe("key_use_pending");
  const id = (await state())?.approval_id;
  if (!id) throw new Error("No action");
  await authorize();
  expect((await decideAs(f, f.marta, id, "denied")).status).toBe(200);
  expect((await state())?.continuation_id).toBeNull();
  await f.su.query(
    "update app.agent_turns set stopped_at=now(),stopped_by_user_id=user_id where event_id=$1",
    [turn.eventId],
  );
  expect((await call()).status).toBe(403);
  expect(fixture.hits()).toBe(before);
});
