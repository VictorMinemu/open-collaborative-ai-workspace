import { randomUUID } from "node:crypto";
import {
  type CompleteServerChatgptSignInRequest,
  POOL_LIMITS,
  type PoolAccount,
  SERVER_CHATGPT_SIGN_IN_TTL_S,
  type ServerChatgptSignInStart,
  type StartServerChatgptSignInRequest,
} from "@ocw/contracts";
import { accountPoolAccounts, type TenantCtx, type Tx } from "@ocw/db";
import { and, count, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import type { Core } from "../../core";
import { badRequest, conflict, HttpError, notFound } from "../../lib/errors";
import {
  CHATGPT_SCOPES,
  DYNAMIC_CLIENT_ID,
  discover,
  exchangeCode,
  hostIdOf,
  OAuthError,
  PLAN_SCOPE,
  parseRedirect,
  revokeTokens,
  startSignIn,
  TokenBundle,
  validateIdToken,
} from "../model-gateway";
import { setCredentialHealth } from "./health";
import { revokeServerChatgptGrantAfterCommit } from "./server-chatgpt";
import { insertPoolAccount, type PoolAccountRow, type PoolPorts, poolDevices, toPoolAccount } from "./store";
import { openPoolChatgptBundle, sealPoolChatgptBundle } from "./tokens";

/**
 * "Connect a ChatGPT account for the Work Zone" (07.18.1, D-03, D-08, ADR-0055): an admin signs a ChatGPT account in
 * once, through the server's own Sign in with ChatGPT client (the one members use for AI chats, ADR-0017: same OAuth
 * helpers, same host id, same loopback paste), and the token bundle is sealed for the organization as a
 * `server_chatgpt` pool account (`pool_token`, AAD `poolTokenAad(org, accountId)` = `<orgId>:account_pool:<accountId>`,
 * through `tokens.ts`). Routes: POST `/account-pool/chatgpt/server-sign-ins` and `…/complete` (`routes.ts`). The
 * server is its only holder and refresher (`server-chatgpt.ts`), so Codex on every device runs on it through the model
 * proxy without a sign-in on the device.
 *
 * As `claude-sign-in.ts`: the PKCE verifier, state and nonce live only in Redis (10 minutes), read once with GETDEL and
 * bound to the admin and the organization that started the flow; another admin's or organization's flow reads as
 * expired and stays intact. An account without plan usage (`chatgpt.tokens.use.direct`) is refused and its grant
 * revoked; any failure after the code exchange revokes the refresh token, so no live grant is left behind. No
 * response, audit row or log line carries a token, the code, the verifier or the state.
 */

export const chatgptServerSignInKey = (flowId: string) => `ocw:account-pool:chatgpt-server-sign-in:${flowId}`;

/** The loopback port a sign-in lands on when the admin does not choose one (Codex's and the member flow's). */
const DEFAULT_REDIRECT_PORT = 1455;

/**
 * Scopes granted when the token answer omits `scope` (RFC 6749: then it equals the request). A function, never a
 * load-time constant: `model-gateway` → `agent` → `account-pool` is an import cycle, so `CHATGPT_SCOPES` is not yet
 * defined while this file loads in a graph that entered through `model-gateway` (`load-order.test.ts`).
 */
const requestedScopes = (): string[] => CHATGPT_SCOPES.split(" ");

const FlowRecord = z.object({
  organizationId: z.string(),
  userId: z.string(),
  verifier: z.string(),
  state: z.string(),
  nonce: z.string(),
  clientId: z.string(),
  redirectUri: z.string(),
  redirectPort: z.number().int(),
  /** A `server_chatgpt` account this sign-in reconnects; null adds an account. */
  accountId: z.string().nullable(),
});
type FlowRecord = z.infer<typeof FlowRecord>;

/** The member flow's sentences (`chatgpt-plan/routes.ts`) for the same pasted-address errors. */
const MESSAGES = {
  expired: "This sign-in expired. Start again.",
  signin_cancelled: "The sign-in was cancelled in the ChatGPT window.",
  state_mismatch: "That address belongs to another sign-in. Start again and paste the newest address.",
  invalid_redirect: "Paste the full address that starts with http://127.0.0.1 from the page ChatGPT opened.",
  label_required: "Type a label for the account.",
  code_refused: "ChatGPT did not accept this sign-in. Start again.",
  incomplete: "ChatGPT returned an incomplete sign-in. Start again.",
  not_verified: "ChatGPT's sign-in could not be verified. Start again.",
  plan_usage_disabled: "This ChatGPT account doesn't allow plan usage for apps. Use another account.",
  unavailable: "ChatGPT sign-in is not reachable right now. Try again shortly.",
  wrong_kind: "Only a ChatGPT account for the Work Zone can be connected again here.",
} as const;

const accountNotFound = () => notFound("This account is not in the pool.", "account_not_found");

/** The live `server_chatgpt` account `id` (locked when `lock`), else 404 / 409 `wrong_kind`. */
async function serverAccount(tx: Tx, id: string, lock: boolean): Promise<PoolAccountRow> {
  const q = tx
    .select()
    .from(accountPoolAccounts)
    .where(and(eq(accountPoolAccounts.id, id), isNull(accountPoolAccounts.removedAt)));
  const [row] = lock ? await q.for("update") : await q;
  if (!row) throw accountNotFound();
  if (row.kind !== "server_chatgpt") throw conflict(MESSAGES.wrong_kind, "wrong_kind");
  return row;
}

export function createChatgptServerSignIns(core: Core) {
  const redis = core.bus.pub;

  /** The admin opens OpenAI's page; nothing secret goes back (the verifier, state and nonce stay in Redis). */
  async function start(
    ctx: TenantCtx,
    body: StartServerChatgptSignInRequest,
  ): Promise<ServerChatgptSignInStart> {
    const userId = ctx.userId;
    if (!userId) throw new Error("a ChatGPT pool sign-in needs an admin");
    const accountId = body.accountId ?? null;
    const redirectPort = body.redirectPort ?? DEFAULT_REDIRECT_PORT;
    const prepared = await core.db.withTenant(ctx, async (tx) => {
      let clientId = DYNAMIC_CLIENT_ID;
      if (accountId) {
        // Connect again keeps the account's registered client when its bundle still opens.
        const row = await serverAccount(tx, accountId, false);
        const raw = await openPoolChatgptBundle(tx, core.secrets, row);
        const bundle = raw ? TokenBundle.safeParse(safeJson(raw)) : null;
        if (bundle?.success) clientId = bundle.data.clientId;
      } else {
        // The cap, said before the admin signs in (the add checks it again under the pool lock).
        const [live] = await tx
          .select({ n: count() })
          .from(accountPoolAccounts)
          .where(and(eq(accountPoolAccounts.provider, "chatgpt"), isNull(accountPoolAccounts.removedAt)));
        if ((live?.n ?? 0) >= POOL_LIMITS.accountsPerProvider) {
          throw conflict(
            `This pool already has ${POOL_LIMITS.accountsPerProvider} accounts. Remove one before adding another.`,
            "too_many_accounts",
          );
        }
      }
      const hostId = await hostIdOf(tx);
      await core.audit.record(tx, {
        action: "account_pool.sign_in_started",
        resourceType: accountId ? "account_pool_account" : "account_pool",
        resourceId: accountId,
        metadata: { provider: "chatgpt", kind: "server_chatgpt", replacing: accountId !== null },
      });
      return { clientId, hostId };
    });
    const d = await discover(core);
    const s = startSignIn(d, { clientId: prepared.clientId, hostId: prepared.hostId, redirectPort });
    const flowId = randomUUID();
    const flow: FlowRecord = {
      organizationId: ctx.organizationId,
      userId,
      verifier: s.verifier,
      state: s.state,
      nonce: s.nonce,
      clientId: prepared.clientId,
      redirectUri: s.redirectUri,
      redirectPort,
      accountId,
    };
    await redis.set(chatgptServerSignInKey(flowId), JSON.stringify(flow), {
      expiration: { type: "EX", value: SERVER_CHATGPT_SIGN_IN_TTL_S },
    });
    return {
      flowId,
      authorizeUrl: s.authorizeUrl,
      expiresAt: new Date(Date.now() + SERVER_CHATGPT_SIGN_IN_TTL_S * 1000).toISOString(),
    };
  }

  /** The pasted loopback address: checked, used once, exchanged, verified and sealed for the organization. */
  async function complete(
    ctx: TenantCtx,
    ports: PoolPorts,
    body: CompleteServerChatgptSignInRequest,
  ): Promise<PoolAccount> {
    const key = chatgptServerSignInKey(body.flowId);
    const expired = () => badRequest(MESSAGES.expired, "sign_in_expired");
    const raw = await redis.get(key);
    const parsed = raw ? FlowRecord.safeParse(safeJson(raw)) : null;
    const flow = parsed?.success ? parsed.data : null;
    // Another admin's or another organization's flow reads exactly like an expired one, and stays intact.
    if (!flow || flow.organizationId !== ctx.organizationId || flow.userId !== ctx.userId) throw expired();

    // A paste of the wrong text, or a missing label, keeps the flow: no code was presented yet.
    const redirect = parseRedirect(body.redirectUrl, flow);
    if ("error" in redirect && redirect.error === "invalid_redirect")
      throw badRequest(MESSAGES.invalid_redirect, "invalid_redirect");
    const label = flow.accountId ? null : (body.label ?? null);
    if (!flow.accountId && !label) throw badRequest(MESSAGES.label_required, "label_required");

    // Single use from here on (a mismatch may be an attack).
    if (!(await redis.getDel(key))) throw expired();
    if ("error" in redirect) throw badRequest(MESSAGES[redirect.error], redirect.error);

    let clientId = flow.clientId;
    if (redirect.issuedClientId) {
      // Only a first registration may come back with a new client id; a known client keeps its own.
      if (flow.clientId !== DYNAMIC_CLIENT_ID && redirect.issuedClientId !== flow.clientId)
        throw badRequest(MESSAGES.invalid_redirect, "invalid_redirect");
      clientId = redirect.issuedClientId;
    }
    const d = await discover(core);
    let tokens: Awaited<ReturnType<typeof exchangeCode>>;
    try {
      tokens = await exchangeCode(d, {
        code: redirect.code,
        verifier: flow.verifier,
        redirectUri: flow.redirectUri,
        clientId,
      });
    } catch (err) {
      const e = err instanceof OAuthError ? err : null;
      core.log.warn(
        { provider: "chatgpt", kind: "server_chatgpt", code: e?.code ?? "error", status: e?.status ?? null },
        "chatgpt pool sign-in code exchange failed",
      );
      if (e?.terminal) throw badRequest(MESSAGES.code_refused, "code_refused");
      throw new HttpError(502, "chatgpt_unavailable", MESSAGES.unavailable);
    }
    if (tokens.clientId && clientId === DYNAMIC_CLIENT_ID) clientId = tokens.clientId;
    const grant = tokens.refreshToken ?? tokens.accessToken;
    const refuse = async (error: HttpError, code: string): Promise<never> => {
      core.log.warn({ provider: "chatgpt", kind: "server_chatgpt", code }, "chatgpt pool sign-in refused");
      await revokeTokens(d, { token: grant, clientId });
      throw error;
    };
    if (!tokens.idToken || !tokens.refreshToken)
      return refuse(badRequest(MESSAGES.incomplete, "code_refused"), "incomplete");
    let identity: Awaited<ReturnType<typeof validateIdToken>>;
    try {
      identity = await validateIdToken(d, tokens.idToken, { audience: clientId, nonce: flow.nonce });
    } catch {
      return refuse(badRequest(MESSAGES.not_verified, "code_refused"), "id_token_invalid");
    }
    const scopes = tokens.scopes ?? requestedScopes();
    if (!scopes.includes(PLAN_SCOPE))
      return refuse(conflict(MESSAGES.plan_usage_disabled, "plan_usage_disabled"), "plan_usage_disabled");

    const now = new Date();
    const bundle: TokenBundle = TokenBundle.parse({
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresAt: new Date(now.getTime() + tokens.expiresIn * 1000).toISOString(),
      clientId,
    });
    try {
      return await core.db.withTenant(ctx, (tx) =>
        flow.accountId
          ? reconnect(tx, ports, flow.accountId, bundle, identity.planType, now)
          : add(tx, ports, label as string, bundle, identity.planType, now),
      );
    } catch (err) {
      // Nothing was stored: do not leave a live grant behind at OpenAI.
      await revokeTokens(d, { token: tokens.refreshToken, clientId });
      throw err;
    }
  }

  async function add(
    tx: Tx,
    ports: PoolPorts,
    label: string,
    bundle: TokenBundle,
    planType: string | null,
    now: Date,
  ): Promise<PoolAccount> {
    // The id exists before the bundle is sealed, so the AAD binds the ciphertext to this one account.
    const id = randomUUID();
    const secretId = await sealPoolChatgptBundle(tx, ports.secrets, id, JSON.stringify(bundle));
    const row = await insertPoolAccount(tx, ports.audit, {
      id,
      provider: "chatgpt",
      kind: "server_chatgpt",
      label,
      secretId,
      planType,
      credentialExpiresAt: new Date(bundle.expiresAt),
      lastRefreshAt: now,
    });
    await signedIn(tx, ports, row, false);
    await ports.onChange?.(tx, { provider: row.provider, reason: "added", account: row });
    return toPoolAccount(row, new Map(), now);
  }

  /** Connect again: a new sealed bundle (the old secret deleted) and the credential `ok` again (audited, announced). */
  async function reconnect(
    tx: Tx,
    ports: PoolPorts,
    accountId: string,
    bundle: TokenBundle,
    planType: string | null,
    now: Date,
  ): Promise<PoolAccount> {
    const row = await serverAccount(tx, accountId, true);
    // Review pool WR-02: the bundle this sign-in replaces is revoked at OpenAI once the new one is committed.
    revokeServerChatgptGrantAfterCommit(
      core,
      tx,
      row.id,
      await openPoolChatgptBundle(tx, ports.secrets, row),
      "reconnected",
    );
    const secretId = await sealPoolChatgptBundle(tx, ports.secrets, row.id, JSON.stringify(bundle));
    const [updated] = await tx
      .update(accountPoolAccounts)
      .set({ secretId, planType: planType ?? row.planType, updatedAt: now.toISOString() })
      .where(eq(accountPoolAccounts.id, row.id))
      .returning();
    if (!updated) throw accountNotFound();
    if (row.secretId) await ports.secrets.remove(tx, row.secretId);
    await setCredentialHealth(tx, ports, updated, {
      state: "ok",
      source: "admin",
      expiresAt: new Date(bundle.expiresAt),
      refreshedAt: now,
      clearExpiryWarning: true,
    });
    await signedIn(tx, ports, updated, true);
    await ports.onChange?.(tx, { provider: updated.provider, reason: "updated", account: updated });
    return toPoolAccount(updated, await poolDevices(tx, [updated]), now);
  }

  async function signedIn(tx: Tx, ports: PoolPorts, row: PoolAccountRow, replaced: boolean): Promise<void> {
    await ports.audit.record(tx, {
      action: "account_pool.signed_in",
      resourceType: "account_pool_account",
      resourceId: row.id,
      metadata: { provider: "chatgpt", kind: "server_chatgpt", label: row.label, replaced },
    });
  }

  return { start, complete };
}

export type ChatgptServerSignIns = ReturnType<typeof createChatgptServerSignIns>;

function safeJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}
