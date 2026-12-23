import { ComposioToolkitSlug } from "@ocw/contracts";
import { connectionProviders, type Tx, tenantOf } from "@ocw/db";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { COMPOSIO_DEFAULT_URL } from "../../../config/env";
import type { Core } from "../../../core";
import { type Egress, EgressRefusedError } from "../../../lib/egress";
import { type ConnectionProvider, ConnectionProviderError, type ProviderContext } from "./types";

const externalId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const toolkit = z.object({ slug: ComposioToolkitSlug });
const config = z.object({ id: externalId, is_composio_managed: z.literal(true) });
const configs = z.object({ items: z.array(config.extend({ toolkit })) });
const created = z.object({ auth_config: config, toolkit });
const keyCheck = z.object({ items: z.array(z.unknown()) });
const link = z.object({
  connected_account_id: externalId,
  redirect_url: z.string(),
  expires_at: z.iso.datetime({ offset: true }),
});
const account = z.object({
  id: externalId,
  user_id: z.string(),
  toolkit,
  status: z.string(),
  is_disabled: z.boolean(),
});
const session = z.object({
  session_id: externalId,
  mcp: z.object({ type: z.literal("http"), url: z.string() }),
  config: z.object({ user_id: z.string(), connected_accounts: z.record(z.string(), z.array(externalId)) }),
});
const cachedSession = z.object({ sessionId: externalId, url: z.string() });
const limit = z.object({ error: z.object({ code: z.literal(7800) }) });
export const SESSION_PREFIX = "ocw:advanced:session:";
const SESSION_SECONDS = 6 * 60 * 60;
const binding = (org: string) => `${org}:connection_provider:composio`;

