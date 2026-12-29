import { z } from "zod";
import { Id } from "./common";

/**
 * ADR-0159: how one person arranges their own sidebars (Work Zone, Chats, Agents), stored on the server so it follows
 * them to every device. Which sections are open, personal groups of chats and their own order of the Work Zone
 * (ADR-0174). All are a private view: they
 * grant nothing, change nothing for anyone else and hold ids only, never the name of a chat, a project or a person.
 */

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

/** The closed grammar of a section's key: a fixed word or a stable id, so a name can never be stored as one. */
export const SIDEBAR_SECTION_KEY_PATTERN = `^(wz:(needs|personal|settled|(unit|project|repo):${UUID})|chat:(org|ai|dms|more|unit:${UUID})|agent:(pinned|today|yesterday|week|older|archived)|group:${UUID})$`;
export const SidebarSectionKey = z.string().max(64).regex(new RegExp(SIDEBAR_SECTION_KEY_PATTERN));
export type SidebarSectionKey = z.infer<typeof SidebarSectionKey>;

/** Sections a person keeps (the oldest choices leave first). */
export const SIDEBAR_SECTIONS_MAX = 500;
/** Groups a person can have in one area (Chats, or one agent). */
export const SIDEBAR_GROUPS_MAX = 50;
/** Chats one group can hold. */
export const SIDEBAR_GROUP_ITEMS_MAX = 200;
/** Chats one `?ids=` read of a chat list can name (the installed app's paths stop at 2,048 characters). */
export const SIDEBAR_IDS_MAX = 40;

/**
 * A section nobody has touched. Work Zone starts closed, so it shows only what the person opened; "Needs you" starts
 * open because it exists only while something waits on them. Chats and Agents start open.
 */
export function sidebarOpenByDefault(key: string): boolean {
  if (key === "chat:more") return false;
  return !key.startsWith("wz:") || key === "wz:needs";
}

/** Section key → open. An absent key takes `sidebarOpenByDefault`. */
export const SidebarSections = z.record(SidebarSectionKey, z.boolean());
export type SidebarSections = z.infer<typeof SidebarSections>;

// ---------------------------------------------------------------- the person's own order (ADR-0174)

/**
 * A list of the Work Zone sidebar that the person can order: the sections themselves, the repositories of Personal, the
 * projects of a department, the sessions of a project or a repository, and the child sessions of a session.
 */
export const SIDEBAR_ORDER_KEY_PATTERN = `^wz:(sections|personal|(unit|project|repo|session):${UUID})$`;
export const SidebarOrderKey = z.string().max(64).regex(new RegExp(SIDEBAR_ORDER_KEY_PATTERN));
export type SidebarOrderKey = z.infer<typeof SidebarOrderKey>;
/** The list that holds the sections: the only one where an item may be the fixed word `personal`. */
export const SIDEBAR_SECTIONS_ORDER = "wz:sections";
/** An item: a stable id, or Personal. Also the database's check, over the items joined by commas. */
export const SIDEBAR_ORDER_ITEMS_PATTERN = `^(personal|${UUID})(,(personal|${UUID}))*$`;

/** Items one list keeps in the person's order. */
export const SIDEBAR_ORDER_ITEMS_MAX = 500;
/** Ordered lists a person keeps, and the items of all of them together (the lists changed longest ago leave first). */
export const SIDEBAR_ORDER_LISTS_MAX = 200;
export const SIDEBAR_ORDER_TOTAL_MAX = 5_000;

const SidebarOrderItems = z
  .array(z.string().regex(new RegExp(`^(personal|${UUID})$`)))
  .max(SIDEBAR_ORDER_ITEMS_MAX)
  .refine((v) => new Set(v).size === v.length, { message: "An item has one place" });

/** List → its items in the person's order. A list without a key follows the automatic order. */
export const SidebarOrders = z
  .record(SidebarOrderKey, SidebarOrderItems)
  .refine(
    (v) => Object.entries(v).every(([k, ids]) => k === SIDEBAR_SECTIONS_ORDER || !ids.includes("personal")),
    {
      message: "Personal is a section",
    },
  );
export type SidebarOrders = z.infer<typeof SidebarOrders>;

/** `PATCH /api/v1/me/sidebar/orders`: only the lists that change; an empty one returns to the automatic order. */
export const UpdateSidebarOrdersRequest = z.strictObject({
  orders: SidebarOrders.refine(
    (v) => Object.keys(v).length > 0 && Object.keys(v).length <= SIDEBAR_ORDER_LISTS_MAX,
    { message: `Name between 1 and ${SIDEBAR_ORDER_LISTS_MAX} lists` },
  ),
});
export type UpdateSidebarOrdersRequest = z.infer<typeof UpdateSidebarOrdersRequest>;
/** Every ordered list of the person, as stored. */
export const UpdateSidebarOrdersResponse = z.object({ orders: SidebarOrders });

// ---------------------------------------------------------------- groups of chats

export const SidebarArea = z.enum(["chats", "agent"]);
export type SidebarArea = z.infer<typeof SidebarArea>;

