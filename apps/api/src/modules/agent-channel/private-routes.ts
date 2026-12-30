import {
  AGENT_CHANNEL_BASE_PATH,
  AgentChannelBackgroundResult,
  AgentChannelBackgroundResultResponse,
  AgentChannelPrivateAdmission,
  AgentChannelPrivateAdmit,
  type BoundedAssessment,
  BUILTIN_TOOLS,
  Id,
} from "@ocw/contracts";
import { backgroundOccurrences as Q, agentTurns as T, type Tx, backgroundExecutions as X } from "@ocw/db";
import { and, eq, inArray, isNull, or } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import type { App, Core } from "../../core";
import { conflict, notFound } from "../../lib/errors";
import { consumeTurn, privateTurnPolicy } from "../bot-capabilities";
import type { PermissionService } from "../organization";
import { type CellPrincipal, cellOf } from "./auth";
import { cancelPrivateEvents } from "./background-turn";
import { auditUnknownTurn } from "./claim";
import { admitHelper, interruptHelper } from "./private-admission";
import { selectPrivateConnection } from "./private-capabilities";
import { guardPrivateTurn, lockHelperExecution } from "./private-guard";
import { lockOrganizationTasks } from "./tasks";

type Deps = { core: Core; perms: PermissionService };
type Principal = {
  organizationId: string;
  userId: string;
  agentId: string;
  eventId: string;
  kind: "review" | "helper";
};
const identity = Symbol("private");
const helperPaths = new Set([
  "/subagents/result",
  "/web/search",
  "/web/read",
  "/search",
  "/search/recall",
  "/search/memory",
  "/memory/read",
  "/memory/list",
  "/connectors/call",
  "/http-requests",
]);
/**
 * ADR-0151: all a turn working on a colleague's request may call. The offered tool set already says so; this holds it
 * for a cell or a model that calls a route it was not given, whatever that route checks on its own. Everything new is
 * refused until it is listed here.
 */
const requestPaths = new Set([
  "/teammate",
  "/search",
  "/search/recall",
  "/web/search",
  "/web/read",
  "/connectors/call",
  "/connectors/list",
  // Decided against the turn's own tools.
  "/tool-calls",
  "/messages",
  "/typing",
  "/usage-receipts",
]);
const requestPath = (path: string | undefined) =>
  !!path && (requestPaths.has(path) || path.startsWith("/turns/:eventId/"));
/** ADR-0198: the same for a wake of Pulse, which reads what Tandem holds and ends with its report. */
const pulsePaths = new Set([
  "/pulse-reports",
  "/search",
  "/search/recall",
  "/search/memory",
  "/memory/read",
  "/memory/list",
  "/skills/read",
  "/tool-calls",
  "/usage-receipts",
]);
const pulsePath = (path: string | undefined, body: unknown) =>
  !!path &&
  (path.startsWith("/turns/:eventId/") || pulsePaths.has(path)) &&
  // The one read that could also put files in the sandbox.
  !(path === "/skills/read" && !!body && typeof body === "object" && "toSandbox" in body && !!body.toSandbox);
function helperPath(path: string | undefined, body: unknown) {
  if (!path) return false;
  if (path === "/tool-calls")
    return (
      !!body &&
      typeof body === "object" &&
      "tool" in body &&
      (body.tool === BUILTIN_TOOLS.memoryList || body.tool === BUILTIN_TOOLS.memoryRead)
    );
  return helperPaths.has(path);
}
declare module "fastify" {
  interface FastifyRequest {
    [identity]?: Principal;
  }
}

function eventOf(part: unknown) {
  if (!part || typeof part !== "object" || !("eventId" in part)) return;
  return Id.safeParse(part.eventId).data;
}
/** Body fields alone never opt a turn into private authority. This guard
 * precedes every Agent Channel handler, including public typing and cards. */
