import { createOpenAI } from "@ai-sdk/openai";
import type { AiChatPolicy, ModelRef } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import type { Core } from "../../core";
import { type EgressPolicy, egressFor } from "../../lib/egress";
import {
  getPoolAccount,
  listPoolAccounts,
  markLimited,
  markNeedsSignIn,
  PoolCredentialUnavailableError,
  selectAccount,
  serverChatgptAccessToken,
  servesConsumer,
} from "../account-pool";
import { type AccountVerdict, classifyUpstream, OPENAI_UPSTREAM } from "../model-proxy";
import { type PlanModel, parsePlanCatalog } from "./chatgpt-plan/catalog";
import { loadAiChatPolicy } from "./policy";

/**
 * The organization's subscription account pool as the model of ONE server-side utility call (ADR-0114, partially
 * superseding ADR-0017's "never pooled" for this call only): today an agent chat's title and emoji when its owner has
 * no organization key and no usable ChatGPT plan of their own. Never an AI chat answer, never a bot turn.
 *
 * - The account is a server-held ChatGPT account (`server_chatgpt`, ADR-0057), chosen by the pool's own strategy
 *   (`selectAccount`, consumer `utility`: cooling, disabled and `needs_sign_in` accounts are never candidates; the
 *   tenant transaction's RLS never shows another organization's accounts). Its access token comes only from
 *   `serverChatgptAccessToken` (the server is its only holder and refresher), lives in this closure for the one call,
 *   and is never logged, stored or returned.
 * - The model is the cheapest one the account's catalog lists: the policy's ChatGPT title model when listed, else a
 *   `luna`, `mini` or `nano` slug (`PLAN_SMALL_MODELS`, the same preference as a member's plan, ADR-0113), else the
 *   first listed one. The catalog is read through the egress guard and cached per account for an hour.
 * - Every request goes to the model proxy's fixed OpenAI host (`OPENAI_UPSTREAM`, test override
 *   `OCW_MODEL_PROXY_OPENAI_BASE_URL`) through `lib/egress.ts`; never a URL a request chose.
 * - A plan limit or a dead sign-in (`classifyUpstream`, the proxy's one classifier) cools the account
 *   (`markLimited`) or retires it (`markNeedsSignIn`) exactly as the proxy does, audited as the system, and the same
 *   request bytes go once to the pool's next account (`POOL_UTILITY_MAX_ACCOUNTS`: the first account and at most one
 *   failover per call, counting a catalog read refused for the same reasons). The SDK sees one answer.
 * - Billing: the caller's `observedModel` records it as `pool_chatgpt` with the account that answered (`pool`).
 */

/** The first account and at most one failover per utility call. */
export const POOL_UTILITY_MAX_ACCOUNTS = 2;

/** A title is short: headers within a minute, a minute at most between chunks; the caller's deadline is shorter. */
const GENERATION_POLICY: EgressPolicy = {
  requireHttps: true,
  stream: { headersTimeoutMs: 60_000, idleTimeoutMs: 60_000 },
};
/**
 * The largest catalog read. The real ChatGPT plan catalog carries each model's instructions and is about 950 KB
 * (2026-12-21); a smaller cap refused every read and no pool title was ever made.
 */
export const POOL_CATALOG_MAX_BYTES = 8 * 1024 * 1024;
const CATALOG_POLICY: EgressPolicy = {
  requireHttps: true,
  timeoutMs: 10_000,
  maxBytes: POOL_CATALOG_MAX_BYTES,
};
const CATALOG_TTL_SECONDS = 3_600;
const ERROR_BODY_MAX_BYTES = 65_536;
const catalogKey = (accountId: string) => `ocw:ai:pool-catalog:${accountId}`;

/**
 * The small plan models, in order: a listed slug containing "luna" (05-RESEARCH A10), else one with "mini", else one
 * with "nano" (whole name parts, so `gemini` is no `mini`).
 */
export const PLAN_SMALL_MODELS: readonly RegExp[] = [
  /luna/u,
  /(?:^|[-_.])mini(?:$|[-_.])/u,
  /(?:^|[-_.])nano(?:$|[-_.])/u,
];

/** The first slug of `slugs` matching the small-model preference, or undefined. */
export function smallPlanSlug(slugs: readonly string[]): string | undefined {
  for (const re of PLAN_SMALL_MODELS) {
    const hit = slugs.find((s) => re.test(s));
    if (hit !== undefined) return hit;
  }
  return undefined;
}

