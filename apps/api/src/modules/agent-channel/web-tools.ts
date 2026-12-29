import {
  AgentChannelWebRead,
  AgentChannelWebReadResponse,
  AgentChannelWebSearch,
  AgentChannelWebSearchResponse,
  BUILTIN_TOOLS,
  OCW_WEB_TOOL_FLAGS,
  WEB_RESEARCH_REFUSAL_SENTENCES,
} from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import type { App, Core } from "../../core";
import { forbidden, HttpError } from "../../lib/errors";
import { personTimeZone } from "../identity";
import type { PermissionService } from "../organization";
import type { SandboxdClient } from "../sandbox";
import { scopedSources, type WebAccess, type WebSearchScope } from "../web-research";
import { type CellPrincipal, cellOf } from "./auth";
import { type AgentTurnRow, auditUnknownTurn, cellAuditBase, claimToolCall, finishToolCall } from "./claim";
import { budgetRefusal, chargeResearchBudget, closedResearch, researchBudgetFor } from "./research-budget";
import { endOnResearchLimit } from "./research-loop";
import { turnHumanOf } from "./sandbox";
import { refreshTaskCard } from "./task-card";
import { lockTask } from "./tasks";
import { browserFallbackFor } from "./web-browser";
import { currentWebTurn, stoppedWebTurn } from "./web-turn";

interface Dependencies {
  core: Core;
  perms: PermissionService;
  web: WebAccess;
  client: SandboxdClient | null;
}
type Request = { kind: "search"; body: AgentChannelWebSearch } | { kind: "read"; body: AgentChannelWebRead };
const route = { config: { authz: "cell" as const } };
const schema = { tags: ["agent-channel"], security: [{ cellToken: [] as string[] }] };
const rejected = (kind: Request["kind"]) => {
  const code = kind === "search" ? "web_search_limit" : "web_read_limit";
  return new HttpError(429, code, WEB_RESEARCH_REFUSAL_SENTENCES[code]);
};

/** ADR-0151: a colleague's request that read something only its owner has may not carry it to a web address. */
async function requestRefusal(tx: Tx, core: Core, turn: AgentTurnRow): Promise<HttpError | null> {
  if (turn.originKind !== "person_request") return null;
  if (turn.originRef && (await core.personRequests?.mayReach(tx, { requestId: turn.originRef }))) return null;
  return new HttpError(
    403,
    "tainted",
    "This request already read something only the person you work for has, so the web is closed for it. Answer with what you have.",
  );
}

