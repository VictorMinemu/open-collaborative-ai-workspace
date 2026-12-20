import { mentionAllOf } from "@ocw/contracts";
import { boardColumns, boards, type Tx, tenantOf } from "@ocw/db";
import { and, eq } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { authOf } from "../../../core";
import { badRequest, gone, notFound } from "../../../lib/errors";
import { appHash } from "../../../lib/mini-app-hash";
import { type ChannelFacts, channelResource } from "../../organization";
import type { ChatRouteCtx } from "../index";
import { claimMentionAll, isOwnRetry } from "../mention-all";
import { type ConversationRow, channelFacts, getConversation } from "../service";
import { assertAgentOnBoard } from "./service";

/**
 * The board route guards (BOARD-04, T-07.1-03-01/04): every `/boards/*` route resolves its board here, so the access
 * matrix lives in one file (07.1-05 proves and hardens it). Reads go through chat's one readable-set decision
 * (`access.readableRow`: hidden = missing = 404); writes add exactly what the message route decides: archived 410,
 * `channel.post`, and `channel.mention_all` plus the per-minute gate when the card's body broadcasts.
 */

export type BoardRow = typeof boards.$inferSelect;

export type BoardGuardCtx = Pick<ChatRouteCtx, "core" | "access" | "perms">;

export interface ResolvedBoard {
  conv: ConversationRow;
  facts: ChannelFacts;
  board: BoardRow;
}

const BOARD_NOT_FOUND = "Board not found";

/** Server-side reads (including replay) have a tenant and real identity, never a synthetic HTTP request. */
export type BoardPrincipal = {
  userId: string;
  agentId?: string;
  turnBoardId?: string;
  turnMessageId?: string;
};
export type BoardBroadcastClaim = { readonly expires: number };
const claimed = new WeakMap<BoardBroadcastClaim, string>();
type InternalBoardRequest = { miniAppActor: BoardPrincipal; broadcast?: BoardBroadcastClaim | undefined };
function broadcastKey(tx: Tx, actor: BoardPrincipal, channelId: string, body: string) {
  const { organizationId, sessionId } = tenantOf(tx);
  return appHash("board-mention", [organizationId, sessionId ?? null, actor.userId, channelId, body]);
}
async function checkBoardPost(
  tx: Tx,
  ctx: BoardGuardCtx,
  actor: BoardPrincipal,
  resolved: ResolvedBoard,
  broadcast: boolean,
) {
  if (actor.agentId !== undefined || resolved.conv.archivedAt) throw notFound(BOARD_NOT_FOUND);
  const caller = { kind: "user", userId: actor.userId } as const;
  const resource = channelResource(resolved.facts);
  if (
    !(await ctx.perms.decide(tx, caller, "channel.post", resource)).allowed ||
    (broadcast && !(await ctx.perms.decide(tx, caller, "channel.mention_all", resource)).allowed)
  )
    throw notFound(BOARD_NOT_FOUND);
}
/** The shared Redis quota is taken outside the transaction. The writer repeats both
 * authorization decisions and consumes the proof only for the same session and exact text. */
export async function prepareBoardBroadcast(
  tx: Tx,
  ctx: BoardGuardCtx,
  actor: BoardPrincipal,
  channelId: string,
  body: string,
) {
  if (!mentionAllOf(body)) throw notFound(BOARD_NOT_FOUND);
  const resolved = await readableBoard({ miniAppActor: actor }, tx, ctx, channelId);
  await checkBoardPost(tx, ctx, actor, resolved, true);
  const key = broadcastKey(tx, actor, channelId, body);
  return async () => {
    await claimMentionAll(ctx.core, channelId);
    const proof = { expires: Date.now() + 30000 };
    claimed.set(proof, key);
    return proof;
  };
}
async function readableBy(tx: Tx, ctx: BoardGuardCtx, id: string, actor: BoardPrincipal) {
  if (
    actor.userId !== tenantOf(tx).userId ||
    !(await ctx.access.isReadable(tx, actor.userId, id, { kinds: ["channel"] }))
  )
    throw notFound(BOARD_NOT_FOUND);
  const conv = await getConversation(tx, id, ["channel"]);
  if (!conv) throw notFound(BOARD_NOT_FOUND);
  if (actor.agentId !== undefined) {
    if (actor.turnBoardId !== id) throw notFound(BOARD_NOT_FOUND);
    await assertAgentOnBoard(
      tx,
      ctx.perms,
      conv,
      { kind: "agent", id: actor.agentId, onBehalfOfUserId: actor.userId },
      "channel.read",
    );
  }
  return { conv, facts: await channelFacts(tx, conv, { kind: "user", id: actor.userId }) };
}

