import {
  AgentCardConnectorOffer,
  AgentCardConnectorSetup,
  type AgentCardField,
  type ApprovalKindId,
  CELL_MODES,
  CONNECTOR_DIRECTORY,
  type ConnectorAuthMode,
  ConnectorFindCandidate,
  ConnectorOfferActionResponse,
  type ConnectorOfferCandidate,
  type ConnectorOfferState,
  Id,
  isPerMemberMode,
  normalizeConnectorUrl,
  PER_MEMBER_MODES,
  usesOAuthSignIn,
} from "@ocw/contracts";
import {
  agents,
  approvalRequests,
  botToolGrants,
  connectorProposals,
  conversations,
  mcpServers,
  mcpServerTools,
  messageCards,
  messages,
  orgMembers,
  type Tx,
} from "@ocw/db";
import { and, count, desc, eq, inArray, isNotNull } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { markDecided } from "../../authz";
import { type App, authOf, type Core, tenant } from "../../core";
import { sha256Hex } from "../../lib/crypto";
import { conflict, forbidden, HttpError, notFound } from "../../lib/errors";
import { type JobContext, lastAttempt } from "../../lib/jobs";
import { BOT_TURN_KINDS, convTopic, createConversationAccess } from "../chat";
import {
  botConnectionFor,
  type ConnectorProposals,
  connectionStatusFor,
  createConnectorProposal,
  mayConfigureBotAccount,
  withProposer,
} from "../connectors";
import { mcpServerUsable } from "../mcp";
import type { PermissionService } from "../organization";
import { updatePlatformCardNotified } from "./card-followers";
import type { AgentTurnRow } from "./claim";
import { chatRouteOf, connectCard, connectTarget, postConnectorTurnCard } from "./connect-card";
import { hostOf, keysForViewer, ownKeyFor } from "./connector-find";

/**
 * Phase 07.26 (D-25, D-27, D-33, D-34; AGS4-04, AGS4-05): the two platform card kinds of finding and adding a
 * connector in chat.
 *
 * - `registerConnectorCards`: at module creation, the per-viewer card view providers of `connector_offer` and
 *   `connector_setup` (`core.chatAgent.registerCardView`, D-34) and their jobs. 07.26-14 fills the offer's view;
 *   07.26-28 the setup's.
 * - `registerConnectorCardRoutes`: the readers' actions on those cards under `/api/v1` (add, use a key, propose to the
 *   admins through the connectors module's `proposals`), as the signed-in member. Filled by 07.26-28.
 *
 * `proposals` is the connectors module's service (null on a hand-built module without one: no proposal is offered).
 *
 * The offer card's payload (07.26-14 outline deviation): `message_cards` has no payload column, so the server-composed
 * offer is stored in the card's own `fields` under fixed labels: one `offer` field (`{ v: 1, serviceName, variant,
 * selectedIndex, restHost, askerId }`) and one `candidate` field per candidate (a `ConnectorFindCandidate`), each value
 * a compact JSON of at most 500 characters. The card is platform-owned, so no agent can write it;
 * `connectorOfferPayloadOf` reads it back (strict, null on any mismatch) for the view provider here and plan 28's card
 * actions. The web renders only the per-viewer `card.connectorOffer`, never these raw fields. Nothing in them reaches a
 * model: the card's message body is a fixed sentence with our service name, and the asker's key labels are never
 * stored, only computed live for the asker's own view.
 */

const OFFER_LABEL = "offer";
const CANDIDATE_LABEL = "candidate";
/** `AgentCardField.value`'s limit: a candidate whose JSON is longer is dropped before posting. */
const FIELD_VALUE_MAX = 500;
/** The card shows at most 100 characters of a publisher's description (UI-SPEC § 6.1, C1). */
const DESCRIPTION_MAX = 100;
/** `ConnectorOfferCandidate.name`'s limit on the per-viewer view. */
const VIEW_NAME_MAX = 120;
const KEY_LABEL_MAX = 80;

export type ConnectorOfferVariant = "propose" | "add" | "key";

/** What the find composed for one offer card (server-side, before posting). */
export interface ConnectorOfferDraft {
  /** The model's query, for the idempotency key only (hashed; never stored on the card). */
  query: string;
  serviceName: string;
  variant: ConnectorOfferVariant;
  candidates: ConnectorFindCandidate[];
  /** The first "Checked by OCW" candidate; null when every candidate is registry-only (D-61). */
  selectedIndex: number | null;
  /** The directory's REST API host (the key variant's allowed host), when the service has one. */
  restHost: string | null;
}

const OfferHeader = z.strictObject({
  v: z.literal(1),
  serviceName: z.string().min(1).max(80),
  variant: z.enum(["propose", "add", "key"]),
  selectedIndex: z.number().int().nonnegative().nullable(),
  restHost: z.string().min(1).max(253).nullable(),
  askerId: Id,
  /** 07.26-28: the proposal the asker sent from this card (set by the server on a successful Propose). */
  proposalId: Id.optional(),
});

