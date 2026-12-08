import {
  type AccountPoolPreview,
  type AccountSourcePreview,
  POOL_PROVIDER_OF_RUNTIME,
  type PoolPolicy,
  type PoolProvider,
  type RuntimeId,
  RuntimeInfo,
} from "@ocw/contracts";
import { devices, type Tx } from "@ocw/db";
import { inArray } from "drizzle-orm";
import { z } from "zod";
import { earliestReset } from "./select";
import { servesConsumer, type UsableContext, usableFor } from "./selection";
import { listPoolAccounts, loadPoolPolicy, type PoolAccountRow } from "./store";

/**
 * What a new Work Zone session on a device would run on (Phase 07.18, D-06, D-11, PD-16, PD-19; 07.18.1 D-12, D-13):
 * the pool (with its strategy and how many accounts are ready), the device's own login, nothing (with the earliest
 * reset), or "update the app" (`update_needed`: the pool could serve this runtime only if the device's app supported
 * the model proxy, and the device cannot run it any other way). The same `usableFor`, policy and fallback rule as
 * `selectAccount` and `createWorkSession`, but it never writes and never locks. No label, account id or token is part of
 * the answer. The caller decides that the viewer may see the device.
 *
 * `update_needed` never takes a Start away (D-02 regression): a device whose own login is signed in keeps
 * `device_login` (a pool device only while the policy allows the fallback), and a 07.18 device keeps `pool` for the
 * accounts it can already use (a Claude setup-token).
 */
export async function previewAccountSources(
  tx: Tx,
  input: { deviceId: string; now: Date },
): Promise<AccountPoolPreview | null> {
  const all = await previewAccountSourcesForDevices(tx, [input.deviceId], input.now);
  return all.get(input.deviceId) ?? null;
}

/** One provider's policy and live accounts, read once per call (the batch shares them across devices). */
interface ProviderPool {
  policy: PoolPolicy;
  live: PoolAccountRow[];
}

/** The device facts the rule reads (from its own hello only). */
interface PreviewDevice {
  id: string;
  accountPoolVersion: number | null;
  modelProxyVersion: number | null;
  runtimeInfo: unknown;
}

/**
 * The preview of every listed device (07.18.1 D-12: `GET /devices` and the `account.sources` frame), with each
 * provider's policy and live accounts read once. A device of another organization is not found (RLS) and is absent
 * from the map; so is an unknown id.
 */
export async function previewAccountSourcesForDevices(
  tx: Tx,
  deviceIds: readonly string[],
  now: Date,
): Promise<Map<string, AccountPoolPreview>> {
  const out = new Map<string, AccountPoolPreview>();
  if (deviceIds.length === 0) return out;
  const rows = await tx
    .select({
      id: devices.id,
      accountPoolVersion: devices.accountPoolVersion,
      modelProxyVersion: devices.modelProxyVersion,
      runtimeInfo: devices.runtimeInfo,
    })
    .from(devices)
    .where(inArray(devices.id, [...new Set(deviceIds)]));
  if (rows.length === 0) return out;
  const pools = new Map<PoolProvider, ProviderPool>();
  const poolOf = async (provider: PoolProvider): Promise<ProviderPool> => {
    let p = pools.get(provider);
    if (!p) {
      p = { policy: await loadPoolPolicy(tx, provider), live: await listPoolAccounts(tx, provider) };
      pools.set(provider, p);
    }
    return p;
  };
  for (const d of rows) {
    out.set(d.id, {
      "claude-code": sourceFor(d, "claude-code", await poolOf(POOL_PROVIDER_OF_RUNTIME["claude-code"]), now),
      codex: sourceFor(d, "codex", await poolOf(POOL_PROVIDER_OF_RUNTIME.codex), now),
    });
  }
  return out;
}

/** The one rule (D-12): where a new session of `runtime` on `d` would get its account. */
function sourceFor(
  d: PreviewDevice,
  runtime: RuntimeId,
  pool: ProviderPool,
  now: Date,
): AccountSourcePreview {
  const { policy, live } = pool;
  const loggedIn =
    z
      .array(RuntimeInfo)
      .catch([])
      .parse(d.runtimeInfo)
      .find((r) => r.id === runtime)?.loggedIn === true;
  const base = { deviceId: d.id, consumer: "work_zone" as const, scope: policy.scope, now };
  // What an up-to-date app on this device could run on (07.18.1: the pool through the model proxy).
  const readyIfUpdated = live.filter((r) => usableFor(r, { ...base, modelProxy: true })).length;
  // PD-04: a daemon without pool support runs on its own login. D-13: when that login is absent and only an update
  // would let the pool serve it, the answer is "update the app" (it could not start either way).
  if (d.accountPoolVersion === null) {
    if (loggedIn) return { source: "device_login" };
    return readyIfUpdated > 0 ? { source: "update_needed" } : { source: "device_login" };
  }
  const ctx: UsableContext = { ...base, modelProxy: d.modelProxyVersion !== null };
  const readyHere = live.filter((r) => usableFor(r, ctx)).length;
  if (readyHere > 0) return { source: "pool", strategy: policy.strategy, ready: readyHere };
  // D-02, D-13: a 07.18 daemon (pool, no model proxy) where only a server-held account is ready: its own login when the
  // policy allows the fallback and it is signed in (today's answer), otherwise only an update would serve it.
  if (d.modelProxyVersion === null && readyIfUpdated > 0) {
    return loggedIn && policy.fallbackToDeviceLogin
      ? { source: "device_login" }
      : { source: "update_needed" };
  }
  if (!policy.fallbackToDeviceLogin || (!loggedIn && live.length > 0)) {
    const reset = earliestReset(
      live
        .filter((r) => servesConsumer(r, ctx))
        .map((r) => ({ cooldownUntil: r.cooldownUntil === null ? null : new Date(r.cooldownUntil) })),
      now,
    );
    return { source: "none", resetsAt: reset?.toISOString() ?? null };
  }
  return { source: "device_login" };
}