async function privateGate(req: FastifyRequest, deps: Deps) {
  const cell = cellOf(req);
  const path = req.routeOptions.url?.slice(AGENT_CHANNEL_BASE_PATH.length);
  const laneId = req.headers["x-ocw-private-lane"],
    connectionId = req.headers["x-ocw-private-connection"];
  const body = eventOf(req.body),
    param = eventOf(req.params),
    query = eventOf(req.query);
  const result = path === "/tool-calls/:callId/result";
  const header = req.headers["x-ocw-private-event"];
  if (header !== undefined && (!result || !Id.safeParse(header).success)) throw notFound();
  const eventId = param ?? body ?? query ?? (typeof header === "string" ? header : undefined);
  if ([body, param, query].some((v) => v && v !== eventId)) throw notFound();
  const required =
    header !== undefined ||
    laneId !== undefined ||
    connectionId !== undefined ||
    path === "/background/admit" ||
    path === "/background/result" ||
    path === "/subagents/result";
  const { organizationId } = cell;
  const [turn] = eventId
    ? await deps.core.db.withTenant({ organizationId }, (tx) =>
        tx
          .select({ kind: T.privateKind, origin: T.originKind, userId: T.userId, agentId: T.agentId })
          .from(T)
          .where(
            and(
              eq(T.eventId, eventId),
              or(
                inArray(T.privateKind, ["helper", "review"]),
                inArray(T.originKind, ["person_request", "pulse"]),
              ),
            ),
          ),
      )
    : [];
  if (
    (turn?.origin === "person_request" && !requestPath(path)) ||
    (turn?.origin === "pulse" && !pulsePath(path, req.body))
  ) {
    await deps.core.db.withTenant({ organizationId }, (tx) =>
      auditUnknownTurn(tx, deps.core, {
        cell,
        tool: path ?? "",
        reason: "not_in_turn",
        metadata: { eventId },
      }),
    );
    throw conflict("This tool is not available on this turn.", "not_in_turn");
  }
  if (!turn?.kind || !eventId) {
    if (required) throw notFound();
    return;
  }
  if (
    typeof laneId !== "string" ||
    typeof connectionId !== "string" ||
    !Id.safeParse(laneId).success ||
    !Id.safeParse(connectionId).success
  )
    throw notFound();
  const kind = turn.kind;
  const done = path === "/turns/:eventId/done";
  const admit = path === "/background/admit";
  if (
    !admit &&
    !done &&
    !(kind === "review" && path === "/background/result") &&
    !(kind === "helper" && (result || helperPath(path, req.body)))
  )
    throw notFound();
  if (
    !req.body ||
    typeof req.body !== "object" ||
    (!result && (!("agentId" in req.body) || req.body.agentId !== turn.agentId))
  )
    throw notFound();
  if (
    ("connectionId" in req.body && req.body.connectionId !== connectionId) ||
    ("laneId" in req.body && req.body.laneId !== laneId)
  )
    throw notFound();
  const principal = { organizationId, kind, agentId: turn.agentId, userId: turn.userId, eventId };
  const allowed = await deps.core.db.withTenant(principal, async (tx) => {
    const [attempt] = await tx
      .select({ state: X.state })
      .from(X)
      .where(
        and(
          eq(X.eventId, eventId),
          eq(X.agentId, turn.agentId),
          eq(X.laneId, laneId),
          eq(X.connectionId, connectionId),
        ),
      );
    return (
      attempt &&
      (done || attempt.state === (admit ? "queued" : "admitted")) &&
      (await selectPrivateConnection(tx, deps, kind, { connectionId, credentialId: cell.credentialId }))
    );
  });
  if (!allowed) throw notFound();
  req[identity] = principal;
  req.cell = { ...cell, privateTurn: { userId: turn.userId, eventId, laneId, connectionId } };
}

async function abortReview(tx: Tx, core: Core, eventId: string, now: Date) {
  await cancelPrivateEvents(tx, core, [eventId], now);
  await tx
    .update(Q)
    .set({ state: "cancelled", finishedAt: now.toISOString(), outcome: "interrupted" })
    .where(and(eq(Q.eventId, eventId), inArray(Q.state, ["claimed", "admitted"])));
  return null;
}