export interface ConnectorOfferPayload {
  serviceName: string;
  variant: ConnectorOfferVariant;
  candidates: ConnectorFindCandidate[];
  selectedIndex: number | null;
  restHost: string | null;
  /** The turn's human: the only reader who may act on the card (D-34). */
  askerId: string;
  /** The proposal sent from this card (07.26-28), or null before any. */
  proposalId: string | null;
}

/** The candidates kept for the card (JSON ≤ 500 characters each, descriptions ≤ 100) and the selection among them. */
function cardCandidates(draft: ConnectorOfferDraft): {
  candidates: ConnectorFindCandidate[];
  selectedIndex: number | null;
} {
  const kept: ConnectorFindCandidate[] = [];
  for (const c of draft.candidates) {
    const trimmed: ConnectorFindCandidate = {
      ...c,
      description: c.description === null ? null : c.description.slice(0, DESCRIPTION_MAX),
    };
    if (JSON.stringify(trimmed).length <= FIELD_VALUE_MAX) kept.push(trimmed);
  }
  // D-61: computed after dropping, so the index always points at a candidate that is on the card.
  const selected = kept.findIndex((c) => c.checked);
  return { candidates: kept, selectedIndex: selected === -1 ? null : selected };
}

/** The card's stored fields: the `offer` header, then one `candidate` per candidate (at most 11 of the 12). */
export function connectorOfferFields(draft: ConnectorOfferDraft, askerId: string): AgentCardField[] {
  const { candidates, selectedIndex } = cardCandidates(draft);
  const header = OfferHeader.parse({
    v: 1,
    serviceName: draft.serviceName,
    variant: draft.variant,
    selectedIndex,
    restHost: draft.restHost,
    askerId,
  });
  return [
    { label: OFFER_LABEL, value: JSON.stringify(header) },
    ...candidates.map((c) => ({ label: CANDIDATE_LABEL, value: JSON.stringify(c) })),
  ];
}

/**
 * The offer stored in a `connector_offer` card's fields (exported for plan 28's card actions). Strict: an unknown
 * label, a second header, a candidate that is not a `ConnectorFindCandidate` or a selection out of range = null.
 */
export function connectorOfferPayloadOf(
  fields: ReadonlyArray<{ label: string; value: string }>,
): ConnectorOfferPayload | null {
  let header: z.infer<typeof OfferHeader> | null = null;
  const candidates: ConnectorFindCandidate[] = [];
  try {
    for (const field of fields) {
      if (field.label === OFFER_LABEL) {
        if (header !== null) return null;
        header = OfferHeader.parse(JSON.parse(field.value));
      } else if (field.label === CANDIDATE_LABEL) {
        candidates.push(ConnectorFindCandidate.parse(JSON.parse(field.value)));
      } else {
        return null;
      }
    }
  } catch {
    return null;
  }
  if (header === null) return null;
  if (header.selectedIndex !== null && header.selectedIndex >= candidates.length) return null;
  return {
    serviceName: header.serviceName,
    variant: header.variant,
    candidates,
    selectedIndex: header.selectedIndex,
    restHost: header.restHost,
    askerId: header.askerId,
    proposalId: header.proposalId ?? null,
  };
}

/** The card's fields with its `offer` header rewritten (07.26-28: the proposal and the chosen candidate), rest untouched. */
function withProposal(
  fields: ReadonlyArray<{ label: string; value: string }>,
  payload: ConnectorOfferPayload,
  p: { proposalId: string; selectedIndex: number },
): AgentCardField[] {
  const header = OfferHeader.parse({
    v: 1,
    serviceName: payload.serviceName,
    variant: payload.variant,
    selectedIndex: p.selectedIndex,
    restHost: payload.restHost,
    askerId: payload.askerId,
    proposalId: p.proposalId,
  });
  return fields.map((f) =>
    f.label === OFFER_LABEL ? { label: OFFER_LABEL, value: JSON.stringify(header) } : f,
  );
}

/** The card's title, pill and body: fixed sentences around our own service name (UI-SPEC § 6.1). */
function offerCopy(serviceName: string, variant: ConnectorOfferVariant): { title: string; summary: string } {
  switch (variant) {
    case "key":
      return {
        title: `${serviceName} works with a key`,
        summary: `${serviceName} works with a key. Add your key, then ask again.`,
      };
    case "add":
      return {
        title: `${serviceName} isn't connected yet`,
        summary: `${serviceName} isn't connected yet. You can add it for the organization.`,
      };
    default:
      return {
        title: `${serviceName} isn't connected yet`,
        summary: `${serviceName} isn't connected yet. Your admins decide what's added.`,
      };
  }
}

/**
 * Posts the offer card for the turn's human in the turn's conversation and thread, as the turn's bot, through chat's
 * agent path (the same membership and confused-deputy checks as any bot post), exactly like `postConnectCard`. One per
 * (turn, query): the idempotency key is `offer:<eventId>:<sha256(normalised query)>`. Never throws: true when the card
 * is on the conversation (a retry of the same find answers true without a second card).
 */
