import { AgentChannelEventTypes, AgentExternalEvent, cellTopic } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import type { Core } from "../../core";
import type { Generation } from "./budget";

export async function enqueueExternalTurn(tx: Tx, core: Core, g: Generation, profileRevision: number) {
  const { organizationId, cellId, eventId, agentId, profileId, threadId, linkId, inputId, assignment } = g;
  const event = AgentExternalEvent.parse({
    version: 1,
    organizationId,
    cellId,
    eventId,
    agentId,
    generationId: g.id,
    profileId,
    threadId,
    linkId,
    inputId,
    profileRevision,
    assignment,
    expiresAt: new Date(g.expiresAt).toISOString(),
  });
  await core.realtime.appendEvent(tx, cellTopic(cellId), AgentChannelEventTypes.external, event, {
    actorUserId: null,
  });
  await core.audit.record(tx, {
    action: "messaging.turn_reserved",
    resourceType: "messaging_generation",
    resourceId: g.id,
    agentId: g.agentId,
  });
}