/** The board channel when the caller may read it: 404 when missing or hidden, 400 `not_a_board` for a text channel. */
export async function readableBoard(
  req: FastifyRequest | InternalBoardRequest,
  tx: Tx,
  ctx: BoardGuardCtx,
  conversationId: string,
): Promise<ResolvedBoard> {
  const { conv, facts } =
    "miniAppActor" in req
      ? await readableBy(tx, ctx, conversationId, req.miniAppActor)
      : await ctx.access.readableRow(
          req,
          tx,
          await getConversation(tx, conversationId, ["channel"]),
          BOARD_NOT_FOUND,
        );
  if (conv.layout !== "board") throw badRequest("This channel is not a board", "not_a_board");
  const [board] = await tx.select().from(boards).where(eq(boards.conversationId, conv.id)).limit(1);
  if (!board) throw badRequest("This channel is not a board", "not_a_board");
  return { conv, facts, board };
}

/**
 * `readableBoard` plus the write decisions of the message route: 410 `channel_archived`, `channel.post`, and for a body
 * that uses `@channel` / `@here`, `channel.mention_all` and the shared one-per-minute gate (a retry of the caller's own
 * `clientMessageId` is not counted again).
 */
export async function writableBoard(
  req: FastifyRequest | InternalBoardRequest,
  tx: Tx,
  ctx: BoardGuardCtx,
  conversationId: string,
  opts: { body?: string; clientMessageId?: string; columnId?: string | undefined } = {},
): Promise<ResolvedBoard> {
  const resolved = await readableBoard(req, tx, ctx, conversationId);
  if (resolved.conv.archivedAt) throw gone("This channel is archived", "channel_archived");
  if ("miniAppActor" in req) {
    const { miniAppActor: actor, broadcast } = req;
    const body = opts.body ?? "";
    const needs = !!mentionAllOf(body);
    await checkBoardPost(tx, ctx, actor, resolved, needs);
    if (needs) {
      if (
        !broadcast ||
        broadcast.expires <= Date.now() ||
        claimed.get(broadcast) !== broadcastKey(tx, actor, conversationId, body)
      )
        throw notFound(BOARD_NOT_FOUND);
      claimed.delete(broadcast);
    }
    return resolved;
  }
  const resource = channelResource(resolved.facts);
  await ctx.perms.assertCan(req, tx, "channel.post", resource);
  if (opts.body !== undefined && mentionAllOf(opts.body)) {
    await ctx.perms.assertCan(req, tx, "channel.mention_all", resource);
    const retry =
      opts.clientMessageId !== undefined && (await isOwnRetry(tx, authOf(req).userId, opts.clientMessageId));
    if (!retry) {
      // Validate before claiming, as the message route does: a refused card never spends the minute (07.1-14).
      if (opts.columnId !== undefined) await assertColumnOnBoard(tx, resolved.conv.id, opts.columnId);
      await claimMentionAll(ctx.core, resolved.conv.id);
    }
  }
  return resolved;
}

/** 400 `invalid_column` unless the column belongs to this board (the card service re-checks under the lock). */
async function assertColumnOnBoard(tx: Tx, conversationId: string, columnId: string): Promise<void> {
  const [column] = await tx
    .select({ id: boardColumns.id })
    .from(boardColumns)
    .where(and(eq(boardColumns.id, columnId), eq(boardColumns.conversationId, conversationId)))
    .limit(1);
  if (!column) throw badRequest("That column is not on this board", "invalid_column");
}