export async function postConnectorOfferCard(
  core: Core,
  p: { organizationId: string; turn: AgentTurnRow; offer: ConnectorOfferDraft },
): Promise<boolean> {
  const { turn, offer } = p;
  if (turn.privateKind) return false;
  try {
    const copy = offerCopy(offer.serviceName, offer.variant);
    const queryKey = sha256Hex(offer.query.normalize("NFKC").trim().toLowerCase().replace(/\s+/gu, " "));
    return await postConnectorTurnCard(core, p.organizationId, turn, {
      agentId: turn.agentId,
      conversationId: turn.conversationId,
      // Flat conversations (DMs, group DMs, AI chats) ignore it; a channel turn answers in the asker's thread.
      threadRootId: turn.messageId,
      body: copy.summary,
      idempotencyKey: `offer:${turn.eventId}:${queryKey}`,
      inReplyToMessageId: turn.messageId,
      onBehalfOfUserId: turn.userId,
      cardPlatformOwned: true,
      card: {
        kind: "connector_offer",
        title: copy.title,
        summary: copy.summary,
        status: "info",
        statusLabel: "Not set up",
        fields: connectorOfferFields(offer, turn.userId),
        actions: [],
      },
      origin: { kind: turn.originKind, refId: turn.originRef, turnEventId: turn.eventId },
    });
  } catch (err) {
    // A code only: the card is a courtesy, the model's result already says what was found.
    core.log.warn(
      { eventId: turn.eventId, code: (err as { code?: string })?.code ?? "error" },
      "connector offer card not posted",
    );
    return false;
  }
}

/** One stored candidate as the card's view shows it (`ConnectorOfferCandidate`: no URL, ids or registry version). */
function viewCandidate(c: ConnectorFindCandidate): ConnectorOfferCandidate {
  return {
    source: c.source,
    name: c.name.slice(0, VIEW_NAME_MAX),
    description: c.description,
    host: c.host,
    auth: c.auth,
    ...(c.docsUrl?.startsWith("https://") ? { docsUrl: c.docsUrl } : {}),
    ...(c.repository ? { repository: c.repository } : {}),
    checked: c.checked,
  };
}

/** The asker's own proposal behind a card, as the asker reads it (proposer-only RLS); null when gone or not theirs. */
async function linkedProposal(
  tx: Tx,
  proposalId: string,
): Promise<{ status: string; reason: string | null; expiresAt: string | Date } | null> {
  const [p] = await tx
    .select({
      status: connectorProposals.status,
      reason: connectorProposals.reason,
      expiresAt: connectorProposals.expiresAt,
    })
    .from(connectorProposals)
    .where(eq(connectorProposals.id, proposalId))
    .limit(1);
  return p ?? null;
}

/** A pending proposal past its expiry reads as expired before the sweep marks it. */
const isPast = (at: string | Date) => new Date(at).getTime() <= Date.now();

/** The offer state a linked proposal gives its asker (D-28); null = no proposal decides it (withdrawn or gone). */
function proposalState(p: {
  status: string;
  expiresAt: string | Date;
}): Extract<ConnectorOfferState, "proposed" | "approved" | "not_approved" | "expired"> | null {
  switch (p.status) {
    case "pending":
      return isPast(p.expiresAt) ? "expired" : "proposed";
    case "approved":
      return "approved";
    case "rejected":
      return "not_approved";
    case "expired":
      return "expired";
    default:
      return null;
  }
}

/** The organization's catalog URLs, normalised (the `added` state compares the card's candidates in memory). */
async function catalogUrlKeys(tx: Tx): Promise<Set<string>> {
  const rows = await tx.select({ url: mcpServers.url }).from(mcpServers).where(isNotNull(mcpServers.url));
  return new Set(rows.flatMap((r) => normalizeConnectorUrl(r.url ?? "") ?? []));
}

/**
 * The asker's live state of one offer (D-25, D-28, D-61): a proposal sent from the card decides it first (proposed,
 * approved, not approved with the admin's reason, expired; a withdrawn one gives the card back); otherwise `added` once
 * one of its candidates is in the catalog, `key_added` (the key variant) once a key of theirs for the REST host is usable
 * by the card's bot, else `ready`. The key shown is a usable one when there is one.
 */
