import { AgentChannelPrivateAdmission, AgentHelperEvent } from "@ocw/contracts";
import type { Core } from "./core";
import type { HelperParent } from "./testing-helpers";
import { privatePost } from "./testing-reviews";
import { ok } from "./testing-sandbox";

export async function dispatchTestHelper(core: Core, p: HelperParent, helperId: string) {
  const { s } = p;
  const drained = await core.jobs.drain("background.helper");
  const records = await helperRecords(p, helperId);
  const [first] = records;
  if (!first) {
    const state = (await p.rows()).find((h) => h.id === helperId)?.status;
    throw new Error(`Missing helper event after ${drained} jobs (state ${state})`);
  }
  const event = AgentHelperEvent.parse({ ...first?.payload, seq: Number(first?.seq) });
  const { eventId, agentId, laneId, connectionId } = event;
  const input = { eventId, agentId, laneId, connectionId };
  const request = (path: string, body: unknown) => privatePost(s, input, path, body);
  const call = (path: string, fields: Record<string, unknown> = {}) =>
    request(path, { eventId, agentId, ...fields });
  const admit = () => request("/background/admit", input);
  const accepted = async () => AgentChannelPrivateAdmission.parse(await ok(admit()));
  const row = async () =>
    (await s.su.query("select * from app.background_executions where event_id=$1", [eventId])).rows[0];
  const turn = async () =>
    (await s.su.query("select * from app.agent_turns where event_id=$1", [eventId])).rows[0];
  return { p, input, event, request, call, admit, accepted, row, turn };
}
export async function helperRecords(p: HelperParent, helperId: string) {
  return (
    await p.s.su.query(
      `select e.seq,e.payload from app.stream_events e inner join app.background_executions x
    on x.event_id::text=e.payload->>'eventId' where x.helper_id=$1 and e.type='agent.helper.v1' order by x.ordinal desc`,
      [helperId],
    )
  ).rows;
}
export type TestHelper = Awaited<ReturnType<typeof dispatchTestHelper>>;
