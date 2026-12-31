import { ConnectorAccountAudience } from "@ocw/contracts";
import { type Tx, tenantOf } from "@ocw/db";
import type { Core } from "../../core";
import { conflict, HttpError } from "../../lib/errors";
import { apiEditAccounts, apiEditHash, closeApiDraft, loadApiDraft } from "../connectors";
import { liveTurn } from "./claim";
import {
  actionHashOf,
  canStageApiDraft,
  expiresAtFor,
  loadConnectRequest,
  transitionConnectRequest,
} from "./connect-requests";
import { postConnectCard, updateConnectCard } from "./connect-view";

function missing(): never {
  throw new HttpError(404, "request_not_found", "Start a new connection request.");
}
export async function postApiDraftCard(
  tx: Tx,
  core: Core,
  { requestId, draftId, addedTo }: { requestId: string; draftId: string; addedTo?: string | undefined },
) {
  const { userId, organizationId } = tenantOf(tx);
  const draft = await loadApiDraft(tx, draftId);
  if (
    !draft ||
    !userId ||
    draft.ownerUserId !== userId ||
    draft.connectRequestId !== requestId ||
    draft.state !== "staged" ||
    !draft.agentId ||
    Date.parse(draft.expiresAt) <= Date.now()
  )
    missing();
  const turn = await liveTurn(tx, core, { agentId: draft.agentId, eventId: draft.eventId }, "update");
  if (!turn || turn.privateKind || turn.userId !== userId || turn.conversationId !== draft.conversationId)
    missing();
  const row = await loadConnectRequest(tx, requestId, { lock: true });
  if (
    !row ||
    row.agentId !== draft.agentId ||
    row.conversationId !== draft.conversationId ||
    row.intent !== "connect" ||
    !canStageApiDraft(row) ||
    row.serverId !== draft.serverId ||
    !row.expiresAt ||
    Date.parse(row.expiresAt) <= Date.now()
  )
    missing();
  const old = row.candidate?.apiDraftId;
  if (row.outcome !== "has_api" && typeof old !== "string") missing();
  if (old === draft.id && row.cardMessageId) return row;
  // Made from a draft that is no longer the one on the card: saving it would lose what came between.
  if (addedTo && old !== addedTo) throw conflict("The draft changed.", "edit_conflict");
  if (typeof old === "string") await closeApiDraft(tx, old, "superseded");
  const audience = ConnectorAccountAudience.parse(row.audience);
  const { auth } = draft.payload;
  const oauth = auth.kind === "oauth_company_app" && auth.flow === "authorization_code";
  const widget = draft.serverId ? "confirm" : oauth ? "sign_in" : "secret";
  const wayIn = draft.serverId ? null : oauth ? "company_app" : "key";
  const { draftSha256, serverId } = draft;
  const accounts = serverId ? await apiEditAccounts(tx, serverId, core) : null;
  const accountIds = accounts ? [...accounts.own, ...accounts.managed.map((r) => r.accountId)].sort() : [];
  const serverAudience = !serverId && audience.kind === "people" ? { kind: "everyone" as const } : null;
  const change = serverId
    ? { kind: "update", draftId, draftSha256, accountIds }
    : serverAudience
      ? { kind: "server_audience", to: serverAudience }
      : null;
  const actionHash = serverId
    ? apiEditHash({ serverId, requestId, draftId, draftSha256, accountIds })
    : actionHashOf({ requestId, serverId, label: row.label, audience, wayIn, draftSha256, serverAudience });
  const moved = await transitionConnectRequest(tx, {
    requestId,
    expectedUpdatedAt: row.updatedAt,
    set: {
      station: 6,
      widget,
      state: "idle",
      wayIn,
      actionHash,
      resultCode: null,
      change,
      outcome: null,
      candidate: { apiDraftId: draftId, draftSha256 },
      expiresAt: expiresAtFor(widget),
    },
  });
  if (!moved) missing();
  if (moved.cardMessageId) await updateConnectCard(tx, core, moved);
  else {
    const result = await postConnectCard(core, {
      organizationId,
      turn,
      request: moved,
      idempotencyKey: "api-draft:" + row.id,
      existing: { tx, row: moved },
    });
    if (!result.posted || !result.messageId) missing();
    moved.cardMessageId = result.messageId;
  }
  await core.audit.record(tx, {
    action: "connector.api_draft_posted",
    resourceType: "connect_request",
    resourceId: requestId,
    metadata: {
      requestId,
      draftId,
      tools: draft.payload.tools.length,
      writes: draft.payload.tools.filter((t) => !t.readOnly).length,
      outsideContent: draft.outsideContent,
    },
  });
  return moved;
}