async function reviewCall(
  tx: Tx,
  deps: Deps,
  cell: CellPrincipal,
  actor: Principal,
  input: AgentChannelPrivateAdmit,
  result?: BoundedAssessment,
) {
  const { core, perms } = deps;
  const { eventId, agentId, userId } = actor;
  if (actor.kind !== "review" || input.agentId !== agentId || input.eventId !== eventId) return null;
  await lockOrganizationTasks(tx);
  const [head] = await tx
    .select()
    .from(X)
    .where(
      and(
        eq(X.eventId, eventId),
        eq(X.agentId, agentId),
        eq(X.userId, userId),
        eq(X.laneId, input.laneId),
        eq(X.connectionId, input.connectionId),
      ),
    );
  if (!head?.occurrenceId || !head.leaseId || head.state !== (result ? "admitted" : "queued")) return null;
  const { conversationId, occurrenceId, leaseId } = head;
  const now = new Date();
  const review = await core.privateReview?.(tx, { eventId, agentId, conversationId, occurrenceId, leaseId });
  if (!review) return abortReview(tx, core, eventId, now);
  const [turn] = await tx
    .select()
    .from(T)
    .where(and(eq(T.eventId, eventId), eq(T.privateKind, "review"), isNull(T.stoppedAt), isNull(T.doneAt)))
    .for("update");
  if (!turn) return null;
  const policy = await privateTurnPolicy(tx, core, perms, {
    agentId,
    conversationId,
    kind: "review",
    tainted: review.tainted,
  });
  if (
    !policy ||
    policy.modelRevision !== head.modelRevision ||
    policy.model.provider !== review.model.provider ||
    policy.model.modelId !== review.model.modelId ||
    turn.tainted !== review.tainted
  ) {
    await review.deny("model_unavailable");
    return abortReview(tx, core, eventId, now);
  }
  const [attempt] = await tx
    .select()
    .from(X)
    .where(and(eq(X.id, head.id), eq(X.state, head.state), eq(X.leaseId, leaseId)))
    .for("update");
  if (
    !attempt ||
    !(await selectPrivateConnection(tx, deps, "review", {
      connectionId: head.connectionId,
      credentialId: cell.credentialId,
    }))
  )
    return null;
  const audit = (action: string) =>
    core.audit.record(tx, {
      action,
      actorKind: "agent",
      agentId,
      actorId: agentId,
      userId,
      resourceType: "background_execution",
      resourceId: head.id,
      metadata: { eventId, occurrenceId },
    });
  if (result) {
    if (!(await review.accept(result, head.id))) return null;
    await tx
      .update(X)
      .set({ state: "completed", assessment: result, finishedAt: now.toISOString() })
      .where(eq(X.id, head.id));
    await tx.update(T).set({ doneAt: now.toISOString() }).where(eq(T.eventId, eventId));
    await audit("background.review_returned");
    return { ok: true as const };
  }
  if (!(await consumeTurn(tx, agentId, policy.dailyLimit, now)).ok) {
    await review.deny("limit");
    return abortReview(tx, core, eventId, now);
  }
  if (!(await review.admit())) throw notFound();
  const deadline = new Date(now.getTime() + 15 * 60000).toISOString();
  await tx
    .update(X)
    .set({ state: "admitted", admittedAt: now.toISOString(), leaseUntil: deadline })
    .where(eq(X.id, head.id));
  await audit("background.review_admitted");
  return AgentChannelPrivateAdmission.parse({
    eventId,
    agentId,
    laneId: head.laneId,
    model: policy.model,
    deadline,
    assignment: review.assignment,
    criteria: review.criteria,
    references: review.references,
    mailbox: [],
    turn: policy.turn,
  });
}

/** A private done is never a reply, a public activity or a parent wake.
 * Successful results already settled. A missing one is an interruption. */
export async function finishPrivateTurn(req: FastifyRequest, core: Core) {
  const actor = req[identity];
  if (!actor) return false;
  await core.db.withTenant(actor, async (tx) => {
    await lockOrganizationTasks(tx);
    const [head] = await tx
      .select()
      .from(X)
      .where(and(eq(X.eventId, actor.eventId), eq(X.userId, actor.userId), eq(X.agentId, actor.agentId)));
    if (!head || head.state === "queued") throw notFound();
    if (head.state !== "admitted") return;
    if (head.helperId) {
      const locked = await lockHelperExecution(tx, actor, "admitted", cellOf(req).privateTurn);
      if (locked) await interruptHelper(tx, core, locked.task, locked.helper, head.eventId);
      return;
    }
    if (!head.occurrenceId || !head.leaseId) throw notFound();
    const review = await core.privateReview?.(tx, {
      eventId: actor.eventId,
      agentId: actor.agentId,
      conversationId: head.conversationId,
      occurrenceId: head.occurrenceId,
      leaseId: head.leaseId,
    });
    if (review) await review.deny("interrupted");
    await abortReview(tx, core, actor.eventId, new Date());
  });
  return true;
}
export function registerPrivateRoutes(app: App, deps: Deps) {
  deps.core.guardPrivateTurn = guardPrivateTurn(deps);
  app.addHook("preHandler", async (req) => privateGate(req, deps));
  const config = { authz: "cell" as const };
  const tags = ["agent-channel"],
    security = [{ cellToken: [] as string[] }];
  const run = async (req: FastifyRequest, input: AgentChannelPrivateAdmit, result?: BoundedAssessment) => {
    const actor = req[identity];
    if (!actor) throw notFound();
    const response = await deps.core.db.withTenant(actor, (tx) =>
      actor.kind === "helper" && !result
        ? admitHelper(tx, deps, cellOf(req), input)
        : reviewCall(tx, deps, cellOf(req), actor, input, result),
    );
    if (!response) throw notFound();
    return response;
  };
  app.post(
    "/background/admit",
    {
      config,
      schema: {
        tags,
        security,
        body: AgentChannelPrivateAdmit,
        response: { 200: AgentChannelPrivateAdmission },
      },
    },
    async (req) => AgentChannelPrivateAdmission.parse(await run(req, req.body)),
  );
  app.post(
    "/background/result",
    {
      config,
      schema: {
        tags,
        security,
        body: AgentChannelBackgroundResult,
        response: { 200: AgentChannelBackgroundResultResponse },
      },
    },
    async (req) => AgentChannelBackgroundResultResponse.parse(await run(req, req.body, req.body.assessment)),
  );
}