async function askerView(
  tx: Tx,
  perms: PermissionService,
  p: {
    payload: ConnectorOfferPayload;
    agentId: string;
    viewerId: string;
    catalog: () => Promise<Set<string>>;
  },
): Promise<{
  state: ConnectorOfferState;
  reason?: string;
  proposalId?: string;
  key?: { label: string; botAllowed: boolean };
}> {
  const { payload } = p;
  let key: { label: string; botAllowed: boolean } | undefined;
  if (payload.restHost) {
    const matches = await keysForViewer(tx, perms, {
      userId: p.viewerId,
      agentId: p.agentId,
      restHost: payload.restHost,
    });
    const shown = matches.find((k) => k.botAllowed) ?? matches[0];
    if (shown) key = { label: shown.label.slice(0, KEY_LABEL_MAX), botAllowed: shown.botAllowed };
  }
  const withKey = key ? { key } : {};
  if (payload.proposalId) {
    const proposal = await linkedProposal(tx, payload.proposalId);
    const state = proposal ? proposalState(proposal) : null;
    if (proposal && state) {
      return {
        state,
        proposalId: payload.proposalId,
        // The admin's words, plain text only (never interpreted), and only on a refusal.
        ...(state === "not_approved" && proposal.reason ? { reason: proposal.reason.slice(0, 280) } : {}),
        ...withKey,
      };
    }
  }
  if (payload.candidates.length > 0) {
    const catalog = await p.catalog();
    if (payload.candidates.some((c) => c.url !== null && catalog.has(normalizeConnectorUrl(c.url) ?? ""))) {
      return { state: "added", ...withKey };
    }
  }
  if (payload.variant === "key" && key?.botAllowed) return { state: "key_added", ...withKey };
  return { state: "ready", ...withKey };
}

/**
 * The `connector_offer` views of `messageIds` as `viewerId` sees them (D-34): the asker gets the live state of their
 * offer (`askerView`) with their own key for a service with a REST API (label and whether the card's bot may use it,
 * read live); every other reader gets `read_only` without `key`, `reason` or `proposalId`. Read in the viewer's
 * transaction (owner-only RLS on keys and proposals).
 */
async function offerViewsOf(
  tx: Tx,
  perms: PermissionService,
  messageIds: string[],
  viewerId: string,
): Promise<Map<string, AgentCardConnectorOffer>> {
  const out = new Map<string, AgentCardConnectorOffer>();
  if (messageIds.length === 0) return out;
  const rows = await tx
    .select({ messageId: messageCards.messageId, agentId: messageCards.agentId, fields: messageCards.fields })
    .from(messageCards)
    .where(
      and(
        inArray(messageCards.messageId, messageIds),
        eq(messageCards.kind, "connector_offer"),
        eq(messageCards.platformOwned, true),
      ),
    );
  const parsed = rows.flatMap((r) => {
    const payload = connectorOfferPayloadOf(r.fields);
    return payload ? [{ ...r, payload }] : [];
  });
  if (parsed.length === 0) return out;
  const askerIds = [...new Set(parsed.map((r) => r.payload.askerId))];
  const names = new Map(
    (
      await tx
        .select({ userId: orgMembers.userId, displayName: orgMembers.displayName })
        .from(orgMembers)
        .where(inArray(orgMembers.userId, askerIds))
    ).map((m) => [m.userId, m.displayName]),
  );
  let catalog: Promise<Set<string>> | null = null;
  const catalogOnce = () => {
    catalog ??= catalogUrlKeys(tx);
    return catalog;
  };
  for (const r of parsed) {
    const { payload } = r;
    const live =
      payload.askerId === viewerId
        ? await askerView(tx, perms, { payload, agentId: r.agentId, viewerId, catalog: catalogOnce })
        : { state: "read_only" as const };
    const askerName = names.get(payload.askerId);
    const view = AgentCardConnectorOffer.safeParse({
      serviceName: payload.serviceName,
      variant: payload.variant,
      candidates: payload.candidates.map(viewCandidate),
      selectedIndex: payload.selectedIndex,
      ...live,
      askerName: askerName ? askerName.slice(0, 120) : null,
    });
    if (view.success) out.set(r.messageId, view.data);
  }
  return out;
}

// ---------------------------------------------------------------- the asker's actions (07.26-28)

const CARD_NOT_FOUND = "Card not found";
const NOT_CARD_ASKER = "Only the person who asked can act on this card.";
const NOT_DECIDABLE = "This card can't do that";
/** Card actions per member and minute (a propose writes a proposal and notices every admin). */
const OFFER_ACTIONS_PER_MINUTE = 20;
/** `ConnectorFindOffer.candidates`' bound: an index past it can never name a stored candidate. */
const CandidateIndex = z.number().int().min(0).max(19);

/**
 * `POST /api/v1/cards/:messageId/connector-offer`'s body (T-0726-28-T): only the act, the candidate's index and the
 * asker's note. Strict: a URL, a name or any other key is a 400; the server reads everything else from the card it
 * stored.
 */
export const ConnectorOfferActionRequest = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("propose"),
    candidate: CandidateIndex,
    note: z.string().trim().max(280).optional(),
  }),
  z.strictObject({ action: z.literal("add"), candidate: CandidateIndex }),
  z.strictObject({ action: z.literal("key") }),
]);
export type ConnectorOfferActionRequest = z.infer<typeof ConnectorOfferActionRequest>;

const cardNotFound = () => notFound(CARD_NOT_FOUND, "card_not_found");
const notDecidable = () => conflict(NOT_DECIDABLE, "card_not_decidable");

/** The member sign-in (OAuth) mode and the member key mode, asked of the contract's predicates (never a raw literal). */
const MEMBER_OAUTH_MODE = PER_MEMBER_MODES.find((m) => usesOAuthSignIn(m));
const MEMBER_KEY_MODE = PER_MEMBER_MODES.find((m) => !usesOAuthSignIn(m));
/** The organization-headers mode (rendered in the cell): a registry server with a key, the admin types the header. */
const ORG_HEADERS_MODE = CELL_MODES[0];

