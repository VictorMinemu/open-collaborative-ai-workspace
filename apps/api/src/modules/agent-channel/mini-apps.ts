import {
  AgentChannelMiniAppChange,
  AgentChannelMiniAppChangeResponse,
  AgentChannelMiniAppDraft,
  AgentChannelMiniAppDraftResponse,
  AgentChannelMiniAppQuery,
  AgentChannelMiniAppQueryResponse,
  BUILTIN_TOOLS,
  Id,
  miniAppLimits as limits,
  type MiniAppToolRefusal,
  miniAppToolRefused,
} from "@ocw/contracts";
import { type Tx, withSavepoint } from "@ocw/db";
import { z } from "zod";
import type { App } from "../../core";
import { HttpError } from "../../lib/errors";
import {
  type AppTurnActor,
  changeMiniAppForTurn,
  type MiniApps,
  miniAppForReply,
  postMiniAppCard,
  prepareDraft,
  readMiniAppForTurn,
} from "../mini-apps";
import { attachmentForTurn } from "./attachment-access";
import { cellOf } from "./auth";
import { resolveReplyTarget } from "./cards";
import { claimToolCall } from "./claim";
import {
  type ActiveAppTurn,
  type AppCall,
  activeAppTurn,
  appCall,
  appCallAtLimit,
  claimInput,
  denyAppCall,
  finishAppCall,
  requester,
  taintAppRead,
} from "./mini-app-turn";
import { approvalVerdict, type ToolApprovalGate } from "./tool-calls";

const envelope = z.looseObject({ eventId: Id });
const cellRoute = { config: { authz: "cell" as const } };
const schema = { tags: ["agent-channel"], security: [{ cellToken: [] as string[] }], body: envelope };
type Deps = { ctx: MiniApps; toolApproval: ToolApprovalGate };

function actorFor(live: ActiveAppTurn): AppTurnActor {
  const { turn, readers, solo } = live;
  return {
    eventId: turn.eventId,
    userId: turn.userId,
    agentId: turn.agentId,
    readers,
    solo,
    turnMessageId: live.source.messageId,
    ...(!live.tainted &&
    turn.tools.includes(BUILTIN_TOOLS.boardCard) &&
    live.source.tools.includes(BUILTIN_TOOLS.boardCard)
      ? { turnBoardId: turn.conversationId }
      : {}),
  };
}

function safeFailure(error: unknown): MiniAppToolRefusal {
  if (error instanceof HttpError)
    switch (error.code) {
      case "mini_app_limit":
        return "app_limit";
      case "mini_app_invalid":
      case "mini_app_unsupported":
        return "app_invalid";
      case "mini_app_conflict":
        return "app_conflict";
    }
  return "app_unavailable";
}

async function withDraftSource(tx: Tx, p: AppCall, body: AgentChannelMiniAppDraft) {
  const active = await activeAppTurn(tx, p);
  if (!active || active.review) return null;
  if ("attachmentId" in body && !(await attachmentForTurn(tx, active.turn, body.attachmentId))) return null;
  return active;
}

/** Count a real draft before any compiler or storage work. Complete the recorded
 * claim even when staging fails. The final locked transaction owns both records. */
