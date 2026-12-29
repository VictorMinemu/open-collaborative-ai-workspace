import {
  IdParams,
  type MessagingAccess,
  MessagingDetail,
  MessagingInbox,
  MessagingListQuery,
  MessagingPage,
  type MessagingThread,
} from "@ocw/contracts";
import {
  messagingAcl as acl,
  messagingLinks as links,
  messagingMessages as messages,
  orgMembers,
  messagingOutbox as outbox,
  type Tx,
  messagingThreads as threads,
} from "@ocw/db";
import { and, desc, eq, gt, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import type { z } from "zod";
import { type App, authOf, tenant } from "../../core";
import { badRequest, forbidden, notFound } from "../../lib/errors";
import { orgResource } from "../organization";
import { access, type Deps, inboxAccess, mayAssign, mayManageLink, orgLinkOnly, userRoute } from "./access";
import { hasInbound, needsReview, unreviewedDelivery } from "./delivery-review";
import { lockThread } from "./handoff";
import { decodePage, encodePage, pageKey } from "./inbox-page";
import type { Link } from "./leases";
import { activeProfiles, resolvePublicProfile } from "./profile-access";
import type { Thread } from "./routing";
import { maskedThread } from "./routing-routes";
import { inboxScope } from "./visibility";

async function options(tx: Tx, d: Deps, l: Link, userId: string) {
  const dispatch = await mayAssign(tx, d.perms, l.id, userId);
  const read = await inboxAccess(tx, d.perms, l.id, userId);
  const reply = read && (await inboxAccess(tx, d.perms, l.id, userId, true));
  const targets: MessagingThread["targets"] = [],
    profiles: MessagingThread["profiles"] = [];
  if (dispatch) {
    const users = await tx
      .select({ id: orgMembers.userId, name: orgMembers.displayName })
      .from(acl)
      .innerJoin(
        orgMembers,
        and(eq(orgMembers.userId, acl.userId), eq(orgMembers.organizationId, acl.organizationId)),
      )
      .where(and(eq(acl.linkId, l.id), eq(acl.inbox, true), isNull(orgMembers.deactivatedAt)));
    const ids = users.map((u) => u.id);
    if (ids.length) {
      const allowed = (await d.perms.usersDecider(tx, ids)).allowed(ids, "messaging.reply", orgResource);
      targets.push(...users.filter((u) => allowed.includes(u.id)));
    }
  }
  const operator = dispatch && (await mayManageLink(tx, d.perms, l.id, userId));
  for (const p of await activeProfiles(tx, l.id)) {
    const valid = await resolvePublicProfile(tx, d, l, p.id);
    if (valid) profiles.push({ id: p.id, name: valid.scope.name });
  }
  return { dispatch, read, reply, targets, profiles, operator };
}
export function canSend(l: Link, t: Thread, now = Date.now()) {
  return !!(
    t.fresh &&
    t.addressId &&
    !t.suppressed &&
    !t.disputed &&
    l.enabled &&
    l.claimed &&
    l.fingerprint &&
    l.verifiedAt &&
    l.retentionDays &&
    l.retentionBy &&
    l.retentionAt &&
    l.retentionRevision &&
    l.drained &&
    l.status === "connected" &&
    l.writer &&
    l.leaseUntil &&
    Date.parse(l.leaseUntil) > now
  );
}
async function summary(
  tx: Tx,
  l: Link,
  t: Thread,
  userId: string,
  o: Awaited<ReturnType<typeof options>>,
): Promise<MessagingThread> {
  const { read, reply, dispatch, operator, targets } = o;
  const canReadThread = t.assignee === userId && read;
  const review = await needsReview(tx, t);
  const [assignee] = t.assignee
    ? await tx
        .select({ id: orgMembers.userId, name: orgMembers.displayName })
        .from(orgMembers)
        .where(and(eq(orgMembers.userId, t.assignee), isNull(orgMembers.deactivatedAt)))
    : [];
  const profiles = o.profiles.filter((p) => operator || p.id === t.profileId);
  return {
    id: t.id,
    linkId: l.id,
    account: l.label,
    provider: l.provider,
    contact: maskedThread(t.id),
    revision: t.revision,
    updatedAt: new Date(t.updatedAt).toISOString(),
    route: MessagingThreadRoute(t.route),
    reason: t.reason,
    waiting: t.waiting,
    person: t.person,
    suppressed: t.suppressed,
    disputed: t.disputed,
    fresh: t.fresh,
    assignee: assignee ?? null,
    profileId: t.profileId,
    canAssign: dispatch,
    canClaim: !t.assignee && t.waiting && reply,
    canTakeOver: !t.assignee && !t.waiting && reply,
    canReadThread,
    canAcknowledge: canReadThread && reply && review,
    canReply: canReadThread && reply && !review && canSend(l, t) && (await hasInbound(tx, t)),
    canRelease:
      !review &&
      (dispatch || (canReadThread && reply)) &&
      !t.suppressed &&
      !t.disputed &&
      profiles.length > 0,
    targets,
    profiles,
  };
}
function MessagingThreadRoute(value: string | null): MessagingThread["route"] {
  switch (value) {
    case "pin":
    case "owner":
    case "keyword":
    case "menu":
    case "default":
    case "public":
    case "unassigned":
    case "transfer":
      return value;
    default:
      return null;
  }
}
async function detail(
  tx: Tx,
  d: Deps,
  l: Link,
  t: Thread,
  userId: string,
  q: z.infer<typeof MessagingPage>,
): Promise<MessagingDetail> {
  if (t.assignee !== userId || !(await inboxAccess(tx, d.perms, l.id, userId))) throw notFound();
  const scope = `messages:${l.id}:${t.id}:${t.revision}:${l.retentionRevision}`;
  const after = decodePage(tx, d.core, scope, q.cursor);
  const rows = await tx
    .select({
      m: messages,
      delivery: outbox.state,
      deliveryId: outbox.id,
      ack: outbox.acknowledgedAt,
      key: pageKey(sql`${messages.createdAt}`),
    })
    .from(messages)
    .leftJoin(outbox, eq(outbox.messageId, messages.id))
    .where(
      and(
        eq(messages.linkId, l.id),
        eq(messages.threadId, t.id),
        isNotNull(messages.body),
        gt(messages.expiresAt, sql`clock_timestamp()`),
        after
          ? sql`(${messages.createdAt},${messages.id}) < (${after.key}::timestamptz,${after.id}::uuid)`
          : undefined,
      ),
    )
    .orderBy(desc(messages.createdAt), desc(messages.id))
    .limit(q.limit + 1);
  const slice = rows.slice(0, q.limit),
    last = slice.at(-1);
  const thread = await summary(tx, l, t, userId, await options(tx, d, l, userId));
  if (!thread.canReadThread) throw notFound();
  return {
    thread,
    retentionRevision: l.retentionRevision ?? 0,
    unknownDeliveryId: thread.canAcknowledge ? await unreviewedDelivery(tx, t) : null,
    messages: slice.reverse().map(({ m, delivery, deliveryId, ack }) => ({
      id: m.id,
      direction: m.direction,
      text: m.body ?? "",
      createdAt: new Date(m.createdAt).toISOString(),
      delivery,
      deliveryId,
      acknowledged: !!ack,
      expiresAt: new Date(m.expiresAt).toISOString(),
    })),
    nextCursor:
      rows.length > q.limit && last
        ? encodePage(tx, d.core, scope, { key: last.key, id: last.m.id, anchor: t.id, revision: t.revision })
        : null,
  };
}
async function list(
  tx: Tx,
  d: Deps,
  userId: string,
  rights: MessagingAccess,
  q: z.infer<typeof MessagingListQuery>,
): Promise<MessagingInbox> {
  const grants = await tx
    .select({ linkId: acl.linkId, userId: acl.userId, inbox: acl.inbox, dispatcher: acl.dispatcher })
    .from(acl)
    .innerJoin(
      orgMembers,
      and(
        eq(orgMembers.organizationId, acl.organizationId),
        eq(orgMembers.userId, acl.userId),
        isNull(orgMembers.deactivatedAt),
      ),
    )
    .where(and(eq(acl.userId, userId), q.linkId ? eq(acl.linkId, q.linkId) : undefined));
  const { dispatch, read, claim } = inboxScope(userId, rights, grants);
  const where = or(
    inArray(threads.linkId, dispatch),
    and(inArray(threads.linkId, read), eq(threads.assignee, userId)),
    and(inArray(threads.linkId, claim), eq(threads.waiting, true), isNull(threads.assignee)),
  );
  const scope = `list:${q.linkId ?? "*"}`;
  const after = decodePage(tx, d.core, scope, q.cursor);
  if (after) {
    const [anchor] = await tx
      .select({ id: threads.id })
      .from(threads)
      .where(and(where, eq(threads.id, after.anchor), eq(threads.revision, after.revision)));
    if (!anchor) throw badRequest("Refresh the private inbox.", "stale_cursor");
  }
  const rows = await tx
    .select({ t: threads, l: links, key: pageKey(sql`${threads.updatedAt}`) })
    .from(threads)
    .innerJoin(links, and(eq(threads.linkId, links.id), ne(links.mode, "personal")))
    .where(
      and(
        where,
        after
          ? sql`(${threads.updatedAt},${threads.id}) < (${after.key}::timestamptz,${after.id}::uuid)`
          : undefined,
      ),
    )
    .orderBy(desc(threads.updatedAt), desc(threads.id))
    .limit(q.limit + 1);
  const items: MessagingThread[] = [];
  const allowed = new Map<string, Awaited<ReturnType<typeof options>>>();
  for (const { l, t } of rows.slice(0, q.limit)) {
    const o = allowed.get(l.id) ?? (await options(tx, d, l, userId));
    allowed.set(l.id, o);
    if (o.dispatch || (o.read && t.assignee === userId) || (o.reply && !t.assignee && t.waiting))
      items.push(await summary(tx, l, t, userId, o));
  }
  const last = rows[q.limit - 1];
  return {
    items,
    nextCursor:
      rows.length > q.limit && last
        ? encodePage(tx, d.core, scope, {
            key: last.key,
            id: last.t.id,
            anchor: last.t.id,
            revision: last.t.revision,
          })
        : null,
  };
}
export function registerInboxRoutes(app: App, d: Deps) {
  const path = "/messaging/threads",
    auth = userRoute(d);
  app.get(
    path,
    { ...auth, schema: { querystring: MessagingListQuery, response: { 200: MessagingInbox } } },
    async (req) =>
      d.core.db.withTenant(tenant(req), async (tx) => {
        const rights = await access(tx, d.perms, req);
        if (!rights.read && !rights.assign) throw forbidden();
        return list(tx, d, authOf(req).userId, rights, req.query);
      }),
  );
  app.get(
    path + "/:id",
    { ...auth, schema: { params: IdParams, querystring: MessagingPage, response: { 200: MessagingDetail } } },
    async (req) =>
      d.core.db.withTenant(tenant(req), async (tx) => {
        await d.perms.assertCan(req, tx, "org.read");
        const { l, t } = await lockThread(tx, req.params.id);
        return detail(tx, d, orgLinkOnly(l), t, authOf(req).userId, req.query);
      }),
  );
}
