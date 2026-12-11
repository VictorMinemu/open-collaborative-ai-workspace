import {
  AgentCardConnectorOffer,
  type AgentCardField,
  ConnectorFindCandidate,
  type ConnectorOfferCandidate,
  Id,
} from "@ocw/contracts";
import { messageCards, orgMembers, type Tx } from "@ocw/db";
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import type { App, Core } from "../../core";
import { sha256Hex } from "../../lib/crypto";
import type { ConnectorProposals } from "../connectors";
import type { PermissionService } from "../organization";
import type { AgentTurnRow } from "./claim";
import { keysForViewer } from "./connector-find";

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
});

export interface ConnectorOfferPayload {
  serviceName: string;
  variant: ConnectorOfferVariant;
  candidates: ConnectorFindCandidate[];
  selectedIndex: number | null;
  restHost: string | null;
  /** The turn's human: the only reader who may act on the card (D-34). */
  askerId: string;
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
  };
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
  try {
    const copy = offerCopy(offer.serviceName, offer.variant);
    const queryKey = sha256Hex(offer.query.normalize("NFKC").trim().toLowerCase().replace(/\s+/gu, " "));
    await core.chatAgent.postAgentMessage(
      { organizationId: p.organizationId, userId: turn.userId },
      {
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
      },
    );
    return true;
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

/**
 * The `connector_offer` views of `messageIds` as `viewerId` sees them (D-34): the asker gets `ready` and, for a service
 * with a REST API, their own key whose allowed host matches (label and whether the card's bot may use it, read live);
 * every other reader gets `read_only` without `key`. Read in the viewer's transaction (owner-only RLS on keys).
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
  for (const r of parsed) {
    const { payload } = r;
    const isAsker = payload.askerId === viewerId;
    let key: { label: string; botAllowed: boolean } | undefined;
    if (isAsker && payload.restHost) {
      const [first] = await keysForViewer(tx, perms, {
        userId: viewerId,
        agentId: r.agentId,
        restHost: payload.restHost,
      });
      if (first) key = { label: first.label.slice(0, KEY_LABEL_MAX), botAllowed: first.botAllowed };
    }
    const askerName = names.get(payload.askerId);
    const view = AgentCardConnectorOffer.safeParse({
      serviceName: payload.serviceName,
      variant: payload.variant,
      candidates: payload.candidates.map(viewCandidate),
      selectedIndex: payload.selectedIndex,
      state: isAsker ? "ready" : "read_only",
      ...(key ? { key } : {}),
      askerName: askerName ? askerName.slice(0, 120) : null,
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
}

export function registerConnectorCardRoutes(
  app: App,
  core: Core,
  deps: { perms: PermissionService; proposals: ConnectorProposals | null },
): void {
  // Empty until its plan fills it (07.26-07 seam; the card actions are 07.26-28's).
  void [app, core, deps];
}