/**
 * The MCP server dialog's auth mode for a candidate (UI-SPEC § 6.2): sign-in → each member's own sign-in; a directory
 * server with a key → each member's own key; a registry server with a key → the organization's headers; otherwise the
 * dialog's own default.
 */
function prefillMode(c: ConnectorFindCandidate): ConnectorAuthMode | undefined {
  if (c.auth === "oauth") return MEMBER_OAUTH_MODE;
  if (c.auth === "key") return c.source === "directory" ? MEMBER_KEY_MODE : ORG_HEADERS_MODE;
  return undefined;
}

/** The dialog's name: our directory's name, or the registry name's last segment title-cased (UI-SPEC § 6.2). */
function prefillName(c: ConnectorFindCandidate): string {
  if (c.source !== "registry") return c.name.slice(0, 80);
  const last = c.name.split("/").at(-1) ?? c.name;
  const words = last.split(/[-_.]+/u).filter((w) => w.length > 0);
  const titled = words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
  return (titled || c.name).slice(0, 80);
}

/** The directory's REST entry for a host (its header and scheme, D-25 step 4). */
function restEntryOf(host: string) {
  return CONNECTOR_DIRECTORY.find((e) => e.kind === "rest" && hostOf(e.url) === host) ?? null;
}

/** A candidate the asker may propose or add: one of the card's MCP servers (never a catalog or key row). */
function serverCandidate(payload: ConnectorOfferPayload, index: number): ConnectorFindCandidate {
  const c = payload.candidates[index];
  if (!c || (c.source !== "directory" && c.source !== "registry") || !c.url) throw notDecidable();
  return c;
}

export function registerConnectorCardRoutes(
  app: App,
  core: Core,
  deps: { perms: PermissionService; proposals: ConnectorProposals | null },
): void {
  const { perms } = deps;
  const access = createConversationAccess(core);

  /**
   * The asker's act on their offer card (D-25, D-27, D-34, D-61), decided in the handler in one tenant transaction as
   * the caller: the card row locked; missing, unreadable, another organization's or not a platform-owned
   * `connector_offer` = 404 `card_not_found` (hidden = missing); a reader who is not the asker = 403 `not_card_asker`;
   * a variant or candidate that cannot do this act = 409 `card_not_decidable`; the grain of the act is decided again now
   * (`connector.connect` to propose, `mcp.manage` to add). The URL, the names and the directory id come from the card.
   * The agent-channel module mounts at the root: the person's routes live under /api/v1 (as the find's).
   */
  app.register(
    async (raw) => {
      // Child scopes lose the Zod type provider in their inferred type; restore it.
      const scope = raw as unknown as App;
      scope.post(
        "/cards/:messageId/connector-offer",
        {
          config: {
            authz: "user" as const,
            rateLimit: {
              max: OFFER_ACTIONS_PER_MINUTE,
              timeWindow: "1 minute",
              hook: "preHandler" as const,
              keyGenerator: (r: FastifyRequest) => `connector-offer:${r.auth?.userId ?? r.ip}`,
            },
          },
          onRequest: core.identity.requireUser,
          logLevel: "info",
          schema: {
            tags: ["chat"],
            params: z.object({ messageId: Id }),
            body: ConnectorOfferActionRequest,
            response: { 200: ConnectorOfferActionResponse },
          },
        },
        async (req): Promise<ConnectorOfferActionResponse> => {
          const userId = authOf(req).userId;
          const body = req.body;
          return core.db.withTenant(tenant(req), async (tx) => {
            const [card] = await tx
              .select()
              .from(messageCards)
              .where(eq(messageCards.messageId, req.params.messageId))
              .limit(1)
              .for("update");
            if (card?.kind !== "connector_offer" || !card.platformOwned) throw cardNotFound();
            try {
              await access.readable(req, tx, card.conversationId, {
                kinds: BOT_TURN_KINDS,
                notFoundMessage: CARD_NOT_FOUND,
              });
            } catch (err) {
              if (err instanceof HttpError && err.statusCode === 404) throw cardNotFound();
              throw err;
            }
            const [message] = await tx
              .select({ deletedAt: messages.deletedAt })
              .from(messages)
              .where(eq(messages.id, card.messageId))
              .limit(1);
            if (!message || message.deletedAt) throw cardNotFound();
            markDecided(req);
            const payload = connectorOfferPayloadOf(card.fields);
            if (!payload) throw notDecidable();
            if (payload.askerId !== userId) throw forbidden(NOT_CARD_ASKER, "not_card_asker");

            switch (body.action) {
              case "propose": {
                if (payload.variant !== "propose" || !deps.proposals) throw notDecidable();
                const candidate = serverCandidate(payload, body.candidate);
                // A card proposes again only once its proposal no longer stands (expired or withdrawn).
                if (payload.proposalId) {
                  const linked = await linkedProposal(tx, payload.proposalId);
                  const state = linked ? proposalState(linked) : null;
                  if (state !== null && state !== "expired") throw notDecidable();
                }
                await perms.assertCan(req, tx, "connector.connect");
                // Stream lock order (07.5-16): the conversation first (the card's update), then the proposal's `user:`
                // streams in ascending order (`createConnectorProposal` locks them).
                await core.realtime.lockStreams(tx, [convTopic(card.conversationId)]);
                const proposal = await createConnectorProposal(core, tx, {
                  proposerUserId: userId,
                  url: candidate.url ?? "",
                  note: body.note ?? null,
                  source: candidate.source === "directory" ? "directory" : "registry",
                  registryName: candidate.registryName,
                  registryVersion: candidate.registryVersion,
                  directoryId: candidate.directoryId,
                  conversationId: card.conversationId,
                  agentId: card.agentId,
                });
                await updatePlatformCardNotified(tx, core, {
                  messageId: card.messageId,
                  fields: withProposal(card.fields, payload, {
                    proposalId: proposal.id,
                    selectedIndex: body.candidate,
                  }),
                });
                return { kind: "proposed", proposal };
              }
              case "add": {
                if (payload.variant !== "add") throw notDecidable();
                const candidate = serverCandidate(payload, body.candidate);
                await perms.assertCan(req, tx, "mcp.manage");
                const authMode = prefillMode(candidate);
                return {
                  kind: "mcp_prefill",
                  prefill: {
                    name: prefillName(candidate),
                    url: candidate.url ?? "",
                    transport: candidate.transport ?? "streamable-http",
                    ...(authMode ? { authMode } : {}),
                  },
                };
              }
              case "key": {
                if (payload.variant !== "key" || !payload.restHost) throw notDecidable();
                const own = await ownKeyFor(tx, { userId, restHost: payload.restHost });
                if (own) return { kind: "vault_item", itemId: own.id };
                const entry = restEntryOf(payload.restHost);
                return {
                  kind: "vault_prefill",
                  prefill: {
                    name: `${payload.serviceName} API`.slice(0, 80),
                    hosts: [payload.restHost],
                    header: entry?.header ?? "Authorization",
                    scheme: entry?.scheme ?? "bearer",
                    agentIds: [card.agentId],
                  },
                };
              }
            }
          });
        },
      );
    },
    { prefix: "/api/v1" },
  );
}