async function draftReply(p: AppCall, raw: unknown): Promise<AgentChannelMiniAppDraftResponse> {
  const { ctx, userId, agentId, eventId, conversationId } = p;
  const user = requester(p);
  const { db } = ctx.core;
  const parsed = AgentChannelMiniAppDraft.safeParse(raw);
  if (!parsed.success) return db.withTenant(user, (tx) => denyAppCall(tx, p, "app_invalid"));
  const body = parsed.data;
  const first = await db.withTenant(user, async (tx) => {
    const active = await withDraftSource(tx, p, body);
    if (!active) return denyAppCall(tx, p);
    if (await appCallAtLimit(tx, p)) return denyAppCall(tx, p, "app_limit");
    const claim = await claimToolCall(tx, ctx.core, { ...claimInput(p, active.turn), reason: null });
    if (!claim.allowed)
      return miniAppToolRefused(claim.reason === "cap_reached" ? "app_limit" : "app_unavailable");
    return { callId: claim.callId, readers: active.readers };
  });
  if (!("callId" in first)) return first;
  const { callId } = first;
  try {
    const commit =
      body.kind === "draft"
        ? await prepareDraft(
            ctx,
            user,
            {
              requestId: eventId,
              manifest: body.manifest,
              ...(body.base ? { base: body.base } : {}),
              ...("source" in body ? { source: body.source } : { attachmentId: body.attachmentId }),
            },
            { agentId, eventId },
          )
        : null;
    return await db.withTenant(user, async (tx) => {
      const live = await withDraftSource(tx, p, body);
      if (!live || live.readers.join() !== first.readers.join()) {
        await finishAppCall(tx, p, callId, "blocked");
        return miniAppToolRefused("app_unavailable");
      }
      const root =
        live.turn.conversationKind === "channel" ? (live.message.threadId ?? live.message.id) : null;
      const target = await resolveReplyTarget(
        tx,
        ctx.core,
        {
          agentId,
          conversationId,
          eventId,
          inReplyToMessageId: live.message.id,
          threadRootMessageId: root,
        },
        { route: "cards", sessionId: "cell:" + p.cell.credentialId },
      );
      if ("refused" in target || target.runId || target.onBehalfOf !== userId) {
        await finishAppCall(tx, p, callId, "blocked");
        return miniAppToolRefused("app_unavailable");
      }
      const reference =
        body.kind === "reference"
          ? await miniAppForReply(tx, ctx, actorFor(live), body.scope)
          : await commit!(tx).then(({ appId, versionId }) => ({ appId, versionId, releaseId: null }));
      const { appId, versionId, releaseId } = reference;
      const messageId = await postMiniAppCard(tx, ctx, {
        ...reference,
        userId,
        agentId,
        eventId,
        conversationId,
        threadRootId: target.root,
        inReplyToMessageId: live.message.id,
        origin: target.origin,
      });
      await finishAppCall(tx, p, callId, "ok");
      return AgentChannelMiniAppDraftResponse.parse(
        releaseId
          ? { ok: true, kind: "reference", appId, releaseId, messageId }
          : { ok: true, kind: "draft", appId, versionId, messageId },
      );
    });
  } catch (error) {
    const code = safeFailure(error);
    await db.withTenant(user, (tx) =>
      finishAppCall(tx, p, callId, code === "app_unavailable" ? "blocked" : "error"),
    );
    return miniAppToolRefused(code);
  }
}

async function queryApp(p: AppCall, raw: unknown): Promise<AgentChannelMiniAppQueryResponse> {
  const { ctx } = p;
  const parsed = AgentChannelMiniAppQuery.safeParse(raw);
  return ctx.core.db.withTenant(requester(p), async (tx) => {
    const live = await activeAppTurn(tx, p);
    if (!live || live.review) return denyAppCall(tx, p);
    if (!parsed.success) return denyAppCall(tx, p, "app_invalid");
    if (await appCallAtLimit(tx, p)) return denyAppCall(tx, p, "app_limit");
    const claimed = await claimToolCall(tx, ctx.core, { ...claimInput(p, live.turn), reason: null });
    if (!claimed.allowed)
      return miniAppToolRefused(claimed.reason === "cap_reached" ? "app_limit" : "app_unavailable");
    await taintAppRead(tx, live);
    try {
      const { scope, call } = parsed.data;
      const result = await withSavepoint(
        tx,
        async (sp) => {
          const page = await readMiniAppForTurn(sp, ctx, actorFor(live), scope, call);
          const current = await activeAppTurn(sp, p);
          if (!current || live.readers.join() !== current.readers.join())
            throw new Error("App audience unavailable");
          return AgentChannelMiniAppQueryResponse.parse({ ok: true, page });
        },
        () => true,
      );
      await finishAppCall(tx, p, claimed.callId, "ok");
      return result;
    } catch (error) {
      await finishAppCall(tx, p, claimed.callId, "blocked");
      return miniAppToolRefused(safeFailure(error));
    }
  });
}

function refusalForDecision(reason: string | null): MiniAppToolRefusal {
  switch (reason) {
    case "approval_pending":
    case "approval_required":
    case "approval_denied":
      return reason;
    case "cap_reached":
    case "too_many_pending":
      return "app_limit";
    case "arguments_invalid":
    case "arguments_too_large":
      return "app_invalid";
    default:
      return "app_unavailable";
  }
}

/** A policy decision, one-use claim, canonical receipt and write form one unit.
 * If validation or the write fails, even the approval consumption rolls back.
 * A fresh pending request and its card commit only on the original turn. */
