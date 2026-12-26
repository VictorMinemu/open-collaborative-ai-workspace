import {
  type AgentCardField,
  AgentCardSkillSuggestion,
  EventTypes,
  Id,
  SKILL_FIND_LIMITS,
  SkillPackId,
  SkillSuggestionActionRequest,
  SkillSuggestionActionResponse,
  type SkillSuggestionItemKey,
  StoreSkillName,
} from "@ocw/contracts";
import { messageCards, messages, type Tx } from "@ocw/db";
import { and, eq, inArray } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { markDecided } from "../../authz";
import { type App, authOf, type Core, tenant } from "../../core";
import { sha256Hex } from "../../lib/crypto";
import { conflict, forbidden, HttpError, notFound } from "../../lib/errors";
import { BOT_TURN_KINDS, convTopic, createConversationAccess } from "../chat";
import type { PermissionService } from "../organization";
import {
  catalogSkills,
  dismissSuggestion,
  installPackFor,
  installSkillFor,
  type SuggestionRef,
  suggestionStates,
} from "../skills";
import { updatePlatformCardNotified } from "./card-followers";
import type { AgentTurnRow } from "./claim";
import { postConnectorTurnCard } from "./connect-card";

/**
 * Phase 07.45 (D-25, D-26; SKP-11): the platform-owned `skill_suggestion` card. The platform (plan 18's
 * `ocw_skill_find`) posts it for a turn's human with at most three catalog skills or packs, each with the agent's one
 * line; only that person decides an item, once, through the skills module's own install paths (`installSkillFor`,
 * `installPackFor`) or its owner-only dismissals (`dismissSuggestion`); every reader gets each item's live state
 * composed for them by the card view registry. The agent never posts or edits it (platform-owned kind).
 *
 * The payload lives in the card's own `fields` under fixed labels (connector-cards.ts's pattern, `message_cards` has no
 * payload column): one `suggestion` header (`{ v: 1, askerId }`) and one `item` per item (`{ itemKey, kind, skillId |
 * packId, reason }`), each a compact JSON of at most 500 characters. 07.45 WR-04: a pack item also stores `skills`, the
 * pack's catalog names when the card was posted, so its decision installs only what the card showed (those still in the
 * pack); a pack item stored without them is not installable. Titles and descriptions are never stored: they are
 * read live for each reader, so an archived or unreadable skill shows as gone. Audits carry ids and counts only, never
 * the query, a title or the reason.
 *
 * This module uses only the skills module's public index (`../skills`); the skills module never imports agent-channel.
 */

const HEADER_LABEL = "suggestion";
const ITEM_LABEL = "item";
/** `AgentCardField.value`'s limit. */
const FIELD_VALUE_MAX = 500;
/** Decisions per member and minute (each one writes at most a few installs and one audit). */
const DECISIONS_PER_MINUTE = 30;

const CARD_TITLE = "Skills that could help";
const CARD_SUMMARY = "Here are skills that could help with this. Install them or choose Not now.";
const CARD_STATUS_LABEL = "Suggested";

const CARD_NOT_FOUND = "Card not found";
const NOT_CARD_ASKER = "Only the person who asked can act on this card.";
const NOT_DECIDABLE = "This suggestion is out of date";

const cardNotFound = () => notFound(CARD_NOT_FOUND, "card_not_found");
const notDecidable = () => conflict(NOT_DECIDABLE, "card_not_decidable");

/** One item as the find composes it (server-side, before posting). */
export type SkillSuggestionDraftItem = SuggestionRef & { reason: string };

const Reason = z.string().max(SKILL_FIND_LIMITS.reasonChars);
const Header = z.strictObject({ v: z.literal(1), askerId: Id });
/** A pack's catalog names as the card showed them (a pack holds 4 to 7; bounded well above). */
const PackSkills = z.array(StoreSkillName).min(1).max(20);
const StoredItem = z.discriminatedUnion("kind", [
  z.strictObject({ itemKey: z.string(), kind: z.literal("skill"), skillId: Id, reason: Reason }),
  z.strictObject({
    itemKey: z.string(),
    kind: z.literal("pack"),
    packId: SkillPackId,
    reason: Reason,
    skills: PackSkills.optional(),
  }),
]);
type StoredItem = z.infer<typeof StoredItem>;

