import {
  CreateBoardCardRequest,
  type MiniAppChange,
  type MiniAppCollection,
  type MiniAppReceipt,
  matchesAppField,
  mentionAllOf,
  UpdateBoardCardRequest,
} from "@ocw/contracts";
import { type Tx, tenantOf } from "@ocw/db";
import type { Core } from "../../../core";
import { HttpError } from "../../../lib/errors";
import { appHash } from "../../../lib/mini-app-hash";
import { loadDirectory } from "../directory";
import { dtoOf } from "../message-actions";
import {
  type BoardBroadcastClaim,
  type BoardGuardCtx,
  type BoardPrincipal,
  prepareBoardBroadcast,
  readableBoard,
  writableBoard,
} from "./access";
import { boardUnavailable, lockMiniAppBoards, projectMiniAppBoard } from "./mini-app-projection";
import { type AfterHumanPost, broadcastText } from "./routes";
import { createAgentBoardCard, createBoardCard, updateBoardCard } from "./service";

const afterPost = new WeakMap<Core, AfterHumanPost>();
export function registerAppBoardPoster(core: Core, post: AfterHumanPost) {
  afterPost.set(core, post);
}

function checkedFields(c: MiniAppCollection, call: MiniAppChange) {
  if (call.alias !== c.alias || call.op === "ocw.db.delete") throw boardUnavailable();
  const create = call.op === "ocw.db.create";
  if (!c.operations.includes(create ? "create" : "update")) throw boardUnavailable();
  const fields: Record<string, string | number | null> = {};
  for (const [id, value] of Object.entries(call.values)) {
    const field = c.fields.find((f) => f.id === id);
    if (!field?.writable || !matchesAppField(field, value) || typeof value === "boolean")
      throw boardUnavailable();
    fields[id] = value;
  }
  if (create) {
    if (c.fields.some((f) => f.required && !Object.hasOwn(fields, f.id))) throw boardUnavailable();
  } else
    for (const id of call.unset) {
      const field = c.fields.find((f) => f.id === id);
      if (!field?.writable || field.required || Object.hasOwn(fields, id)) throw boardUnavailable();
      fields[id] = null;
    }
  return fields;
}

/** A broadcast uses Chat's ordinary one-per-channel limit. Only the returned function
 * reaches Redis, after the initial short transaction. Authorization is checked again on write. */
export async function prepareMiniAppBoardBroadcast(
  tx: Tx,
  ctx: BoardGuardCtx,
  actor: BoardPrincipal,
  c: MiniAppCollection,
  expected: string,
  call: MiniAppChange,
) {
  if (c.source.kind !== "board" || actor.agentId !== undefined) throw boardUnavailable();
  const { collection } = await projectMiniAppBoard(tx, ctx, actor, c, expected);
  const body = broadcastText({ fields: checkedFields(collection, call) });
  if (!mentionAllOf(body)) return null;
  return prepareBoardBroadcast(tx, ctx, actor, c.source.channelId, body);
}

export async function writeMiniAppBoard(
  tx: Tx,
  ctx: BoardGuardCtx,
  actor: BoardPrincipal,
  c: MiniAppCollection,
  expected: string,
  call: MiniAppChange,
  requestId: string,
  broadcast?: BoardBroadcastClaim,
): Promise<MiniAppReceipt> {
  const { clientKind, sessionId } = tenantOf(tx);
  if (actor.agentId !== undefined) {
    if (
      actor.userId !== tenantOf(tx).userId ||
      c.source.kind !== "board" ||
      actor.turnBoardId !== c.source.channelId ||
      call.op !== "ocw.db.create" ||
      broadcast ||
      !actor.turnMessageId
    )
      throw boardUnavailable();
    const { channelId } = c.source;
    await lockMiniAppBoards(tx, [channelId]);
    const { collection, defaultColumn } = await projectMiniAppBoard(tx, ctx, actor, c, expected);
    const fields = checkedFields(collection, call);
    if (!defaultColumn || mentionAllOf(broadcastText({ fields }))) throw boardUnavailable();
    const { conv } = await readableBoard({ miniAppActor: actor }, tx, ctx, channelId);
    const author = { kind: "agent" as const, id: actor.agentId, onBehalfOfUserId: actor.userId };
    const input = CreateBoardCardRequest.parse({
      description: "Mini app entry",
      fields,
      columnId: defaultColumn,
      clientMessageId: appHash("agent-board-card", [
        conv.organizationId,
        conv.id,
        actor.agentId,
        actor.userId,
        c.id,
        requestId,
      ]),
    });
    const result = await createAgentBoardCard(tx, ctx.core, ctx.perms, {
      conv,
      author,
      input,
      fromMiniApp: true,
    });
    if (!result.created) throw boardUnavailable();
    return { kind: "saved", id: result.card.messageId, version: result.card.version };
  }
  if (
    actor.userId !== tenantOf(tx).userId ||
    !sessionId ||
    c.source.kind !== "board" ||
    (clientKind !== "web" && clientKind !== "desktop" && clientKind !== "mobile") ||
    call.op === "ocw.db.delete"
  )
    throw boardUnavailable();
  const channelId = c.source.channelId;
  const { core, perms } = ctx;
  try {
    await lockMiniAppBoards(tx, [channelId]);
    const { collection, defaultColumn } = await projectMiniAppBoard(tx, ctx, actor, c, expected);
    const fields = checkedFields(collection, call);
    const { conv } = await writableBoard({ miniAppActor: actor, broadcast }, tx, ctx, channelId, {
      body: broadcastText({ fields }),
    });
    const author = { kind: "user", id: actor.userId } as const;
    const deps = { audit: core.audit, realtime: core.realtime, jobs: core.jobs };
    if (call.op === "ocw.db.create") {
      const post = afterPost.get(core);
      if (!post || !defaultColumn) throw boardUnavailable();
      const input = CreateBoardCardRequest.parse({
        description: "Mini app entry",
        fields,
        columnId: defaultColumn,
        clientMessageId: appHash("board-card", [conv.organizationId, conv.id, actor.userId, c.id, requestId]),
      });
      const result = await createBoardCard(tx, deps, { conv, author, input, clientKind, sessionId, perms });
      if (!result.created) throw boardUnavailable();
      await post(
        tx,
        conv,
        await loadDirectory(tx),
        result.result,
        { id: actor.userId },
        mentionAllOf(result.result.row.body),
      );
      return { kind: "saved", id: result.card.messageId, version: result.card.version };
    }
    const input = UpdateBoardCardRequest.parse({ fields, expectedVersion: call.version });
    const card = await updateBoardCard(tx, deps, {
      conv,
      messageId: call.id,
      actor: author,
      input,
      sessionId,
      perms,
      onTextEdited: async (etx, edit) =>
        core.chatEvents.messageEdited(etx, {
          conv: { id: conv.id, kind: "channel", organizationId: conv.organizationId },
          message: await dtoOf(etx, edit.row, edit.dir),
          editorId: actor.userId,
          previousMentions: edit.previousMentions,
        }),
    });
    return { kind: "saved", id: card.messageId, version: card.version };
  } catch (error) {
    if (error instanceof HttpError && error.code === "board_card_version_conflict")
      throw new HttpError(409, "mini_app_conflict", "This entry changed. Open it again.");
    throw boardUnavailable();
  }
}
