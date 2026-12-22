import type { PoolPolicy, PoolProvider, PoolScope } from "@ocw/contracts";
import { accountPoolAccounts, accountPoolPolicies, type Tx, tenantOf } from "@ocw/db";
import { and, eq, isNull } from "drizzle-orm";
import type { Core } from "../../core";
import { earliestReset, isCooling, type PoolCandidate, pickAccount } from "./select";
import { listPoolAccounts, loadPoolPolicy, type PoolAccountRow } from "./store";
import { openPoolToken } from "./tokens";

/**
 * Which pool account a consumer gets (Phase 07.18, D-04, D-05, D-06, PD-06, PD-07, PD-16, PD-18). Every function runs
 * in the caller's tenant transaction, so another organization's accounts are never candidates (RLS). `selectAccount`
 * is the only writer of `last_used_at` and `wrr_current` and serializes on the provider's policy row.
 */

/**
 * Who an account serves: a Work Zone session, the organization's bots (the cell), or (ADR-0114) one server-side utility
 * call the API makes itself on a server-held ChatGPT account (an agent chat's title when its owner has no model).
 */
export type PoolConsumer = "work_zone" | "bots" | "utility";

export interface UsableContext {
  /** The Work Zone session's device (a ChatGPT slot serves only its own device); null for bots. */
  deviceId: string | null;
  consumer: PoolConsumer;
  /** The provider policy's scope (PD-18): which consumers Claude token accounts serve. */
  scope: PoolScope;
  /**
   * 07.18.1 (D-02, D-08): the device announced `hello.modelProxy`, so it can run on a `server_chatgpt` account through
   * the model proxy; absent = false (an older daemon keeps the 07.18 accounts only).
   */
  modelProxy?: boolean;
  /**
   * 07.18.1 review WR-04: only accounts the model proxy itself can serve (a Claude `token`, a `server_chatgpt`); a
   * switch made through the proxy never lands on a device's own sign-in slot. Absent = false.
   */
  proxyOnly?: boolean;
  now: Date;
}

const cooldownOf = (row: Pick<PoolAccountRow, "cooldownUntil">) =>
  row.cooldownUntil === null ? null : new Date(row.cooldownUntil);

/**
 * Whether the account could ever serve this consumer, cooling aside: live (not removed), enabled, a credential that
 * needs no new sign-in, and the kind of the consumer (PD-18): a Claude token whose scope covers it, a ChatGPT slot of
 * this very device for the Work Zone, a cell profile for bots, a server-held ChatGPT account (07.18.1 D-08) for the Work
 * Zone on a device that announced the model proxy only, and for the API's own utility calls (ADR-0114).
 */
export function servesConsumer(row: PoolAccountRow, ctx: Omit<UsableContext, "now">): boolean {
  if (row.removedAt !== null || !row.enabled || row.credentialState !== "ok") return false;
  if (ctx.proxyOnly === true && row.kind !== "token" && row.kind !== "server_chatgpt") return false;
  switch (row.kind) {
    case "token":
      return (
        row.provider === "claude" &&
        ctx.consumer !== "utility" &&
        (ctx.scope === "all" || ctx.scope === ctx.consumer)
      );
    case "device_slot":
      return ctx.consumer === "work_zone" && ctx.deviceId !== null && row.deviceId === ctx.deviceId;
    case "cell_profile":
      return ctx.consumer === "bots";
    case "server_chatgpt":
      return (
        row.provider === "chatgpt" &&
        ((ctx.consumer === "work_zone" && ctx.modelProxy === true) || ctx.consumer === "utility")
      );
  }
}

/** Whether the account may serve this consumer now: `servesConsumer` and not cooling (D-06). */
export function usableFor(row: PoolAccountRow, ctx: UsableContext): boolean {
  return servesConsumer(row, ctx) && !isCooling(cooldownOf(row), ctx.now);
}