export interface SkillSuggestionPayload {
  /** The turn's human: the only reader who may decide (D-25). */
  askerId: string;
  items: StoredItem[];
}

const itemKeyOf = (ref: SuggestionRef): SkillSuggestionItemKey =>
  ref.kind === "skill" ? `s:${ref.skillId}` : `p:${ref.packId}`;

/** The agent's line as plain text: control characters dropped, whitespace collapsed, bounded. */
function cleanReason(text: string): string {
  let out = "";
  for (const ch of text) {
    const c = ch.codePointAt(0) ?? 0;
    out += c <= 0x1f || (c >= 0x7f && c <= 0x9f) ? " " : ch;
  }
  return [...out.replace(/\s+/gu, " ").trim()].slice(0, SKILL_FIND_LIMITS.reasonChars).join("");
}

/**
 * One item's stored value within `FIELD_VALUE_MAX`: the agent's reason is shortened (it is display text only) before a
 * pack's skills or an id would be; null when even an empty reason does not fit.
 */
function storedValue(item: StoredItem): string | null {
  const value = JSON.stringify(item);
  if (value.length <= FIELD_VALUE_MAX) return value;
  const chars = [...item.reason];
  for (let n = chars.length - 1; n >= 0; n--) {
    const shorter = JSON.stringify({ ...item, reason: chars.slice(0, n).join("").trimEnd() });
    if (shorter.length <= FIELD_VALUE_MAX) return shorter;
  }
  return null;
}

/** The stored fields: the header, then at most `cardItems` distinct items (a field over 500 characters is dropped). */
export function skillSuggestionFields(
  items: readonly SkillSuggestionDraftItem[],
  askerId: string,
): AgentCardField[] {
  const seen = new Set<string>();
  const out: AgentCardField[] = [
    { label: HEADER_LABEL, value: JSON.stringify(Header.parse({ v: 1, askerId })) },
  ];
  for (const item of items) {
    if (out.length > SKILL_FIND_LIMITS.cardItems) break;
    const itemKey = itemKeyOf(item);
    if (seen.has(itemKey)) continue;
    const stored = StoredItem.safeParse(
      item.kind === "skill"
        ? { itemKey, kind: "skill", skillId: item.skillId, reason: cleanReason(item.reason) }
        : {
            itemKey,
            kind: "pack",
            packId: item.packId,
            reason: cleanReason(item.reason),
            ...(item.skillKeys ? { skills: [...item.skillKeys] } : {}),
          },
    );
    if (!stored.success) continue;
    const value = storedValue(stored.data);
    if (value === null) continue;
    seen.add(itemKey);
    out.push({ label: ITEM_LABEL, value });
  }
  return out;
}

/**
 * The payload stored in a `skill_suggestion` card's fields (exported for plan 18: an item still undecided on an earlier
 * card is not repeated). Strict: an unknown label, a second header, an item whose key does not match it, a repeated
 * item or more than `cardItems` items = null.
 */
export function skillSuggestionPayloadOf(
  fields: ReadonlyArray<{ label: string; value: string }>,
): SkillSuggestionPayload | null {
  let header: z.infer<typeof Header> | null = null;
  const items: StoredItem[] = [];
  try {
    for (const field of fields) {
      if (field.label === HEADER_LABEL) {
        if (header !== null) return null;
        header = Header.parse(JSON.parse(field.value));
      } else if (field.label === ITEM_LABEL) {
        const item = StoredItem.parse(JSON.parse(field.value));
        if (item.itemKey !== itemKeyOf(item) || items.some((i) => i.itemKey === item.itemKey)) return null;
        items.push(item);
      } else {
        return null;
      }
    }
  } catch {
    return null;
  }
  if (header === null || items.length > SKILL_FIND_LIMITS.cardItems) return null;
  return { askerId: header.askerId, items };
}

const refOf = (item: StoredItem): SuggestionRef =>
  item.kind === "skill"
    ? { kind: "skill", skillId: item.skillId }
    : { kind: "pack", packId: item.packId, skillKeys: item.skills };