/** Why a utility call found no pool model (a log code; never a sentence a person reads). */
export type PoolUtilityCode =
  | "no_pool_account"
  | "pool_exhausted"
  | "pool_credential_transient"
  | "pool_catalog_unavailable"
  | "pool_no_model";

/** The pool part of a `ResolvedModel`: billed as `pool_chatgpt` on the account that answered. */
export interface PoolBilling {
  backend: "pool_chatgpt";
  /** The account the call runs (or ran) on; after a failover, the last one. */
  accountId(): string;
}

/** The model of a pool utility call: a `ResolvedModel` (built by the gateway) with its pool part. */
export interface PoolUtilityModel {
  ref: ModelRef;
  label: string;
  model: ReturnType<ReturnType<typeof createOpenAI>["responses"]>;
  pool: PoolBilling;
}

type Account = { accountId: string; token: string };

/** Reads at most `ERROR_BODY_MAX_BYTES` of an error answer as JSON (null when it is not JSON or larger). */
async function errorJson(res: Response): Promise<unknown> {
  const reader = res.body?.getReader();
  if (!reader) return null;
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > ERROR_BODY_MAX_BYTES) return null;
      parts.push(value);
    }
  } catch {
    return null;
  } finally {
    await reader.cancel().catch(() => {});
  }
  try {
    return JSON.parse(new TextDecoder().decode(Buffer.concat(parts, size)));
  } catch {
    return null;
  }
}

const isAccountVerdict = (v: { kind: string }): v is AccountVerdict =>
  v.kind === "limited" || v.kind === "auth_failed";

/**
 * Whether the organization in `tx` has a ChatGPT pool account that serves utility calls, cooling aside (ADR-0115: what
 * memory growth offers as a choice and records in its consent policy; a temporary plan limit never revokes consent).
 * A read in the caller's transaction: never a selection, a token or a network call.
 */
export async function poolUtilityAvailable(tx: Tx): Promise<boolean> {
  const rows = await listPoolAccounts(tx, "chatgpt");
  return rows.some((r) => servesConsumer(r, { deviceId: null, consumer: "utility", scope: "all" }));
}

/**
 * The pool model of one utility call for `organizationId`, or why there is none. Runs outside any transaction (the
 * token refresh takes its own lock and transactions; no transaction is held across a network call).
 */
