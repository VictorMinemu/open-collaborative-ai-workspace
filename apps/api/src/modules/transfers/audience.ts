import {
  canonicalJson,
  ReviewIdentity,
  reviewChoices,
  reviewMemberDetail,
  type TransferDestination,
  type TransferReview,
} from "@ocw/contracts";
import { agents, orgMembers, type Tx } from "@ocw/db";
import { and, asc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { sha256Hex } from "../../lib/crypto";
import { conflict, notFound } from "../../lib/errors";
import { effectiveDailyLimit, loadPolicy, readCapabilities, turnsToday } from "../bot-capabilities";
import { loadDirectory } from "../chat";
import { transferPermissions } from "./permissions";

export const unavailable = () => notFound("Conversation unavailable.");
export const changed = () =>
  conflict("The conversation or audience changed. Review the selection again.", "transfer_changed");
export const digest = (value: unknown) => sha256Hex(canonicalJson(value));
export type TransferAudience = { participants: TransferReview["participants"]; audienceDigest: string };
export async function eligibleDestinations(core: Core, tx: Tx, userId: string, only?: TransferDestination) {
  const rows =
    only?.kind === "handoff"
      ? []
      : await tx
          .select({
            id: orgMembers.userId,
            name: orgMembers.displayName,
            role: orgMembers.role,
            joinedAt: orgMembers.joinedAt,
            version: sql<string>`xmin::text`,
          })
          .from(orgMembers)
          .where(and(isNull(orgMembers.deactivatedAt), ne(orgMembers.userId, userId)))
          .orderBy(asc(orgMembers.displayName), asc(orgMembers.userId))
          .limit(200);
  const gate = await transferPermissions(
    core,
    tx,
    userId,
    rows.map((r) => r.id),
  );
  const people = rows
    .flatMap(({ id, name, role, joinedAt, version }) =>
      gate.people.has(id) && ReviewIdentity.safeParse({ id, name }).success
        ? [{ person: { id, name }, version, detail: reviewMemberDetail({ role, joinedAt }) }]
        : [],
    )
    .slice(0, 100);
  const bots = await tx
    .select({
      id: agents.id,
      name: agents.name,
      username: agents.username,
      scope: agents.scope,
      unitId: agents.unitId,
      capabilities: agents.capabilities,
      version: sql<string>`xmin::text`,
    })
    .from(agents)
    .where(
      and(
        eq(agents.scope, "team"),
        eq(agents.status, "ready"),
        isNull(agents.deletedAt),
        only ? inArray(agents.id, only.kind === "handoff" ? [only.agentId] : []) : undefined,
      ),
    )
    .orderBy(asc(agents.name), asc(agents.id))
    .limit(200);
  const team: typeof people = [];
  if (bots.length) {
    const dir = await loadDirectory(tx);
    const policy = await loadPolicy(tx);
    const turns = await turnsToday(
      tx,
      bots.map((b) => b.id),
    );
    for (const row of bots) {
      const { id, name } = row;
      const bot = dir.agents.get(id);
      if (
        !bot ||
        bot.deleted ||
        bot.scope !== "team" ||
        bot.status !== "ready" ||
        !ReviewIdentity.safeParse({ id, name }).success
      )
        continue;
      if (row.unitId && !bot.unitPath?.includes(row.unitId)) continue;
      const limit = effectiveDailyLimit("team", readCapabilities(row), policy);
      if ((turns.get(id) ?? 0) >= limit || !(await gate.canDeliver(bot))) continue;
      team.push({
        person: { id, name },
        detail: `@${row.username}`,
        version: digest([row.version, row.unitId, bot.unitPath ?? [], limit]),
      });
      if (team.length === 100) break;
    }
  }
  // The invitation preview and confirmation use the same bounded visible people
  // as the picker. A targeted bot lookup can identify the bot by its live handle.
  const distinguish = (entries: typeof people) => {
    const labels = reviewChoices(
      entries.map(({ person, detail }) => ({ ...person, detail })),
      (row) => row.detail,
    );
    return entries.map(({ version, detail }, i) => {
      const label = labels[i];
      if (!label) throw unavailable();
      return { version, person: only?.kind === "handoff" ? { ...label, detail } : label };
    });
  };
  return { people: distinguish(people), agents: distinguish(team) };
}
export async function transferAudience(
  core: Core,
  tx: Tx,
  userId: string,
  destination: TransferDestination,
): Promise<TransferAudience> {
  const [self] = await tx
    .select({ id: orgMembers.userId, name: orgMembers.displayName, version: sql<string>`xmin::text` })
    .from(orgMembers)
    .where(and(eq(orgMembers.userId, userId), isNull(orgMembers.deactivatedAt)));
  if (!self || !ReviewIdentity.safeParse({ id: userId, name: self.name }).success) throw unavailable();
  if (destination.kind === "handoff")
    await tx.select({ id: agents.id }).from(agents).where(eq(agents.id, destination.agentId)).for("share");
  const choices = await eligibleDestinations(core, tx, userId, destination);
  const target =
    destination.kind === "invite"
      ? choices.people.find(({ person }) => person.id === destination.userId)
      : choices.agents.find(({ person }) => person.id === destination.agentId);
  if (!target) throw unavailable();
  const participants: TransferReview["participants"] = [
    { id: userId, name: self.name, role: "owner" },
    { ...target.person, role: destination.kind === "invite" ? "chat" : "team_bot" },
  ];
  return { participants, audienceDigest: digest([participants, self.version, target.version]) };
}