async function execute({ core, perms, web, client }: Dependencies, cell: CellPrincipal, call: Request) {
  const { eventId, agentId } = call.body;
  const tool = call.kind === "search" ? BUILTIN_TOOLS.ocwWebSearch : BUILTIN_TOOLS.ocwWebRead;
  const action = call.kind === "search" ? "web.search" : "web.read";
  const userId = await turnHumanOf(core, cell, { eventId, agentId, tool });
  const organizationId = cell.organizationId;
  const tenant = { organizationId, userId };
  const amount = {
    searches: call.kind === "search" ? call.body.queries.length : 0,
    reads: call.kind === "read" ? call.body.targets.length : 0,
  };
  const meta = { eventId, ...amount };
  const who = { eventId, agentId, userId, tool };
  const start = Date.now();
  const decision = await core.db.withTenant(tenant, async (tx) => {
    const turn = await currentWebTurn(tx, core, perms, who);
    if (turn instanceof HttpError) {
      await auditUnknownTurn(tx, core, { cell, tool, reason: turn.code, metadata: meta });
      return turn;
    }
    const budget = await researchBudgetFor(tx, turn);
    const refusal =
      budget instanceof HttpError
        ? budget
        : ((budget && budgetRefusal(budget, amount)) ?? (await requestRefusal(tx, core, turn)));
    const claim = await claimToolCall(tx, core, {
      cell,
      turn,
      tool,
      flags: OCW_WEB_TOOL_FLAGS,
      web: false,
      sourceKind: "builtin",
      sourceId: null,
      target: null,
      reason: refusal?.code ?? null,
      metadata: meta,
      ...(budget
        ? { uncapped: true }
        : call.kind === "search"
          ? { webSearch: true }
          : { webPage: amount.reads }),
    });
    if (refusal) return refusal;
    if (!claim.allowed) {
      if (claim.reason === "turn_stopped") return stoppedWebTurn();
      return claim.reason === "cap_reached" ? rejected(call.kind) : forbidden();
    }
    if (budget instanceof HttpError) return budget;
    if (budget) await chargeResearchBudget(tx, budget, amount);
    const scope: WebSearchScope = budget
      ? { kind: "task", key: budget.taskId }
      : { kind: "turn", key: eventId };
    const interactive = !budget && ["mention", "reply_mode", "question_answer"].includes(turn.originKind);
    return {
      callId: claim.callId,
      scope,
      interactive,
      turn,
      timeZone: (await personTimeZone(tx, userId)) ?? undefined,
    };
  });
  if (decision instanceof HttpError) throw decision;
  const { scope, callId, timeZone, interactive } = decision;
  let result: AgentChannelWebSearchResponse | AgentChannelWebReadResponse | undefined;
  let error: unknown;
  try {
    result =
      call.kind === "search"
        ? await web.search({ ...call.body, orgId: organizationId, scope, interactive, timeZone })
        : await web.read(
            { ...call.body, orgId: organizationId },
            {
              scope,
              respectRobots: !interactive,
              browserFallback: interactive
                ? browserFallbackFor(core, perms, client, cell, decision.turn)
                : undefined,
            },
          );
  } catch (err) {
    error = err;
  }
  const completed = result;
  // Never deliver the result of a slow request after Stop, a permission change or removal from the conversation.
  const final = await core.db.withTenant(tenant, async (tx) => {
    const current = await currentWebTurn(tx, core, perms, who);
    let refused = current instanceof HttpError ? current : null;
    if (scope.kind === "task" && !(current instanceof HttpError)) {
      const budget = await researchBudgetFor(tx, current);
      if (!budget || budget instanceof HttpError || budget.taskId !== scope.key) refused = closedResearch();
      else {
        const task = await lockTask(tx, budget.taskId);
        if (!task) refused = closedResearch();
        else if (budget.searchesUsed >= budget.maxSearches || budget.readsUsed >= budget.maxReads)
          await endOnResearchLimit(
            tx,
            core,
            task,
            budget.searchesUsed >= budget.maxSearches ? "searches" : "reads",
          );
        else await refreshTaskCard(tx, core, task);
      }
    }
    const status = refused ? "blocked" : !completed ? "error" : "ok";
    const metadata = !completed
      ? meta
      : "results" in completed
        ? {
            ...meta,
            count: completed.results.length,
            hosts: [...new Set(completed.results.map((r) => new URL(r.url).origin))],
            providers: completed.providers.map(({ provider, outcome }) => ({ provider, outcome })),
            status: completed.status,
          }
        : {
            ...meta,
            count: completed.pages.length,
            hosts: [
              ...new Set(
                (
                  await scopedSources(
                    tx,
                    scope,
                    completed.pages.map((page) => page.sourceId),
                  )
                ).map((source) => new URL(source.url).origin),
              ),
            ],
            outcomes: completed.pages.map((page) => page.outcome),
          };
    await finishToolCall(tx, core, {
      cell,
      callId,
      status,
      durationMs: Date.now() - start,
      metadata: { eventId },
    });
    await core.audit.record(tx, {
      ...cellAuditBase(cell),
      actorKind: "agent",
      actorId: agentId,
      agentId,
      userId,
      resourceType: "agent_turn",
      resourceId: eventId,
      action,
      result: refused ? "denied" : completed ? "success" : "error",
      metadata,
    });
    return refused;
  });
  if (final) throw final;
  if (!completed)
    throw error instanceof HttpError
      ? error
      : new HttpError(502, "web_unavailable", "The web request could not finish.");
  return completed;
}
export function registerWebToolRoutes(app: App, deps: Dependencies) {
  app.post(
    "/web/search",
    {
      ...route,
      schema: { ...schema, body: AgentChannelWebSearch, response: { 200: AgentChannelWebSearchResponse } },
    },
    async (req) =>
      AgentChannelWebSearchResponse.parse(
        await execute(deps, cellOf(req), { kind: "search", body: req.body }),
      ),
  );
  app.post(
    "/web/read",
    {
      ...route,
      schema: { ...schema, body: AgentChannelWebRead, response: { 200: AgentChannelWebReadResponse } },
    },
    async (req) =>
      AgentChannelWebReadResponse.parse(await execute(deps, cellOf(req), { kind: "read", body: req.body })),
  );
}
