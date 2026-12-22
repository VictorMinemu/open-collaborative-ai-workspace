import { randomUUID } from "node:crypto";
import {
  AgentChannelConnect,
  AgentChannelConnectResponse,
  BUILTIN_TOOLS,
  CONNECT_FLAGS,
  CONNECT_LIMITS,
  CONNECTOR_PROXY_MODES,
  type ConnectOutcome,
  type ConnectorAccountAudience,
  type ConnectRefusal,
  type ConnectWidget,
  connectModelSentence,
  isOrgCredentialMode,
  isPerMemberMode,
  usesOAuthSignIn,
} from "@ocw/contracts";
import { agentToolCalls, agentTurns, connectorAccounts, mcpServers, type Tx } from "@ocw/db";
import { and, asc, count, eq, inArray, sql } from "drizzle-orm";
import type { App, Core } from "../../core";
import { decideAccountAudience, previewWayIn, resolveAccount } from "../connectors";
import { usableMcpServerSql } from "../mcp";
import { createPermissionService, type PermissionService } from "../organization";
import { type CellPrincipal, cellOf } from "./auth";
import {
  type AgentTurnRow,
  auditUnknownTurn,
  cellAuditBase,
  claimToolCall,
  finishToolCall,
  liveTurn,
} from "./claim";
import {
  CONNECT_STATION,
  type ConnectStation,
  type ConnectUnderstood,
  type ConnectWayIn,
  rankCatalog,
  understand,
  wayInOf,
  widensAccess,
} from "./connect-pipeline";
import {
  actionHashOf,
  type ConnectRequestRow,
  loadConnectRequest,
  transitionConnectRequest,
} from "./connect-requests";
import { CONNECT_CARD_TTL_MS, postConnectCard, updateConnectCard } from "./connect-view";

/**
 * Phase 07.41 (D-01, D-02, D-05; CC-10, CC-11; R-03, R-05): `ocw_connect`, the cell route `POST
 * /agent-channel/v1/connect`. The model sends closed words (a service name, an account label, audience words, a
 * language); the API runs D-02's stations itself and posts ONE platform-owned `connect` card; the model reads one
 * closed code plus the service name and label back, never a URL, a host, registry text, a key or a token.
 *
 * The claim order is connector find's (07.26-14):
 * - tx0, user-less: the delivered turn of THIS agent; unknown or another agent's = `not_in_turn`, a private turn =
 *   `private_turn`, a stopped turn = `turn_stopped` (`auditUnknownTurn`, nothing else written).
 * - tx1, as the turn's human: the live turn → the tool on the turn (`tool_not_offered`) → under the advisory locks
 *   `ocw:connect:<agentId>` then `ocw:connect:user:<userId>`, at most `connectPerTurn` allowed calls in this turn and
 *   `connectPerDay` of the asker in 24 hours (`limit_reached`) → the turn's taint read `for update` (R-05: after outside
 *   content only the asker's own account, else `outside_content`) → station 2, the rights (`connector.connect` through
 *   07.40's `decideAccountAudience`; deny = `not_allowed`) → the claim (`CONNECT_FLAGS`). Every refusal is a denied
 *   claim row: no request row and no card exist.
 * - then `advanceConnect`'s stations: 3 (the company catalog, the asker's own account already connected), 4 (the way-in
 *   preview, outside any transaction, through the egress guard) and 6 (the card and its request row, one transaction).
 * - last: `finishToolCall` (counts only) and `connector.connect_requested` (ids and codes only).
 *
 * Until plan 18 decides shared audiences at station 2, every connect is for the asker alone (the card's audience line
 * says "Only you can use it").
 */

const tags = ["agent-channel"];
const bearer = [{ cellToken: [] as string[] }];
const TOOL = BUILTIN_TOOLS.connect;
/** The member custody of 07.40's account model (a member's own account). */
const MEMBER_CUSTODY = "member" as const;
const SHARED_CUSTODY: ReadonlySet<"org"> = new Set(["org"]);

/** What one run of the stations ended with. */
export type ConnectStep =
  | {
      kind: "card";
      widget: ConnectWidget;
      station: ConnectStation;
      requestId: string | null;
      serverId: string | null;
      service: string;
      label: string | null;
    }
  | {
      kind: "outcome";
      outcome: ConnectOutcome;
      station: ConnectStation;
      serverId: string | null;
      service: string;
      label: string | null;
    }
  | { kind: "refused"; code: ConnectRefusal; station: ConnectStation };

/** A catalog server as stations 3 and 4 read it. */
type CatalogServer = typeof mcpServers.$inferSelect;

