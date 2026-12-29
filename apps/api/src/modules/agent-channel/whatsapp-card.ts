import {
  type AgentCardField,
  type AgentCardStatus,
  connectLanguage,
  Id,
  WHATSAPP_CARD_STATES,
  type WhatsAppCardState,
  WhatsAppCardView,
} from "@ocw/contracts";
import { agentOnboarding, messageCards, messages, messagingPersonal, type Tx } from "@ocw/db";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { markDecided } from "../../authz";
import { type App, authOf, type Core, tenant } from "../../core";
import { conflict, HttpError, notFound } from "../../lib/errors";
import { BOT_TURN_KINDS, createConversationAccess } from "../chat";
import { updatePlatformCardNotified } from "./card-followers";
import type { AgentTurnRow } from "./claim";
import { postConnectorTurnCard } from "./connect-card";

/**
 * Phase 34 (D-03, D-05): the platform-owned `whatsapp` card. Only the API posts it (the kind is platform-owned, so the
 * generic card route refuses it), only in the owner's private chat with their personal agent, at most one open card per
 * conversation. Its stored payload is one header field `{ v, ownerId, state, lang }`: never a QR, a JID, a number or a
 * chat name. The chats the agent suggested live in the owner-only `messaging_personal.suggested` and reach only the
 * owner's view. Audits carry ids and counts only.
 */

const HEADER_LABEL = "whatsapp";
const Lang = z.enum(["es", "en"]);
type Lang = z.infer<typeof Lang>;
const Header = z.strictObject({
  v: z.literal(1),
  ownerId: Id,
  state: z.enum(WHATSAPP_CARD_STATES),
  lang: Lang,
});
type Header = z.infer<typeof Header>;
/** States a member is still acting on: a second offer returns this card instead of stacking another. */
const OPEN = new Set<WhatsAppCardState>(["offer", "linking", "choosing", "syncing"]);

const SUMMARY: Record<Lang, string> = { es: "Conectar WhatsApp", en: "Connect WhatsApp" };
const STATUS: Record<WhatsAppCardState, AgentCardStatus> = {
  offer: "pending",
  linking: "running",
  choosing: "pending",
  syncing: "running",
  done: "succeeded",
  declined: "cancelled",
  failed: "failed",
  off: "cancelled",
};
/** The pills of 34-UI-SPEC § 1.3. */
const LABEL: Record<Lang, Record<WhatsAppCardState, string>> = {
  es: {
    offer: "Te toca a ti",
    linking: "Vinculando",
    choosing: "Te toca a ti",
    syncing: "Sincronizando",
    done: "Conectado",
    declined: "Ahora no",
    failed: "No funcionó",
    off: "Desactivado",
  },
  en: {
    offer: "Waiting for you",
    linking: "Linking",
    choosing: "Waiting for you",
    syncing: "Syncing",
    done: "Connected",
    declined: "Not now",
    failed: "Didn't work",
    off: "Turned off",
  },
};

const fieldsOf = (h: Header): AgentCardField[] => [
  { label: HEADER_LABEL, value: JSON.stringify(Header.parse(h)) },
];

