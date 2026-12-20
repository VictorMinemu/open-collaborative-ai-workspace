import { BUILTIN_TOOLS, MAX_TOOL_CALLS_PER_TURN } from "@ocw/contracts";
import { expect, it } from "vitest";
import { useChannel } from "../../testing-keys-channel";
import { govern } from "../../testing-quorum";
import { approvalRow, decideAs } from "../../testing-tool-approvals";

const fixture = useChannel();
it("does not open a key until a private approval, then binds the one claim without a tool exception", async () => {
  const { call, authorize, state, f, input, get } = await fixture.start();
  expect((await call({ url: "https://another.invalid/" })).code).toBe("host_not_allowed");
  const r = await call();
  expect(r.code).toBe("key_use_pending");
  expect(r.body.error?.details).toBeUndefined();
  expect(fixture.hits()).toBe(0);
  await authorize();
  const eventId = (await state())?.continuation_id;
  expect(eventId).toBeTruthy();
  const results = await Promise.all([1, 2].map(() => call({ eventId })));
  expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  expect(fixture.hits()).toBe(1);
  const claimed = (
    await f.su.query("select * from app.agent_tool_calls where source_id=$1 and decision='allowed'", [
      input.vaultItemId,
    ])
  ).rows;
  expect(claimed).toHaveLength(1);
  expect(claimed[0].approval_id).toBeNull();
  expect((await get()).history.slice(0, 2).map((e) => e.result)).toEqual(["consumed", "claimed"]);
});
it("commits one matching key permission and an independent quorum only after the live cap passes", async () => {
  const f = fixture.setup();
  await govern(f, { tool: BUILTIN_TOOLS.httpRequest });
  const { call, authorize, state, turn } = await fixture.start();
  const before = fixture.hits();
  expect((await call()).code).toBe("key_use_pending");
  const id = (await state())?.approval_id;
  if (!id) throw new Error("Missing action");
  await authorize();
  expect((await decideAs(f, f.marta, id, "approved")).status).toBe(200);
  expect((await call()).code).toMatch(/approval_pending|key_use_pending/);
  expect(fixture.hits()).toBe(before);
  expect((await decideAs(f, f.luis, id, "approved")).status).toBe(200);
  const eventId = (await state())?.continuation_id;
  expect(eventId).not.toBe(turn.eventId);
  await f.su.query("update app.agent_turns set tool_calls=$1 where event_id=$2", [
    MAX_TOOL_CALLS_PER_TURN,
    eventId,
  ]);
  expect((await call({ eventId })).code).toBe("cap_reached");
  expect((await approvalRow(f, id)).consumed_at).toBeNull();
  expect((await state())?.status).toBe("granted");
  await f.su.query("update app.agent_turns set tool_calls=0 where event_id=$1", [eventId]);
  expect((await call({ eventId })).status).toBe(200);
  expect(fixture.hits()).toBe(before + 1);
  expect((await approvalRow(f, id)).status).toBe("applied");
  expect((await state())?.status).toBe("consumed");
});
