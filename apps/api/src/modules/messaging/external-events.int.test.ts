import { AgentExternalEvent, cellTopic } from "@ocw/contracts";
import { expect, it } from "vitest";
import { acceptDirectBatch } from "./ingress";
import { automated, incoming, messagingTest, reservation } from "./testing";

const get = messagingTest();
it("publishes a single strictly opaque replay frame without synthesizing a member or chat turn", async () => {
  const s = get(),
    { lease } = await automated(s);
  const item = incoming("Ticket");
  await acceptDirectBatch(s.core, lease, [item, item]);
  const g = await reservation(s, lease.linkId);
  const frames = await s.su.query(
    "select payload from app.stream_events where stream_id=$1 and type='agent.external.v1'",
    [cellTopic(s.org)],
  );
  expect(frames.rowCount).toBe(1);
  const event = AgentExternalEvent.parse(frames.rows[0].payload);
  expect(event).toMatchObject({
    eventId: g.event_id,
    generationId: g.id,
    agentId: g.agent_id,
    threadId: g.thread_id,
  });
  for (const value of [item.text, item.peer, s.member.userId, s.admin.userId])
    expect(JSON.stringify(event).includes(value)).toBe(false);
  expect(
    (await s.su.query("select event_id from app.agent_turns where event_id=$1", [g.event_id])).rowCount,
  ).toBe(0);
});
