import {
  type AgentCardField,
  type AgentCardStatus,
  ApiConnectorDefinition,
  ApiScanFinding,
  ApiScanWarningCode,
  CONNECT_LIMITS,
  CONNECTOR_DIRECTORY,
  type ConnectApiPreview,
  type ConnectAskerView,
  type ConnectAudienceLine,
  ConnectCardView,
  ConnectChange,
  ConnectChoiceView,
  type ConnectCopyKey,
  ConnectErrorCode,
  type ConnectLanguage,
  ConnectorAccountAudience,
  type ConnectorAuthMode,
  type ConnectorDirectoryEntry,
  type ConnectReaderView,
  ConnectReceiptOutcome,
  type ConnectSource,
  ConnectState,
  ConnectWidget,
  connectText,
  directoryByAlias,
  EventTypes,
  FORMER_MEMBER_NAME,
  hasForbiddenConnectWord,
  Id,
  isProviderHostedMode,
  normalizeConnectorUrl,
  type SessionEvent,
} from "@ocw/contracts";
import {
  agents,
  agentTurns,
  connectorAccounts,
  connectRequests,
  connectSessionCards,
  mcpServers,
  messageCards,
  orgMembers,
  orgUnits,
  type Tx,
  tenantOf,
  unitMemberships,
} from "@ocw/db";
import { and, desc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { Core } from "../../core";
import { sha256Hex } from "../../lib/crypto";
import { HttpError } from "../../lib/errors";
import {
  adminNoticeViews,
  adminTurnOnView,
  advancedEnabled,
  apiEditPreviewOf,
  apiPreviewOf,
  attachAdvancedWaiter,
  latestApiVersion,
  loadApiDraft,
  memberAdvancedView,
} from "../connectors";
import type { PermissionService } from "../organization";
import { wsTopic } from "../work-session";
import { updatePlatformCardNotified } from "./card-followers";
import type { AgentTurnRow } from "./claim";
import { postConnectorTurnCard } from "./connect-card";
import {
  type ConnectOrigin,
  liveWorkPrompt,
  loadDecidableRequest,
  lockSessionTaint,
  readsSession,
  type WorkPromptOrigin,
} from "./connect-origin";
import { labelKindOf, serviceKeyOf } from "./connect-pipeline";
import {
  type AnyConnectRequestRow,
  type ConnectRequestInsert,
  type ConnectRequestRow,
  type ConnectSessionRequestRow,
  ConnectStoredCandidate,
  ConnectStoredChange,
  ConnectStoredChoice,
  type ConnectStoredOption,
  chatRequests,
  connectKeyOf,
  createConnectRequest,
  createSessionConnectRequest,
  isOwnApiRequest,
  isSessionRequest,
  optionView,
  serverWideningOf,
  signInAbandoned,
  supersede,
  transitionConnectRequest,
} from "./connect-requests";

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
 *
 * 07.42-14 (ADR-0117 §6): a request that answers a Work Zone prompt has no message. Its card is a `connect_session_cards`
 * row with the same coarse fields (`coarseFieldsOf` fills both) and one `connector.card` event on the session's stream,
 * which says the card's id only. `postRequestCard` picks the surface from the request's origin, and each viewer opens the
 * card by its id (`sessionCardView`, 07.42-19).
 */

export const CONNECT_FIELD_LABEL = "connect";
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
  // 07.41 review ME-06: how a finished card ended and what kind of change it is (coarse words; absent on older cards).
  outcome: ConnectReceiptOutcome.optional(),
  change: ConnectChange.optional(),
});
type CardHeader = z.infer<typeof CardHeader>;

/** What kind of change a confirmation (or its receipt) is, from its stored change (07.41 review ME-06). */
function changeKindOf(change: unknown): ConnectChange | undefined {
  if (change && typeof change === "object" && "kind" in change && change.kind === "update") return "update";
  const parsed = ConnectStoredChange.safeParse(change);
  return parsed.success ? parsed.data.kind : undefined;
}

/**
 * What every reader of a card may know of its request, in a chat and in a session alike: no URL, server id, audience,
 * label or hash.
 */
function coarseFieldsOf(
  row: Pick<ConnectRequestRow, "widget" | "state" | "service" | "expiresAt" | "outcome" | "change">,
) {
  const change = changeKindOf(row.change);
  return {
    widget: row.widget,
    state: row.state,
    service: row.service,
    expiresAt: row.expiresAt ? new Date(row.expiresAt).toISOString() : null,
    ...(row.state === "done" && row.outcome && row.outcome !== "has_api" ? { outcome: row.outcome } : {}),
    ...(change ? { change } : {}),
  };
}

