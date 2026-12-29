import {
  CreateSidebarGroupRequest,
  CreateSidebarGroupResponse,
  EventTypes,
  IdParams,
  PlaceSidebarChatRequest,
  SIDEBAR_GROUP_ITEMS_MAX,
  SIDEBAR_GROUPS_MAX,
  SIDEBAR_ORDER_LISTS_MAX,
  SIDEBAR_ORDER_TOTAL_MAX,
  SIDEBAR_SECTIONS_MAX,
  SIDEBAR_SECTIONS_ORDER,
  type SidebarGroup,
  SidebarGroupList,
  type SidebarOrders,
  SidebarState,
  type SidebarUpdatedEvent,
  UpdateSidebarGroupRequest,
  UpdateSidebarOrdersRequest,
  UpdateSidebarOrdersResponse,
  UpdateSidebarSectionsRequest,
  UpdateSidebarSectionsResponse,
} from "@ocw/contracts";
import {
  orgUnits,
  projects,
  sidebarGroupItems,
  sidebarGroups,
  sidebarOrders,
  sidebarSections,
  type Tx,
  workSessions,
} from "@ocw/db";
import { and, asc, count, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { markDecided } from "../../authz";
import { type ApiModule, type App, authOf, type Core, tenant } from "../../core";
import { badRequest, conflict, notFound } from "../../lib/errors";
import { agentChatOf, BOT_TURN_KINDS, createConversationAccess, ownPersonalAgent } from "../chat";
import { createPermissionService } from "../organization";

/**
 * A person's own sidebar (ADR-0159): which sections they keep open, their groups of chats and their own order of the
 * Work Zone (ADR-0170), on every device. The
 * rows are theirs alone (`personal_owner_only`), and no route can name another person.
 *
 * A group is a private view: placing a chat in it changes no permission and tells nobody. The rows hold ids; the chats'
 * names come from the chat lists. Which chats of a group are listed is decided on every read by the resolver's readable
 * set, so a chat the person lost leaves without a trace and comes back in its place if access returns.
 *
 * No audit: like a saved message or a pin, this is a person arranging their own list (principle 12 covers neither). The
 * person's other tabs and devices hear `sidebar.updated` on their own stream.
 */

type GroupRow = typeof sidebarGroups.$inferSelect;

const GROUP_NOT_FOUND = "Group not found";

/** One write at a time per person, so the caps and the order hold when two devices write together. */
async function lockSidebar(tx: Tx, organizationId: string, userId: string): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`ocw:sidebar:${organizationId}:${userId}`}, 0))`,
  );
}

async function loadSections(tx: Tx, userId: string): Promise<Record<string, boolean>> {
  const rows = await tx
    .select({ key: sidebarSections.key, open: sidebarSections.open })
    .from(sidebarSections)
    .where(eq(sidebarSections.userId, userId));
  return Object.fromEntries(rows.map((r) => [r.key, r.open]));
}

async function loadOrders(tx: Tx, userId: string): Promise<SidebarOrders> {
  const rows = await tx
    .select({ key: sidebarOrders.key, items: sidebarOrders.items })
    .from(sidebarOrders)
    .where(eq(sidebarOrders.userId, userId));
  return Object.fromEntries(rows.map((r) => [r.key, r.items]));
}

type OrderedKind = "unit" | "repo" | "session";

/** What an ordered list belongs to: a project of the sidebar is an org unit, a repository a device's project. */
function listOwner(key: string): { kind: OrderedKind; id: string } | null {
  const [, type, id] = key.split(":");
  if (!id) return null;
  return { kind: type === "repo" ? "repo" : type === "session" ? "session" : "unit", id };
}

/** What an ordered list holds. */
function listHolds(key: string): OrderedKind {
  if (key === SIDEBAR_SECTIONS_ORDER || key.startsWith("wz:unit:")) return "unit";
  return key === "wz:personal" ? "repo" : "session";
}

/**
 * Which of these the caller's own transaction can see and that are still there (not deleted, forgotten or archived).
 * Row security answers, so a row of someone else and one that never existed are the same.
 */
async function stillThere(tx: Tx, ids: Record<OrderedKind, ReadonlySet<string>>): Promise<Set<string>> {
  const there = new Set<string>(["personal"]);
  const add = (rows: ReadonlyArray<{ id: string }>) => {
    for (const r of rows) there.add(r.id);
  };
  if (ids.unit.size > 0)
    add(
      await tx
        .select({ id: orgUnits.id })
        .from(orgUnits)
        .where(inArray(orgUnits.id, [...ids.unit])),
    );
  if (ids.repo.size > 0)
    add(
      await tx
        .select({ id: projects.id })
        .from(projects)
        .where(and(inArray(projects.id, [...ids.repo]), isNull(projects.forgottenAt))),
    );
  if (ids.session.size > 0)
    add(
      await tx
        .select({ id: workSessions.id })
        .from(workSessions)
        .where(and(inArray(workSessions.id, [...ids.session]), ne(workSessions.status, "archived"))),
    );
  return there;
}

const inArea = (userId: string, group: Pick<GroupRow, "area" | "agentId">) =>
  and(
    eq(sidebarGroups.userId, userId),
    eq(sidebarGroups.area, group.area),
    group.agentId === null ? isNull(sidebarGroups.agentId) : eq(sidebarGroups.agentId, group.agentId),
  );

export function createSidebarModule(core: Core): ApiModule {
  const access = createConversationAccess(core);
  const perms = createPermissionService(core);
  const tags = ["sidebar"];
  const guarded = { config: { authz: "user" as const }, onRequest: core.identity.requireUser };

  async function loadGroups(tx: Tx, userId: string): Promise<SidebarGroup[]> {
    const groups = await tx
      .select()
      .from(sidebarGroups)
      .where(eq(sidebarGroups.userId, userId))
      .orderBy(
        asc(sidebarGroups.area),
        asc(sidebarGroups.agentId),
        asc(sidebarGroups.position),
        asc(sidebarGroups.id),
      );
    if (groups.length === 0) return [];
    const items = await tx
      .select({ groupId: sidebarGroupItems.groupId, conversationId: sidebarGroupItems.conversationId })
      .from(sidebarGroupItems)
      .where(eq(sidebarGroupItems.userId, userId))
      .orderBy(asc(sidebarGroupItems.addedAt), asc(sidebarGroupItems.conversationId));
    const readable = new Set(
      items.length === 0
        ? []
        : await access.readableIds(tx, userId, { kinds: BOT_TURN_KINDS, includeArchived: true }),
    );
    const byGroup = new Map<string, string[]>(groups.map((g) => [g.id, []]));
    for (const i of items) {
      if (readable.has(i.conversationId)) byGroup.get(i.groupId)?.push(i.conversationId);
    }
    return groups.map((g) => ({
      id: g.id,
      area: g.area,
      agentId: g.agentId,
      name: g.name,
      conversationIds: byGroup.get(g.id) ?? [],
    }));
  }

  async function ownGroup(tx: Tx, userId: string, id: string): Promise<GroupRow> {
    const [row] = await tx
      .select()
      .from(sidebarGroups)
      .where(and(eq(sidebarGroups.id, id), eq(sidebarGroups.userId, userId)))
      .limit(1);
    if (!row) throw notFound(GROUP_NOT_FOUND);
    return row;
  }

  /** Moves a chat the caller can read into `group`, last. A chat already there keeps its place. */
  async function place(req: FastifyRequest, tx: Tx, group: GroupRow, conversationId: string): Promise<void> {
    const userId = authOf(req).userId;
    await access.readable(req, tx, conversationId, { kinds: BOT_TURN_KINDS });
    // A chat with a personal agent belongs to that agent's list (its DM is the first of them); the rest to Chats.
    const agentId = (await agentChatOf(tx, conversationId))?.agentId ?? null;
    if (agentId !== group.agentId) throw badRequest("This chat belongs to another list", "wrong_group");
    const [there] = await tx
      .select({ groupId: sidebarGroupItems.groupId })
      .from(sidebarGroupItems)
      .where(and(eq(sidebarGroupItems.userId, userId), eq(sidebarGroupItems.conversationId, conversationId)));
    if (there?.groupId === group.id) return;
    const [held] = await tx
      .select({ n: count() })
      .from(sidebarGroupItems)
      .where(and(eq(sidebarGroupItems.userId, userId), eq(sidebarGroupItems.groupId, group.id)));
    if ((held?.n ?? 0) >= SIDEBAR_GROUP_ITEMS_MAX) {
      throw conflict(`A group holds at most ${SIDEBAR_GROUP_ITEMS_MAX} chats`, "group_full");
    }
    const placed = { groupId: group.id, addedAt: sql`clock_timestamp()` };
    await tx
      .insert(sidebarGroupItems)
      .values({ organizationId: group.organizationId, userId, conversationId, ...placed })
      .onConflictDoUpdate({
        target: [
          sidebarGroupItems.organizationId,
          sidebarGroupItems.userId,
          sidebarGroupItems.conversationId,
        ],
        set: placed,
      });
  }

  async function announce(tx: Tx, userId: string, part: SidebarUpdatedEvent["part"]): Promise<void> {
    const ev: SidebarUpdatedEvent = { part };
    await core.realtime.appendEvent(tx, `user:${userId}`, EventTypes.sidebarUpdated, ev);
  }

  /** A write to the caller's groups: under their lock, then every group as it is now. */
  const changeGroups = <T>(req: FastifyRequest, change: (tx: Tx, userId: string) => Promise<T>) =>
    core.db.withTenant(tenant(req), async (tx) => {
      const { userId, organizationId } = authOf(req);
      markDecided(req);
      await lockSidebar(tx, organizationId, userId);
      const result = await change(tx, userId);
      await announce(tx, userId, "groups");
      return { result, groups: await loadGroups(tx, userId) };
    });

  return {
    name: "sidebar",
    register(app: App) {
      app.get("/me/sidebar", { ...guarded, schema: { tags, response: { 200: SidebarState } } }, async (req) =>
        core.db.withTenant(tenant(req), async (tx) => {
          const { userId } = authOf(req);
          markDecided(req);
          return {
            sections: await loadSections(tx, userId),
            groups: await loadGroups(tx, userId),
            orders: await loadOrders(tx, userId),
          };
        }),
      );

      app.patch(
        "/me/sidebar/sections",
        {
          ...guarded,
          schema: {
            tags,
            body: UpdateSidebarSectionsRequest,
            response: { 200: UpdateSidebarSectionsResponse },
          },
        },
        async (req) =>
          core.db.withTenant(tenant(req), async (tx) => {
            const { userId, organizationId } = authOf(req);
            markDecided(req);
            await lockSidebar(tx, organizationId, userId);
            const updatedAt = new Date().toISOString();
            const insert = tx.insert(sidebarSections).values(
              Object.entries(req.body.open).map(([key, open]) => ({
                organizationId,
                userId,
                key,
                open,
                updatedAt,
              })),
            );
            const target = [sidebarSections.organizationId, sidebarSections.userId, sidebarSections.key];
            const changed = await (req.body.onlyMissing
              ? insert.onConflictDoNothing({ target })
              : insert.onConflictDoUpdate({
                  target,
                  set: { open: sql`excluded.open`, updatedAt: sql`excluded.updated_at` },
                  setWhere: sql`${sidebarSections.open} is distinct from excluded.open`,
                })
            ).returning({ key: sidebarSections.key });
            if (changed.length > 0) {
              // The oldest choices leave first (a section that no longer exists is never named again).
              await tx.execute(sql`
                delete from app.sidebar_sections where user_id = ${userId}::uuid and key in (
                  select key from app.sidebar_sections where user_id = ${userId}::uuid
                  order by updated_at desc, key offset ${SIDEBAR_SECTIONS_MAX})`);
              await announce(tx, userId, "sections");
            }
            return { sections: await loadSections(tx, userId) };
          }),
      );

      // The whole list, not a move: the same change can be sent again after being offline, and the last one wins.
      app.patch(
        "/me/sidebar/orders",
        {
          ...guarded,
          schema: { tags, body: UpdateSidebarOrdersRequest, response: { 200: UpdateSidebarOrdersResponse } },
        },
        async (req) =>
          core.db.withTenant(tenant(req), async (tx) => {
            const { userId, organizationId } = authOf(req);
            markDecided(req);
            await lockSidebar(tx, organizationId, userId);
            const given = Object.entries(req.body.orders);
            const held = await tx
              .select({ key: sidebarOrders.key })
              .from(sidebarOrders)
              .where(eq(sidebarOrders.userId, userId));
            // Every write also drops what no longer exists: lists of a deleted project, and the ids it brings.
            const keys = new Set([...held.map((r) => r.key), ...given.map(([key]) => key)]);
            const named = { unit: new Set<string>(), repo: new Set<string>(), session: new Set<string>() };
            for (const key of keys) {
              const owner = listOwner(key);
              if (owner) named[owner.kind].add(owner.id);
            }
            for (const [key, items] of given)
              for (const id of items) if (id !== "personal") named[listHolds(key)].add(id);
            const there = await stillThere(tx, named);

            const kept: Array<[string, string[]]> = [];
            const removed = new Set<string>();
            for (const key of keys) {
              const owner = listOwner(key);
              if (owner && !there.has(owner.id)) removed.add(key);
            }
            for (const [key, all] of given) {
              if (removed.has(key)) continue;
              const items = all.filter((id) => there.has(id));
              if (items.length > 0) kept.push([key, items]);
              else removed.add(key);
            }
            let changed = 0;
            if (removed.size > 0) {
              const gone = await tx
                .delete(sidebarOrders)
                .where(and(eq(sidebarOrders.userId, userId), inArray(sidebarOrders.key, [...removed])))
                .returning({ key: sidebarOrders.key });
              changed += gone.length;
            }
            if (kept.length > 0) {
              const updatedAt = new Date().toISOString();
              const written = await tx
                .insert(sidebarOrders)
                .values(kept.map(([key, items]) => ({ organizationId, userId, key, items, updatedAt })))
                .onConflictDoUpdate({
                  target: [sidebarOrders.organizationId, sidebarOrders.userId, sidebarOrders.key],
                  set: { items: sql`excluded.items`, updatedAt: sql`excluded.updated_at` },
                  setWhere: sql`${sidebarOrders.items} is distinct from excluded.items`,
                })
                .returning({ key: sidebarOrders.key });
              changed += written.length;
              // The lists changed longest ago leave first, by number and by what they hold together.
              await tx.execute(sql`
                delete from app.sidebar_orders where user_id = ${userId}::uuid and key in (
                  select key from (
                    select key, row_number() over w as n, sum(cardinality(items)) over w as held
                    from app.sidebar_orders where user_id = ${userId}::uuid
                    window w as (order by updated_at desc, key rows unbounded preceding)) o
                  where n > ${SIDEBAR_ORDER_LISTS_MAX} or held > ${SIDEBAR_ORDER_TOTAL_MAX})`);
            }
            if (changed > 0) await announce(tx, userId, "orders");
            return { orders: await loadOrders(tx, userId) };
          }),
      );

      app.post(
        "/me/sidebar/groups",
        {
          ...guarded,
          schema: { tags, body: CreateSidebarGroupRequest, response: { 201: CreateSidebarGroupResponse } },
        },
        async (req, reply) => {
          const { area, name, conversationId } = req.body;
          const agentId = req.body.agentId ?? null;
          const { result: id, groups } = await changeGroups(req, async (tx, userId) => {
            if (agentId) await ownPersonalAgent(req, tx, perms, agentId);
            const [held] = await tx
              .select({ n: count(), next: sql<number>`coalesce(max(${sidebarGroups.position}) + 1, 0)::int` })
              .from(sidebarGroups)
              .where(inArea(userId, { area, agentId }));
            if ((held?.n ?? 0) >= SIDEBAR_GROUPS_MAX) {
              throw conflict(`You can have at most ${SIDEBAR_GROUPS_MAX} groups here`, "too_many_groups");
            }
            const [group] = await tx
              .insert(sidebarGroups)
              .values({
                organizationId: authOf(req).organizationId,
                userId,
                area,
                agentId,
                name,
                position: held?.next ?? 0,
              })
              .returning();
            if (!group) throw new Error("sidebar_groups insert returned nothing");
            if (conversationId) await place(req, tx, group, conversationId);
            return group.id;
          });
          return reply.status(201).send({ id, groups });
        },
      );

      app.patch(
        "/me/sidebar/groups/:id",
        {
          ...guarded,
          schema: {
            tags,
            params: IdParams,
            body: UpdateSidebarGroupRequest,
            response: { 200: SidebarGroupList },
          },
        },
        async (req) => {
          const { name, beforeId } = req.body;
          const { groups } = await changeGroups(req, async (tx, userId) => {
            const group = await ownGroup(tx, userId, req.params.id);
            const updatedAt = new Date().toISOString();
            if (name !== undefined) {
              await tx.update(sidebarGroups).set({ name, updatedAt }).where(eq(sidebarGroups.id, group.id));
            }
            if (beforeId === undefined || beforeId === group.id) return;
            const area = await tx
              .select({ id: sidebarGroups.id, position: sidebarGroups.position })
              .from(sidebarGroups)
              .where(inArea(userId, group))
              .orderBy(asc(sidebarGroups.position), asc(sidebarGroups.id));
            const order = area.filter((g) => g.id !== group.id).map((g) => g.id);
            const at = beforeId === null ? order.length : order.indexOf(beforeId);
            if (at < 0) throw notFound(GROUP_NOT_FOUND);
            order.splice(at, 0, group.id);
            const was = new Map(area.map((g) => [g.id, g.position]));
            for (const [position, id] of order.entries()) {
              if (was.get(id) === position) continue;
              await tx.update(sidebarGroups).set({ position, updatedAt }).where(eq(sidebarGroups.id, id));
            }
          });
          return { groups };
        },
      );

      // Only the group goes: its chats return to their usual place in the lists.
      app.delete(
        "/me/sidebar/groups/:id",
        { ...guarded, schema: { tags, params: IdParams, response: { 200: SidebarGroupList } } },
        async (req) => {
          const { groups } = await changeGroups(req, async (tx, userId) => {
            const group = await ownGroup(tx, userId, req.params.id);
            await tx.delete(sidebarGroups).where(eq(sidebarGroups.id, group.id));
            await tx
              .delete(sidebarSections)
              .where(and(eq(sidebarSections.userId, userId), eq(sidebarSections.key, `group:${group.id}`)));
          });
          return { groups };
        },
      );

      app.put(
        "/me/sidebar/placements/:id",
        {
          ...guarded,
          schema: {
            tags,
            params: IdParams,
            body: PlaceSidebarChatRequest,
            response: { 200: SidebarGroupList },
          },
        },
        async (req) => {
          const { groups } = await changeGroups(req, async (tx, userId) => {
            if (req.body.groupId) {
              await place(req, tx, await ownGroup(tx, userId, req.body.groupId), req.params.id);
              return;
            }
            // Taking a chat out needs no access to it: it only removes the caller's own row, if there is one.
            await tx
              .delete(sidebarGroupItems)
              .where(
                and(
                  eq(sidebarGroupItems.userId, userId),
                  eq(sidebarGroupItems.conversationId, req.params.id),
                ),
              );
          });
          return { groups };
        },
      );
    },
  };
}