/** The stored header, or null for anything that is not exactly one valid header field. */
export function whatsappCardHeader(fields: ReadonlyArray<{ label: string; value: string }>): Header | null {
  if (fields.length !== 1 || fields[0]?.label !== HEADER_LABEL) return null;
  try {
    const parsed = Header.safeParse(JSON.parse(fields[0].value));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** The card's language: the owner's onboarding locale with this agent (owner-only row), else English. */
async function languageOf(tx: Tx, turn: AgentTurnRow): Promise<Lang> {
  const [row] = await tx
    .select({ locale: agentOnboarding.locale })
    .from(agentOnboarding)
    .where(and(eq(agentOnboarding.agentId, turn.agentId), eq(agentOnboarding.ownerUserId, turn.userId)))
    .limit(1);
  return connectLanguage(row?.locale ?? null);
}

/** The conversation's open whatsapp card of this owner, or null. Call under the conversation's card lock. */
export async function openWhatsAppCard(tx: Tx, conversationId: string, ownerId: string) {
  const rows = await tx
    .select({ messageId: messageCards.messageId, fields: messageCards.fields })
    .from(messageCards)
    .innerJoin(messages, eq(messages.id, messageCards.messageId))
    .where(
      and(
        eq(messageCards.conversationId, conversationId),
        eq(messageCards.kind, "whatsapp"),
        eq(messageCards.platformOwned, true),
        isNull(messages.deletedAt),
      ),
    );
  for (const r of rows) {
    const h = whatsappCardHeader(r.fields);
    if (h && h.ownerId === ownerId && OPEN.has(h.state)) return { messageId: r.messageId, header: h };
  }
  return null;
}

/** Serializes posting in one conversation, so two calls never stack two open cards. */
export async function lockWhatsAppCards(tx: Tx, conversationId: string) {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`whatsapp-card:${conversationId}`}, 0))`,
  );
}

/**
 * Posts the whatsapp card for the turn's human in the turn's conversation as the turn's bot, in `tx` (the owner's
 * transaction), or returns the open one. Only a live, non-private turn posts (`postConnectorTurnCard`). One
 * `messaging.personal_card_posted` audit with ids only. Null when nothing could be posted.
 */
export async function postWhatsAppCard(
  tx: Tx,
  core: Core,
  turn: AgentTurnRow,
  state: WhatsAppCardState = "offer",
): Promise<string | null> {
  await lockWhatsAppCards(tx, turn.conversationId);
  const open = await openWhatsAppCard(tx, turn.conversationId, turn.userId);
  if (open) return open.messageId;
  const lang = await languageOf(tx, turn);
  const idempotencyKey = `whatsapp:${turn.eventId}`;
  const posted = await postConnectorTurnCard(
    core,
    turn.organizationId,
    turn,
    {
      agentId: turn.agentId,
      conversationId: turn.conversationId,
      threadRootId: turn.messageId,
      body: SUMMARY[lang],
      idempotencyKey,
      inReplyToMessageId: turn.messageId,
      onBehalfOfUserId: turn.userId,
      cardPlatformOwned: true,
      card: {
        kind: "whatsapp",
        title: SUMMARY[lang],
        summary: SUMMARY[lang],
        status: STATUS[state],
        statusLabel: LABEL[lang][state],
        fields: fieldsOf({ v: 1, ownerId: turn.userId, state, lang }),
        actions: [],
      },
      origin: { kind: turn.originKind, refId: turn.originRef, turnEventId: turn.eventId },
    },
    undefined,
    tx,
  );
  if (!posted) return null;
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
  if (!row) return null;
  await core.audit.record(tx, {
    action: "messaging.personal_card_posted",
    resourceType: "message",
    resourceId: row.id,
    actorKind: "agent",
    actorId: turn.agentId,
    agentId: turn.agentId,
    userId: turn.userId,
    metadata: { messageId: row.id, turnEventId: turn.eventId, state },
  });
  return row.id;
}

/** Moves a whatsapp card to `state` (status and pill follow), in the caller's transaction; false when it is not one. */
export async function updateWhatsAppCard(
  tx: Tx,
  core: Core,
  p: { messageId: string; state: WhatsAppCardState },
): Promise<boolean> {
  const [card] = await tx
    .select({
      kind: messageCards.kind,
      platformOwned: messageCards.platformOwned,
      fields: messageCards.fields,
    })
    .from(messageCards)
    .where(eq(messageCards.messageId, p.messageId))
    .limit(1)
    .for("update");
  const header = card?.kind === "whatsapp" && card.platformOwned ? whatsappCardHeader(card.fields) : null;
  if (!header) return false;
  const next = { ...header, state: p.state };
  await updatePlatformCardNotified(tx, core, {
    messageId: p.messageId,
    status: STATUS[p.state],
    statusLabel: LABEL[header.lang][p.state],
    fields: fieldsOf(next),
  });
  return true;
}

/**
 * Phase 34-15: moves every whatsapp card of `ownerId` that is in one of `from` (default: still open) to `state`, in
 * the caller's transaction (the owner's own: RLS shows only conversations they read, and the header names the owner).
 * The scope save calls it once the member chose their chats. Returns how many moved.
 */
export async function moveOwnerWhatsAppCards(
  tx: Tx,
  core: Core,
  ownerId: string,
  state: WhatsAppCardState,
  from: ReadonlySet<WhatsAppCardState> = OPEN,
): Promise<number> {
  const rows = await tx
    .select({ messageId: messageCards.messageId, fields: messageCards.fields })
    .from(messageCards)
    .innerJoin(messages, eq(messages.id, messageCards.messageId))
    .where(
      and(
        eq(messageCards.kind, "whatsapp"),
        eq(messageCards.platformOwned, true),
        // Open states are pending or running cards (STATUS above): the decided ones are never scanned.
        inArray(messageCards.status, ["pending", "running"]),
        isNull(messages.deletedAt),
      ),
    )
    .limit(50);
  let moved = 0;
  for (const r of rows) {
    const h = whatsappCardHeader(r.fields);
    if (!h || h.ownerId !== ownerId || !from.has(h.state) || h.state === state) continue;
    if (await updateWhatsAppCard(tx, core, { messageId: r.messageId, state })) moved++;
  }
  return moved;
}

/** The views for `viewerId`: only the card's owner gets one; their suggested chats ride only in `choosing`. */
async function viewsOf(tx: Tx, messageIds: string[], viewerId: string) {
  const out = new Map<string, WhatsAppCardView>();
  if (messageIds.length === 0) return out;
  const rows = await tx
    .select({ messageId: messageCards.messageId, fields: messageCards.fields })
    .from(messageCards)
    .where(
      and(
        inArray(messageCards.messageId, messageIds),
        eq(messageCards.kind, "whatsapp"),
        eq(messageCards.platformOwned, true),
      ),
    );
  let suggested: string[] | null | undefined;
  for (const r of rows) {
    const h = whatsappCardHeader(r.fields);
    if (!h || h.ownerId !== viewerId) continue;
    if (h.state === "choosing" && suggested === undefined) {
      // Owner-only row: read in the viewer's own transaction, so it is the viewer's.
      const [p] = await tx
        .select({ suggested: messagingPersonal.suggested })
        .from(messagingPersonal)
        .where(eq(messagingPersonal.ownerUserId, viewerId))
        .limit(1);
      suggested = p?.suggested ?? null;
    }
    const view = WhatsAppCardView.safeParse({
      state: h.state,
      ...(h.state === "choosing" && suggested?.length ? { suggested } : {}),
    });
    if (view.success) out.set(r.messageId, view.data);
  }
  return out;
}

export function registerWhatsAppCardView(core: Core): void {
  core.chatAgent.registerCardView("whatsapp", { viewsOf });
}

const CARD_NOT_FOUND = "Card not found";
const DecisionBody = z.strictObject({ action: z.literal("decline") });
const DecisionAnswer = z.strictObject({ state: z.enum(WHATSAPP_CARD_STATES) });

/**
 * `POST /api/v1/cards/:messageId/whatsapp { action: "decline" }`: the owner's "Ahora no" on an offer. The card row is
 * locked; a card the caller cannot read, of another organization or of another kind = 404; another reader = 404 (the
 * card is owner-only); a card no longer in `offer` = 409. One `messaging.personal_card_declined` audit, ids only.
 */
export function registerWhatsAppCardRoutes(app: App, core: Core): void {
  const access = createConversationAccess(core);
  app.register(
    async (raw) => {
      const scope = raw as unknown as App;
      scope.post(
        "/cards/:messageId/whatsapp",
        {
          config: {
            authz: "user" as const,
            rateLimit: {
              max: 30,
              timeWindow: "1 minute",
              hook: "preHandler" as const,
              keyGenerator: (r: FastifyRequest) => `whatsapp-card:${r.auth?.userId ?? r.ip}`,
            },
          },
          onRequest: core.identity.requireUser,
          schema: {
            tags: ["chat"],
            params: z.object({ messageId: Id }),
            body: DecisionBody,
            response: { 200: DecisionAnswer },
          },
        },
        async (req) => {
          const userId = authOf(req).userId;
          return core.db.withTenant(tenant(req), async (tx) => {
            const [card] = await tx
              .select()
              .from(messageCards)
              .where(eq(messageCards.messageId, req.params.messageId))
              .limit(1)
              .for("update");
            if (card?.kind !== "whatsapp" || !card.platformOwned)
              throw notFound(CARD_NOT_FOUND, "card_not_found");
            try {
              await access.readable(req, tx, card.conversationId, {
                kinds: BOT_TURN_KINDS,
                notFoundMessage: CARD_NOT_FOUND,
              });
            } catch (err) {
              if (err instanceof HttpError && err.statusCode === 404)
                throw notFound(CARD_NOT_FOUND, "card_not_found");
              throw err;
            }
            markDecided(req);
            const header = whatsappCardHeader(card.fields);
            if (!header || header.ownerId !== userId) throw notFound(CARD_NOT_FOUND, "card_not_found");
            if (header.state !== "offer")
              throw conflict("This card was already decided", "card_not_decidable");
            await updateWhatsAppCard(tx, core, { messageId: card.messageId, state: "declined" });
            await core.audit.record(tx, {
              action: "messaging.personal_card_declined",
              resourceType: "message",
              resourceId: card.messageId,
              actorKind: "user",
              actorId: userId,
              userId,
              agentId: card.agentId,
              metadata: { messageId: card.messageId },
            });
            return { state: "declined" as const };
          });
        },
      );
    },
    { prefix: "/api/v1" },
  );
}