/** The card's one field for a request (`coarseFieldsOf`). */
export function connectCardFields(
  row: Pick<
    ConnectRequestRow,
    "id" | "askerUserId" | "widget" | "state" | "service" | "expiresAt" | "outcome" | "change"
  >,
): AgentCardField[] {
  const header: CardHeader = {
    v: 1,
    requestId: row.id,
    askerId: row.askerUserId,
    ...coarseFieldsOf(row),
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
  updated: "pill_updated",
  connected: "pill_connected",
  granted: "pill_granted",
  revoked: "pill_revoked",
  disconnected: "pill_disconnected",
  undone: "pill_undone",
  // 07.41 review ME-06: nothing was connected; the request waits on an admin.
  asked_admin: "pill_asked_admin",
};

/** The shared pill (a waiting card has none: "Waiting for you" is the asker's alone, words of the per-viewer view). */
export function connectStatusLabelOf(
  row: Pick<ConnectRequestRow, "state" | "outcome" | "widget" | "language">,
): string | null {
  const key: ConnectCopyKey | null =
    row.state === "done"
      ? row.outcome && row.outcome !== "has_api"
        ? PILL_OF_OUTCOME[row.outcome]
        : // 07.41-22: a done account choice has no pill: its checked option says what was decided.
          row.widget === "choice"
          ? null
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

// ---------------------------------------------------------------- the service's name (07.41-23 follow-up)

/**
 * The reviewed directory entry `service` names by exactly one of its aliases ("Outlook" for Microsoft 365), never by
 * its own name, nor by an alias inside longer words ("Outlook de soporte"). Null otherwise.
 */
function aliasEntryOf(service: string): ConnectorDirectoryEntry | null {
  const entry = directoryByAlias(service);
  if (!entry) return null;
  const key = serviceKeyOf(service);
  if (key === serviceKeyOf(entry.name) || !entry.aliases.includes(key)) return null;
  return hasForbiddenConnectWord(service) || hasForbiddenConnectWord(entry.name) ? null : entry;
}

/**
 * The name a card stores for its service (07.41-23 follow-up): the person's word when it is a known alias of the
 * reviewed directory entry the server is ("Outlook" for the company's Microsoft 365), else the server's name. A card
 * that asks a question first already keeps the person's word, so every card of one request reads the same either way.
 */
export function connectServiceName(said: string, serverName: string): string {
  const entry = aliasEntryOf(said);
  return entry && serviceKeyOf(serverName) === serviceKeyOf(entry.name)
    ? said.slice(0, CONNECT_LIMITS.serviceMax)
    : serverName;
}

/** A bound server as the view reads it: its name and its stored address (compared through `normalizeConnectorUrl`). */
export interface ConnectBoundServer {
  toolsUnavailable?: boolean;
  name: string;
  url: string | null;
  /** ADR-0166: whether this workspace has another way in for an account its own app refuses. */
  otherWay?: boolean;
  /** ADR-0182: what `sourceOf` reads to say where the service comes from. */
  authMode?: ConnectorAuthMode;
  registryName?: string | null;
  installOrigin?: "admin" | "member";
}

/** Where the bound service comes from (ADR-0182), only as far as its row proves it; never from its name. */
function sourceOf(server: ConnectBoundServer | null): ConnectSource | null {
  if (!server?.authMode) return null;
  if (isProviderHostedMode(server.authMode)) return "composio";
  const url = server.url ? normalizeConnectorUrl(server.url) : null;
  if (url !== null && CONNECTOR_DIRECTORY.some((e) => normalizeConnectorUrl(e.url) === url))
    return "official";
  if (server.registryName) return "public_list";
  return server.installOrigin === "admin" ? "company" : null;
}

/** ADR-0166: a directory service that takes work or school accounts only, at its own address (as `signInServiceOf`). */
function workOnlyOf(server: ConnectBoundServer | null): "other_way" | "only" | null {
  const url = server?.url ? normalizeConnectorUrl(server.url) : null;
  const entry =
    url === null
      ? undefined
      : CONNECTOR_DIRECTORY.find((e) => e.accounts === "work" && normalizeConnectorUrl(e.url) === url);
  if (!entry) return null;
  return server?.otherWay ? "other_way" : "only";
}

/**
 * What the sign-in line says (07.41-23 follow-up; security review): the person's word with the provider it signs in
 * to, once ("Outlook (Microsoft 365)"), only when `service` is a known alias of a reviewed directory entry AND the
 * server bound to the request answers at that entry's own address. Never from the alias alone: no bound server, a
 * server this viewer cannot read, or a same-named server at another address (a public-list or member install) names
 * no provider. Null = say `service`.
 */
function signInServiceOf(
  service: string,
  server: ConnectBoundServer | null,
  language: ConnectLanguage,
): string | null {
  if (!server?.url) return null;
  const entry = aliasEntryOf(service);
  if (!entry) return null;
  const entryUrl = normalizeConnectorUrl(entry.url);
  if (entryUrl === null || normalizeConnectorUrl(server.url) !== entryUrl) return null;
  const named = connectText(language, "service_by_provider", { service, provider: entry.name });
  return named.length <= CONNECT_LIMITS.serviceMax ? named : null;
}

/** The row's bound server as this viewer reads it; null when none is bound or it is not readable. */
const boundServerOf = (row: Pick<AnyConnectRequestRow, "serverId">, names: ConnectNames) =>
  row.serverId === null ? null : (names.servers.get(row.serverId) ?? null);

/**
 * 07.41-23 follow-up (UI-SPEC flow B +1): the one name every option of a single "Which team?" shares ("Soporte" for
 * Operaciones' and Ventas'), compared like names elsewhere (NFKC, case); the first option's spelling. Null for a
 * checklist, another question, one option, different names, or a name that is not plain text.
 */
function sharedTeamNameOf(
  question: string,
  multi: boolean,
  options: ReadonlyArray<Pick<ConnectStoredOption, "label">>,
): string | null {
  if (question !== "which_team" || multi || options.length < 2) return null;
  const first = options[0]?.label ?? "";
  const key = serviceKeyOf(first);
  if (!options.every((o) => serviceKeyOf(o.label) === key)) return null;
  return ConnectChoiceView.shape.named.safeParse(first).success ? first : null;
}

type CardDraft = Pick<ConnectRequestRow, "intent" | "widget" | "service" | "label" | "language" | "change">;

/** 07.41-22: an account choice's question ("Which mailbox?" or "Which account?"), or null for any other card. */
function accountQuestionOf(row: CardDraft): "which_mailbox" | "which_account" | null {
  if (row.intent !== "account_choice" || row.widget !== "choice") return null;
  const detail = ConnectStoredChoice.safeParse(row.change);
  if (!detail.success) return null;
  const { question } = detail.data;
  return question === "which_mailbox" || question === "which_account" ? question : null;
}

/**
 * The stored summary per widget (the message body: search, notices and screen readers). Every reader gets it, so it
 * names the service, never the account (07.41 review LO-02); the label is only in the asker's view.
 */
function summaryOf(row: CardDraft): string {
  const vars = { service: row.service };
  const question = accountQuestionOf(row);
  return question
    ? connectText(row.language, `summary_${question}`, vars)
    : connectText(row.language, `summary_${row.widget}`, vars);
}

/** The card's title: what the widget asks of the asker, in the request's language. */
function titleOf(row: CardDraft): string {
  const question = accountQuestionOf(row);
  if (question) return connectText(row.language, question);
  // The stored title never names a provider: only the per-viewer view does, from the bound server (`signInServiceOf`).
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
    existing?: { tx: Tx; row: ConnectRequestRow };
    idempotencyKey: string;
  },
): Promise<{ posted: boolean; messageId: string | null; requestId: string | null }> {
  const { turn, request } = p;
  if (turn.privateKind) return { posted: false, messageId: null, requestId: null };
  const draft: CardDraft = {
    intent: request.intent,
    widget: request.widget,
    service: request.service,
    label: request.label ?? null,
    language: request.language ?? "en",
    change: request.change ?? null,
  };
  let inserted: ConnectRequestRow | null = null;
  try {
    const posted = await postConnectorTurnCard(
      core,
      p.organizationId,
      turn,
      {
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
            outcome: request.outcome ?? null,
            change: request.change ?? null,
          }),
          actions: [],
        },
        origin: { kind: turn.originKind, refId: turn.originRef, turnEventId: turn.eventId },
        // The row is the turn's human's (the post's transaction runs as them), inserted right after the message.
        onInserted: async (tx, messageId) => {
          // Security review (07.41-22): the taint is read again in the posting transaction; it only ever goes up.
          const [live] = await tx
            .select({ tainted: agentTurns.tainted })
            .from(agentTurns)
            .where(eq(agentTurns.eventId, turn.eventId))
            .limit(1);
          if (p.existing) {
            inserted = await transitionConnectRequest(tx, {
              requestId: p.existing.row.id,
              expectedUpdatedAt: p.existing.row.updatedAt,
              set: { cardMessageId: messageId },
            });
            if (!inserted) throw new Error("Request moved");
            return;
          }
          inserted = await createConnectRequest(tx, {
            ...request,
            tainted: request.tainted === true || live?.tainted === true,
            cardMessageId: messageId,
          });
        },
      },
      async (tx) => {
        if (inserted) await attachAdvancedWaiter(core, tx, inserted);
      },
      p.existing?.tx,
    );
    if (!posted) return { posted: false, messageId: null, requestId: null };
    const row = inserted as ConnectRequestRow | null;
    return { posted: true, messageId: row?.cardMessageId ?? null, requestId: row?.id ?? null };
  } catch (err) {
    if (p.existing) throw err;
    // A code only: the cell's answer says the card was not posted.
    core.log.warn(
      { eventId: turn.eventId, code: (err as { code?: string })?.code ?? "error" },
      "connect card not posted",
    );
    return { posted: false, messageId: null, requestId: null };
  }
}

