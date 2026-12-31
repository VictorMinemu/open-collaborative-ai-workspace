import {
  BUILTIN_TOOLS,
  type PersonalAccessReason,
  type WhatsAppDraftAction,
  type WhatsAppReadAction,
} from "@ocw/contracts";
import { automations, type Tx } from "@ocw/db";
import { and, eq } from "drizzle-orm";

/**
 * Phase 34 (D-03, T-34-12-01): which personal WhatsApp tools and actions a turn gets. Pure, so the whole matrix is a
 * unit test; `turnPolicy` computes the inputs and the routes recompute them from the stored turn on every call.
 *
 * Only the member's own personal agent, in a one-person private chat with them, and only in three kinds of turn: the
 * member's own direct turns, runs of a personal WhatsApp follow-up they created, and the item turns such a run opens.
 * Never a team bot, a shared conversation, a consult hop, an invoked skill, an import review or another member's turn.
 * An untainted start is not required: every read taints the turn on the server.
 */
export type WhatsAppOfferInput = {
  /** The bot is the turn's human's own personal agent. */
  personalOwner: boolean;
  /** The link read below belongs to the turn's human (it is read in that human's own transaction). */
  humanIsOwner: boolean;
  /** `dm` = a private chat with exactly one human (the DM or an agent chat); anything else is shared. */
  scopeKind: string;
  /** The turn answers the human's own message (the ADR-0129 `ownerMessage` rule). */
  ownerMessage: boolean;
  unattended: boolean;
  chain: boolean;
  invoked: boolean;
  importReview: boolean;
  /**
   * A follow-up run turn: the run's automation is the human's own personal WhatsApp follow-up (created by and run as
   * them) = `personal_whatsapp`; any other automation = `other`; not a run = null.
   */
  automationSource: "personal_whatsapp" | "other" | null;
  /** An item turn opened by a run of the human's own personal WhatsApp follow-up. */
  itemOfPersonalAutomation: boolean;
  /** `personalAccess` for the human: active member, the organization switch and `messaging.personal`. */
  access: "ok" | PersonalAccessReason;
  /** The human's personal link, or null. */
  link: { status: LinkStatus } | null;
};
export type LinkStatus =
  | "setup"
  | "pairing"
  | "syncing"
  | "connected"
  | "paused"
  | "attention"
  | "disconnected";

export type WhatsAppOffer = {
  tools: string[];
  readActions: WhatsAppReadAction[];
  draftActions: WhatsAppDraftAction[];
  /** `chats` with scope `names` (every chat name, for proposing work chats): only in direct turns on a working link. */
  chatNames: boolean;
};

const NONE: WhatsAppOffer = { tools: [], readActions: [], draftActions: [], chatNames: false };
/** A link that has worked and still holds what was synced (`attention` keeps its rows; names are not offered). */
const WORKING = new Set<LinkStatus>(["syncing", "connected", "paused"]);

function offer(read: WhatsAppReadAction[], draft: WhatsAppDraftAction[], chatNames = false): WhatsAppOffer {
  const tools: string[] = [];
  if (read.length) tools.push(BUILTIN_TOOLS.whatsappRead);
  if (draft.length) tools.push(BUILTIN_TOOLS.whatsappDraft);
  return { tools, readActions: read, draftActions: draft, chatNames };
}

export function whatsappOffer(p: WhatsAppOfferInput): WhatsAppOffer {
  if (!p.personalOwner || !p.humanIsOwner || p.scopeKind !== "dm") return NONE;
  if (p.chain || p.invoked || p.importReview || p.access !== "ok") return NONE;
  const status = p.link?.status ?? null;
  const working = status !== null && WORKING.has(status);
  const readable = working || status === "attention";
  if (!p.unattended) {
    if (!p.ownerMessage) return NONE;
    if (!readable) return offer([], ["offer_link"]);
    // `new` in the owner's own turn: the newest incoming messages of every allowed chat, cursors untouched.
    if (working)
      return offer(["chats", "new", "read", "search"], ["reply", "propose_chats", "offer_link"], true);
    return offer(["chats", "new", "read", "search"], ["reply", "offer_link"]);
  }
  if (!readable) return NONE;
  if (p.automationSource === "personal_whatsapp") return offer(["new", "read", "search"], []);
  if (p.itemOfPersonalAutomation) return offer(["read", "search"], ["reply"]);
  return NONE;
}

/**
 * Whether the automation `automationId` is `humanUserId`'s own personal WhatsApp follow-up: `source_kind
 * personal_whatsapp`, created by and run as that human. Read in the caller's transaction; the run and item deliveries
 * pass the automation as the turn's origin ref, so a forged or foreign id answers `other`.
 */
export async function personalFollowUpOf(
  tx: Tx,
  p: { automationId: string; humanUserId: string },
): Promise<"personal_whatsapp" | "other"> {
  const [row] = await tx
    .select({ sourceKind: automations.sourceKind })
    .from(automations)
    .where(
      and(
        eq(automations.id, p.automationId),
        eq(automations.runAsUserId, p.humanUserId),
        eq(automations.createdBy, p.humanUserId),
      ),
    )
    .limit(1);
  return row?.sourceKind === "personal_whatsapp" ? "personal_whatsapp" : "other";
}
