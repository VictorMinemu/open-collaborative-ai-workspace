import {
  Id,
  IdParams,
  MessagingPreview,
  MessagingPreviewResult,
  MessagingRouting,
  type MessagingRule,
  MessagingRules,
  messagingControl,
} from "@ocw/contracts";
import { orgMembers, messagingRoutes as routes, type Tx, messagingThreads as threads } from "@ocw/db";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import type { App } from "../../core";
import { badRequest } from "../../lib/errors";
import { accountTx, type Deps, userRoute } from "./access";
import { changeLink } from "./accounts";
import { invalidate } from "./invalidate";
import type { Link } from "./leases";
import { activeProfiles, resolvePublicProfile } from "./profile-access";
import { chooseProfile, normalize } from "./routing";

export function maskedThread(id: string) {
  return `Contact · ${id.slice(-8).toUpperCase()}`;
}
async function read(tx: Tx, d: Deps, l: Link): Promise<MessagingRouting> {
  const rows = await tx
    .select()
    .from(routes)
    .where(eq(routes.linkId, l.id))
    .orderBy(asc(routes.priority), asc(routes.id));
  const contacts = await tx
    .select({ id: threads.id })
    .from(threads)
    .where(and(eq(threads.linkId, l.id), eq(threads.disputed, false)))
    .orderBy(threads.id)
    .limit(500);
  const ownerIds: string[] = [],
    eligible = new Set<string>();
  const mappings: { id: string; profileId: string }[] = [];
  for (const p of await activeProfiles(tx, l.id)) {
    if (!(await resolvePublicProfile(tx, d, l, p.id))) continue;
    eligible.add(p.id);
    if (p.ownerId) {
      ownerIds.push(p.ownerId);
      mappings.push({ id: p.ownerId, profileId: p.id });
    }
  }
  const owners = ownerIds.length
    ? await tx
        .select({ id: orgMembers.userId, name: orgMembers.displayName })
        .from(orgMembers)
        .where(and(inArray(orgMembers.userId, ownerIds), isNull(orgMembers.deactivatedAt)))
    : [];
  return {
    revision: l.revision,
    rules: rows
      .filter((r) => eligible.has(r.profileId))
      .map(({ id, kind, match, priority, profileId, userId }) => ({
        id,
        kind,
        match,
        priority,
        profileId,
        userId,
      })),
    contacts: contacts.map(({ id }) => ({ id, label: maskedThread(id) })),
    eligible: [...eligible],
    owners: owners.flatMap((o) =>
      mappings.filter((m) => m.id === o.id).map((m) => ({ ...m, name: o.name.slice(0, 80) })),
    ),
  };
}
async function checked(tx: Tx, d: Deps, l: Link, input: MessagingRule[], previewId?: string | null) {
  if (l.mode !== "shared") throw badRequest("Only shared accounts have routing rules.");
  const fail = () => badRequest("Choose distinct rules, approved profiles and known contacts.");
  const scoped = await activeProfiles(tx, l.id);
  const eligible = new Set<string>(),
    seen = new Set<string>(),
    ids = new Set<string>();
  const result: MessagingRule[] = [];
  const known = async (id: string) => {
    if (!Id.safeParse(id).success) throw fail();
    const [contact] = await tx
      .select({ id: threads.id })
      .from(threads)
      .where(and(eq(threads.id, id), eq(threads.linkId, l.id), eq(threads.disputed, false)));
    if (!contact) throw fail();
  };
  if (previewId) await known(previewId);
  for (const r of input) {
    const match = normalize(r.match);
    const key = `${r.kind === "menu" ? "keyword" : r.kind}:${match}`;
    if (seen.has(key) || ids.has(r.id.toLowerCase())) throw fail();
    ids.add(r.id.toLowerCase());
    seen.add(key);
    if (!eligible.has(r.profileId)) {
      if (!(await resolvePublicProfile(tx, d, l, r.profileId))) throw fail();
      eligible.add(r.profileId);
    }
    if (r.kind === "owner" || r.kind === "pin") {
      await known(match);
      if (r.kind === "owner" && !scoped.some((p) => p.id === r.profileId && p.ownerId === r.userId))
        throw fail();
    } else if (
      r.kind === "default"
        ? match !== ""
        : !match ||
          match.length > 48 ||
          messagingControl(match) ||
          (r.kind === "menu" && !/^[1-9]\d?$/.test(match))
    )
      throw fail();
    result.push({ ...r, match });
  }
  return result;
}
export function registerRoutingRoutes(app: App, d: Deps) {
  const auth = userRoute(d),
    path = "/messaging/accounts/:id/routing";
  app.get(path, { ...auth, schema: { params: IdParams, response: { 200: MessagingRouting } } }, async (req) =>
    accountTx(d, req, req.params.id, undefined, (tx, l) => read(tx, d, l)),
  );
  app.patch(
    path,
    { ...auth, schema: { params: IdParams, body: MessagingRules, response: { 200: MessagingRouting } } },
    async (req) =>
      accountTx(d, req, req.params.id, req.body.expectedRevision, async (tx, l) => {
        const rules = await checked(tx, d, l, req.body.rules);
        await tx.delete(routes).where(eq(routes.linkId, l.id));
        if (rules.length)
          await tx.insert(routes).values(
            rules.map((r) => ({
              ...r,
              organizationId: l.organizationId,
              linkId: l.id,
              threadId: r.kind === "pin" || r.kind === "owner" ? r.match : null,
            })),
          );
        await invalidate(tx, d.core, l.id);
        const next = await changeLink(tx, l, { revision: l.revision + 1 });
        await d.core.audit.record(tx, {
          action: "messaging.routing_updated",
          resourceType: "messaging_link",
          resourceId: l.id,
        });
        return read(tx, d, next);
      }),
  );
  app.post(
    path + "/preview",
    {
      ...auth,
      schema: { params: IdParams, body: MessagingPreview, response: { 200: MessagingPreviewResult } },
    },
    async (req) =>
      accountTx(d, req, req.params.id, req.body.expectedRevision, async (tx, l) => {
        const { text, threadId, rules } = req.body;
        return chooseProfile(tx, d, l, threadId ?? "", text, await checked(tx, d, l, rules, threadId));
      }),
  );
}
