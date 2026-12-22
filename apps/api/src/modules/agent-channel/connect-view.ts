import {
  type AgentCardField,
  type AgentCardStatus,
  type ConnectAskerView,
  type ConnectAudienceLine,
  ConnectCardView,
  type ConnectCopyKey,
  type ConnectLanguage,
  type ConnectorAccountAudience,
  type ConnectReceiptOutcome,
  ConnectState,
  ConnectWidget,
  connectText,
  Id,
} from "@ocw/contracts";
import { connectorAccounts, connectRequests, messageCards, orgMembers, type Tx } from "@ocw/db";
import { and, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { z } from "zod";
import type { Core } from "../../core";
import { sha256Hex } from "../../lib/crypto";
import { updatePlatformCardNotified } from "./card-followers";
import type { AgentTurnRow } from "./claim";
import { postConnectorTurnCard } from "./connect-card";
import { labelKindOf } from "./connect-pipeline";
import { type ConnectRequestRow, createConnectRequest } from "./connect-requests";

/**
 * Phase 07.41 (D-03; CC-12): the platform-owned `connect` card. One card per request moves through the five widgets;
 * its state lives in `app.connect_requests` (owner-only), so the stored card carries one field only: `{ v: 1,
 * requestId, askerId, widget, state, service, expiresAt }` (07.26's offer card had to pack its payload into fields;
 * this one does not). Nothing in it is a URL, a server id, an audience or a hash.
 *
 * - `postConnectCard`: posts the card for the turn's human, as the turn's bot, through `postConnectorTurnCard` (the
 *   turn row re-locked, a stopped or private turn refused), and inserts the request row in the SAME transaction, right
 *   after the message (`onInserted`): a row never exists without its card, nor a card without its row.
 * - `updateConnectCard`: brings the card in line with its request (fields, status, pill), followers notified.
 * - `registerConnectCardView`: the per-viewer view (`AgentCard.connect`, REST snapshots only, never realtime). The asker
 *   gets the widget's full state, read from the request row; every other reader gets the reader view built from the
 *   card's own field (who is connecting what and where it stands), never a request id, a hash, an audience or a label.
 */

export const CONNECT_FIELD_LABEL = "connect";
/** UI-SPEC: the sign-in card (and the choice and secret cards) expire after 24 hours. */
export const CONNECT_CARD_TTL_MS = 24 * 60 * 60 * 1000;
/** UI-SPEC W2: the same-service hint names an account connected in the last 10 minutes. */
const PREVIOUS_LABEL_WINDOW = "10 minutes";
const STATUS_LABEL_MAX = 24;

const CardHeader = z.strictObject({
  v: z.literal(1),
  requestId: Id,
  askerId: Id,
  widget: ConnectWidget,
  state: ConnectState,
  service: z.string().min(1).max(80),
  expiresAt: z.string().min(1).max(40).nullable(),
});
type CardHeader = z.infer<typeof CardHeader>;

/** The card's one field for a request (no URL, server id, audience, label or hash). */
export function connectCardFields(
  row: Pick<ConnectRequestRow, "id" | "askerUserId" | "widget" | "state" | "service" | "expiresAt">,
): AgentCardField[] {
  const header: CardHeader = {
    v: 1,
    requestId: row.id,
    askerId: row.askerUserId,
    widget: row.widget,
    state: row.state,
    service: row.service,
    expiresAt: row.expiresAt ? new Date(row.expiresAt).toISOString() : null,
  };
  return [{ label: CONNECT_FIELD_LABEL, value: JSON.stringify(header) }];
}

/** The header of a `connect` card's fields, strictly parsed; null on any mismatch. */
export function connectCardHeaderOf(
  fields: ReadonlyArray<{ label: string; value: string }>,
): CardHeader | null {
  const field = fields.find((f) => f.label === CONNECT_FIELD_LABEL);
  if (!field) return null;
  try {
    const parsed = CardHeader.safeParse(JSON.parse(field.value));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

const isExpired = (state: ConnectState, expiresAt: string | null, now: number): boolean =>
  (state === "idle" || state === "pending") && expiresAt !== null && Date.parse(expiresAt) <= now;

/** The card's shared status (every reader sees it): waiting, working, done, failed or closed. */
export function connectCardStatus(state: ConnectState): AgentCardStatus {
  switch (state) {
    case "idle":
      return "pending";
    case "pending":
      return "running";
    case "done":
      return "succeeded";
    case "failed":
      return "failed";
    default:
      return "cancelled";
  }
}

const PILL_OF_OUTCOME: Readonly<Record<ConnectReceiptOutcome, ConnectCopyKey>> = {
  connected: "pill_connected",
  granted: "pill_granted",
  revoked: "pill_revoked",
  disconnected: "pill_disconnected",
  undone: "pill_undone",
  asked_admin: "pill_connected",
};

/** The shared pill (a waiting card has none: "Waiting for you" is the asker's alone, words of the per-viewer view). */
function statusLabelOf(row: ConnectRequestRow): string | null {
  const key: ConnectCopyKey | null =
    row.state === "done"
      ? row.outcome
        ? PILL_OF_OUTCOME[row.outcome]
        : "pill_connected"
      : row.state === "failed"
        ? "pill_failed"
        : row.state === "expired"
          ? "pill_expired"
          : row.state === "superseded"
            ? "pill_superseded"
            : row.state === "cancelled"
              ? "pill_cancelled"
              : null;
  return key ? connectText(row.language, key).slice(0, STATUS_LABEL_MAX) : null;
}

/** The stored summary per widget (the message body: search, notices and screen readers). */
function summaryOf(row: Pick<ConnectRequestRow, "widget" | "service" | "label" | "language">): string {
  const vars = { service: row.service, label: row.label ?? row.service };
  return connectText(row.language, `summary_${row.widget}`, vars);
}

/** The card's title: what the widget asks of the asker, in the request's language. */
function titleOf(row: Pick<ConnectRequestRow, "widget" | "service" | "language">): string {
  return row.widget === "sign_in"
    ? connectText(row.language, "sign_in_cta", { service: row.service })
    : row.service;
}

/**
 * Posts the request's card for the turn's human and inserts the request row in the card's own transaction (`request`
 * is the row to insert, its id minted by the caller; `cardMessageId` is set to the new message). Idempotent per
 * `idempotencyKey`: a retry answers the existing card and inserts nothing. Never throws: `posted: false` when the card
 * could not be posted (the turn was stopped, the bot left), and then no row exists.
 */
export async function postConnectCard(
  core: Core,
  p: {
    organizationId: string;
    turn: AgentTurnRow;
    request: Parameters<typeof createConnectRequest>[1];
    idempotencyKey: string;
  },
): Promise<{ posted: boolean; messageId: string | null; requestId: string | null }> {
  const { turn, request } = p;
  if (turn.privateKind) return { posted: false, messageId: null, requestId: null };
  const draft = {
    widget: request.widget,
    service: request.service,
    label: request.label ?? null,
    language: request.language ?? "en",
  } as const;
  let inserted: ConnectRequestRow | null = null;
  try {
    const posted = await postConnectorTurnCard(core, p.organizationId, turn, {
      agentId: turn.agentId,
      conversationId: turn.conversationId,
      // Flat conversations (DMs, group DMs, AI chats) ignore it; a channel turn answers in the asker's thread.
      threadRootId: turn.messageId,
      body: summaryOf(draft),
      idempotencyKey: `connect-request:${sha256Hex(p.idempotencyKey).slice(0, 32)}`,
      inReplyToMessageId: turn.messageId,
      onBehalfOfUserId: turn.userId,
      cardPlatformOwned: true,
      card: {
        kind: "connect",
        title: titleOf(draft),
        summary: summaryOf(draft),
        status: connectCardStatus(request.state),
        fields: connectCardFields({
          id: request.id,
          askerUserId: turn.userId,
          widget: request.widget,
          state: request.state,
          service: request.service,
          expiresAt: request.expiresAt ?? null,
        }),
        actions: [],
      },
      origin: { kind: turn.originKind, refId: turn.originRef, turnEventId: turn.eventId },
      // The row is the turn's human's (the post's transaction runs as them), inserted right after the message.
      onInserted: async (tx, messageId) => {
        inserted = await createConnectRequest(tx, { ...request, cardMessageId: messageId });
      },
    });
    if (!posted) return { posted: false, messageId: null, requestId: null };
    const row = inserted as ConnectRequestRow | null;
    return { posted: true, messageId: row?.cardMessageId ?? null, requestId: row?.id ?? null };
  } catch (err) {
    // A code only: the cell's answer says the card was not posted.
    core.log.warn(
      { eventId: turn.eventId, code: (err as { code?: string })?.code ?? "error" },
      "connect card not posted",
    );
    return { posted: false, messageId: null, requestId: null };
  }
}

/** Brings the request's card in line with the row (fields, status, pill), in the caller's transaction. */
export async function updateConnectCard(tx: Tx, core: Core, row: ConnectRequestRow): Promise<void> {
  if (!row.cardMessageId) return;
  await updatePlatformCardNotified(tx, core, {
    messageId: row.cardMessageId,
    status: connectCardStatus(row.state),
    statusLabel: statusLabelOf(row),
    fields: connectCardFields(row),
  });
}

// ---------------------------------------------------------------- the per-viewer view

/** How an audience reads on the card (names are resolved per viewer by later widgets; counts only here). */
export function audienceLineOf(audience: ConnectorAccountAudience | null): ConnectAudienceLine {
  switch (audience?.kind) {
    case undefined:
    case "owner":
      return { kind: "me", names: [], more: 0, people: null };
    case "company":
      return { kind: "company", names: [], more: 0, people: null };
    case "units":
      return { kind: "teams", names: [], more: audience.unitIds.length, people: null };
    case "people":
      return { kind: "people", names: [], more: audience.userIds.length, people: audience.userIds.length };
    case "bot":
      return { kind: "bot", names: [], more: 0, people: null };
  }
}

/** The label of the asker's other account of this server connected in the last 10 minutes (UI-SPEC W2 hint). */
async function previousLabelOf(tx: Tx, row: ConnectRequestRow): Promise<string | null> {
  if (!row.serverId) return null;
  const [prev] = await tx
    .select({ label: connectorAccounts.label })
    .from(connectorAccounts)
    .where(
      and(
        eq(connectorAccounts.serverId, row.serverId),
        eq(connectorAccounts.custody, "member"),
        eq(connectorAccounts.ownerUserId, row.askerUserId),
        eq(connectorAccounts.status, "connected"),
        sql`${connectorAccounts.connectedAt} > now() - ${PREVIOUS_LABEL_WINDOW}::interval`,
        ...(row.label ? [ne(connectorAccounts.label, row.label)] : []),
      ),
    )
    .orderBy(desc(connectorAccounts.connectedAt))
    .limit(1);
  return prev ? prev.label.slice(0, 60) : null;
}

/**
 * The asker's view of their request (null when the row's widget has no view yet: plan 06 completes the choice,
 * secret, confirm and receipt views). Read in the asker's own transaction.
 */
export async function askerViewOf(
  tx: Tx,
  row: ConnectRequestRow,
  now = Date.now(),
): Promise<ConnectAskerView | null> {
  if (!row.actionHash) return null;
  const expiresAt = row.expiresAt ? new Date(row.expiresAt).toISOString() : null;
  const base = {
    viewerIsAsker: true as const,
    requestId: row.id,
    state: isExpired(row.state, expiresAt, now) ? ("expired" as const) : row.state,
    service: row.service,
    language: row.language as ConnectLanguage,
    expiresAt,
    actionHash: row.actionHash,
    error: null,
    supersededBy: row.supersededBy,
  };
  if (row.widget === "sign_in") {
    return {
      ...base,
      widget: "sign_in",
      label: row.label,
      labelKind: row.label ? labelKindOf(row.label) : "account",
      audience: audienceLineOf(row.audience as ConnectorAccountAudience | null),
      previousLabel: await previousLabelOf(tx, row),
    };
  }
  return null;
}

/** The `connect` views of `messageIds` as `viewerId` sees them (see the file's comment). */
async function connectViewsOf(
  tx: Tx,
  messageIds: string[],
  viewerId: string,
): Promise<Map<string, ConnectCardView>> {
  const out = new Map<string, ConnectCardView>();
  if (messageIds.length === 0) return out;
  const cards = await tx
    .select({ messageId: messageCards.messageId, fields: messageCards.fields })
    .from(messageCards)
    .where(
      and(
        inArray(messageCards.messageId, messageIds),
        eq(messageCards.kind, "connect"),
        eq(messageCards.platformOwned, true),
      ),
    );
  const parsed = cards.flatMap((c) => {
    const header = connectCardHeaderOf(c.fields);
    return header ? [{ messageId: c.messageId, header }] : [];
  });
  if (parsed.length === 0) return out;
  const now = Date.now();

  const own = parsed.filter((c) => c.header.askerId === viewerId);
  const rows =
    own.length === 0
      ? []
      : await tx
          .select()
          .from(connectRequests)
          .where(
            and(
              inArray(
                connectRequests.id,
                own.map((c) => c.header.requestId),
              ),
              eq(connectRequests.askerUserId, viewerId),
            ),
          );
  const byId = new Map(rows.map((r) => [r.id, r]));

  const askerIds = [
    ...new Set(parsed.filter((c) => c.header.askerId !== viewerId).map((c) => c.header.askerId)),
  ];
  const names = new Map(
    askerIds.length === 0
      ? []
      : (
          await tx
            .select({ userId: orgMembers.userId, displayName: orgMembers.displayName })
            .from(orgMembers)
            .where(inArray(orgMembers.userId, askerIds))
        ).map((m) => [m.userId, m.displayName]),
  );

  for (const { messageId, header } of parsed) {
    let view: unknown = null;
    if (header.askerId === viewerId) {
      const row = byId.get(header.requestId);
      if (row && row.cardMessageId === messageId) view = await askerViewOf(tx, row, now);
    } else {
      view = {
        viewerIsAsker: false,
        widget: header.widget,
        state: isExpired(header.state, header.expiresAt, now) ? "expired" : header.state,
        askerName: (names.get(header.askerId) ?? "Former member").slice(0, 200),
        service: header.service,
      };
    }
    const checked = ConnectCardView.safeParse(view);
    if (checked.success) out.set(messageId, checked.data);
  }
  return out;
}

/** Registers the `connect` card's per-viewer view (once, at module creation). */
export function registerConnectCardView(core: Core): void {
  core.chatAgent.registerCardView("connect", {
    viewsOf: (tx, messageIds, viewerId) => connectViewsOf(tx, messageIds, viewerId),
  });
}
