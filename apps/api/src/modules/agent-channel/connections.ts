import {
  AgentChannelConnections,
  AgentChannelConnectionsResponse,
  BUILTIN_TOOLS,
  CONNECT_LIMITS,
  CONNECTIONS_FLAGS,
  CONNECTOR_PROXY_MODES,
  type ConnectLanguage,
  type ConnectListedAccount,
  type ConnectOutcome,
  type ConnectRefusal,
  type ConnectWidget,
  connectModelSentence,
} from "@ocw/contracts";
import { agentToolCalls, agentTurns, connectorAccounts, mcpServers, type Tx } from "@ocw/db";
import { and, asc, count, eq, inArray, sql } from "drizzle-orm";
import type { App, Core } from "../../core";
import { HttpError } from "../../lib/errors";
import { whoCanUse } from "../connectors";
import { usableMcpServerSql } from "../mcp";
import { orgResource, type PermissionService } from "../organization";
import { type CellPrincipal, cellOf } from "./auth";
import {
  type AgentTurnRow,
  auditUnknownTurn,
  cellAuditBase,
  claimToolCall,
  finishToolCall,
  liveTurn,
} from "./claim";
import { lineOfAccountView } from "./connect-audience";
import { serviceKeyOf, understand } from "./connect-pipeline";

/**
 * Phase 07.41 (D-01, D-03; CC-10, CC-12; R-03, R-05, R-06): `ocw_connections`, the cell route `POST
 * /agent-channel/v1/connections`. People manage who can use a connection by talking, with the Connections page's rules
 * (07.40's `whoCanUse`, `decideAudienceChange`, `decideAccountManage`), and every change goes through ONE hash-bound
 * confirm card: this route decides and posts, it never applies (the confirm route of plan 16 decides again and applies).
 *
 * The claim order is `ocw_connect`'s (connect.ts):
 * - tx0, user-less: the delivered turn of THIS agent (`not_in_turn`, `private_turn`, `turn_stopped`; audited only).
 * - tx1, as the turn's human: the live turn → the tool (`tool_not_offered`) → under the advisory locks
 *   `ocw:connections:<agentId>` then `ocw:connections:user:<userId>`, at most `connectionsPerTurn` allowed calls in this
 *   turn and `connectionsPerDay` of the asker in 24 hours (`limit_reached`) → the turn's taint read `for update` (R-05:
 *   after outside content a `grant` widens access and is refused `outside_content`; list, revoke and disconnect only
 *   read or narrow) → the claim (`CONNECTIONS_FLAGS`). Every refusal there is a denied claim row; nothing else exists.
 * - tx2, as the turn's human: the service among the servers the asker may use (or manage), the accounts 07.40 lets them
 *   see (`whoCanUse`), the account (by label; two or more left = a choice card, R-06), the audience words (names to
 *   stable ids, `resolveAudienceWords`; an ambiguous name = a choice card), and the change pre-decided as the asker
 *   (07.40's refusal = `not_allowed` with its sentence, no card).
 * - then the card (its own transaction, `postConnectCard`), `finishToolCall` (counts only) and
 *   `connector.connections_requested` (ids and codes only).
 *
 * `list` answers inline: up to 20 accounts as `{label, audience: {kind, names ≤ 3, more}}`, never an id, a URL or an
 * email beyond the account's own label. A viewer who may not manage an account reads its audience's kind alone.
 */

const tags = ["agent-channel"];
const bearer = [{ cellToken: [] as string[] }];
const TOOL = BUILTIN_TOOLS.connections;

type AccountRow = typeof connectorAccounts.$inferSelect;
type ServerRow = typeof mcpServers.$inferSelect;

/** What one call ended with. */
export type ConnectionsStep =
  | {
      kind: "card";
      widget: Extract<ConnectWidget, "confirm" | "choice">;
      requestId: string | null;
      serverId: string;
      service: string;
      label: string | null;
    }
  | { kind: "listed"; serverId: string; service: string; accounts: ConnectListedAccount[] }
  | {
      kind: "outcome";
      outcome: ConnectOutcome;
      serverId: string | null;
      service: string;
      label: string | null;
    }
  | { kind: "refused"; code: ConnectRefusal; sentence?: string; serverId: string | null };

/**
 * The service the person named, among the proxied servers of the asker's organization they may use or (with
 * `mcp.manage`) manage, by exact normalised name; ties keep the catalog's order (name, then id). Null = not found.
 */
async function serverNamed(tx: Tx, perms: PermissionService, asker: string, serviceKey: string) {
  const admin = (await perms.decide(tx, { kind: "user", userId: asker }, "mcp.manage", orgResource()))
    .allowed;
  const servers = await tx
    .select()
    .from(mcpServers)
    .where(
      and(
        inArray(mcpServers.authMode, [...CONNECTOR_PROXY_MODES]),
        admin ? undefined : usableMcpServerSql(asker),
      ),
    )
    .orderBy(asc(mcpServers.name), asc(mcpServers.id));
  return servers.find((s) => serviceKeyOf(s.name) === serviceKey) ?? null;
}

