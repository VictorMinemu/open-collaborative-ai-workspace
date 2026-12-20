import {
  isMiniAppChange,
  miniAppLimits as limits,
  MiniAppDone,
  MiniAppMount,
  MiniAppMountRef,
  MiniAppMountRequest,
  MiniAppRenewed,
  MiniAppResult,
  MiniAppRpc,
  MiniAppRpcReply,
  mentionAllOf,
} from "@ocw/contracts";
import { miniAppMounts as mounts, type Tx, withSavepoint } from "@ocw/db";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import type { App } from "../../core";
import { HttpError } from "../../lib/errors";
import { type BoardBroadcastClaim, prepareMiniAppBoardBroadcast } from "../chat";
import { activeCollection, lockApp, lockAppSources } from "./access";
import { boardContext, boardOf } from "./board";
import { type AppUser, limit, type MiniApps, stale, unavailable } from "./context";
import { appUser, memberRoute } from "./member-route";
import {
  closeMiniAppMount,
  openMiniAppMount,
  recheckDelivery,
  renewMiniAppMount,
  verifyMount,
} from "./mounts";
import { readCollection } from "./read";
import { mutationTicket } from "./receipts";
import { appParams } from "./share-routes";
import { takeAppSlot } from "./slots";
import { mutateMiniApp } from "./write";

function checkPath(appId: string, value: { scope: { appId: string } }) {
  if (value.scope.appId !== appId) throw unavailable();
}

async function prepareBroadcast(ctx: MiniApps, user: AppUser, rpc: MiniAppRpc) {
  const { call, confirmation } = rpc;
  if (
    !confirmation ||
    !isMiniAppChange(call) ||
    call.op === "ocw.db.delete" ||
    !Object.values(call.values).some((value) => typeof value === "string" && !!mentionAllOf(value))
  )
    return;
  const prepare = await ctx.core.db.withTenant(user, async (tx) => {
    const { access, mount } = await verifyMount(tx, ctx, user, rpc.mountId, rpc);
    if (mount.lastCall + 1 !== rpc.seq) throw stale();
    const c = activeCollection(access, call.alias, call.op === "ocw.db.create" ? "create" : "update");
    if (c.source.kind !== "board" || (await mutationTicket(tx, access, c.id, call, confirmation)).replay)
      return;
    const { original, expected } = boardOf(access, c.alias);
    return prepareMiniAppBoardBroadcast(tx, boardContext(ctx), access.actor, original, expected, call);
  });
  return prepare?.();
}

async function dispatch(
  tx: Tx,
  ctx: MiniApps,
  user: AppUser,
  rpc: MiniAppRpc,
  broadcast?: BoardBroadcastClaim,
): Promise<MiniAppResult> {
  const { mountId, call, seq } = rpc;
  if (isMiniAppChange(call)) await lockAppSources(tx, ctx, { userId: user.userId }, rpc.scope, call.alias);
  await lockApp(tx, rpc.scope.appId);
  const { mount, access } = await verifyMount(tx, ctx, user, mountId, rpc);
  if (seq !== mount.lastCall + 1) throw stale();
  const watching = z.array(z.string()).max(limits.subscriptions).parse(mount.subscriptions);
  const subscribe = call.op === "ocw.db.subscribe";
  if (subscribe || call.op === "ocw.db.unsubscribe") {
    activeCollection(access, call.alias, "subscribe");
    const i = watching.indexOf(call.alias);
    if (subscribe && i === -1) {
      if (watching.length >= limits.subscriptions) throw limit();
      watching.push(call.alias);
    } else if (!subscribe && i !== -1) watching.splice(i, 1);
  }
  const [claimed] = await tx
    .update(mounts)
    .set({ lastCall: seq, subscriptions: watching.sort() })
    .where(
      and(
        eq(mounts.id, mountId),
        eq(mounts.lastCall, seq - 1),
        isNull(mounts.closedAt),
        gt(mounts.expiresAt, sql`clock_timestamp()`),
      ),
    )
    .returning({ id: mounts.id });
  if (!claimed) throw stale();
  if (call.op === "ocw.db.subscribe" || call.op === "ocw.db.unsubscribe")
    return { kind: "subscription", active: subscribe };
  if (!isMiniAppChange(call)) return readCollection(tx, ctx, access, call, mountId);
  const confirmation = rpc.confirmation;
  if (!confirmation) throw unavailable();
  try {
    return await withSavepoint(
      tx,
      (sp) => mutateMiniApp(sp, ctx, { userId: user.userId }, rpc.scope, call, confirmation, broadcast),
      () => true,
    );
  } catch (error) {
    if (error instanceof HttpError) {
      if (error.code === "mini_app_conflict") return { kind: "error", code: "conflict" };
      if (error.code === "mini_app_limit") return { kind: "error", code: "quota" };
      if (error.code === "mini_app_invalid") return { kind: "error", code: "invalid" };
    }
    throw error;
  }
}

export async function dispatchMiniApp(ctx: MiniApps, user: AppUser, rpc: MiniAppRpc) {
  await recheckDelivery(ctx, user, rpc);
  const release = await takeAppSlot(ctx.core.bus.pub, user.organizationId, user.userId, rpc.mountId).catch(
    () => null,
  );
  if (!release) throw limit();
  try {
    const broadcast = await prepareBroadcast(ctx, user, rpc);
    const result = await ctx.core.db.withTenant(user, (tx) => dispatch(tx, ctx, user, rpc, broadcast));
    const response = MiniAppResult.parse(result);
    await recheckDelivery(ctx, user, rpc);
    return response;
  } finally {
    await release();
  }
}

export function registerMemberRoutes(app: App, ctx: MiniApps) {
  const base = "/mini-apps/:appId/";
  const options = { ...memberRoute(ctx), bodyLimit: limits.requestBytes };
  const schema = { tags: ["mini-apps"], params: appParams };
  app.post(
    base + "mounts",
    { ...options, schema: { ...schema, body: MiniAppMountRequest, response: { 200: MiniAppMount } } },
    async (req) => {
      checkPath(req.params.appId, req.body);
      return openMiniAppMount(ctx, appUser(req), req.body.scope);
    },
  );
  app.post(
    base + "rpc",
    { ...options, schema: { ...schema, body: MiniAppRpc, response: { 200: MiniAppRpcReply } } },
    async (req) => {
      checkPath(req.params.appId, req.body);
      const {
        scope,
        mountId,
        seq,
        call: { alias, op },
      } = req.body;
      const result = await dispatchMiniApp(ctx, appUser(req), req.body);
      return MiniAppRpcReply.parse({ scope, mountId, seq, alias, op, result });
    },
  );
  app.post(
    base + "renew",
    { ...options, schema: { ...schema, body: MiniAppMountRef, response: { 200: MiniAppRenewed } } },
    async (req) => {
      checkPath(req.params.appId, req.body);
      return renewMiniAppMount(ctx, appUser(req), req.body);
    },
  );
  app.post(
    base + "close",
    { ...options, schema: { ...schema, body: MiniAppMountRef, response: { 200: MiniAppDone } } },
    async (req) => {
      checkPath(req.params.appId, req.body);
      return closeMiniAppMount(ctx, appUser(req), req.body);
    },
  );
}