// ---------------------------------------------------------------- an approved proposal comes back (D-28)

const CONNECTOR_ADD: ApprovalKindId = "connector.add";
/** How many of a conversation's newest offer cards of one bot the worker looks through for the proposal's card. */
const OFFER_LOOKBACK = 50;

/**
 * `connector_proposal.approved { organizationId, proposalId }` (ids only, D-28): when the admin approved a proposal sent
 * from an offer card in a per-member mode, the unchanged Connect card is posted once in the chat (and thread) the
 * proposer proposed from, as the bot that answered them, on their behalf (the chat path's membership and confused-deputy
 * checks run as for any bot post). The proposer is learned from the proposal's `connector.add` request, never from the
 * payload; nothing is posted for a proposal without a chat, a server in an organization-credential mode (nothing to
 * connect), a proposer already connected, or a card that is gone. One card per proposal (the post's idempotency key
 * names the proposal). A refusal is final; any other failure retries until the job's last attempt, which never throws.
 * Logs carry ids and codes only.
 */
export async function postApprovedConnectCard(
  core: Core,
  data: { organizationId: string; proposalId: string },
  ctx?: Pick<JobContext, "retryCount" | "retryLimit">,
): Promise<void> {
  const { organizationId, proposalId } = data;
  const found = await core.db.withTenant({ organizationId, userId: null }, async (tx) => {
    const [request] = await tx
      .select({ proposer: approvalRequests.requestedForUserId })
      .from(approvalRequests)
      .where(and(eq(approvalRequests.kind, CONNECTOR_ADD), eq(approvalRequests.resourceId, proposalId)))
      .limit(1);
    const proposer = request?.proposer;
    if (!proposer) return null;
    return withProposer(tx, proposer, async () => {
      const [p] = await tx
        .select()
        .from(connectorProposals)
        .where(and(eq(connectorProposals.id, proposalId), eq(connectorProposals.proposerUserId, proposer)))
        .limit(1);
      if (p?.status !== "approved" || !p.serverId || !p.conversationId || !p.agentId) return null;
      const [server] = await tx
        .select({ id: mcpServers.id, name: mcpServers.name, authMode: mcpServers.authMode })
        .from(mcpServers)
        .where(eq(mcpServers.id, p.serverId))
        .limit(1);
      if (!server || !isPerMemberMode(server.authMode) || !(await mcpServerUsable(tx, server.id, proposer)))
        return null;
      const status = (await connectionStatusFor(tx, proposer, [server.id])).get(server.id) ?? "not_connected";
      if (status === "connected") return null;
      const offers = await tx
        .select({ messageId: messageCards.messageId, fields: messageCards.fields })
        .from(messageCards)
        .where(
          and(
            eq(messageCards.conversationId, p.conversationId),
            eq(messageCards.agentId, p.agentId),
            eq(messageCards.kind, "connector_offer"),
            eq(messageCards.platformOwned, true),
          ),
        )
        .orderBy(desc(messageCards.createdAt))
        .limit(OFFER_LOOKBACK);
      const offer = offers.find((o) => connectorOfferPayloadOf(o.fields)?.proposalId === proposalId);
      if (!offer) return { missing: true as const };
      const [message] = await tx
        .select({ threadId: messages.threadId, deletedAt: messages.deletedAt })
        .from(messages)
        .where(eq(messages.id, offer.messageId))
        .limit(1);
      const [conv] = await tx
        .select({
          kind: conversations.kind,
          parentConversationId: conversations.parentConversationId,
          rootMessageId: conversations.rootMessageId,
        })
        .from(conversations)
        .where(eq(conversations.id, p.conversationId))
        .limit(1);
      const [bot] = await tx
        .select({ name: agents.name })
        .from(agents)
        .where(eq(agents.id, p.agentId))
        .limit(1);
      if (!message || message.deletedAt || !conv || !bot) return { missing: true as const };
      return {
        missing: false as const,
        proposer,
        agentId: p.agentId,
        conversationId: p.conversationId,
        offerMessageId: offer.messageId,
        threadId: message.threadId,
        conv,
        botName: bot.name,
        server,
        reason: status === "needs_reconnect" ? ("needs_reconnect" as const) : ("not_connected" as const),
      };
    });
  });
  if (!found) return;
  if (found.missing) {
    core.log.info({ proposalId, code: "offer_card_missing" }, "approved proposal: no card to answer");
    return;
  }
  const route = chatRouteOf({
    kind: found.conv.kind,
    conversationId: found.conversationId,
    parentConversationId: found.conv.parentConversationId,
    rootMessageId: found.conv.rootMessageId,
    messageId: found.offerMessageId,
    messageThreadId: found.threadId,
  });
  const card = connectCard({
    reason: found.reason,
    botName: found.botName,
    connectorName: found.server.name,
    target: connectTarget(found.server.id, route),
  });
  try {
    await core.chatAgent.postAgentMessage(
      { organizationId, userId: found.proposer },
      {
        agentId: found.agentId,
        conversationId: found.conversationId,
        // Flat conversations ignore it; in a channel the card lands in the offer card's thread.
        threadRootId: found.threadId ?? found.offerMessageId,
        body: card.summary,
        idempotencyKey: `connect:proposal:${proposalId}`,
        inReplyToMessageId: found.offerMessageId,
        onBehalfOfUserId: found.proposer,
        card,
        cardPlatformOwned: true,
      },
    );
  } catch (err) {
    const code = (err as { code?: string })?.code ?? "error";
    core.log.warn({ proposalId, code }, "approved proposal: connect card not posted");
    // A refusal (the bot left, the chat is archived, the proposer can no longer read it) will not change on a retry.
    const final = err instanceof HttpError && err.statusCode < 500;
    if (!final && !lastAttempt(ctx)) throw err;
  }
}