type Announcer = Pick<Core, "realtime">;

/** The session's card as its row keeps it. */
const sessionCardOf = (row: ConnectSessionRequestRow) => ({
  outcome: null,
  change: null,
  ...coarseFieldsOf(row),
  updatedAt: row.updatedAt,
});

async function moveSessionCard(tx: Tx, row: ConnectSessionRequestRow): Promise<void> {
  const moved = await tx
    .update(connectSessionCards)
    .set(sessionCardOf(row))
    .where(eq(connectSessionCards.requestId, row.id))
    .returning({ id: connectSessionCards.requestId });
  // A reader would keep reading the old state, so the request does not move either.
  if (moved.length !== 1) throw new Error("connect session card not updated");
}

/** Takes the stream's lock, so it comes after every row the transaction changes. */
async function announceSessionCard(
  tx: Tx,
  core: Announcer,
  row: Pick<ConnectSessionRequestRow, "id" | "workSessionId">,
): Promise<void> {
  const event: SessionEvent = { type: "connector.card", cardId: row.id };
  await core.realtime.appendEvent(tx, wsTopic(row.workSessionId), EventTypes.workSessionEvent, {
    at: new Date().toISOString(),
    event,
  });
}

/** A request's row without its target, which its origin says. */
export type OriginRequest = Omit<
  ConnectRequestInsert,
  "organizationId" | "askerUserId" | "agentId" | "turnEventId" | "conversationId" | "threadRootId"
> & { id: string; intent: "connect" | "connections" };

interface OriginCard<O extends ConnectOrigin> {
  origin: O;
  request: OriginRequest;
  idempotencyKey: string;
  /** The request asks for more than the asker's own use: never after outside content (R-05). */
  widens: boolean;
  /** The card follows a person's tap on an earlier card, so the prompt may have ended since. */
  resumed?: boolean;
}

/** The request the card belongs to (null: a retry in chat, whose card is there already), or why there is no card. */
export type PostedCard = { requestId: string | null } | { refused: "turn_stopped" | "outside_content" };

/**
 * Posts the card and inserts its request, in one transaction under the session's row lock, as the author. The prompt
 * must still be running and the taint is read again. Asking the same thing again from the same prompt answers the
 * request already there; a new `connect` request replaces the author's open card for the same service and label in this
 * session. The events go last. Never throws: a refusal leaves nothing behind.
 */
async function postSessionCard(
  core: Core,
  perms: PermissionService,
  p: OriginCard<WorkPromptOrigin>,
): Promise<PostedCard> {
  const { origin, request } = p;
  const { organizationId, authorUserId: userId, workSessionId, promptId } = origin;
  const idempotencyKey = sha256Hex(p.idempotencyKey);
  try {
    return await core.db.withTenant({ organizationId, userId }, async (tx): Promise<PostedCard> => {
      const live = p.resumed
        ? { tainted: await lockSessionTaint(tx, origin) }
        : await liveWorkPrompt(tx, perms, origin, { lock: true });
      if (!live) return { refused: "turn_stopped" };
      const [asked] = await tx
        .select({ id: connectRequests.id })
        .from(connectRequests)
        .where(
          and(
            eq(connectRequests.askerUserId, userId),
            eq(connectRequests.workSessionId, workSessionId),
            eq(connectRequests.idempotencyKey, idempotencyKey),
          ),
        );
      if (asked) return { requestId: asked.id };
      if (live.tainted && p.widens) return { refused: "outside_content" };
      const row = await createSessionConnectRequest(tx, {
        ...request,
        workSessionId,
        promptId,
        idempotencyKey,
        tainted: request.tainted === true || live.tainted,
      });
      await attachAdvancedWaiter(core, tx, row);
      await tx.insert(connectSessionCards).values({
        requestId: row.id,
        organizationId,
        workSessionId,
        askerUserId: userId,
        ...sessionCardOf(row),
      });
      const replaced =
        row.intent === "connect"
          ? (
              await supersede(tx, {
                askerId: userId,
                service: row.service,
                label: row.label,
                newRequestId: row.id,
                workSessionId,
              })
            ).filter(isSessionRequest)
          : [];
      for (const old of replaced) await moveSessionCard(tx, old);
      for (const card of [row, ...replaced]) await announceSessionCard(tx, core, card);
      return { requestId: row.id };
    });
  } catch (err) {
    // A code only: the answer says the card was not posted.
    core.log.warn(
      { sessionId: workSessionId, code: (err as { code?: string })?.code ?? "error" },
      "session connect card not posted",
    );
    return { refused: "turn_stopped" };
  }
}

