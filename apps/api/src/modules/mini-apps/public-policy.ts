import type { Tx } from "@ocw/db";
import { sql } from "drizzle-orm";
import type { Core } from "../../core";
import { type MiniApps, unavailable } from "./context";
import { appHash } from "./mini-app-version";

type Installation = { generation: number; hash: string; enabled: boolean };
const installations = new WeakMap<Core, Installation>();

/** Observe once at process startup, including when public sharing is disabled.
 * Serving instances only compare. A stale process cannot advance or reacquire the epoch. */
export async function observePublicPolicy(core: Core) {
  const { env } = core;
  const enabled = env.miniAppPublicEnabled && !!env.miniAppViewerOrigin && !!env.miniAppPublicOrigin;
  const hash = appHash("deployment", [
    env.OCW_PUBLIC_WEB_URL,
    env.OCW_PUBLIC_API_URL,
    env.miniAppViewerOrigin ?? null,
    env.miniAppPublicOrigin ?? null,
    enabled,
  ]);
  const generation = await core.db.lookups.observeMiniAppPolicy(hash, enabled);
  installations.set(core, { generation, hash, enabled });
}

export async function currentPublicPolicy(tx: Tx, ctx: MiniApps) {
  const active = installations.get(ctx.core);
  if (!active?.enabled || !ctx.core.env.miniAppPublicEnabled) return null;
  const result = await tx.execute<{ valid: boolean }>(
    sql`select app.mini_app_policy_current(${active.generation},${active.hash}) as valid`,
  );
  return result.rows[0]?.valid ? active : null;
}

export async function requirePublicPolicy(tx: Tx, ctx: MiniApps) {
  const state = await currentPublicPolicy(tx, ctx);
  if (!state) throw unavailable();
  return state;
}

/** A shell has no tenant yet. Check the one installation row through the same
 * purpose-limited predicate used after routing a submitted digest. */
export async function servesPublicShell(ctx: MiniApps) {
  const current = installations.get(ctx.core);
  if (!current?.enabled || !ctx.core.env.miniAppPublicEnabled) return false;
  return ctx.core.db.lookups.miniAppPolicyCurrent(current.generation, current.hash);
}