// ---------------------------------------------------------------- the Set up card (D-33, 07.26-28)

const SETUP_LABEL = "setup";
const SetupHeader = z.strictObject({ v: z.literal(1), agentId: Id, serverId: Id });

/** The bot and the server a `connector_setup` card names (ids only). Strict: exactly one `setup` field, else null. */
export function connectorSetupPayloadOf(
  fields: ReadonlyArray<{ label: string; value: string }>,
): { agentId: string; serverId: string } | null {
  const [field] = fields;
  if (fields.length !== 1 || field?.label !== SETUP_LABEL) return null;
  try {
    const header = SetupHeader.parse(JSON.parse(field.value));
    return { agentId: header.agentId, serverId: header.serverId };
  } catch {
    return null;
  }
}

/**
 * Posts the Set up ‹server› for ‹bot› card (D-33, UI-SPEC § 6.7) for the turn's human in the turn's conversation and
 * thread, as the turn's bot, through chat's agent path, like the offer card: server-composed copy around our names, one
 * `setup` field with ids only, status `info`, pill "Not set up"; the web opens the bot's guided sheet from it. One per
 * (turn, server): idempotency key `setup:<eventId>:<serverId>`. Never throws: true when the card is on the
 * conversation.
 */
export async function postConnectorSetupCard(
  core: Core,
  p: { organizationId: string; turn: AgentTurnRow; server: { id: string; name: string } },
): Promise<boolean> {
  const { turn, server } = p;
  if (turn.privateKind) return false;
  try {
    const ctx = { organizationId: p.organizationId, userId: turn.userId };
    const [bot] = await core.db.withTenant(ctx, (tx) =>
      tx.select({ name: agents.name }).from(agents).where(eq(agents.id, turn.agentId)).limit(1),
    );
    if (!bot) return false;
    const summary = `${bot.name} can use ${server.name} with each person's own account, or with one fixed account you connect for everyone who talks to it.`;
    return await postConnectorTurnCard(core, p.organizationId, turn, {
      agentId: turn.agentId,
      conversationId: turn.conversationId,
      // Flat conversations (DMs, group DMs, AI chats) ignore it; a channel turn answers in the asker's thread.
      threadRootId: turn.messageId,
      body: summary,
      idempotencyKey: `setup:${turn.eventId}:${server.id}`,
      inReplyToMessageId: turn.messageId,
      onBehalfOfUserId: turn.userId,
      cardPlatformOwned: true,
      card: {
        kind: "connector_setup",
        title: `Set up ${server.name} for ${bot.name}`.slice(0, 200),
        summary,
        status: "info",
        statusLabel: "Not set up",
        fields: [
          {
            label: SETUP_LABEL,
            value: JSON.stringify(SetupHeader.parse({ v: 1, agentId: turn.agentId, serverId: server.id })),
          },
        ],
        actions: [],
      },
      origin: { kind: turn.originKind, refId: turn.originRef, turnEventId: turn.eventId },
    });
  } catch (err) {
    // A code only: the card is a courtesy, the model's result already says what was found.
    core.log.warn(
      { eventId: turn.eventId, code: (err as { code?: string })?.code ?? "error" },
      "connector setup card not posted",
    );
    return false;
  }
}