/** The pipeline's working state between stations. */
interface ConnectDraft {
  organizationId: string;
  /** The turn the request answers (its thread is where the card lives). */
  turn: AgentTurnRow;
  understood: ConnectUnderstood;
  /** The originating turn read outside content (R-05). */
  tainted: boolean;
  /** Station 2's decided audience (stable ids). */
  audience: ConnectorAccountAudience;
  /** The request row when resuming after a person's decision; null on the first run (station 6 creates it). */
  request: ConnectRequestRow | null;
  server: CatalogServer | null;
  wayIn: ConnectWayIn | null;
}

const outcome = (
  draft: ConnectDraft,
  o: ConnectOutcome,
  station: ConnectStation,
  service = draft.server?.name ?? draft.understood.service,
): ConnectStep => ({
  kind: "outcome",
  outcome: o,
  station,
  serverId: draft.server?.id ?? null,
  service: service.slice(0, CONNECT_LIMITS.serviceMax),
  label: draft.understood.label,
});

/**
 * Station 3, the company catalog: the asker's usable, enabled, proxied server named as the service. A member sign-in
 * server goes on to the way in unless the asker's own account (same label, or any when no label was said) is already
 * connected; an organization-held account in the asker's audience is already theirs; a key server waits for plans 15
 * and 21 (the sealed field).
 */
async function findStation(
  tx: Tx,
  draft: ConnectDraft,
): Promise<{ server: CatalogServer } | { step: ConnectStep }> {
  const asker = draft.turn.userId;
  const servers = await tx
    .select()
    .from(mcpServers)
    .where(
      and(
        usableMcpServerSql(asker),
        inArray(mcpServers.authMode, [...CONNECTOR_PROXY_MODES]),
        eq(mcpServers.orgEnabled, true),
      ),
    )
    .orderBy(asc(mcpServers.name), asc(mcpServers.id));
  const hit = rankCatalog(
    servers.map((s) => ({ serverId: s.id, name: s.name, authMode: s.authMode, row: s })),
    draft.understood.serviceKey,
  );
  if (!hit) return { step: outcome(draft, "not_found", CONNECT_STATION.find, draft.understood.service) };
  const server = hit.row;
  const found = { ...draft, server };
  if (isOrgCredentialMode(server.authMode)) {
    const shared = await resolveAccount(tx, {
      server,
      userId: asker,
      custodies: SHARED_CUSTODY,
      readers: { kind: "caller" },
      surface: "bot_turn",
    });
    return {
      step: outcome(
        found,
        "account" in shared ? "already_connected" : "not_available_here",
        CONNECT_STATION.find,
      ),
    };
  }
  if (!isPerMemberMode(server.authMode)) {
    // A server the organization's own headers or an inventory adapter answer: nobody signs in, it is usable already.
    return { step: outcome(found, "already_connected", CONNECT_STATION.find) };
  }
  if (!usesOAuthSignIn(server.authMode)) {
    // The key way in (the sealed field) arrives with plans 15 and 21; until then, not by chat.
    return { step: outcome(found, "has_api_not_yet", CONNECT_STATION.find) };
  }
  const [own] = await tx
    .select({ id: connectorAccounts.id })
    .from(connectorAccounts)
    .where(
      and(
        eq(connectorAccounts.serverId, server.id),
        eq(connectorAccounts.custody, MEMBER_CUSTODY),
        eq(connectorAccounts.ownerUserId, asker),
        eq(connectorAccounts.audienceKind, "owner"),
        eq(connectorAccounts.status, "connected"),
        ...(draft.understood.labelKey ? [eq(connectorAccounts.labelKey, draft.understood.labelKey)] : []),
      ),
    )
    .limit(1);
  if (own) return { step: outcome(found, "already_connected", CONNECT_STATION.find) };
  return { server };
}

/**
 * Runs the stations from `from` on. Each station that reads the database does so in the asker's own transaction; the
 * way-in preview (station 4) runs outside any transaction, through the egress guard. Station 6 posts the sign-in card
 * with its new request row (first run), or moves the existing row and its card on (a resume).
 */