export interface SelectAccountInput {
  provider: PoolProvider;
  deviceId: string | null;
  consumer: PoolConsumer;
  /** 07.18.1 (D-08): the device announced the model proxy (see `UsableContext.modelProxy`); absent = false. */
  modelProxy?: boolean;
  /** 07.18.1 review WR-04: only accounts the model proxy can serve (see `UsableContext.proxyOnly`); absent = false. */
  proxyOnly?: boolean;
  now: Date;
  /** Accounts that may not be chosen (the one being replaced). */
  exclude?: readonly string[];
}

export type SelectAccountResult =
  | { row: PoolAccountRow; policy: PoolPolicy }
  | {
      none: true;
      policy: PoolPolicy;
      /** The soonest cooldown end among the accounts that would serve this consumer, or null (none cools). */
      earliestReset: Date | null;
      /** Whether the provider has any live account at all (an empty pool keeps today's device-login path). */
      poolEmpty: boolean;
    };

const toPolicy = (row: typeof accountPoolPolicies.$inferSelect): PoolPolicy => ({
  provider: row.provider,
  strategy: row.strategy,
  scope: row.scope,
  fallbackToDeviceLogin: row.fallbackToDeviceLogin,
  updatedAt: new Date(row.updatedAt).toISOString(),
});

/**
 * The provider's policy row, created with the defaults when missing, LOCKED `FOR UPDATE` (PD-07): two starts of one
 * organization pick one after the other, the second seeing the first one's `last_used_at` and `wrr_current`.
 */
async function lockPolicy(tx: Tx, provider: PoolProvider): Promise<PoolPolicy> {
  await tx
    .insert(accountPoolPolicies)
    .values({ organizationId: tenantOf(tx).organizationId, provider })
    .onConflictDoNothing();
  const [row] = await tx
    .select()
    .from(accountPoolPolicies)
    .where(eq(accountPoolPolicies.provider, provider))
    .for("update");
  if (!row) throw new Error("pool policy row missing after upsert");
  return toPolicy(row);
}

const candidateOf = (row: PoolAccountRow): PoolCandidate => ({
  id: row.id,
  priority: row.priority,
  weight: row.weight,
  lastUsedAt: row.lastUsedAt === null ? null : new Date(row.lastUsedAt).getTime(),
  wrrCurrent: row.wrrCurrent,
  createdAt: new Date(row.createdAt).getTime(),
});

/**
 * Chooses the account a consumer starts on (or must change to): locks the policy, filters the live rows with
 * `usableFor`, picks with the strategy, and writes `last_used_at` (every strategy) and each candidate's `wrr_current`
 * (weighted) in the same transaction (PD-07).
 */
export async function selectAccount(tx: Tx, input: SelectAccountInput): Promise<SelectAccountResult> {
  const policy = await lockPolicy(tx, input.provider);
  const live = await listPoolAccounts(tx, input.provider);
  const ctx: UsableContext = {
    deviceId: input.deviceId,
    consumer: input.consumer,
    scope: policy.scope,
    modelProxy: input.modelProxy === true,
    proxyOnly: input.proxyOnly === true,
    now: input.now,
  };
  const exclude = new Set(input.exclude ?? []);
  const candidates = live.filter((r) => !exclude.has(r.id) && usableFor(r, ctx));
  const pick = pickAccount(policy.strategy, candidates.map(candidateOf));
  if (!pick) {
    return {
      none: true,
      policy,
      earliestReset: earliestReset(
        live.filter((r) => servesConsumer(r, ctx)).map((r) => ({ cooldownUntil: cooldownOf(r) })),
        input.now,
      ),
      poolEmpty: live.length === 0,
    };
  }
  if (policy.strategy === "weighted") {
    for (const c of candidates) {
      const next = pick.wrr.get(c.id);
      if (next !== undefined && next !== c.wrrCurrent) {
        await tx
          .update(accountPoolAccounts)
          .set({ wrrCurrent: next })
          .where(eq(accountPoolAccounts.id, c.id));
      }
    }
  }
  const [row] = await tx
    .update(accountPoolAccounts)
    .set({ lastUsedAt: input.now.toISOString() })
    .where(and(eq(accountPoolAccounts.id, pick.id), isNull(accountPoolAccounts.removedAt)))
    .returning();
  if (!row) throw new Error("selected pool account vanished");
  return { row, policy };
}

