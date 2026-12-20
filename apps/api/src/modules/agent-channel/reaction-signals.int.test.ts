import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { finishFixtureTurns } from "../../testing";
import {
  approvalRow,
  CELL_TOKEN,
  callFor,
  type Fixture,
  ok,
  requiredId,
  seedTurn,
  setRule,
  startToolApprovalFixture,
  stopToolApprovalFixture,
} from "../../testing-tool-approvals";
import { ownerReactionSignals } from "../chat";

let f: Fixture;
beforeAll(async () => {
  f = await startToolApprovalFixture();
  await f.su.query("update app.agents set scope='personal', owner_user_id=$1,status='ready' where id=$2", [
    f.samId,
    f.keeperId,
  ]);
  await setRule(f, { mode: "always" });
}, 150000);
afterAll(() => stopToolApprovalFixture(f));
async function mention() {
  await finishFixtureTurns(f.stack, f.su, f.dm, f.keeperId);
  const sent = await ok(
    f.sam.request("POST", `/api/v1/conversations/${f.dm}/messages`, { body: "Please continue." }),
  );
  const { rows } = await f.su.query(
    "select payload from app.stream_events where stream_id=$1 and type='agent.mention.v1' and payload->'message'->>'id'=$2",
    [`cell:${f.orgA}`, sent.id],
  );
  return rows[0].payload;
}
const signals = (userId: string, org = f.orgA, as = userId) =>
  f.stack.built.core.db.withTenant({ organizationId: org, userId: as }, (tx) =>
    ownerReactionSignals(tx, { agentId: f.keeperId, userId, since: new Date(0) }),
  );
async function react(eventId: string, extra: Record<string, unknown> = {}) {
  const res = await fetch(`${f.stack.baseUrl}/agent-channel/v1/reactions`, {
    method: "POST",
    headers: { authorization: `Bearer ${CELL_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ eventId, agentId: f.keeperId, emoji: "👀", ...extra }),
  });
  return { status: res.status, body: await res.json() };
}
it("delivers only the owner's current thumb on a live bot reply without waking a turn or writing memory", async () => {
  const id = requiredId(await callFor(f, await seedTurn(f), { text: "draft" }));
  const messageId = String((await approvalRow(f, id)).card_message_id);
  const url = `/api/v1/messages/${messageId}/reactions/`;
  const counts = async () =>
    (
      await f.su.query(
        "select (select count(*) from app.agent_turns) as turns,(select count(*) from app.memory_files) as files",
      )
    ).rows[0];
  const before = await counts();
  for (const emoji of ["👎", "🎉"]) await ok(f.sam.request("PUT", url + encodeURIComponent(emoji)));
  expect(await counts()).toEqual(before);
  expect(await signals(f.samId)).toEqual([{ messageId, direction: "down", reactedAt: expect.any(String) }]);
  expect(await signals(f.victorId)).toEqual([]);
  expect(await signals(f.samId, f.orgA, f.victorId)).toEqual([]);
  expect(await signals(f.samId, f.orgB, f.eveId)).toEqual([]);
  const next = await mention();
  expect(next.reactionSignals).toEqual(await signals(f.samId));
  await ok(f.sam.request("DELETE", url + encodeURIComponent("👎")));
  expect(await signals(f.samId)).toEqual([]);
  expect((await mention()).reactionSignals).toBeUndefined();
  await ok(f.sam.request("PUT", url + encodeURIComponent("👍")));
  await f.su.query("update app.messages set deleted_at=now() where id=$1", [messageId]);
  expect(await signals(f.samId)).toEqual([]);
});
it("the bot can react only to its current person's message and never supplies a target", async () => {
  const turn = await mention();
  expect(turn.turn.tools).toContain("ocw_react");
  expect((await react(turn.eventId, { messageId: randomUUID() })).status).toBe(400);
  expect((await react(turn.eventId, { agentId: randomUUID() })).status).toBe(404);
  for (let i = 0; i < 2; i++) expect((await react(turn.eventId)).body).toEqual({ ok: true });
  const { rows } = await f.su.query(
    "select member_id,member_kind,emoji from app.message_reactions where message_id=$1",
    [turn.message.id],
  );
  expect(rows).toEqual([{ member_id: f.keeperId, member_kind: "agent", emoji: "👀" }]);
  const ev = await f.su.query(
    "select payload from app.stream_events where type='reaction.updated' and payload->>'messageId'=$1",
    [turn.message.id],
  );
  expect(ev.rows).toHaveLength(1);
  expect(ev.rows[0].payload.actor).toEqual({ kind: "agent", id: f.keeperId });
  await f.su.query("update app.agent_turns set tainted=true where event_id=$1", [turn.eventId]);
  expect((await react(turn.eventId, { emoji: "👍" })).body).toEqual({ ok: false, code: "tainted" });
  await f.su.query("update app.agent_turns set stopped_at=now(), stopped_by_user_id=$2 where event_id=$1", [
    turn.eventId,
    f.samId,
  ]);
  expect((await react(turn.eventId)).status).toBe(404);
});
it("refuses author mismatch, unoffered tools, deleted messages and inactive bots", async () => {
  const turn = await mention();
  const blocked = async () => expect((await react(turn.eventId)).body).toMatchObject({ ok: false });
  await f.su.query("update app.messages set author_id=$1 where id=$2", [f.victorId, turn.message.id]);
  await blocked();
  await f.su.query("update app.messages set author_id=$1,deleted_at=now() where id=$2", [
    f.samId,
    turn.message.id,
  ]);
  await blocked();
  const unoffered = await seedTurn(f);
  expect((await react(unoffered.eventId)).body).toEqual({ ok: false, code: "not_in_turn" });
  const off = await mention();
  await f.su.query("update app.agents set status='disabled' where id=$1", [f.keeperId]);
  expect((await react(off.eventId)).body).toMatchObject({ ok: false });
});
