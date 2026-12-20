import {
  AgentBackgroundEvent,
  AgentChannelPrivateAdmission,
  type AgentChannelPrivateAdmit,
} from "@ocw/contracts";
import type { useBackground } from "./testing-background";
import { followClient, followTerms } from "./testing-follow-ups";
import { ok, type Res, SANDBOX_CELL_TOKEN, type SandboxStack } from "./testing-sandbox";

export async function privatePost(
  s: Pick<SandboxStack, "stack">,
  input: AgentChannelPrivateAdmit,
  path: string,
  body: unknown,
  method: "POST" | "PATCH" = "POST",
) {
  const res = await fetch(`${s.stack.baseUrl}/agent-channel/v1${path}`, {
    method,
    headers: {
      authorization: `Bearer ${SANDBOX_CELL_TOKEN}`,
      "x-ocw-private-lane": input.laneId,
      ...(path.startsWith("/tool-calls/") ? { "x-ocw-private-event": input.eventId } : {}),
      "x-ocw-private-connection": input.connectionId,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: res.status === 204 ? null : await res.json() } as Res;
}

export async function startReview({
  s,
  personal,
  core,
}: ReturnType<ReturnType<typeof useBackground>["get"]>) {
  const client = followClient(s.sam, personal);
  const row = await client.apply(
    await client.create({ ...followTerms({ kind: "date", date: "2026-01-01" }), assessment: "private" }),
    "confirm",
  );
  const state = await client.apply(row, "review");
  await core.jobs.drain("background.review");
  const lookup = async () =>
    (
      await s.su.query(
        "select e.payload,e.seq from app.stream_events e inner join app.background_occurrences q on q.event_id::text=e.payload->>'eventId' where q.follow_up_id=$1 and e.type='agent.background.v1'",
        [row.id],
      )
    ).rows;
  const event = async () => {
    const [record] = await lookup();
    const { agentId, eventId, laneId, connectionId } = AgentBackgroundEvent.parse({
      ...record?.payload,
      seq: Number(record?.seq),
    });
    return { agentId, eventId, laneId, connectionId };
  };
  const admit = async () => {
    const call = await event();
    return AgentChannelPrivateAdmission.parse(await ok(privatePost(s, call, "/background/admit", call)));
  };
  return { client, state, lookup, event, admit };
}