/** The accounts of the server one action may act on, as the asker may see them (07.40's `whoCanUse`). */
async function visibleRows(
  tx: Tx,
  perms: PermissionService,
  asker: string,
  server: ServerRow,
): Promise<{ who: Awaited<ReturnType<typeof whoCanUse>>; rows: AccountRow[] } | null> {
  let who: Awaited<ReturnType<typeof whoCanUse>>;
  try {
    who = await whoCanUse(tx, perms, { userId: asker, serverId: server.id });
  } catch (err) {
    if (err instanceof HttpError && err.statusCode === 404) return null;
    throw err;
  }
  const ids = who.accounts.map((a) => a.id);
  const rows =
    ids.length === 0
      ? []
      : await tx
          .select()
          .from(connectorAccounts)
          .where(inArray(connectorAccounts.id, ids))
          .orderBy(asc(connectorAccounts.labelKey), asc(connectorAccounts.id));
  return { who, rows };
}

/** What tx2 decided: an answer (07.41-13 task 2 adds the confirm and choice cards). */
type Decided = { step: ConnectionsStep };

async function decide(
  tx: Tx,
  perms: PermissionService,
  p: {
    asker: string;
    body: AgentChannelConnections;
    serviceKey: string;
    service: string;
    labelKey: string | null;
    language: ConnectLanguage;
  },
): Promise<Decided> {
  const server = await serverNamed(tx, perms, p.asker, p.serviceKey);
  const notFound = (): Decided => ({
    step: { kind: "outcome", outcome: "not_found", serverId: null, service: p.service, label: null },
  });
  if (!server) return notFound();
  const service = server.name.slice(0, CONNECT_LIMITS.serviceMax);
  const visible = await visibleRows(tx, perms, p.asker, server);
  if (!visible) return notFound();
  const nothing = (label: string | null = null): Decided => ({
    step: { kind: "outcome", outcome: "nothing_to_change", serverId: server.id, service, label },
  });

  const { action } = p.body;
  if (action === "list") {
    const accounts = visible.who.accounts.slice(0, CONNECT_LIMITS.listAccountsMax).map((a) => {
      const line = lineOfAccountView(a.audience, p.language);
      return {
        label: a.label.slice(0, CONNECT_LIMITS.labelMax),
        audience: { kind: line.kind, names: line.names, more: line.more },
      };
    });
    if (accounts.length === 0) return nothing();
    return { step: { kind: "listed", serverId: server.id, service, accounts } };
  }

  return nothing();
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

export function registerConnectionsRoutes(scope: App, core: Core, deps: { perms: PermissionService }): void {
  scope.post(
    "/connections",
    {
      config: { authz: "cell" as const },
      schema: {
        tags,
        security: bearer,
        body: AgentChannelConnections,
        response: { 200: AgentChannelConnectionsResponse },
      },
    },
    async (req): Promise<AgentChannelConnectionsResponse> => {
      const body = req.body;
      const cell = cellOf(req);
      const understood = understand(body);
      const language = understood.language;
      const service = understood.service.slice(0, CONNECT_LIMITS.serviceMax);
      const refusal = (code: ConnectRefusal, sentence?: string): AgentChannelConnectionsResponse => ({
        ok: false,
        code,
        sentence: (sentence ?? connectModelSentence(language, code, { service })).slice(0, 300),
      });
      // Ids and codes only: never the service, a label or audience words.
      const metadata: Record<string, unknown> = { eventId: body.eventId, action: body.action };
      const unknownTurn = async (tx: Tx, code: ConnectRefusal): Promise<AgentChannelConnectionsResponse> => {
        await auditUnknownTurn(tx, core, { cell, tool: TOOL, reason: code, metadata });
        return refusal(code);
      };
      const refuse = async (
        tx: Tx,
        p: { cell: CellPrincipal; turn: AgentTurnRow; code: ConnectRefusal },
      ): Promise<AgentChannelConnectionsResponse> => {
        await claimToolCall(tx, core, {
          cell: p.cell,
          turn: p.turn,
          tool: TOOL,
          flags: CONNECTIONS_FLAGS,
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
        async (tx): Promise<AgentChannelConnectionsResponse | { userId: string }> => {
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

      // tx1, as the turn's human: the live turn, the tool, the caps, the taint and the claim.
      const claimed = await core.db.withTenant(
        ctx,
        async (
          tx,
        ): Promise<
          AgentChannelConnectionsResponse | { turn: AgentTurnRow; callId: string; tainted: boolean }
        > => {
          const turn = await liveTurn(tx, core, body);
          if (!turn || turn.privateKind) return unknownTurn(tx, "not_in_turn");
          const base = { cell, turn };
          if (!turn.tools.includes(TOOL)) return refuse(tx, { ...base, code: "tool_not_offered" });

          // T-07.41-13-05: one bot's calls, then one asker's, serialise here (always in this order), so the counts are
          // read under them and two concurrent calls never both pass a cap. Only allowed claims count.
          await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`ocw:connections:${turn.agentId}`}))`);
          await tx.execute(
            sql`select pg_advisory_xact_lock(hashtext(${`ocw:connections:user:${turn.userId}`}))`,
          );
          const allowed = and(eq(agentToolCalls.tool, TOOL), eq(agentToolCalls.decision, "allowed"));
          const [inTurn] = await tx
            .select({ n: count() })
            .from(agentToolCalls)
            .where(and(allowed, eq(agentToolCalls.eventId, turn.eventId)));
          if (Number(inTurn?.n ?? 0) >= CONNECT_LIMITS.connectionsPerTurn)
            return refuse(tx, { ...base, code: "limit_reached" });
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
          if (Number(inDay?.n ?? 0) >= CONNECT_LIMITS.connectionsPerDay)
            return refuse(tx, { ...base, code: "limit_reached" });

          // R-05 (T-07.41-13-01): the turn's taint as it stands, under its row lock. After outside content a grant
          // widens access: refused before anything is read. A list reads; revoke and disconnect narrow.
          const [fresh] = await tx
            .select({ tainted: agentTurns.tainted })
            .from(agentTurns)
            .where(eq(agentTurns.eventId, turn.eventId))
            .for("update");
          const tainted = fresh?.tainted === true;
          if (tainted && body.action === "grant") return refuse(tx, { ...base, code: "outside_content" });

          const claim = await claimToolCall(tx, core, {
            cell,
            turn,
            tool: TOOL,
            flags: CONNECTIONS_FLAGS,
            web: false,
            sourceKind: "builtin",
            sourceId: null,
            target: null,
            reason: null,
            metadata,
            // R-05: reading or narrowing is allowed after outside content; the audit says so.
            ...(tainted ? { outsideContent: true } : {}),
          });
          if (!claim.allowed) return refusal(refusalOfClaim(claim.reason));
          return { turn, callId: claim.callId, tainted };
        },
      );
      if (!("turn" in claimed)) return claimed;
      const { turn } = claimed;

      const started = Date.now();
      const step = await (async (): Promise<ConnectionsStep> => {
        const decided = await core.db.withTenant(ctx, (tx) =>
          decide(tx, deps.perms, {
            asker: turn.userId,
            body,
            serviceKey: understood.serviceKey,
            service,
            labelKey: understood.labelKey,
            language,
          }),
        );
        return decided.step;
      })().catch((err: unknown): ConnectionsStep => {
        // A code only: the log never carries the service, a label or a name.
        req.log.warn(
          { eventId: turn.eventId, code: (err as { code?: string })?.code ?? "error" },
          "connections failed",
        );
        return { kind: "outcome", outcome: "not_available_here", serverId: null, service, label: null };
      });

      const code =
        step.kind === "card"
          ? "card_posted"
          : step.kind === "listed"
            ? "listed"
            : step.kind === "outcome"
              ? step.outcome
              : step.code;
      const requestId = step.kind === "card" ? step.requestId : null;
      await core.db.withTenant(ctx, async (tx) => {
        await finishToolCall(tx, core, {
          cell,
          callId: claimed.callId,
          status: step.kind === "refused" ? "blocked" : "ok",
          durationMs: Date.now() - started,
          metadata: { eventId: turn.eventId, action: body.action, outcome: code },
        });
        await core.audit.record(tx, {
          ...cellAuditBase(cell),
          action: "connector.connections_requested",
          actorKind: "agent",
          actorId: turn.agentId,
          agentId: turn.agentId,
          userId: turn.userId,
          resourceType: "connect_request",
          resourceId: requestId ?? turn.eventId,
          result: step.kind === "refused" ? "denied" : "success",
          // Ids and codes only: never the service, a label, a name or an audience.
          metadata: {
            eventId: turn.eventId,
            action: body.action,
            requestId,
            serverId: step.serverId,
            outcome: code,
          },
        });
      });

      switch (step.kind) {
        case "refused":
          return refusal(step.code, step.sentence);
        case "listed":
          return { ok: true, outcome: "listed", service: step.service, accounts: step.accounts };
        case "card":
          return {
            ok: true,
            outcome: "card_posted",
            service: step.service,
            ...(step.label ? { label: step.label } : {}),
            card: step.widget,
          };
        case "outcome":
          return {
            ok: true,
            outcome: step.outcome,
            service: step.service,
            ...(step.label ? { label: step.label.slice(0, CONNECT_LIMITS.labelMax) } : {}),
          };
      }
    },
  );
}