/**
 * Posts the suggestion card for the turn's human in the turn's conversation and thread, as the turn's bot, through
 * chat's agent path (`postConnectorTurnCard`: the live, non-private turn and its exact conversation, thread and asker).
 * One per (turn, query): the idempotency key is `skill-suggestion:<eventId>:<sha256(normalised query)>`, and a retry
 * answers true without a second card or audit. A private turn, no item or any failure answers false (a code is logged,
 * never the query or a reason); it never throws. One `skill.suggestion_posted` audit, ids and counts only.
 */
export async function postSkillSuggestionCard(
  core: Core,
  organizationId: string,
  turn: AgentTurnRow,
  draft: { query: string; items: readonly SkillSuggestionDraftItem[] },
): Promise<boolean> {
  if (turn.privateKind) return false;
  try {
    // WR-04: each pack item carries the pack's skills as this build lists them, the set its decision is bound to.
    const catalog = draft.items.some((i) => i.kind === "pack") ? await catalogSkills() : null;
    const items = draft.items.flatMap((i): SkillSuggestionDraftItem[] => {
      if (i.kind === "skill") return [i];
      const pack = catalog?.pack(i.packId);
      return pack ? [{ ...i, skillKeys: [...pack.skills] }] : [];
    });
    const fields = skillSuggestionFields(items, turn.userId);
    const payload = skillSuggestionPayloadOf(fields);
    if (!payload || payload.items.length === 0) return false;
    const queryKey = sha256Hex(draft.query.normalize("NFKC").trim().toLowerCase().replace(/\s+/gu, " "));
    const idempotencyKey = `skill-suggestion:${turn.eventId}:${queryKey}`;
    return await core.db.withTenant({ organizationId, userId: turn.userId }, async (tx) => {
      const existing = await cardMessageOf(tx, turn, idempotencyKey);
      if (existing) return true;
      return postConnectorTurnCard(
        core,
        organizationId,
        turn,
        {
          agentId: turn.agentId,
          conversationId: turn.conversationId,
          // Flat conversations (DMs, group DMs, AI chats) ignore it; a channel turn answers in the asker's thread.
          threadRootId: turn.messageId,
          body: CARD_SUMMARY,
          idempotencyKey,
          inReplyToMessageId: turn.messageId,
          onBehalfOfUserId: turn.userId,
          cardPlatformOwned: true,
          card: {
            kind: "skill_suggestion",
            title: CARD_TITLE,
            summary: CARD_SUMMARY,
            status: "info",
            statusLabel: CARD_STATUS_LABEL,
            fields,
            actions: [],
          },
          origin: { kind: turn.originKind, refId: turn.originRef, turnEventId: turn.eventId },
        },
        async (inner) => {
          const messageId = await cardMessageOf(inner, turn, idempotencyKey);
          if (!messageId) return;
          await core.audit.record(inner, {
            action: "skill.suggestion_posted",
            resourceType: "message",
            resourceId: messageId,
            actorKind: "agent",
            actorId: turn.agentId,
            agentId: turn.agentId,
            userId: turn.userId,
            metadata: {
              messageId,
              items: payload.items.length,
              skillIds: payload.items.flatMap((i) => (i.kind === "skill" ? [i.skillId] : [])),
              packIds: payload.items.flatMap((i) => (i.kind === "pack" ? [i.packId] : [])),
            },
          });
        },
        tx,
      );
    });
  } catch (err) {
    core.log.warn(
      { eventId: turn.eventId, code: (err as { code?: string })?.code ?? "error" },
      "skill suggestion card not posted",
    );
    return false;
  }
}

/** The turn's suggestion card message for one idempotency key (chat stores a card's key as `card:<key>`). */
async function cardMessageOf(tx: Tx, turn: AgentTurnRow, idempotencyKey: string): Promise<string | null> {
  const [row] = await tx
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, turn.conversationId),
        eq(messages.authorId, turn.agentId),
        eq(messages.clientMessageId, `card:${idempotencyKey}`),
      ),
    )
    .limit(1);
  return row?.id ?? null;
}