async function changeApp(
  p: AppCall,
  raw: unknown,
  gate: ToolApprovalGate,
): Promise<AgentChannelMiniAppChangeResponse> {
  const { ctx } = p;
  const parsed = AgentChannelMiniAppChange.safeParse(raw);
  return ctx.core.db.withTenant(requester(p), async (tx) => {
    const live = await activeAppTurn(tx, p);
    if (!live) return denyAppCall(tx, p);
    if (!parsed.success) return denyAppCall(tx, p, "app_invalid");
    if (await appCallAtLimit(tx, p)) return denyAppCall(tx, p, "app_limit");
    const { scope, call, toolCallId } = parsed.data;
    const { source, parent, turn } = live;
    // An inherited task or child mark is just as restrictive as this turn's
    // own read. The approval service evaluates when_tainted on the locked row.
    if (live.tainted && !turn.tainted) await taintAppRead(tx, live);
    try {
      return await withSavepoint(
        tx,
        async (sp) => {
          const action = await changeMiniAppForTurn(
            sp,
            ctx,
            actorFor(live),
            scope,
            call,
            {
              eventId: source.eventId,
              messageId: source.messageId,
              conversationId: source.conversationId,
              createdAt: source.createdAt,
              originKind: source.originKind,
              taskId: source.taskId,
              subagentId: parent?.id ?? null,
              parentEventId: parent?.turn.eventId ?? null,
              tainted: live.tainted,
            },
            toolCallId ?? null,
          );
          const prepared = await gate.prepareApprovalForCall(sp, {
            turn: { eventId: turn.eventId, agentId: turn.agentId },
            tool: p.tool,
            toolCallId: toolCallId ?? null,
            args: { scope, call, binding: action.binding },
            source: { kind: "builtin", id: null, target: null },
          });
          const outcome = prepared.outcome;
          const needsReview =
            live.tainted || live.current.approval === "always" || live.delivered.approval === "always";
          if (live.review) {
            if (outcome.kind !== "grant" || outcome.approvalId !== live.review.id)
              throw new Error("Wrong continuation");
          } else if (
            outcome.kind === "grant" ||
            outcome.kind === "consent" ||
            outcome.kind === "scheduled" ||
            outcome.kind === "preference" ||
            (needsReview && outcome.kind === "none")
          )
            throw new Error("Approval unavailable");
          const verdict = approvalVerdict(outcome);
          if (verdict.reason) return denyAppCall(sp, p, refusalForDecision(verdict.reason), verdict.reason);
          const checked = await activeAppTurn(sp, p);
          if (
            !checked ||
            checked.tainted !== live.tainted ||
            checked.readers.join() !== live.readers.join() ||
            checked.current.approval !== live.current.approval ||
            checked.source.eventId !== live.source.eventId ||
            checked.parent?.id !== live.parent?.id
          )
            throw new Error("Mini app turn changed");
          const claimed = await claimToolCall(sp, ctx.core, {
            ...claimInput(p, checked.turn),
            reason: null,
            prepared,
            grantApprovalId: verdict.grantApprovalId,
          });
          if (!claimed.allowed) return miniAppToolRefused(refusalForDecision(claimed.reason));
          const receipt = await action.apply();
          await finishAppCall(sp, p, claimed.callId, "ok");
          return AgentChannelMiniAppChangeResponse.parse({ ok: true, receipt });
        },
        () => true,
      );
    } catch (error) {
      const reason = safeFailure(error);
      if (reason === "app_conflict") await taintAppRead(tx, live);
      return denyAppCall(tx, p, reason);
    }
  });
}

export function registerMiniAppToolRoutes(scope: App, deps: Deps) {
  scope.post(
    "/mini-apps/change",
    {
      ...cellRoute,
      bodyLimit: limits.requestBytes,
      schema: { ...schema, response: { 200: AgentChannelMiniAppChangeResponse } },
    },
    async (req) => {
      const p = await appCall(deps.ctx, cellOf(req), BUILTIN_TOOLS.appChange, req.body.eventId);
      return p ? changeApp(p, req.body, deps.toolApproval) : miniAppToolRefused("app_unavailable");
    },
  );
  scope.post(
    "/mini-apps/query",
    {
      ...cellRoute,
      bodyLimit: limits.requestBytes,
      schema: { ...schema, response: { 200: AgentChannelMiniAppQueryResponse } },
    },
    async (req) => {
      const p = await appCall(deps.ctx, cellOf(req), BUILTIN_TOOLS.appQuery, req.body.eventId);
      return p ? queryApp(p, req.body) : miniAppToolRefused("app_unavailable");
    },
  );
  scope.post(
    "/mini-apps/draft",
    {
      ...cellRoute,
      bodyLimit: limits.sourceBytes * 2 + limits.manifestBytes,
      schema: { ...schema, response: { 200: AgentChannelMiniAppDraftResponse } },
    },
    async (req) => {
      const p = await appCall(deps.ctx, cellOf(req), BUILTIN_TOOLS.appDraft, req.body.eventId);
      return p ? draftReply(p, req.body) : miniAppToolRefused("app_unavailable");
    },
  );
}
