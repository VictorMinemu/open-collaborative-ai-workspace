import { randomUUID } from "node:crypto";
import {
  AgentChannelApiDraft,
  AgentChannelApiDraftResponse,
  API_DRAFT_FLAGS,
  API_DRAFT_LIMITS,
  ApiConnectorDefinition,
  ApiDraftRefusal,
  BUILTIN_TOOLS,
  isApiConnector,
} from "@ocw/contracts";
import { agentToolCalls, agentTurns, mcpServers, type Tx, tenantOf } from "@ocw/db";
import { and, eq, sql } from "drizzle-orm";
import type { App, Core } from "../../core";
import { sha256Hex } from "../../lib/crypto";
import { HttpError, notFound } from "../../lib/errors";
import {
  latestApiVersion,
  loadApiDraft,
  mayEditApiConnector,
  pendingApiEdit,
  stageApiDraft,
} from "../connectors";
import { fetchOpenApiDocument, referredFiles, withDocumentRoom } from "./api-draft/openapi-fetch";
import { draftRefusal, openApiCandidate, openApiIndex } from "./api-draft/openapi-parse";
import { postApiDraftCard } from "./api-draft-card";
import { type CellPrincipal, cellOf } from "./auth";
import { type AgentTurnRow, auditUnknownTurn, claimToolCall, finishToolCall, liveTurn } from "./claim";
import { canStageApiDraft, createConnectRequest, expiresAtFor, loadConnectRequest } from "./connect-requests";

