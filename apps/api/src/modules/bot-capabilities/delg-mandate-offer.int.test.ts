import { DELEGATE_TOOL } from "@ocw/contracts";
import { expect, it } from "vitest";
import { delegatedEvent, ownDelegationBot, realMandate } from "../../testing-delegation";
import { keysFixture } from "../../testing-keys";

const setup = keysFixture();
it("offers a clean private owner turn only after pairing and keeps the server lineage private", async () => {
  const f = setup();
  const bot = await ownDelegationBot(f, f.marta);
  const check = async () => {
    const { eventId } = await delegatedEvent(f, { ...bot, owner: { client: f.marta } });
    return (
      await f.su.query(
        `select tools,tool_flags,
 (select count(*)::int from app.delegated_turns d join app.messages m on d.message_id=m.id
 where d.event_id=t.event_id and d.session_id=m.session_id and d.requester_id=$2) as bound
 from app.agent_turns t where t.event_id=$1`,
        [eventId, f.martaId],
      )
    ).rows[0];
  };
  const before = await check();
  expect(before.tools).not.toContain(DELEGATE_TOOL);
  expect(before.bound).toBe(0);
  const pair = await realMandate(f, { bot });
  const offered = await check();
  expect(offered.tools).toContain(DELEGATE_TOOL);
  expect(offered.tool_flags[DELEGATE_TOOL]).toEqual({ untrustedOutput: false, sideEffecting: true });
  expect(offered.bound).toBe(1);
  await f.marta.request("POST", `/api/v1/delegations/${pair.mandate.id}/revoke`, {
    revision: pair.mandate.revision,
  });
  expect((await check()).tools).not.toContain(DELEGATE_TOOL);
}, 120000);
