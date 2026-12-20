import { canonicalJson, MessageBody, PublicationChannels } from "@ocw/contracts";
import {
  conversations,
  conversationMembers as members,
  messages,
  orgMembers,
  orgUnits,
  permissionRules,
  type Tx,
  unitMemberships,
} from "@ocw/db";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { authOf, type Core } from "../../core";
import { sha256Hex } from "../../lib/crypto";
import { notFound } from "../../lib/errors";
import { channelResource, type PermissionService } from "../organization";
import { loadDirectory } from "./directory";
import { channelFacts, listChannels, postMessage } from "./service";

export async function reviewedDestinations(tx: Tx, perms: PermissionService, req: FastifyRequest) {
  const rows = (await listChannels(tx, authOf(req).userId)).filter(
    ({ summary: c }) => c.unit?.kind === "project" && c.layout === "text" && c.name,
  );
  const readable = await perms.filter(req, tx, rows, "channel.read", (r) => channelResource(r.facts));
  const writable = await perms.filter(req, tx, readable, "channel.post", (r) => channelResource(r.facts));
  return PublicationChannels.parse({
    items: writable.slice(0, 500).map(({ summary: { id, name } }) => ({ id, name })),
  });
}

/** A channel's readers are decided by the resolver, never by the attendees.
 * Taking the parent row for update also fences a new membership through its FK. */
export async function reviewedDestination(tx: Tx, perms: PermissionService, req: FastifyRequest, id: string) {
  const { userId } = authOf(req);
  const [conv] = await tx
    .select()
    .from(conversations)
    .where(
      and(
        eq(conversations.id, id),
        eq(conversations.kind, "channel"),
        eq(conversations.layout, "text"),
        isNull(conversations.archivedAt),
      ),
    )
    .for("update");
  if (!conv?.name || !conv.unitId) throw notFound();
  const [unit] = await tx
    .select({ id: orgUnits.id })
    .from(orgUnits)
    .where(and(eq(orgUnits.id, conv.unitId), eq(orgUnits.kind, "project")))
    .for("share");
  if (!unit) throw notFound();
  const roster = await tx
    .select({ kind: members.memberKind, id: members.memberId, role: members.role, joined: members.joinedAt })
    .from(members)
    .where(eq(members.conversationId, id))
    .orderBy(asc(members.memberKind), asc(members.memberId))
    .for("share");
  const roles = new Map(roster.filter((m) => m.kind === "user").map((m) => [m.id, m.role]));
  const ids = [...roles.keys()];
  // The locks cover current grants through the message write. Never cache a
  // prior permission decision or turn the preview itself into a grant.
  await tx
    .select({ id: orgMembers.userId })
    .from(orgMembers)
    .where(conv.visibility === "private" ? inArray(orgMembers.userId, ids) : undefined)
    .orderBy(asc(orgMembers.userId))
    .for("share");
  await tx
    .select({ id: unitMemberships.userId })
    .from(unitMemberships)
    .where(conv.visibility === "private" ? inArray(unitMemberships.userId, ids) : undefined)
    .orderBy(asc(unitMemberships.userId))
    .for("share");
  await tx
    .select({ id: permissionRules.id })
    .from(permissionRules)
    .orderBy(asc(permissionRules.id))
    .for("share");
  const facts = await channelFacts(tx, conv, { kind: "user", id: userId });
  for (const permission of ["channel.read", "channel.post"] as const) {
    await perms.assertCan(req, tx, permission, channelResource(facts), { hideAs404: true });
  }
  const people = await perms.usersAllowed(tx, {
    candidates: conv.visibility === "public" ? "members" : ids,
    permission: "channel.read",
    resourceFor: (person) => channelResource({ ...facts, viewerRole: roles.get(person) ?? null }),
  });
  if (!people.includes(userId)) throw notFound();
  const agents = [];
  for (const member of roster) {
    if (member.kind !== "agent") continue;
    const ref = { kind: "agent", agentId: member.id } as const;
    if (
      (await perms.decide(tx, ref, "channel.read", channelResource({ ...facts, viewerRole: member.role })))
        .allowed
    )
      agents.push(member.id);
  }
  const fingerprint = sha256Hex(
    canonicalJson([
      unit.id,
      people,
      agents,
      roster.map((m) => ({ ...m, joined: new Date(m.joined).toISOString() })),
    ]),
  );
  return {
    conv,
    channel: { id, name: conv.name },
    fingerprint,
    audience: { people: people.length, agents: agents.length, visibility: conv.visibility },
  };
}

export async function postReviewedMinutes(
  tx: Tx,
  core: Core,
  req: FastifyRequest,
  destination: Awaited<ReturnType<typeof reviewedDestination>>,
  body: string,
  priorId: string | null,
) {
  const { userId, clientKind, sessionId } = authOf(req);
  const { conv } = destination;
  if (priorId) {
    const [prior] = await tx
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(
          eq(messages.id, priorId),
          eq(messages.conversationId, conv.id),
          eq(messages.authorKind, "user"),
          eq(messages.authorId, userId),
          isNull(messages.deletedAt),
        ),
      );
    if (!prior) throw notFound();
    return prior.id;
  }
  const author = { kind: "user" as const, id: userId };
  const posted = await postMessage(
    tx,
    { audit: core.audit, realtime: core.realtime },
    await loadDirectory(tx),
    {
      conv,
      author,
      body: MessageBody.parse(body),
      mentions: [],
      clientKind,
      sessionId,
    },
  );
  // Deliver the ordinary human post. Never resolve markup into mentions,
  // reply mode, tasks, bot turns or any other agent action.
  await core.chatEvents.messagePosted(tx, {
    conv: { id: conv.id, kind: "channel", organizationId: conv.organizationId },
    message: posted.message,
    author,
    mentions: [],
    mentionAll: null,
    threadRootId: null,
  });
  return posted.row.id;
}