/** UI-SPEC § 6.7's words for how members sign in to a per-member server. */
const memberAuthLabel = (mode: ConnectorAuthMode) =>
  usesOAuthSignIn(mode) ? "Member sign-in" : "Member key";

/**
 * The `connector_setup` views of `messageIds` as `viewerId` sees them (D-33, REST only): the payload's bot must be the
 * card's own (else no view, T-0726-28-S); the server must still be a per-member one of the tenant (else no view). The
 * bot's state is read live: `fixed` while its fixed account is connected, `member` when it has no account in use and
 * holds a grant on the server's tools, else `not_set_up`; `canSetUp` is D-30 decided now for this viewer.
 */
async function setupViewsOf(
  tx: Tx,
  perms: PermissionService,
  messageIds: string[],
  viewerId: string,
): Promise<Map<string, AgentCardConnectorSetup>> {
  const out = new Map<string, AgentCardConnectorSetup>();
  if (messageIds.length === 0) return out;
  const rows = await tx
    .select({ messageId: messageCards.messageId, agentId: messageCards.agentId, fields: messageCards.fields })
    .from(messageCards)
    .where(
      and(
        inArray(messageCards.messageId, messageIds),
        eq(messageCards.kind, "connector_setup"),
        eq(messageCards.platformOwned, true),
      ),
    );
  for (const r of rows) {
    const payload = connectorSetupPayloadOf(r.fields);
    if (!payload || payload.agentId !== r.agentId) continue;
    const [server] = await tx
      .select({
        id: mcpServers.id,
        name: mcpServers.name,
        url: mcpServers.url,
        authMode: mcpServers.authMode,
      })
      .from(mcpServers)
      .where(eq(mcpServers.id, payload.serverId))
      .limit(1);
    const host = server ? hostOf(server.url) : null;
    if (!server || !host || !isPerMemberMode(server.authMode)) continue;
    const [tools] = await tx
      .select({ n: count() })
      .from(mcpServerTools)
      .where(eq(mcpServerTools.serverId, server.id));
    const account = await botConnectionFor(tx, payload.agentId, server.id);
    let state: AgentCardConnectorSetup["state"] = "not_set_up";
    if (account?.status === "connected") state = "fixed";
    else if (!account) {
      const [grants] = await tx
        .select({ n: count() })
        .from(botToolGrants)
        .where(
          and(
            eq(botToolGrants.agentId, payload.agentId),
            eq(botToolGrants.sourceKind, "mcp"),
            eq(botToolGrants.sourceId, server.id),
          ),
        );
      if (Number(grants?.n ?? 0) > 0) state = "member";
    }
    const may = await mayConfigureBotAccount(tx, perms, { userId: viewerId, agentId: payload.agentId });
    const view = AgentCardConnectorSetup.safeParse({
      agentId: payload.agentId,
      serverId: server.id,
      serverName: server.name.slice(0, 120),
      host,
      authLabel: memberAuthLabel(server.authMode),
      toolCount: Number(tools?.n ?? 0),
      state,
      canSetUp: may === "allowed",
    });
    if (view.success) out.set(r.messageId, view.data);
  }
  return out;
}

export function registerConnectorCards(
  core: Core,
  deps: { perms: PermissionService; proposals: ConnectorProposals | null },
): void {
  core.chatAgent.registerCardView("connector_offer", {
    viewsOf: (tx, messageIds, viewerId) => offerViewsOf(tx, deps.perms, messageIds, viewerId),
  });
  core.chatAgent.registerCardView("connector_setup", {
    viewsOf: (tx, messageIds, viewerId) => setupViewsOf(tx, deps.perms, messageIds, viewerId),
  });
  core.jobs.work("connector_proposal.approved", (data, ctx) => postApprovedConnectCard(core, data, ctx));
}