async function runStations(core: Core, draft: ConnectDraft, from: ConnectStation): Promise<ConnectStep> {
  const ctx = { organizationId: draft.organizationId, userId: draft.turn.userId };
  let d = draft;

  if (from <= CONNECT_STATION.find || !d.server) {
    const found = await core.db.withTenant(ctx, (tx) => findStation(tx, d));
    if ("step" in found) return found.step;
    d = { ...d, server: found.server };
  }
  const server = d.server;
  if (!server) return outcome(d, "not_found", CONNECT_STATION.find);

  if (from <= CONNECT_STATION.wayIn || !d.wayIn) {
    const way = wayInOf(await previewWayIn(core, ctx, server.id));
    if ("stop" in way) return outcome(d, way.stop, CONNECT_STATION.wayIn);
    d = { ...d, wayIn: way.wayIn };
  }
  const wayIn = d.wayIn;
  if (!wayIn) return outcome(d, "not_available_here", CONNECT_STATION.wayIn);

  // Station 5 (install) has nothing to do for a server already in the company catalog (plan 15 installs the others).
  // Station 6: the sign-in card, bound to the server, the label, the audience and the way in.
  const expiresAt = new Date(Date.now() + CONNECT_CARD_TTL_MS).toISOString();
  const label = d.understood.label;
  const card = (requestId: string | null): ConnectStep => ({
    kind: "card",
    widget: "sign_in",
    station: CONNECT_STATION.signIn,
    requestId,
    serverId: server.id,
    service: server.name.slice(0, CONNECT_LIMITS.serviceMax),
    label,
  });

  if (d.request) {
    const request = d.request;
    const moved = await core.db.withTenant(ctx, async (tx) => {
      const row = await transitionConnectRequest(tx, {
        requestId: request.id,
        expectedUpdatedAt: request.updatedAt,
        set: {
          station: CONNECT_STATION.signIn,
          widget: "sign_in",
          state: "idle",
          serverId: server.id,
          wayIn,
          audience: d.audience,
          actionHash: actionHashOf({
            requestId: request.id,
            serverId: server.id,
            label,
            audience: d.audience,
            wayIn,
          }),
          expiresAt,
          resultCode: null,
        },
      });
      if (row) await updateConnectCard(tx, core, row);
      return row;
    });
    return moved ? card(moved.id) : { kind: "refused", code: "not_in_turn", station: CONNECT_STATION.signIn };
  }

  const requestId = randomUUID();
  const posted = await postConnectCard(core, {
    organizationId: d.organizationId,
    turn: d.turn,
    // One sign-in card per (turn, server, label): a retry of the same call answers the card already posted.
    idempotencyKey: `${d.turn.eventId}:${server.id}:${d.understood.labelKey ?? ""}`,
    request: {
      id: requestId,
      agentId: d.turn.agentId,
      turnEventId: d.turn.eventId,
      conversationId: d.turn.conversationId,
      threadRootId: d.turn.messageId,
      intent: "connect",
      station: CONNECT_STATION.signIn,
      widget: "sign_in",
      state: "idle",
      service: server.name.slice(0, CONNECT_LIMITS.serviceMax),
      serverId: server.id,
      label,
      audience: d.audience,
      wayIn,
      actionHash: actionHashOf({ requestId, serverId: server.id, label, audience: d.audience, wayIn }),
      tainted: d.tainted,
      language: d.understood.language,
      expiresAt,
    },
  });
  if (!posted.posted) return { kind: "refused", code: "turn_stopped", station: CONNECT_STATION.signIn };
  return card(posted.requestId);
}

/**
 * Resumes a request after a person's decision (plans 05, 15, 18, 20): loads it as its asker (`ctx.userId`; anyone else
 * finds nothing), rebuilds the pipeline's state from the row and runs the stations from `fromStation` on. Station 2 is
 * re-decided as the asker, so a right lost since the card was posted stops the request.
 */
export async function advanceConnect(
  core: Core,
  ctx: { organizationId: string; userId: string },
  requestId: string,
  fromStation: ConnectStation,
): Promise<ConnectStep> {
  const perms = createPermissionService(core);
  const loaded = await core.db.withTenant(ctx, async (tx) => {
    const request = await loadConnectRequest(tx, requestId);
    if (!request) return null;
    const [turn] = await tx.select().from(agentTurns).where(eq(agentTurns.eventId, request.turnEventId));
    if (!turn || turn.userId !== ctx.userId) return null;
    const server = request.serverId
      ? ((await tx.select().from(mcpServers).where(eq(mcpServers.id, request.serverId)))[0] ?? null)
      : null;
    const audience = (request.audience as ConnectorAccountAudience | null) ?? { kind: "owner" };
    const rights = await decideAccountAudience(tx, perms, { kind: "user", userId: ctx.userId }, audience);
    return { request, turn, server, rights };
  });
  if (!loaded) return { kind: "refused", code: "not_in_turn", station: fromStation };
  if (!loaded.rights.allowed)
    return { kind: "refused", code: "not_allowed", station: CONNECT_STATION.rights };
  const { request, turn } = loaded;
  return runStations(
    core,
    {
      organizationId: ctx.organizationId,
      turn,
      understood: understand({
        service: request.service,
        ...(request.label ? { account: request.label } : {}),
        language: request.language,
      }),
      tainted: request.tainted,
      audience: loaded.rights.audience,
      request,
      server: loaded.server,
      wayIn: request.wayIn,
    },
    fromStation,
  );
}