export async function lockProvider(tx: Tx, organizationId: string) {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtext(${`ocw:connection_provider:${organizationId}`}))`,
  );
}

export async function sealComposioKey(
  tx: Tx,
  core: Core,
  organizationId: string,
  value: string,
  previousSecretId: string | null,
) {
  if (tenantOf(tx).organizationId !== organizationId) throw new ConnectionProviderError("forbidden");
  const aad = binding(organizationId);
  if (previousSecretId) {
    await core.secrets.replaceSealed(tx, previousSecretId, value, aad);
    return previousSecretId;
  }
  return core.secrets.putSealed(tx, {
    name: "Advanced connections",
    kind: "connection_provider_key",
    provider: "composio",
    value,
    aad,
  });
}

async function revealComposioKey(core: Core, ctx: ProviderContext) {
  return core.db.withTenant(ctx, async (tx) => {
    const [row] = await tx
      .select({ id: connectionProviders.secretId })
      .from(connectionProviders)
      .where(
        and(
          eq(connectionProviders.organizationId, ctx.organizationId),
          eq(connectionProviders.provider, "composio"),
          eq(connectionProviders.status, "on"),
        ),
      );
    if (!row) throw new ConnectionProviderError("invalid_key");
    return core.secrets.revealSealed(tx, row.id, binding(ctx.organizationId));
  });
}

/** Only the default API may delegate hosted consent or session transport to other Composio hosts. */
export function isProviderUrl(baseUrl: string, url: string) {
  const base = URL.parse(baseUrl);
  const target = URL.parse(url);
  if (
    !base ||
    !target ||
    target.username ||
    target.password ||
    target.hash ||
    !["https:", "http:"].includes(target.protocol)
  )
    return false;
  if (target.origin === base.origin) return true;
  return (
    baseUrl === COMPOSIO_DEFAULT_URL &&
    target.protocol === "https:" &&
    !target.port &&
    (target.hostname === "composio.dev" || target.hostname.endsWith(".composio.dev"))
  );
}

export async function providerHttpError(response: Response, host: string): Promise<ConnectionProviderError> {
  switch (response.status) {
    case 401:
      return new ConnectionProviderError("invalid_key", host);
    case 403:
      return new ConnectionProviderError("forbidden", host);
    case 404:
      return new ConnectionProviderError("not_found", host);
    case 429: {
      if (
        response.headers.get("x-ratelimit-scope") === "managed_app" ||
        limit.safeParse(await response.json().catch(() => null)).success
      )
        return new ConnectionProviderError("plan_limit", host);
      const retry = Number(response.headers.get("retry-after") ?? 1);
      return new ConnectionProviderError(
        "rate_limited",
        host,
        Number.isSafeInteger(retry) && retry >= 0 ? retry : 1,
      );
    }
    default:
      return new ConnectionProviderError(
        response.status >= 500 || response.status === 408 ? "unreachable" : "bad_response",
        host,
      );
  }
}

interface SessionCache {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<unknown>;
  del(key: string): Promise<unknown>;
}

type ProviderOptions = { baseUrl: string; egress: Pick<Egress, "fetch"> } & (
  | { core: Core }
  | { readKey: (ctx: ProviderContext) => Promise<string>; sessionCache: SessionCache }
);

export function createComposioProvider(options: ProviderOptions): ConnectionProvider {
  const { baseUrl, egress } = options;
  const host = new URL(baseUrl).host;
  const readKey =
    "core" in options ? (ctx: ProviderContext) => revealComposioKey(options.core, ctx) : options.readKey;
  const cache: SessionCache =
    "core" in options
      ? {
          get: (k) => options.core.bus.pub.get(k),
          set: (k, v) =>
            options.core.bus.pub.set(k, v, { expiration: { type: "EX", value: SESSION_SECONDS } }),
          del: (k) => options.core.bus.pub.del(k),
        }
      : options.sessionCache;

  function invalid(): never {
    throw new ConnectionProviderError("bad_response", host);
  }
  async function request<T>(
    key: string,
    path: string,
    schema: z.ZodType<T>,
    body?: object,
    method = body ? "POST" : "GET",
  ): Promise<T> {
    const url = `${baseUrl}/api/v3.1${path}`;
    if (!isProviderUrl(baseUrl, url)) invalid();
    const response = await egress
      .fetch(
        url,
        {
          method,
          headers: { "x-api-key": key, ...(body && { "content-type": "application/json" }) },
          ...(body && { body: JSON.stringify(body) }),
        },
        { maxBytes: 65536, timeoutMs: 10000 },
      )
      .catch((error) => {
        if (error instanceof EgressRefusedError && error.code === "too_large") invalid();
        throw new ConnectionProviderError("unreachable", host);
      });
    if (!response.ok) throw await providerHttpError(response, host);
    const data = schema.safeParse(await response.json().catch(() => null));
    return data.success ? data.data : invalid();
  }
  const cacheKey = (ctx: ProviderContext, id: string) => `${SESSION_PREFIX}${ctx.organizationId}:${id}`;
  function accountPath(id: string) {
    if (!externalId.safeParse(id).success) invalid();
    return `/connected_accounts/${id}`;
  }
  function allowGone(error: unknown) {
    if (error instanceof ConnectionProviderError && error.code === "not_found") return null;
    throw error;
  }
  return {
    id: "composio",
    async testKey(value) {
      await request(value, "/auth_configs?limit=1", keyCheck);
    },
    async connectLink(ctx, { accountId, toolkit: slug, callbackUrl }) {
      if (!ComposioToolkitSlug.safeParse(slug).success) invalid();
      const key = await readKey(ctx);
      const { items } = await request(
        key,
        `/auth_configs?toolkit_slug=${slug}&is_composio_managed=true&limit=1`,
        configs,
      );
      const auth =
        items[0] ??
        (await request(key, "/auth_configs", created, {
          toolkit: { slug },
          auth_config: { type: "use_composio_managed_auth" },
        }));
      if (auth.toolkit.slug !== slug) invalid();
      const result = await request(key, "/connected_accounts/link", link, {
        auth_config_id: "auth_config" in auth ? auth.auth_config.id : auth.id,
        user_id: accountId,
        callback_url: callbackUrl,
      });
      const expiresAt = new Date(result.expires_at);
      if (!isProviderUrl(baseUrl, result.redirect_url) || expiresAt.getTime() <= Date.now()) invalid();
      return { authorizeUrl: result.redirect_url, externalAccountId: result.connected_account_id, expiresAt };
    },
    async status(ctx, ref) {
      const data = await request(await readKey(ctx), accountPath(ref.externalAccountId), account).catch(
        allowGone,
      );
      if (!data) return "gone";
      if (
        data.id !== ref.externalAccountId ||
        data.user_id !== ref.accountId ||
        data.toolkit.slug !== ref.toolkit
      )
        invalid();
      if (data.is_disabled) return "needs_sign_in";
      if (data.status === "ACTIVE") return "active";
      return data.status === "INITIATED" || data.status === "INITIALIZING" ? "pending" : "needs_sign_in";
    },
    async mcpEndpoint(ctx, ref, { refresh = false } = {}) {
      const { accountId, toolkit: slug, externalAccountId } = ref;
      if (!ComposioToolkitSlug.safeParse(slug).success || !externalId.safeParse(externalAccountId).success)
        invalid();
      const key = await readKey(ctx);
      const slot = cacheKey(ctx, accountId);
      const raw = refresh ? null : await cache.get(slot);
      let current = null;
      if (raw) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          invalid();
        }
        const cached = cachedSession.safeParse(parsed);
        if (!cached.success || !isProviderUrl(baseUrl, cached.data.url)) invalid();
        current = await request(key, `/tool_router/session/${cached.data.sessionId}`, session).catch(
          allowGone,
        );
        if (current && (current.session_id !== cached.data.sessionId || current.mcp.url !== cached.data.url))
          invalid();
      }
      const data =
        current ??
        (await request(key, "/tool_router/session", session, {
          user_id: accountId,
          toolkits: { enable: [slug] },
          connected_accounts: { [slug]: [externalAccountId] },
          manage_connections: { enable: false },
          workbench: { enable: false },
          proxy_execute: { enable: false },
          search: { enable: false },
          execute: { enable_multi_execute: false },
          preload: { tools: "all" },
        }));
      const pins = data.config.connected_accounts;
      const ids = pins[slug];
      if (
        !isProviderUrl(baseUrl, data.mcp.url) ||
        data.config.user_id !== accountId ||
        Object.keys(pins).length !== 1 ||
        ids?.length !== 1 ||
        ids[0] !== externalAccountId
      )
        invalid();
      if (!current) await cache.set(slot, JSON.stringify({ sessionId: data.session_id, url: data.mcp.url }));
      return {
        target: { url: data.mcp.url, transport: "streamable-http", provider: "composio" },
        auth: { headerName: "x-api-key", headerValue: key },
      };
    },
    async revoke(ctx, ref) {
      await cache.del(cacheKey(ctx, ref.accountId));
      await request(
        await readKey(ctx),
        accountPath(ref.externalAccountId),
        z.unknown(),
        undefined,
        "DELETE",
      ).catch(allowGone);
    },
  };
}