/** Posts a new request's card where its origin is: the turn's conversation, or the prompt's session. */
export async function postRequestCard(
  core: Core,
  perms: PermissionService,
  p: OriginCard<ConnectOrigin>,
): Promise<PostedCard> {
  const { origin, ...card } = p;
  if (origin.kind === "work_prompt") return postSessionCard(core, perms, { ...card, origin });
  const { turn } = origin;
  const posted = await postConnectCard(core, {
    organizationId: turn.organizationId,
    turn,
    idempotencyKey: card.idempotencyKey,
    request: {
      ...card.request,
      agentId: turn.agentId,
      turnEventId: turn.eventId,
      conversationId: turn.conversationId,
      threadRootId: turn.messageId,
    },
  });
  return posted.posted ? { requestId: posted.requestId } : { refused: "turn_stopped" };
}

/** Brings the request's card in line with the row (fields, status, pill), in the caller's transaction. */
export async function updateConnectCard(tx: Tx, core: Core, row: AnyConnectRequestRow): Promise<void> {
  if (isSessionRequest(row)) {
    await moveSessionCard(tx, row);
    await announceSessionCard(tx, core, row);
    return;
  }
  if (!row.cardMessageId) return;
  await updatePlatformCardNotified(tx, core, {
    messageId: row.cardMessageId,
    status: connectCardStatus(row.state),
    statusLabel: connectStatusLabelOf(row),
    fields: connectCardFields(row),
  });
}

// ---------------------------------------------------------------- the per-viewer view

/**
 * The names and counts a batch of views needs, read in the viewer's own tenant transaction (`connectNamesOf`), so a
 * view never shows what the viewer could not read. Keys are stable ids; nothing here leaves the server as an id.
 */
export interface ConnectNames {
  /** Unit id → name, for units that still exist. */
  units: ReadonlyMap<string, string>;
  /** User id → display name, for active members. */
  people: ReadonlyMap<string, string>;
  /** Bot id → name. */
  bots: ReadonlyMap<string, string>;
  /** How many active people an audience reaches (`connectAudienceKey`). */
  counts: ReadonlyMap<string, number>;
  /** Request id → the label of the asker's other account of this service connected in the last 10 minutes. */
  previousLabels: ReadonlyMap<string, string>;
  /** Request id → its card's message id (the newer card a superseded one points at). */
  cards: ReadonlyMap<string, string>;
  /** Account id → what its provider calls it, for receipts of the asker's own account nobody named (ADR-0166). */
  accounts: ReadonlyMap<string, string>;
  /** Server id → its name and address, for the rows' bound servers the viewer can read (the sign-in provider). */
  servers: ReadonlyMap<string, ConnectBoundServer>;
}

export const emptyConnectNames = (): ConnectNames => ({
  units: new Map(),
  people: new Map(),
  bots: new Map(),
  counts: new Map(),
  previousLabels: new Map(),
  cards: new Map(),
  accounts: new Map(),
  servers: new Map(),
});

/** A stable key of an audience (ids sorted), for its people count. */
export function connectAudienceKey(audience: ConnectorAccountAudience): string {
  switch (audience.kind) {
    case "units":
      return `units:${[...audience.unitIds].sort().join(",")}`;
    case "people":
      return `people:${[...audience.userIds].sort().join(",")}`;
    case "bot":
      return `bot:${audience.agentId}`;
    default:
      return audience.kind;
  }
}

/** How an audience reads on the card from its ids alone (counts, no names); `namedLineOf` is the named line. */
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

const NAME_MAX = 200;

/**
 * A line's names (R-04): the live names in alphabetical order, then one "Former team" / "Former member" per gone
 * target. Up to `CONNECT_LIMITS.lineNamesMax` names are all shown; more read as the first two and "and n more".
 */
function listedNames(
  found: ReadonlyArray<string | undefined>,
  former: string,
  language: ConnectLanguage,
): { names: string[]; more: number } {
  const collator = new Intl.Collator(language, { sensitivity: "base" });
  const live = found.filter((n): n is string => typeof n === "string").sort(collator.compare);
  const all = [...live, ...Array.from({ length: found.length - live.length }, () => former)].map((n) =>
    n.slice(0, NAME_MAX),
  );
  if (all.length <= CONNECT_LIMITS.lineNamesMax) return { names: all, more: 0 };
  return { names: all.slice(0, 2), more: all.length - 2 };
}

/** An audience as the viewer reads it: names as they may see them, the people it reaches, never an id. */
export function namedLineOf(
  audience: ConnectorAccountAudience | null,
  names: ConnectNames,
  language: ConnectLanguage,
): ConnectAudienceLine {
  if (!audience || audience.kind === "owner") return { kind: "me", names: [], more: 0, people: null };
  const people = names.counts.get(connectAudienceKey(audience)) ?? null;
  switch (audience.kind) {
    case "company":
      return { kind: "company", names: [], more: 0, people };
    case "units":
      return {
        kind: "teams",
        ...listedNames(
          audience.unitIds.map((id) => names.units.get(id)),
          connectText(language, "former_team"),
          language,
        ),
        people,
      };
    case "people":
      return {
        kind: "people",
        ...listedNames(
          audience.userIds.map((id) => names.people.get(id)),
          connectText(language, "former_member"),
          language,
        ),
        people,
      };
    case "bot":
      return {
        kind: "bot",
        names: [(names.bots.get(audience.agentId) ?? connectText(language, "former_bot")).slice(0, NAME_MAX)],
        more: 0,
        people: null,
      };
  }
}