/**
 * The `skill_suggestion` views of `messageIds` as `viewerId` sees them (D-25): the stored items with their live state,
 * title and description for this reader (her readability, effective set and own dismissals; never the asker's for
 * another reader), and whether she is the asker. Read in the viewer's transaction.
 */
async function suggestionViewsOf(
  tx: Tx,
  messageIds: string[],
  viewerId: string,
): Promise<Map<string, AgentCardSkillSuggestion>> {
  const out = new Map<string, AgentCardSkillSuggestion>();
  if (messageIds.length === 0) return out;
  const rows = await tx
    .select({ messageId: messageCards.messageId, fields: messageCards.fields })
    .from(messageCards)
    .where(
      and(
        inArray(messageCards.messageId, messageIds),
        eq(messageCards.kind, "skill_suggestion"),
        eq(messageCards.platformOwned, true),
      ),
    );
  for (const r of rows) {
    const payload = skillSuggestionPayloadOf(r.fields);
    if (!payload) continue;
    const live = await suggestionStates(tx, { viewerId, items: payload.items.map(refOf) });
    const view = AgentCardSkillSuggestion.safeParse({
      askerId: payload.askerId,
      items: payload.items.map((item, i) => {
        const state = live.items[i];
        const base = {
          itemKey: item.itemKey,
          title: state?.title ?? "Skill",
          description: state?.description ?? "",
          reason: item.reason,
          state: state?.state ?? "gone",
        };
        return item.kind === "skill"
          ? { ...base, kind: "skill", skillId: item.skillId }
          : { ...base, kind: "pack", packId: item.packId, skillCount: state?.skillCount ?? 0 };
      }),
      viewerIsAsker: payload.askerId === viewerId,
    });
    if (view.success) out.set(r.messageId, view.data);
  }
  return out;
}

/** At module creation: the card's per-viewer view provider (the 07.26 card view registry). */
export function registerSkillSuggestionCardView(core: Core): void {
  core.chatAgent.registerCardView("skill_suggestion", {
    viewsOf: (tx, messageIds, viewerId) => suggestionViewsOf(tx, messageIds, viewerId),
  });
}

/**
 * `POST /api/v1/cards/:messageId/skill-suggestion { itemKey, action }` (D-25, D-26; T-07.45-16-01 … -03): the asker's
 * decision on one item, in one tenant transaction as the caller. The card row is locked; missing, unreadable, another
 * organization's or not a platform-owned `skill_suggestion` = 404 `card_not_found`; a deleted message, a broken
 * payload, an item not on the card or one that is no longer installable (installed, dismissed, gone, re-decided live
 * now) = 409 `card_not_decidable`; a reader who is not the asker = 403 `not_card_asker`; `skill.use` is decided again.
 * Install goes through `installSkillFor` (one skill) or `installPackFor` (a pack, skipping what she has); a cap refusal
 * (409 `skill_install_cap` with `{ freeSlots, needed }`) passes through and writes nothing. Not now writes one
 * dismissal. Each decision writes one audit (ids only) and bumps the card so every reader refetches its view.
 */
