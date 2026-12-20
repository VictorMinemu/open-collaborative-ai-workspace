import {
  Id,
  type MiniAppCollection,
  MiniAppDigest,
  MiniAppKey,
  type MiniAppManifest,
  topic,
} from "@ocw/contracts";
import { type Tx, tenantOf } from "@ocw/db";
import { z } from "zod";
import { HttpError } from "../../lib/errors";
import { lockMiniAppBoards, projectMiniAppBoard } from "../chat";
import type { MiniAppActor } from "./authority";
import { type MiniApps, unavailable } from "./context";

export function boardContext(ctx: MiniApps) {
  return { core: ctx.core, perms: ctx.perms, access: ctx.conversations };
}

const bindings = z.record(
  MiniAppKey,
  z.strictObject({ channelId: Id, fingerprint: MiniAppDigest, defaultColumn: Id.nullable() }),
);
const verified = z.object({ boards: bindings });
export type BoardAccess = { original: MiniAppCollection; expected: string };
export function boardOf(access: { boards: ReadonlyMap<string, BoardAccess> }, alias: string) {
  const board = access.boards.get(alias);
  if (!board) throw unavailable();
  return board;
}

/** Approval commits to Chat's current template and destination as well as the
 * authored descriptor. Neither the requester nor the reviewer can lend access. */
export async function reviewBoards(tx: Tx, ctx: MiniApps, userId: string, manifest: MiniAppManifest) {
  const viewer = tenantOf(tx).userId;
  if (!viewer) throw unavailable();
  const boards: z.infer<typeof bindings> = {};
  for (const c of manifest.collections) {
    if (c.source.kind !== "board") continue;
    const { channelId } = c.source;
    if (
      userId !== viewer &&
      !(await ctx.conversations.isReadable(tx, userId, channelId, { kinds: ["channel"] }))
    )
      throw unavailable();
    const { fingerprint, defaultColumn } = await projectMiniAppBoard(
      tx,
      boardContext(ctx),
      { userId: viewer },
      c,
    );
    boards[c.alias] = { channelId, fingerprint, defaultColumn };
  }
  return boards;
}

/** Only a previously reviewed source can contribute a conversation stream. */
function reviewedChannels(value: unknown) {
  const review = verified.safeParse(value);
  if (!review.success) throw unavailable();
  return Array.from(new Set(Object.values(review.data.boards).map((b) => b.channelId))).sort();
}
export const boardTopics = (value: unknown) => reviewedChannels(value).map((id) => topic("conv", id));
export async function lockReviewBoards(tx: Tx, value: unknown) {
  await lockMiniAppBoards(tx, reviewedChannels(value));
}

export async function liveBoard(
  tx: Tx,
  ctx: MiniApps,
  actor: MiniAppActor,
  c: MiniAppCollection,
  value: unknown,
) {
  const parsed = verified.safeParse(value);
  if (c.source.kind !== "board" || !parsed.success) throw unavailable();
  const binding = parsed.data.boards[c.alias];
  if (!binding || binding.channelId !== c.source.channelId) throw unavailable();
  try {
    const live = await projectMiniAppBoard(tx, boardContext(ctx), actor, c, binding.fingerprint);
    return { collection: live.collection, board: { original: c, expected: binding.fingerprint } };
  } catch (error) {
    if (error instanceof HttpError && error.code === "mini_app_unavailable") return null;
    throw error;
  }
}