/** A claim refusal's reason as the model's closed code. */
function refusalOfClaim(reason: string | null): ConnectRefusal {
  switch (reason) {
    case "turn_stopped":
      return "turn_stopped";
    case "tainted":
      return "outside_content";
    case "cap_reached":
      return "limit_reached";
    default:
      return "not_in_turn";
  }
}

export function registerConnectRoutes(scope: App, core: Core, deps: { perms: PermissionService }): void {
  scope.post(
    "/connect",
    {
      config: { authz: "cell" as const },
      schema: {
        tags,
        security: bearer,
        body: AgentChannelConnect,
        response: { 200: AgentChannelConnectResponse },
      },
    },
    async (req): Promise<AgentChannelConnectResponse> => {
      const body = req.body;
      const cell = cellOf(req);
      const understood = understand(body);
      const refusal = (code: ConnectRefusal): AgentChannelConnectResponse => ({
        ok: false,
        code,
        sentence: connectModelSentence(understood.language, code, {
          service: understood.service.slice(0, CONNECT_LIMITS.serviceMax),
        }),
      });
      // Ids only: never the service, a label or audience words.
      const metadata: Record<string, unknown> = { eventId: body.eventId };
      const unknownTurn = async (tx: Tx, code: ConnectRefusal): Promise<AgentChannelConnectResponse> => {
        await auditUnknownTurn(tx, core, { cell, tool: TOOL, reason: code, metadata });
        return refusal(code);
      };
      /** A refusal decided on a live turn before the claim: recorded and audited as a denied call. */
      const refuse = async (
        tx: Tx,
        p: { cell: CellPrincipal; turn: AgentTurnRow; code: ConnectRefusal },
      ): Promise<AgentChannelConnectResponse> => {
        await claimToolCall(tx, core, {
          cell: p.cell,
          turn: p.turn,
          tool: TOOL,
          flags: CONNECT_FLAGS,
          web: false,
          sourceKind: "builtin",
          sourceId: null,
          target: null,
          reason: p.code,
          metadata,
        });
        return refusal(p.code);
      };

      // tx0 (no user): the turn of this agent and its human.
      const found = await core.db.withTenant(
        { organizationId: cell.organizationId, userId: null },
        async (tx): Promise<AgentChannelConnectResponse | { userId: string }> => {
          const [turn] = await tx
            .select({
              agentId: agentTurns.agentId,
              userId: agentTurns.userId,
              stoppedAt: agentTurns.stoppedAt,
              privateKind: agentTurns.privateKind,
            })
            .from(agentTurns)
            .where(eq(agentTurns.eventId, body.eventId));
          if (!turn || turn.agentId !== body.agentId) return unknownTurn(tx, "not_in_turn");
          if (turn.privateKind) return unknownTurn(tx, "private_turn");
          if (turn.stoppedAt) return unknownTurn(tx, "turn_stopped");
          return { userId: turn.userId };
        },
      );
      if (!("userId" in found)) return found;
      const ctx = { organizationId: cell.organizationId, userId: found.userId };

      // tx1, as the turn's human: the live turn, the tool, the caps, the taint, the rights and the claim.
      const claimed = await core.db.withTenant(
        ctx,
        async (
          tx,
        ): Promise<
          | AgentChannelConnectResponse
          | { turn: AgentTurnRow; callId: string; tainted: boolean; audience: ConnectorAccountAudience }
        > => {
          const turn = await liveTurn(tx, core, body);
          if (!turn || turn.privateKind) return unknownTurn(tx, "not_in_turn");
          const base = { cell, turn };
          if (!turn.tools.includes(TOOL)) return refuse(tx, { ...base, code: "tool_not_offered" });

          // T-07.41-02-05: one bot's calls, then one asker's, serialise here (always in this order), so the counts below
          // are read under them and two concurrent calls never both pass a cap. Only allowed claims count.
          await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`ocw:connect:${turn.agentId}`}))`);
          await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`ocw:connect:user:${turn.userId}`}))`);
          const allowed = and(eq(agentToolCalls.tool, TOOL), eq(agentToolCalls.decision, "allowed"));
          const [inTurn] = await tx
            .select({ n: count() })
            .from(agentToolCalls)
            .where(and(allowed, eq(agentToolCalls.eventId, turn.eventId)));
          if (Number(inTurn?.n ?? 0) >= CONNECT_LIMITS.connectPerTurn) {
            return refuse(tx, { ...base, code: "limit_reached" });
          }
          const [inDay] = await tx
            .select({ n: count() })
            .from(agentToolCalls)
            .where(
              and(
                allowed,
                eq(agentToolCalls.userId, turn.userId),
                sql`${agentToolCalls.createdAt} > now() - interval '24 hours'`,
              ),
            );
          if (Number(inDay?.n ?? 0) >= CONNECT_LIMITS.connectPerDay) {
            return refuse(tx, { ...base, code: "limit_reached" });
          }

          // R-05: the turn's taint as it stands, under its row lock. After outside content a connect is only ever for
          // the asker's own account; asking for anyone else is refused (it widens access).
          const [fresh] = await tx
            .select({ tainted: agentTurns.tainted })
            .from(agentTurns)
            .where(eq(agentTurns.eventId, turn.eventId))
            .for("update");
          const tainted = fresh?.tainted === true;
          if (tainted && widensAccess(understood.audience))
            return refuse(tx, { ...base, code: "outside_content" });

          // Station 2, the rights: 07.40's rule, as the turn's human. Until plan 18, the asker's own account only.
          const rights = await decideAccountAudience(
            tx,
            deps.perms,
            { kind: "user", userId: turn.userId },
            { kind: "owner" },
          );
          if (!rights.allowed) return refuse(tx, { ...base, code: "not_allowed" });

          const claim = await claimToolCall(tx, core, {
            cell,
            turn,
            tool: TOOL,
            flags: CONNECT_FLAGS,
            web: false,
            sourceKind: "builtin",
            sourceId: null,
            target: null,
            reason: null,
            metadata,
            // R-05: connecting the asker's own account is allowed after outside content; the audit says so.
            ...(tainted ? { outsideContent: true } : {}),
          });
          if (!claim.allowed) return refusal(refusalOfClaim(claim.reason));
          return { turn, callId: claim.callId, tainted, audience: rights.audience };
        },
      );
      if (!("turn" in claimed)) return claimed;
      const { turn } = claimed;

      const started = Date.now();
      const step = await runStations(
        core,
        {
          organizationId: cell.organizationId,
          turn,
          understood,
          tainted: claimed.tainted,
          audience: claimed.audience,
          request: null,
          server: null,
          wayIn: null,
        },
        CONNECT_STATION.find,
      ).catch((err: unknown): ConnectStep => {
        // A code only: the model reads a closed stop, the log never carries the service or a URL.
        req.log.warn(
          { eventId: turn.eventId, code: (err as { code?: string })?.code ?? "error" },
          "connect failed",
        );
        return {
          kind: "outcome",
          outcome: "not_available_here",
          station: CONNECT_STATION.find,
          serverId: null,
          service: understood.service,
          label: understood.label,
        };
      });

      const code = step.kind === "card" ? "card_posted" : step.kind === "outcome" ? step.outcome : step.code;
      await core.db.withTenant(ctx, async (tx) => {
        await finishToolCall(tx, core, {
          cell,
          callId: claimed.callId,
          status: step.kind === "refused" ? "blocked" : "ok",
          durationMs: Date.now() - started,
          metadata: { eventId: turn.eventId, outcome: code, station: step.station },
        });
        await core.audit.record(tx, {
          ...cellAuditBase(cell),
          action: "connector.connect_requested",
          actorKind: "agent",
          actorId: turn.agentId,
          agentId: turn.agentId,
          userId: turn.userId,
          resourceType: "connect_request",
          resourceId: step.kind === "card" && step.requestId ? step.requestId : turn.eventId,
          result: step.kind === "refused" ? "denied" : "success",
          // Ids and codes only (T-07.41-02-06): never the service, a label, a URL or an audience.
          metadata: {
            eventId: turn.eventId,
            requestId: step.kind === "card" ? step.requestId : null,
            serverId: step.kind === "refused" ? null : step.serverId,
            outcome: code,
            station: step.station,
          },
        });
      });

      if (step.kind === "refused") return refusal(step.code);
      const label = step.label ? { label: step.label.slice(0, CONNECT_LIMITS.labelMax) } : {};
      return step.kind === "card"
        ? { ok: true, outcome: "card_posted", service: step.service, ...label, card: step.widget }
        : { ok: true, outcome: step.outcome, service: step.service, ...label };
    },
  );
}