export function registerSkillSuggestionCardRoutes(
  app: App,
  core: Core,
  deps: { perms: PermissionService },
): void {
  const { perms } = deps;
  const access = createConversationAccess(core);
  app.register(
    async (raw) => {
      // Child scopes lose the Zod type provider in their inferred type; restore it.
      const scope = raw as unknown as App;
      scope.post(
        "/cards/:messageId/skill-suggestion",
        {
          config: {
            authz: "user" as const,
            rateLimit: {
              max: DECISIONS_PER_MINUTE,
              timeWindow: "1 minute",
              hook: "preHandler" as const,
              keyGenerator: (r: FastifyRequest) => `skill-suggestion:${r.auth?.userId ?? r.ip}`,
            },
          },
          onRequest: core.identity.requireUser,
          logLevel: "info",
          schema: {
            tags: ["chat"],
            params: z.object({ messageId: Id }),
            body: SkillSuggestionActionRequest,
            response: { 200: SkillSuggestionActionResponse },
          },
        },
        async (req): Promise<SkillSuggestionActionResponse> => {
          const userId = authOf(req).userId;
          const { itemKey, action } = req.body;
          return core.db.withTenant(tenant(req), async (tx) => {
            const [card] = await tx
              .select()
              .from(messageCards)
              .where(eq(messageCards.messageId, req.params.messageId))
              .limit(1)
              .for("update");
            if (card?.kind !== "skill_suggestion" || !card.platformOwned) throw cardNotFound();
            try {
              await access.readable(req, tx, card.conversationId, {
                kinds: BOT_TURN_KINDS,
                notFoundMessage: CARD_NOT_FOUND,
              });
            } catch (err) {
              if (err instanceof HttpError && err.statusCode === 404) throw cardNotFound();
              throw err;
            }
            markDecided(req);
            const payload = skillSuggestionPayloadOf(card.fields);
            if (!payload) throw notDecidable();
            if (payload.askerId !== userId) throw forbidden(NOT_CARD_ASKER, "not_card_asker");
            const [message] = await tx
              .select({ deletedAt: messages.deletedAt })
              .from(messages)
              .where(eq(messages.id, card.messageId))
              .limit(1);
            if (!message || message.deletedAt) throw notDecidable();
            const item = payload.items.find((i) => i.itemKey === itemKey);
            if (!item) throw notDecidable();
            await perms.assertCan(req, tx, "skill.use");

            // Stream lock order (07.5-16): the conversation first (the card's update), then her `user:` stream.
            await core.realtime.lockStreams(tx, [convTopic(card.conversationId)]);
            const ref = refOf(item);
            const live = await suggestionStates(tx, { viewerId: userId, items: [ref] });
            if (live.items[0]?.state !== "installable") throw notDecidable();

            let installedSkillIds: string[] = [];
            if (action === "dismiss") {
              await dismissSuggestion(
                tx,
                ref.kind === "skill" ? { userId, skillId: ref.skillId } : { userId, packKey: ref.packId },
              );
              await core.audit.record(tx, {
                action: "skill.suggestion_dismissed",
                resourceType: "message",
                resourceId: card.messageId,
                actorKind: "user",
                actorId: userId,
                userId,
                agentId: card.agentId,
                metadata:
                  ref.kind === "skill"
                    ? { messageId: card.messageId, skillId: ref.skillId }
                    : { messageId: card.messageId, packId: ref.packId },
              });
            } else if (ref.kind === "skill") {
              if (live.freeSlots < 1) {
                throw new HttpError(409, "skill_install_cap", "Your installed skills are full", {
                  freeSlots: live.freeSlots,
                  needed: 1,
                });
              }
              await installSkillFor(tx, core, {
                skillId: ref.skillId,
                subject: "user",
                subjectId: userId,
                actorUserId: userId,
              });
              await core.realtime.appendEvent(tx, `user:${userId}`, EventTypes.skillUpdated, {
                skillId: ref.skillId,
              });
              installedSkillIds = [ref.skillId];
              await core.audit.record(tx, {
                action: "skill.suggestion_installed",
                resourceType: "message",
                resourceId: card.messageId,
                actorKind: "user",
                actorId: userId,
                userId,
                agentId: card.agentId,
                metadata: { messageId: card.messageId, skillId: ref.skillId },
              });
            } else {
              // WR-04: only the skills the card showed (still in the pack); a card that stored none is not bound.
              if (!ref.skillKeys) throw notDecidable();
              const res = await installPackFor(tx, core, {
                viewerId: userId,
                packId: ref.packId,
                onlyKeys: ref.skillKeys,
              });
              installedSkillIds = res.installedSkillIds;
              await core.audit.record(tx, {
                action: "skill.suggestion_installed",
                resourceType: "message",
                resourceId: card.messageId,
                actorKind: "user",
                actorId: userId,
                userId,
                agentId: card.agentId,
                metadata: {
                  messageId: card.messageId,
                  packId: ref.packId,
                  installed: installedSkillIds.length,
                },
              });
            }
            await updatePlatformCardNotified(tx, core, { messageId: card.messageId });
            const after = await suggestionStates(tx, { viewerId: userId, items: [ref] });
            return { itemKey, state: after.items[0]?.state ?? "gone", installedSkillIds };
          });
        },
      );
    },
    { prefix: "/api/v1" },
  );
}