/** One live or removed account of the organization, by id (RLS: never another organization's). */
export async function getPoolAccount(tx: Tx, id: string): Promise<PoolAccountRow | null> {
  const [row] = await tx.select().from(accountPoolAccounts).where(eq(accountPoolAccounts.id, id)).limit(1);
  return row ?? null;
}

/**
 * The account as a stored command names it (PD-02): never the token. 07.18.1 (D-02, ADR-0057): a device that announced
 * the model proxy gets the `proxy` form; its credential (a model-proxy JWT) is minted when the frame is sent and added
 * to that sent copy only.
 */
export type StoredSessionAccount =
  | { kind: "token"; accountId: string; label: string }
  | { kind: "device_slot"; accountId: string; label: string; slotId: string }
  | { kind: "proxy"; accountId: string; label: string; provider: PoolProvider };

/**
 * The stored form of an account for a `session.start` or `prompt` payload, or null for a kind sessions never use. With
 * `modelProxy` (the device announced it), a `token` or `server_chatgpt` account is the `proxy` form; without it the
 * 07.18 forms, and a `server_chatgpt` account is null (an older daemon never runs on one, D-02).
 */
export function storedSessionAccount(
  row: PoolAccountRow,
  opts: { modelProxy?: boolean } = {},
): StoredSessionAccount | null {
  if (opts.modelProxy === true && (row.kind === "token" || row.kind === "server_chatgpt")) {
    return { kind: "proxy", accountId: row.id, label: row.label, provider: row.provider };
  }
  if (row.kind === "token") return { kind: "token", accountId: row.id, label: row.label };
  if (row.kind === "device_slot" && row.slotId !== null) {
    return { kind: "device_slot", accountId: row.id, label: row.label, slotId: row.slotId };
  }
  return null;
}

/** PD-16: why a start (or a turn) has no account. The web formats the time; the API sends the ISO instant. */
export function noAccountSentence(resetsAt: Date | null): string {
  return resetsAt
    ? `No account in the pool is ready. The earliest resets at ${resetsAt.toISOString()}.`
    : "No account in the pool is ready. Add one in Settings › Account pool.";
}

/** What the Work Zone needs from the pool (a port, so services built without the module pass null). */
export interface AccountPoolPort {
  select(tx: Tx, input: SelectAccountInput): Promise<SelectAccountResult>;
  get(tx: Tx, id: string): Promise<PoolAccountRow | null>;
  /** The token of a token account, or null (removed, no secret, a seal that does not open). Server-side only. */
  open(tx: Tx, row: PoolAccountRow): Promise<string | null>;
  policy(tx: Tx, provider: PoolProvider): Promise<PoolPolicy>;
}

export function createAccountPoolPort(core: Pick<Core, "secrets">): AccountPoolPort {
  return {
    select: selectAccount,
    get: getPoolAccount,
    open: (tx, row) => openPoolToken(tx, core.secrets, row),
    policy: loadPoolPolicy,
  };
}
/** Read-only half of a reserved Work Zone start. Bind review to the proxy
 * payer the strategy would choose. Never rotate the pool during preview. */
export async function previewProxyAccount(
  tx: Tx,
  deviceId: string,
  provider: PoolProvider,
  now: Date,
  pinned?: string,
) {
  const policy = await loadPoolPolicy(tx, provider);
  const live = await listPoolAccounts(tx, provider);
  const eligible = live.filter((row) =>
    usableFor(row, {
      deviceId,
      consumer: "work_zone",
      scope: policy.scope,
      modelProxy: true,
      proxyOnly: true,
      now,
    }),
  );
  if (pinned) return eligible.find((row) => row.id === pinned) ?? null;
  const choice = pickAccount(policy.strategy, eligible.map(candidateOf));
  return choice ? (eligible.find((row) => row.id === choice.id) ?? null) : null;
}