/** A group's name: 1 to 60 characters with something visible, spaces folded. */
export const SidebarGroupName = z
  .string()
  .max(240)
  .transform((s) => s.replace(/[\s\p{Cc}]+/gu, " ").trim())
  .pipe(
    z
      .string()
      .min(1)
      .max(60)
      .regex(/[^\s\p{C}]/u, "A group needs a name"),
  );

export const SidebarGroup = z.object({
  id: Id,
  area: SidebarArea,
  /** The personal agent whose chats the group holds (`agent` area); null in Chats. */
  agentId: Id.nullable(),
  name: z.string(),
  /** The chats in it that the person can read now, in the order they were added. */
  conversationIds: z.array(Id),
});
export type SidebarGroup = z.infer<typeof SidebarGroup>;

/** Every group of the person, in their order within each area. */
export const SidebarGroupList = z.object({ groups: z.array(SidebarGroup) });
export type SidebarGroupList = z.infer<typeof SidebarGroupList>;

/** `GET /api/v1/me/sidebar`. */
export const SidebarState = SidebarGroupList.extend({
  sections: SidebarSections,
  /** Absent from an API before ADR-0174. */
  orders: SidebarOrders.optional(),
});
export type SidebarState = z.infer<typeof SidebarState>;

/** `PATCH /api/v1/me/sidebar/sections`: only the keys that change. */
export const UpdateSidebarSectionsRequest = z.strictObject({
  open: SidebarSections.refine(
    (v) => Object.keys(v).length > 0 && Object.keys(v).length <= SIDEBAR_SECTIONS_MAX,
    { message: "Name between 1 and 500 sections" },
  ),
  /** Fills keys the server has no choice for and leaves the others (the import of an older browser's state). */
  onlyMissing: z.boolean().optional(),
});
export type UpdateSidebarSectionsRequest = z.infer<typeof UpdateSidebarSectionsRequest>;
export const UpdateSidebarSectionsResponse = z.object({ sections: SidebarSections });

/** `POST /api/v1/me/sidebar/groups`: the new group goes last; `conversationId` moves that chat into it. */
export const CreateSidebarGroupRequest = z
  .strictObject({
    area: SidebarArea,
    agentId: Id.optional(),
    name: SidebarGroupName,
    conversationId: Id.optional(),
  })
  .refine((v) => (v.area === "agent") === (v.agentId !== undefined), {
    message: "A group of agent chats names its agent, and only that one does",
  });
export type CreateSidebarGroupRequest = z.infer<typeof CreateSidebarGroupRequest>;
export const CreateSidebarGroupResponse = SidebarGroupList.extend({ id: Id });
export type CreateSidebarGroupResponse = z.infer<typeof CreateSidebarGroupResponse>;

/** `PATCH /api/v1/me/sidebar/groups/:id`: a new name, or a new place (before that group; null = last). */
export const UpdateSidebarGroupRequest = z
  .strictObject({ name: SidebarGroupName.optional(), beforeId: Id.nullable().optional() })
  .refine((v) => v.name !== undefined || v.beforeId !== undefined, { message: "nothing to update" });
export type UpdateSidebarGroupRequest = z.infer<typeof UpdateSidebarGroupRequest>;

/** `PUT /api/v1/me/sidebar/placements/:id`: moves one chat into a group, or out of any (null). */
export const PlaceSidebarChatRequest = z.strictObject({ groupId: Id.nullable() });
export type PlaceSidebarChatRequest = z.infer<typeof PlaceSidebarChatRequest>;

/** Durable `sidebar.updated` on `user:<id>`: the person's sidebar changed on some device. It carries nothing else. */
export const SidebarUpdatedEvent = z.object({ part: z.enum(["sections", "groups", "orders"]) });
export type SidebarUpdatedEvent = z.infer<typeof SidebarUpdatedEvent>;

/** `?ids=a,b,c`: only those chats of a list (a group's chats may be older than the loaded pages). */
export const ChatIdsFilter = z
  .string()
  .max(SIDEBAR_IDS_MAX * 37)
  .transform((s) => s.split(","))
  .pipe(z.array(Id).min(1).max(SIDEBAR_IDS_MAX));

function parsed(raw: string | null): unknown {
  try {
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

/**
 * What versions before ADR-0159 kept in the browser, as section keys: the Work Zone's map (`true` = collapsed) and the
 * chat sidebar's list of collapsed sections. Anything that is not one of today's keys is dropped.
 */
export function legacySidebarSections(old: {
  workZone: string | null;
  chat: string | null;
}): SidebarSections {
  const out: SidebarSections = {};
  const put = (key: string, open: boolean) => {
    if (SidebarSectionKey.safeParse(key).success) out[key] = open;
  };
  const workZone = parsed(old.workZone);
  if (typeof workZone === "object" && workZone !== null && !Array.isArray(workZone)) {
    for (const [key, collapsed] of Object.entries(workZone)) {
      if (typeof collapsed !== "boolean") continue;
      put(["needs", "personal", "settled"].includes(key) ? `wz:${key}` : `wz:unit:${key}`, !collapsed);
    }
  }
  const chat = parsed(old.chat);
  if (Array.isArray(chat))
    for (const key of chat) put(key === "org" ? "chat:org" : `chat:unit:${key}`, false);
  return out;
}