/** The row's stored audience, strictly parsed; null when absent (the asker alone), undefined when malformed. */
function storedAudienceOf(value: unknown): ConnectorAccountAudience | null | undefined {
  if (value === null || value === undefined) return null;
  const parsed = ConnectorAccountAudience.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/** Whether a failure can be tried again from the same card (UI-SPEC errors). */
const ERROR_RETRYABLE: Readonly<Record<ConnectErrorCode, boolean>> = {
  company_app_missing: true,
  edit_conflict: false,
  vendor_cancel: true,
  service_down: true,
  key_rejected: true,
  not_allowed: false,
  account_label_taken: false,
  connector_account_cap: true,
  insecure_install: false,
  not_available_here: false,
  advanced_not_yet: false,
  needs_workspace: false,
};

/**
 * The asker's error line. A failed card reads its closed code. A done receipt reads one code only: `not_allowed`,
 * which 07.41-16 records when an Undo is refused for good (`changed_since`) and the receipt stays without Undo; any
 * other code on a receipt is stale and never shown. Readers never get an error (`readerViewOf` has none).
 */
function errorOf(row: AnyConnectRequestRow): ConnectAskerView["error"] {
  if (!row.resultCode) return null;
  const refusedUndo = row.widget === "receipt" && row.state === "done" && row.resultCode === "not_allowed";
  if (row.state !== "failed" && !refusedUndo) return null;
  const code = ConnectErrorCode.safeParse(row.resultCode);
  return code.success ? { code: code.data, retryable: ERROR_RETRYABLE[code.data] } : null;
}

const isoOf = (value: string | null): string | null => (value ? new Date(value).toISOString() : null);

/**
 * The reader view: who is connecting what and where it stands; never a request id, a hash, an audience or a label. A
 * sign-in abandoned at the vendor (`signInAbandoned`, from when the card last moved: `since`) reads failed.
 */
function readerViewOf(
  p: {
    widget: ConnectWidget;
    state: ConnectState;
    service: string;
    expiresAt: string | null;
    outcome?: ConnectReceiptOutcome | undefined;
    change?: ConnectChange | undefined;
  },
  askerName: string,
  now: number,
  since: string | Date | null = null,
): ConnectReaderView {
  return {
    viewerIsAsker: false,
    widget: p.widget,
    state: isExpired(p.state, p.expiresAt, now)
      ? "expired"
      : signInAbandoned(p, since, now)
        ? "failed"
        : p.state,
    askerName: askerName.slice(0, NAME_MAX),
    service: p.service,
    // 07.41 review ME-06: coarse words only, so a reader never reads "Connected" on a disconnect.
    ...(p.state === "done" && p.outcome ? { outcome: p.outcome } : {}),
    ...(p.change ? { change: p.change } : {}),
  };
}

/** The asker's view of a row, before the contract check (null when the row lacks what its widget needs). */
function askerViewOfRow(
  row: AnyConnectRequestRow,
  names: ConnectNames,
  now: number,
  api?: ConnectApiPreview,
): unknown {
  if (!row.actionHash) return null;
  const language = row.language as ConnectLanguage;
  // A receipt does not expire (UI-SPEC); every other widget expires at its stored time.
  const expiresAt = row.widget === "receipt" ? null : isoOf(row.expiresAt);
  // 07.41 review ME-02: a sign-in abandoned at the vendor reads "You didn't finish signing in" with Try again.
  const abandoned = signInAbandoned({ ...row, expiresAt }, row.updatedAt, now);
  const state: ConnectState = isExpired(row.state, expiresAt, now)
    ? "expired"
    : abandoned
      ? "failed"
      : row.state;
  const base = {
    viewerIsAsker: true as const,
    requestId: row.id,
    state,
    service: row.service,
    language,
    expiresAt,
    actionHash: row.actionHash,
    error: abandoned ? { code: "vendor_cancel" as const, retryable: true } : errorOf(row),
    supersededBy:
      row.state === "superseded" && row.supersededBy ? (names.cards.get(row.supersededBy) ?? null) : null,
  };
  const audience = storedAudienceOf(row.audience);
  const line = (a: ConnectorAccountAudience | null) => namedLineOf(a, names, language);

  switch (row.widget) {
    case "choice": {
      const detail = ConnectStoredChoice.safeParse(row.change);
      if (!detail.success) return null;
      const stored = row.options as ConnectStoredOption[];
      const commit = detail.data.multi ? (detail.data.commit ?? "continue") : null;
      const byId = new Map(stored.map((o) => [o.id, o]));
      const selectedIds = [...new Set(detail.data.selectedIds)].filter((id) => byId.has(id));
      const picked = new Set(selectedIds);
      // Selected options stay pinned at the top (UI-SPEC W1), then the rest in stored order.
      const ordered = [
        ...selectedIds.map((id) => byId.get(id) as ConnectStoredOption),
        ...stored.filter((o) => !picked.has(o.id)),
      ];
      return {
        ...base,
        widget: "choice",
        question: detail.data.question,
        options: ordered.slice(0, CONNECT_LIMITS.optionsMax).map(optionView),
        selectedIds,
        multi: detail.data.multi,
        searchable: detail.data.searchable,
        total: Math.max(
          detail.data.total ?? stored.length,
          Math.min(stored.length, CONNECT_LIMITS.optionsMax),
        ),
        commit,
        signInService:
          commit === "sign_in" ? signInServiceOf(row.service, boundServerOf(row, names), language) : null,
        named: sharedTeamNameOf(detail.data.question, detail.data.multi, stored),
      };
    }
    case "sign_in": {
      if (audience === undefined) return null;
      const candidate = ConnectStoredCandidate.safeParse(row.candidate ?? {});
      const workOnly = workOnlyOf(boundServerOf(row, names));
      // A custom API says what it is in its own preview.
      const source = api ? null : sourceOf(boundServerOf(row, names));
      return {
        ...base,
        ...(api ? { api } : {}),
        ...(isOwnApiRequest(row) ? { confirm: true } : {}),
        widget: "sign_in",
        ...(workOnly ? { workAccountsOnly: workOnly } : {}),
        ...(source ? { source } : {}),
        ...(row.wayIn === "advanced" ? { advancedOn: true } : {}),
        label: row.label,
        labelKind: row.label ? labelKindOf(row.label) : "account",
        audience: line(audience),
        previousLabel: names.previousLabels.get(row.id) ?? null,
        signInService: signInServiceOf(row.service, boundServerOf(row, names), language),
        unreviewed: candidate.success ? (candidate.data.unreviewed ?? null) : null,
        // 07.41-18 review: named people the service was not open to open it to the whole company; the card says so.
        opensServer:
          audience?.kind === "people" && serverWideningOf(row.change)?.kind === "everyone" ? "company" : null,
      };
    }
    case "secret": {
      if (audience === undefined) return null;
      // A custom API says what it is in its own preview.
      const source = api ? null : sourceOf(boundServerOf(row, names));
      const candidate = ConnectStoredCandidate.safeParse(row.candidate ?? {});
      return {
        ...base,
        ...(api ? { api } : {}),
        ...(isOwnApiRequest(row) ? { confirm: true } : {}),
        ...(source ? { source } : {}),
        widget: "secret",
        label: row.label,
        fieldLabel: "service_key",
        hint:
          api?.auth === "company_sign_in"
            ? connectText(language, "api_app_credentials")
            : api?.auth === "basic"
              ? connectText(language, "api_basic")
              : candidate.success
                ? (candidate.data.keyHint ?? null)
                : null,
        audience: line(audience),
        unreviewed: candidate.success ? (candidate.data.unreviewed ?? null) : null,
        // 07.41-21 review: the same disclosure as the sign-in card's (the save widens exactly what its hash bound).
        opensServer:
          audience?.kind === "people" && serverWideningOf(row.change)?.kind === "everyone" ? "company" : null,
      };
    }
    case "confirm": {
      if (api?.changes && row.change?.kind === "update") {
        const own = line({ kind: "owner" });
        return {
          ...base,
          widget: "confirm",
          api,
          change: "update",
          label: (row.label ?? row.service).slice(0, 60),
          target: own,
          before: own,
          after: own,
        };
      }
      const change = ConnectStoredChange.safeParse(row.change);
      if (!change.success || !row.label) return null;
      return {
        ...base,
        widget: "confirm",
        change: change.data.kind,
        label: row.label,
        target: line(change.data.target),
        before: line(change.data.before),
        after: change.data.after ? line(change.data.after) : null,
      };
    }
    case "receipt": {
      if (!row.outcome || audience === undefined) return null;
      const outcome = row.outcome;
      const mismatch =
        row.label !== null &&
        row.providerLabel !== null &&
        connectKeyOf(row.providerLabel) !== connectKeyOf(row.label);
      // Undo for a fresh connect, grant or revoke (R-04: never for a disconnect), while its window is open.
      const undoable = outcome === "connected" || outcome === "granted" || outcome === "revoked";
      const until = isoOf(row.undoUntil);
      // A grant or revoke says who was added or removed (the change's target, "Ventas can now use soporte@"); the
      // stored audience is everyone who uses it after, which an undone change reads as "who uses it now".
      const change =
        outcome === "granted" || outcome === "revoked" ? ConnectStoredChange.safeParse(row.change) : null;
      const shown = change?.success ? change.data.target : audience;
      return {
        ...base,
        widget: "receipt",
        outcome,
        ...(outcome === "connected" && boundServerOf(row, names)?.toolsUnavailable
          ? { toolsUnavailable: true }
          : {}),
        // Nobody named the account, so the receipt says which one was connected. Never stored as the person's words.
        label:
          row.label ??
          (outcome === "connected" && row.accountId ? (names.accounts.get(row.accountId) ?? null) : null),
        audience: outcome === "asked_admin" ? null : line(shown),
        providerLabel: mismatch ? row.providerLabel : null,
        undo:
          undoable && row.undoHash && until && Date.parse(until) > now
            ? { until, undoHash: row.undoHash }
            : null,
        connectAgain: outcome === "disconnected" || (outcome === "undone" && row.intent === "connect"),
      };
    }
  }
}

/**
 * The `connect` view of `row` as `viewerId` sees it, checked against the contract (null when the row lacks what its
 * widget needs). The asker gets the widget's full state; anyone else the reader view (`names.people` names the asker,
 * "Former member" once they are gone). Pure: names and counts come from `connectNamesOf`.
 */
export function viewOf(
  row: AnyConnectRequestRow,
  viewerId: string,
  names: ConnectNames,
  now = Date.now(),
): ConnectCardView | null {
  const view =
    viewerId === row.askerUserId
      ? askerViewOfRow(row, names, now)
      : readerViewOf(
          {
            widget: row.widget,
            state: row.state,
            service: row.service,
            expiresAt: row.widget === "receipt" ? null : isoOf(row.expiresAt),
            outcome: row.outcome === "has_api" ? undefined : (row.outcome ?? undefined),
            change: changeKindOf(row.change),
          },
          names.people.get(row.askerUserId) ?? FORMER_MEMBER_NAME,
          now,
          row.updatedAt,
        );
  if (view === null) return null;
  const checked = ConnectCardView.safeParse(view);
  return checked.success ? checked.data : null;
}

/**
 * The label of the asker's other account of this server connected in the last 10 minutes (UI-SPEC W2 hint): their own
 * account, or (07.41-18) a shared account they connected for a team, people or the company.
 */
async function previousLabelOf(tx: Tx, row: AnyConnectRequestRow): Promise<string | null> {
  if (!row.serverId) return null;
  const [prev] = await tx
    .select({ label: connectorAccounts.label })
    .from(connectorAccounts)
    .where(
      and(
        eq(connectorAccounts.serverId, row.serverId),
        or(
          and(eq(connectorAccounts.custody, "member"), eq(connectorAccounts.ownerUserId, row.askerUserId)),
          and(eq(connectorAccounts.custody, "org"), eq(connectorAccounts.createdBy, row.askerUserId)),
        ),
        eq(connectorAccounts.status, "connected"),
        sql`${connectorAccounts.connectedAt} > now() - ${PREVIOUS_LABEL_WINDOW}::interval`,
        ...(row.label ? [ne(connectorAccounts.label, row.label)] : []),
      ),
    )
    .orderBy(desc(connectorAccounts.connectedAt))
    .limit(1);
  return prev ? prev.label.slice(0, 60) : null;
}

const uuidArray = (ids: readonly string[]) =>
  sql`array[${sql.join(
    ids.map((id) => sql`${id}::uuid`),
    sql`, `,
  )}]::uuid[]`;

/**
 * The names and counts the views of `rows` need (T-07.41-06-02), read in the caller's tenant transaction as the viewer:
 * unit and bot names, active members' names (a deleted unit or a deactivated member is simply absent, and reads "Former
 * team" / "Former member"), how many active people each audience reaches (a team counts its members and those of the
 * teams below it), the same-service hint of sign-in cards and the newer card of superseded ones (the asker's own rows).
 */
export async function connectNamesOf(
  tx: Tx,
  core: Core,
  rows: readonly AnyConnectRequestRow[],
): Promise<ConnectNames> {
  const audiences: ConnectorAccountAudience[] = [];
  for (const row of rows) {
    const audience = storedAudienceOf(row.audience);
    if (audience) audiences.push(audience);
    // A confirmation names the change's audiences; a grant or revoke receipt names its target (`viewOf`).
    if (row.widget === "confirm" || row.widget === "receipt") {
      const change = ConnectStoredChange.safeParse(row.change);
      if (change.success)
        audiences.push(
          change.data.target,
          change.data.before,
          ...(change.data.after ? [change.data.after] : []),
        );
    }
  }
  const unitIds = [...new Set(audiences.flatMap((a) => (a.kind === "units" ? a.unitIds : [])))];
  const userIds = [
    ...new Set([
      ...audiences.flatMap((a) => (a.kind === "people" ? a.userIds : [])),
      ...rows.map((r) => r.askerUserId),
    ]),
  ];
  const botIds = [...new Set(audiences.flatMap((a) => (a.kind === "bot" ? [a.agentId] : [])))];

  const units = new Map(
    unitIds.length === 0
      ? []
      : (
          await tx
            .select({ id: orgUnits.id, name: orgUnits.name })
            .from(orgUnits)
            .where(inArray(orgUnits.id, unitIds))
        ).map((u) => [u.id, u.name]),
  );
  const people = new Map(
    userIds.length === 0
      ? []
      : (
          await tx
            .select({ id: orgMembers.userId, name: orgMembers.displayName })
            .from(orgMembers)
            .where(and(inArray(orgMembers.userId, userIds), isNull(orgMembers.deactivatedAt)))
        ).map((m) => [m.id, m.name]),
  );
  const bots = new Map(
    botIds.length === 0
      ? []
      : (
          await tx.select({ id: agents.id, name: agents.name }).from(agents).where(inArray(agents.id, botIds))
        ).map((b) => [b.id, b.name]),
  );

  const counts = new Map<string, number>();
  for (const audience of audiences) {
    const key = connectAudienceKey(audience);
    if (counts.has(key)) continue;
    if (audience.kind === "company") {
      const [r] = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(orgMembers)
        .where(isNull(orgMembers.deactivatedAt));
      counts.set(key, Number(r?.n ?? 0));
    } else if (audience.kind === "units") {
      const [r] = await tx
        .select({ n: sql<number>`count(distinct ${orgMembers.userId})::int` })
        .from(orgMembers)
        .innerJoin(
          unitMemberships,
          and(
            eq(unitMemberships.organizationId, orgMembers.organizationId),
            eq(unitMemberships.userId, orgMembers.userId),
          ),
        )
        .innerJoin(
          orgUnits,
          and(
            eq(orgUnits.organizationId, unitMemberships.organizationId),
            eq(orgUnits.id, unitMemberships.unitId),
          ),
        )
        .where(
          and(isNull(orgMembers.deactivatedAt), sql`${orgUnits.path} && ${uuidArray(audience.unitIds)}`),
        );
      counts.set(key, Number(r?.n ?? 0));
    } else if (audience.kind === "people") {
      counts.set(key, new Set(audience.userIds.filter((id) => people.has(id))).size);
    }
  }

  const previousLabels = new Map<string, string>();
  for (const row of rows) {
    if (row.widget !== "sign_in") continue;
    const label = await previousLabelOf(tx, row);
    if (label) previousLabels.set(row.id, label);
  }

  const newer = [
    ...new Set(rows.flatMap((r) => (r.state === "superseded" && r.supersededBy ? [r.supersededBy] : []))),
  ];
  const cards = new Map<string, string>();
  for (const r of newer.length === 0
    ? []
    : await tx
        .select({ id: connectRequests.id, cardMessageId: connectRequests.cardMessageId })
        .from(connectRequests)
        .where(inArray(connectRequests.id, newer))) {
    if (r.cardMessageId) cards.set(r.id, r.cardMessageId);
  }
  const serverIds = [...new Set(rows.flatMap((r) => (r.serverId ? [r.serverId] : [])))];
  const servers = new Map<string, ConnectBoundServer>(
    serverIds.length === 0
      ? []
      : (
          await tx
            .select({
              id: mcpServers.id,
              name: mcpServers.name,
              url: mcpServers.url,
              status: mcpServers.status,
              authMode: mcpServers.authMode,
              registryName: mcpServers.registryName,
              installOrigin: mcpServers.installOrigin,
            })
            .from(mcpServers)
            .where(inArray(mcpServers.id, serverIds))
        ).map((m) => [
          m.id,
          {
            name: m.name,
            url: m.url,
            toolsUnavailable: m.status === "error",
            authMode: m.authMode,
            registryName: m.registryName,
            installOrigin: m.installOrigin,
            otherWay: core.env.composioBaseUrl !== null,
          },
        ]),
  );
  const unnamed = rows.flatMap((r) =>
    r.widget === "receipt" && r.outcome === "connected" && r.label === null && r.accountId
      ? [r.accountId]
      : [],
  );
  const accounts = new Map(
    unnamed.length === 0
      ? []
      : (
          await tx
            .select({ id: connectorAccounts.id, address: connectorAccounts.accountLabel })
            .from(connectorAccounts)
            .innerJoin(
              connectRequests,
              and(
                eq(connectRequests.accountId, connectorAccounts.id),
                eq(connectRequests.askerUserId, connectorAccounts.ownerUserId),
              ),
            )
            .where(and(inArray(connectorAccounts.id, unnamed), eq(connectorAccounts.audienceKind, "owner")))
        ).flatMap((a) => (a.address && a.address.length <= 60 ? [[a.id, a.address] as const] : [])),
  );
  return { units, people, bots, counts, previousLabels, cards, accounts, servers };
}

/** The `connect` views of `messageIds` as `viewerId` sees them (see the file's comment). */
async function ownerView(
  tx: Tx,
  core: Core,
  perms: PermissionService,
  row: AnyConnectRequestRow,
  viewerId: string,
  names: ConnectNames,
  now = Date.now(),
) {
  if (row.askerUserId !== viewerId || tenantOf(tx).userId !== viewerId) return null;
  if (row.candidate?.draftSha256 && ["secret", "sign_in", "confirm"].includes(row.widget)) {
    const ids = ConnectStoredCandidate.safeParse(row.candidate);
    if (!ids.success) return null;
    const { apiDraftId, apiVersionId, draftSha256 } = ids.data;
    const previewed = async (): Promise<ConnectApiPreview | null> => {
      if (apiDraftId) {
        const draft = await loadApiDraft(tx, apiDraftId);
        if (!draft || draft.connectRequestId !== row.id || draft.draftSha256 !== draftSha256) return null;
        return draft.serverId ? apiEditPreviewOf(tx, draft, { editorUserId: viewerId }, core) : draft.preview;
      }
      const version = row.serverId ? await latestApiVersion(tx, row.serverId) : null;
      if (!version || version.id !== apiVersionId || version.definitionSha256 !== draftSha256) return null;
      const definition = ApiConnectorDefinition.parse(version.definition);
      const warnings = ApiScanFinding.array()
        .parse(version.scan)
        .filter((f) => f.severity === "warn")
        .map((f) => ApiScanWarningCode.parse(f.code));
      const source = version.source as {
        host?: string;
        total?: number;
        scopeNotes?: Record<string, string>;
      } | null;
      return apiPreviewOf(definition, {
        service: definition.name,
        warnings,
        outsideContent: version.outsideContent,
        sourceHost: source?.host,
        total: source?.total,
        scopeNotes: source?.scopeNotes,
      });
    };
    const api = await previewed().catch((err: unknown) => {
      const gone = ["not_editor", "edit_conflict", "api_definition_refused"];
      if (err instanceof HttpError && gone.includes(err.code)) return null;
      throw err;
    });
    if (!api) return null;
    const checked = ConnectCardView.safeParse(askerViewOfRow(row, names, now, api));
    return checked.success ? checked.data : null;
  }
  if (row.wayIn === "advanced" && row.widget === "sign_in" && !(await advancedEnabled(tx, core))) return null;
  if (row.widget !== "turn_on" && row.widget !== "waiting_admin") return viewOf(row, viewerId, names, now);
  const base = {
    requestId: row.id,
    service: row.service,
    language: row.language,
    expiresAt: isoOf(row.expiresAt),
    actionHash: row.actionHash,
  };
  if (row.widget === "waiting_admin") {
    const current = await memberAdvancedView(tx, core, perms, base);
    return current === "ready" ? viewOf({ ...row, widget: "sign_in" }, viewerId, names, now) : current;
  }
  if (row.state === "idle" && (await advancedEnabled(tx, core)))
    return viewOf({ ...row, widget: "sign_in" }, viewerId, names, now);
  return adminTurnOnView(tx, core, perms, base);
}
async function connectViewsOf(
  tx: Tx,
  core: Core,
  perms: PermissionService,
  messageIds: string[],
  viewerId: string,
): Promise<Map<string, ConnectCardView>> {
  const out = new Map<string, ConnectCardView>();
  if (messageIds.length === 0) return out;
  const cards = await tx
    .select({
      messageId: messageCards.messageId,
      fields: messageCards.fields,
      updatedAt: messageCards.updatedAt,
    })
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
    return header ? [{ messageId: c.messageId, header, updatedAt: c.updatedAt }] : [];
  });
  if (parsed.length < cards.length) {
    const unknown = cards.filter((c) => !connectCardHeaderOf(c.fields)).map((c) => c.messageId);
    for (const [id, view] of await adminNoticeViews(tx, core, perms, unknown, viewerId)) out.set(id, view);
  }
  if (parsed.length === 0) return out;
  const now = Date.now();

  const own = parsed.filter((c) => c.header.askerId === viewerId);
  const rows =
    own.length === 0
      ? []
      : chatRequests(
          await tx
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
            ),
        );
  const byId = new Map(rows.map((r) => [r.id, r]));
  const ownNames = rows.length === 0 ? emptyConnectNames() : await connectNamesOf(tx, core, rows);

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

  for (const { messageId, header, updatedAt } of parsed) {
    let view: ConnectCardView | null = null;
    if (header.askerId === viewerId) {
      const row = byId.get(header.requestId);
      if (row && row.cardMessageId === messageId)
        view = await ownerView(tx, core, perms, row, viewerId, ownNames, now);
    } else {
      // The reader cannot read the owner-only row: the view comes from the card's own field.
      const checked = ConnectCardView.safeParse(
        // The card moved to pending when the sign-in started: its own update time dates an abandoned sign-in.
        readerViewOf(header, names.get(header.askerId) ?? FORMER_MEMBER_NAME, now, updatedAt),
      );
      view = checked.success ? checked.data : null;
    }
    if (view) out.set(messageId, view);
  }
  return out;
}