const tool = BUILTIN_TOOLS.apiDraft;
type Edit = {
  serverId: string;
  name: string;
  version: NonNullable<Awaited<ReturnType<typeof latestApiVersion>>>;
};
type Claim = { turn: AgentTurnRow; edit: Edit | null; callId: string };
const modeOf = ({ source }: AgentChannelApiDraft) => (source.kind === "openapi" ? source.mode : source.kind);
async function claimDraft(
  tx: Tx,
  core: Core,
  cell: CellPrincipal,
  body: AgentChannelApiDraft,
): Promise<Claim | ApiDraftRefusal | null> {
  const turn = await liveTurn(tx, core, body, "update");
  if (!turn || turn.privateKind) return null;
  const { eventId, userId } = turn;
  const mode = modeOf(body);
  const metadata = {
    eventId,
    mode,
    ...(body.source.kind === "openapi" ? { host: new URL(body.source.url).hostname } : {}),
  };
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"ocw:api-draft:user:" + userId}))`);
  let reason: ApiDraftRefusal | null = turn.tools.includes(tool) ? null : "not_in_turn";
  let edit: Edit | null = null;
  if (!reason && body.request) {
    const row = await loadConnectRequest(tx, body.request);
    if (
      !row ||
      row.intent !== "connect" ||
      row.conversationId !== turn.conversationId ||
      row.agentId !== turn.agentId ||
      row.serverId ||
      (!row.candidate?.apiDraftId && row.outcome !== "has_api") ||
      !canStageApiDraft(row) ||
      !row.expiresAt ||
      Date.parse(row.expiresAt) <= Date.now()
    )
      reason = "request_not_found";
  } else if (!reason && body.connector) {
    const [server] = await tx.select().from(mcpServers).where(eq(mcpServers.safeName, body.connector));
    if (
      server &&
      isApiConnector(server.transport) &&
      (await mayEditApiConnector(tx, { userId, serverId: server.id }, core))
    ) {
      const version = await latestApiVersion(tx, server.id);
      if (version) edit = { serverId: server.id, name: server.name, version };
    }
    if (!edit) reason = "not_editor";
  }
  if (!reason) {
    const calls = await tx
      .select({ mode: agentToolCalls.target })
      .from(agentToolCalls)
      .where(
        and(
          eq(agentToolCalls.eventId, eventId),
          eq(agentToolCalls.tool, tool),
          eq(agentToolCalls.decision, "allowed"),
        ),
      );
    if (
      calls.length >= API_DRAFT_LIMITS.callsPerTurn ||
      (mode === "index" &&
        calls.filter((r) => r.mode === "index").length >= API_DRAFT_LIMITS.indexCallsPerTurn)
    )
      reason = "api_draft_turn_limit";
  }
  const claim = await claimToolCall(tx, core, {
    cell,
    turn,
    tool,
    flags: API_DRAFT_FLAGS,
    web: false,
    sourceKind: "builtin",
    sourceId: null,
    target: mode,
    reason,
    ownTurnCap: true,
    metadata,
    ...(turn.tainted ? { outsideContent: true } : {}),
  });
  if (!claim.allowed) return reason ?? "not_in_turn";
  return { turn, edit, callId: claim.callId };
}

type Base = {
  definition: ApiConnectorDefinition;
  source: {
    host?: string | null;
    total?: number;
    read?: string[];
    scopeNotes?: Record<string, string>;
  } | null;
  /** The draft on the card it is added to; a saved version otherwise. */
  draftId?: string;
  requestId?: string | null;
};
/** What an addition starts from: the draft this person has on the card, else the connection's current version. */
async function baseOf(
  tx: Tx,
  {
    request,
    edit,
    conversationId,
  }: { request: string | undefined; edit: Edit | null; conversationId: string },
): Promise<Base | null> {
  if (edit) {
    const { serverId, version } = edit;
    const pending = await pendingApiEdit(tx, { serverId, baseVersionId: version.id, conversationId });
    if (pending) return ofDraft(pending);
    return {
      definition: ApiConnectorDefinition.parse(version.definition),
      source: version.source as Base["source"],
    };
  }
  const draftId = request && (await loadConnectRequest(tx, request))?.candidate?.apiDraftId;
  const draft = typeof draftId === "string" ? await loadApiDraft(tx, draftId) : null;
  // Nothing drafted yet: the first part is a connection like any other.
  return draft?.state === "staged" && draft.ownerUserId === tenantOf(tx).userId ? ofDraft(draft) : null;
}
const ofDraft = (draft: NonNullable<Awaited<ReturnType<typeof loadApiDraft>>>): Base => ({
  definition: draft.payload,
  source: draft.source,
  draftId: draft.id,
  requestId: draft.connectRequestId,
});

type Candidate = Extract<Awaited<ReturnType<typeof openApiCandidate>>, { status: "candidate" }>;
type Read = Pick<Candidate, "dropped" | "signIns" | "scopeNotes" | "added" | "already"> & {
  total: number;
  documents: string[];
};
/** How much there is in every document the connection was made from: a part is never told as the whole. */
function readOf(url: string, { total, ...parsed }: Candidate, base: Base | null): Read {
  const { dropped, signIns, scopeNotes, added, already } = parsed;
  const document = sha256Hex(url).slice(0, 16);
  const before = base?.source?.read ?? [];
  const known = base ? (base.source?.total ?? base.definition.tools.length) : 0;
  return {
    dropped,
    signIns,
    scopeNotes: { ...scopeNotes, ...base?.source?.scopeNotes },
    added,
    already,
    total: before.includes(document) ? Math.max(known, total) : known + total - already,
    documents: [...new Set([...before, document])].slice(-100),
  };
}

async function produce(
  core: Core,
  { turn, edit }: Claim,
  body: AgentChannelApiDraft,
): Promise<AgentChannelApiDraftResponse> {
  const { source } = body;
  const { organizationId, userId, eventId, conversationId, agentId } = turn;
  const ctx = { organizationId, userId };
  if (source.kind === "current") {
    if (!edit) return draftRefusal("not_editor");
    return {
      status: "current",
      seq: edit.version.seq,
      definition: ApiConnectorDefinition.parse(edit.version.definition),
    };
  }
  let definition: unknown;
  let host: string | null = null;
  let read: Read | null = null;
  const base =
    source.kind === "openapi" && source.mode === "include" && source.add
      ? await core.db.withTenant(ctx, (tx) => baseOf(tx, { request: body.request, edit, conversationId }))
      : null;
  if (source.kind === "openapi") {
    const parsed = await withDocumentRoom(userId, async () => {
      const fetched = await fetchOpenApiDocument(core, source.url);
      if (fetched.status === "refused") return fetched;
      const { bytes } = fetched;
      const specUrl = source.url;
      if (source.mode === "index") return openApiIndex(bytes, { ...source, specUrl });
      const more = referredFiles(core, specUrl, bytes.byteLength);
      const { add: _, ...selection } = source;
      const to = base ? { base: base.definition, widen: !edit } : {};
      return openApiCandidate(bytes, { ...selection, ...to, specUrl }, more);
    });
    if (parsed.status !== "candidate") return parsed;
    definition = parsed.definition;
    read = readOf(source.url, parsed, base);
    // The card names where the documentation is only when all of it is there.
    const { hostname } = new URL(source.url);
    host = !base || base.source?.host === hostname ? hostname : null;
  } else definition = source.definition;
  const requestId = body.request ?? base?.requestId ?? null;
  const staged = await stageApiDraft(core, ctx, {
    eventId,
    conversationId,
    agentId,
    connectRequestId: requestId,
    definition,
    outsideContent: turn.tainted || source.kind === "openapi",
    source:
      source.kind === "openapi"
        ? {
            kind: "openapi",
            host,
            ...(read ? { total: read.total, read: read.documents, scopeNotes: read.scopeNotes } : {}),
          }
        : { kind: "docs", host: null },
    ...(edit
      ? {
          serverId: edit.serverId,
          baseVersionId: edit.version.id,
          createRequest: async (tx: Tx) =>
            (
              await createConnectRequest(tx, {
                id: randomUUID(),
                agentId,
                turnEventId: eventId,
                conversationId,
                threadRootId: turn.messageId,
                intent: "connect",
                service: edit.name,
                station: 3,
                widget: "choice",
                state: "idle",
                outcome: "has_api",
                serverId: edit.serverId,
                language: body.language ?? "en",
                audience: { kind: "owner" },
                expiresAt: expiresAtFor("choice"),
                tainted: turn.tainted,
              })
            ).id,
        }
      : {}),
  });
  const { draftId, preview } = staged;
  await core.db.withTenant(ctx, async (tx) => {
    const request = requestId ?? (await loadApiDraft(tx, draftId))?.connectRequestId;
    if (!request) throw notFound("Missing request", "request_not_found");
    await postApiDraftCard(tx, core, { draftId, requestId: request, addedTo: base?.draftId });
  });
  return staged.status === "same_draft"
    ? { status: "same_draft", draftId }
    : {
        status: "card_posted",
        draftId,
        tools: preview.actions.length,
        warnings: preview.warnings,
        host: preview.host,
        ...(staged.keyUntried ? { keyUntried: true as const } : {}),
        ...(read
          ? {
              total: read.total,
              dropped: read.dropped.slice(0, API_DRAFT_LIMITS.droppedListed),
              droppedCount: read.dropped.length,
              ...(read.signIns.length > 0 ? { signIns: read.signIns } : {}),
              ...(base ? { added: read.added, already: read.already } : {}),
            }
          : {}),
      };
}

function refusalOf(err: unknown) {
  if (!(err instanceof HttpError)) return draftRefusal("api_definition_invalid");
  const code = ApiDraftRefusal.safeParse(err.code);
  if (!code.success) return draftRefusal("api_definition_invalid");
  const result = draftRefusal(code.data);
  if (err.details && (code.data === "api_definition_invalid" || code.data === "api_definition_refused")) {
    const check = AgentChannelApiDraftResponse.safeParse({ ...result, ...err.details });
    if (check.success && check.data.status === "refused") return check.data;
  }
  return result;
}

export function registerApiDraftRoutes(scope: App, core: Core) {
  scope.post(
    "/connectors/api-draft",
    {
      config: { authz: "cell" as const },
      schema: {
        tags: ["agent-channel"],
        security: [{ cellToken: [] as string[] }],
        body: AgentChannelApiDraft,
        response: { 200: AgentChannelApiDraftResponse },
      },
    },
    async (req): Promise<AgentChannelApiDraftResponse> => {
      const cell = cellOf(req);
      const { eventId, agentId } = req.body;
      const { organizationId } = cell;
      const started = Date.now();
      const owner = await core.db.withTenant({ organizationId, userId: null }, async (tx) => {
        const [row] = await tx
          .select({ userId: agentTurns.userId, privateKind: agentTurns.privateKind })
          .from(agentTurns)
          .where(and(eq(agentTurns.eventId, eventId), eq(agentTurns.agentId, agentId)));
        if (row && !row.privateKind) return row.userId;
        await auditUnknownTurn(tx, core, { cell, tool, reason: "unknown_turn", metadata: { eventId } });
        return null;
      });
      if (!owner) throw notFound("Unknown turn", "unknown_turn");
      const ctx = { organizationId, userId: owner };
      const claimed = await core.db.withTenant(ctx, (tx) => claimDraft(tx, core, cell, req.body));
      if (!claimed) throw notFound("Unknown turn", "unknown_turn");
      if (typeof claimed === "string") return draftRefusal(claimed);
      const result = await produce(core, claimed, req.body).catch((err: unknown) => {
        if (!(err instanceof HttpError)) core.log.warn({ eventId }, "API draft failed");
        return refusalOf(err);
      });
      const refused = result.status === "refused";
      await core.db.withTenant(ctx, (tx) =>
        finishToolCall(tx, core, {
          cell,
          callId: claimed.callId,
          status: refused ? "blocked" : "ok",
          durationMs: Date.now() - started,
          metadata: { eventId, mode: modeOf(req.body), outcome: refused ? result.code : result.status },
        }),
      );
      return result;
    },
  );
}