export async function resolvePoolUtilityModel(
  core: Core,
  organizationId: string,
  opts: { signal?: AbortSignal } = {},
): Promise<{ ok: true; model: PoolUtilityModel } | { ok: false; code: PoolUtilityCode }> {
  const egress = egressFor(core.env);
  const base = (core.env.OCW_MODEL_PROXY_OPENAI_BASE_URL ?? OPENAI_UPSTREAM).replace(/\/+$/u, "");
  const ports = { audit: core.audit, realtime: core.realtime, poolHealth: core.poolHealth };
  const asOrg = <T>(fn: (tx: Tx) => Promise<T>): Promise<T> =>
    core.db.withTenant({ organizationId, userId: null }, fn);
  const tried: string[] = [];

  /** The pool's next account by its strategy (never one already tried), with its access token. */
  const nextAccount = async (): Promise<Account | { code: PoolUtilityCode }> => {
    while (tried.length < POOL_UTILITY_MAX_ACCOUNTS) {
      const picked = await asOrg((tx) =>
        selectAccount(tx, {
          provider: "chatgpt",
          consumer: "utility",
          deviceId: null,
          now: new Date(),
          exclude: tried,
        }),
      );
      if ("none" in picked) return { code: tried.length === 0 ? "no_pool_account" : "pool_exhausted" };
      tried.push(picked.row.id);
      try {
        const token = await serverChatgptAccessToken(core, { organizationId, accountId: picked.row.id });
        return { accountId: picked.row.id, token };
      } catch (err) {
        if (!(err instanceof PoolCredentialUnavailableError)) throw err;
        if (err.reason === "transient") return { code: "pool_credential_transient" };
        // needs_sign_in / not_found: the refresher already took it out of rotation; the next one, within the cap.
      }
    }
    return { code: "pool_exhausted" };
  };

  /** Cools (a plan limit) or retires (a dead sign-in) an account, as the model proxy does; audited as the system. */
  const report = async (accountId: string, verdict: AccountVerdict): Promise<void> => {
    await asOrg(async (tx) => {
      const account = await getPoolAccount(tx, accountId);
      if (!account || account.removedAt !== null) return;
      const at = { account, now: new Date(), deviceId: null, sessionId: null };
      if (verdict.kind === "auth_failed") await markNeedsSignIn(tx, ports, at);
      else await markLimited(tx, ports, { ...at, reason: verdict.reason, resetsAt: verdict.resetsAt });
    });
    core.log.info(
      { accountId, verdict: verdict.kind, reason: verdict.kind === "limited" ? verdict.reason : null },
      "pool utility account limited",
    );
  };

  /** The account's listed models (cached an hour), a verdict on the account, or null (unavailable). */
  const catalogOf = async (account: Account): Promise<PlanModel[] | AccountVerdict | null> => {
    const cached = await core.bus.pub.get(catalogKey(account.accountId)).catch(() => null);
    if (cached) {
      try {
        const models = parsePlanCatalog(JSON.parse(cached));
        if (models.length > 0) return models;
      } catch {
        /* refetch */
      }
    }
    let res: Response;
    try {
      res = await egress.fetch(
        `${base}/models`,
        {
          headers: { authorization: `Bearer ${account.token}`, accept: "application/json" },
          ...(opts.signal ? { signal: opts.signal } : {}),
        },
        CATALOG_POLICY,
      );
    } catch {
      return null;
    }
    if (!res.ok) {
      const verdict = classifyUpstream("openai", res.status, res.headers, await errorJson(res));
      return isAccountVerdict(verdict) ? verdict : null;
    }
    const models = parsePlanCatalog(await res.json().catch(() => null));
    if (models.length === 0) return null;
    const stored = {
      models: models.map((m) => ({ slug: m.slug, display_name: m.label, visibility: "list" })),
    };
    await core.bus.pub
      .set(catalogKey(account.accountId), JSON.stringify(stored), { EX: CATALOG_TTL_SECONDS })
      .catch(() => null);
    return models;
  };

  const policy: AiChatPolicy = await asOrg((tx) => loadAiChatPolicy(tx));
  let account: Account | { code: PoolUtilityCode } = await nextAccount();
  let catalog: PlanModel[] | null = null;
  for (;;) {
    if ("code" in account) return { ok: false, code: account.code };
    const read = await catalogOf(account);
    if (Array.isArray(read)) {
      catalog = read;
      break;
    }
    if (read === null) return { ok: false, code: "pool_catalog_unavailable" };
    await report(account.accountId, read);
    account = await nextAccount();
  }
  const allowed =
    policy.planAllowedModels.length > 0
      ? catalog.filter((m) => policy.planAllowedModels.includes(m.slug))
      : catalog;
  const slugs = allowed.map((m) => m.slug);
  const configured = policy.titleModels.chatgpt_plan;
  const slug =
    (configured && slugs.includes(configured) ? configured : undefined) ?? smallPlanSlug(slugs) ?? slugs[0];
  if (!slug) return { ok: false, code: "pool_no_model" };

  const state: Account = account;
  /**
   * The provider's fetch: the account's token set here (never from the SDK's own header), the request to the fixed
   * upstream only, and one failover before any byte of an answer: a plan limit or a dead sign-in cools or retires the
   * account and the same bytes go to the pool's next one. Anything else passes through unchanged.
   */
  const poolFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith(`${base}/`)) throw new Error("pool utility request outside its upstream");
    for (;;) {
      const headers = new Headers(init?.headers);
      headers.set("authorization", `Bearer ${state.token}`);
      const res = await egress.fetch(url, { ...init, headers }, GENERATION_POLICY);
      if (res.ok) return res;
      const verdict = classifyUpstream("openai", res.status, res.headers, await errorJson(res.clone()));
      if (!isAccountVerdict(verdict)) return res;
      // The account cools (or is retired) even when the cap leaves no failover, as the proxy's last switch does.
      await report(state.accountId, verdict);
      if (tried.length >= POOL_UTILITY_MAX_ACCOUNTS) return res;
      const next = await nextAccount();
      if ("code" in next) return res;
      await res.body?.cancel().catch(() => {});
      state.accountId = next.accountId;
      state.token = next.token;
    }
  };
  const provider = createOpenAI({
    // Replaced per request by `poolFetch`; the SDK never holds a credential of its own here.
    apiKey: "pool",
    baseURL: base,
    name: "chatgpt-pool",
    fetch: poolFetch as typeof fetch,
  });
  return {
    ok: true,
    model: {
      ref: { backend: "chatgpt_plan", provider: "openai", modelId: slug },
      label: catalog.find((m) => m.slug === slug)?.label ?? slug,
      model: provider.responses(slug),
      pool: { backend: "pool_chatgpt", accountId: () => state.accountId },
    },
  };
}