/**
 * What a session's other readers see as the service. A card that asks a question first keeps the person's own words
 * there, so any address among them is left out.
 */
const readerService = (service: string): string =>
  service
    .split(/\s+/u)
    .filter((word) => !word.includes("@") && !word.includes("://"))
    .join(" ") || "…";

/**
 * 07.42-19 (ADR-0117 §6): a session's card as the transaction's user sees it. Its author gets the full view of their
 * request, another reader of the session one line built from `connect_session_cards` alone. Null for everyone else, for
 * an id that is no session's card and for an author who lost the session.
 */
export async function sessionCardView(
  tx: Tx,
  perms: PermissionService,
  requestId: string,
  core: Core,
): Promise<ConnectCardView | null> {
  const { userId } = tenantOf(tx);
  if (!userId) return null;
  const own = await loadDecidableRequest(tx, perms, requestId);
  if (own)
    return isSessionRequest(own)
      ? await ownerView(tx, core, perms, own, userId, await connectNamesOf(tx, core, [own]))
      : null;
  const [card] = await tx
    .select()
    .from(connectSessionCards)
    .where(and(eq(connectSessionCards.requestId, requestId), ne(connectSessionCards.askerUserId, userId)));
  if (!card || !(await readsSession(tx, perms, card.workSessionId))) return null;
  const [asker] = await tx
    .select({ name: orgMembers.displayName })
    .from(orgMembers)
    .where(and(eq(orgMembers.userId, card.askerUserId), isNull(orgMembers.deactivatedAt)));
  const line = readerViewOf(
    {
      widget: card.widget,
      state: card.state,
      service: readerService(card.service),
      expiresAt: card.expiresAt,
      outcome: card.outcome ?? undefined,
      change: card.change ?? undefined,
    },
    asker?.name ?? FORMER_MEMBER_NAME,
    Date.now(),
    card.updatedAt,
  );
  const checked = ConnectCardView.safeParse(line);
  return checked.success ? checked.data : null;
}

/** Registers the `connect` card's per-viewer view (once, at module creation). */
export function registerConnectCardView(core: Core, perms: PermissionService): void {
  core.chatAgent.registerCardView("connect", {
    viewsOf: (tx, messageIds, viewerId) => connectViewsOf(tx, core, perms, messageIds, viewerId),
  });
}
