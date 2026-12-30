import {
  type AgentChannelPoolHealthReport,
  type AgentChannelProviderAuthReport,
  CELL_CLAUDE_TOKENS,
  type CellAccountPool,
  type CellAuthProfileReport,
  type CellOAuthRefreshCode,
  claudeTokenProfileId,
  POOL_LIMITS,
  type PoolCredentialReason,
  type PoolPolicy,
  type PoolProvider,
  poolTokenEnvName,
  type SubscriptionProviderKind,
} from "@ocw/contracts";
import { accountPoolAccounts, type Tx } from "@ocw/db";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import type { Core } from "../../core";
import { HttpError } from "../../lib/errors";
import {
  insertPoolAccount,
  listPoolAccounts,
  loadPoolPolicy,
  lockPool,
  openPoolToken,
  type PoolAccountRow,
  recordTransientFailure,
  servesConsumer,
  setCredentialHealth,
} from "../account-pool";
import { notifyCell, POOL_OF_SUBSCRIPTION, subscriptionAccount } from "../agent";

/**
 * The account pool as the organization's bots use it (Phase 07.18, D-02, D-04, D-12, D-15, PD-12, PD-13, PD-18;
 * ADR-0044). `cellAccountPool` builds the `accountPool` of `GET /agent-channel/v1/cell`: the Claude setup-tokens that
 * serve bots (opened here, sent only over that authenticated route, never logged or audited) and the ChatGPT profiles
 * the cell holds, each with the order the strategy sets. OpenClaw keeps its own session stickiness, rate-limit failover
 * and cooldowns, so a cooling account is still sent; a disabled one is never in an explicit order (A-04). Subscriptions
 * come first: the org's Anthropic key is put last (`apiKeyLast`), after every pool token (D-15).
 */

export interface CellPoolView {
  /** The snapshot's `accountPool`; undefined when the organization never had a token or bot account (07.17 snapshot). */
  accountPool: CellAccountPool | undefined;
  /**
   * Subscription providers bots must not use although connected: the pool manages them and none of its accounts is
   * enabled. OpenClaw cannot hold an empty explicit order (every stored profile would serve again), so the provider
   * leaves the snapshot's `subscriptions` instead (07.18-07 SUMMARY).
   */
  withheldSubscriptions: SubscriptionProviderKind[];
  /** The pool accounts delivered to the cell (the config-read audit lists these ids, never a token). */
  accountIds: string[];
}

/** Explicit order under failover; none under round-robin and weighted while every bot account is enabled (PD-13). */
function orderFor(policy: PoolPolicy, sent: readonly string[], total: number): string[] | null {
  if (sent.length === 0) return null;
  if (policy.strategy !== "failover" && sent.length === total) return null;
  return [...sent];
}

export async function cellAccountPool(
  tx: Tx,
  core: Pick<Core, "secrets" | "log">,
  opts: {
    /** Whether the cell has the organization's Anthropic API key (a usable `anthropic` provider). */
    anthropicKey: boolean;
    /** A-05 (07.18-07: holds). False while the key has an address of its own (ADR-0195): bots then use the key. */
    claudeTokens?: boolean;
  },
): Promise<CellPoolView> {
  // Removed rows count too: a pool whose accounts were all removed still tells the cell to drop its tokens and order.
  const rows = await tx
    .select()
    .from(accountPoolAccounts)
    .where(inArray(accountPoolAccounts.kind, ["token", "cell_profile"]))
    .orderBy(
      asc(accountPoolAccounts.priority),
      asc(accountPoolAccounts.createdAt),
      asc(accountPoolAccounts.id),
    );
  if (rows.length === 0) return { accountPool: undefined, withheldSubscriptions: [], accountIds: [] };
  const live = (kind: PoolAccountRow["kind"]) => rows.filter((r) => r.kind === kind && r.removedAt === null);

  // ---- Claude: token profiles that serve bots (scope `all` or `bots`, enabled, credential ok; PD-18).
  const claudePolicy = await loadPoolPolicy(tx, "claude");
  const forBots = { consumer: "bots" as const, deviceId: null, scope: claudePolicy.scope };
  const botTokens =
    (opts.claudeTokens ?? CELL_CLAUDE_TOKENS) && claudePolicy.scope !== "work_zone" ? live("token") : [];
  const tokens: CellAccountPool["claude"]["tokens"] = [];
  for (const row of botTokens) {
    if (!servesConsumer(row, forBots)) continue;
    const token = await openPoolToken(tx, core.secrets, row);
    if (token === null) {
      core.log.warn({ accountId: row.id }, "pool token did not open; the cell does not get this account");
      continue;
    }
    tokens.push({
      accountId: row.id,
      profileId: claudeTokenProfileId(row.id),
      envName: poolTokenEnvName(row.id),
      token,
    });
  }

  // ---- ChatGPT: the profiles signed in inside the cell (credentials never leave it, ADR-0006).
  const chatgptPolicy = await loadPoolPolicy(tx, "chatgpt");
  const profileRows = live("cell_profile").filter((r) => r.cellProfileId !== null);
  const profiles = profileRows.map((r) => ({
    accountId: r.id,
    profileId: r.cellProfileId as string,
    enabled: r.enabled,
  }));
  // 07.13.1.1.1 (D-08): only an enabled profile whose credential is `ok` serves. A profile needing a new sign-in stays
  // in `profiles` (the cell keeps its sign-in for a Reconnect) but leaves the order, which is then explicit under every
  // strategy (OpenClaw fails over to the next one); none `ok` withholds the provider (the pool sentence, not a dead
  // credential).
  const enabledProfiles = profileRows
    .filter((r) => r.enabled && r.credentialState === "ok")
    .map((r) => r.cellProfileId as string);
  const chatgptManaged = rows.some((r) => r.kind === "cell_profile");

  return {
    accountPool: {
      claude: {
        order: orderFor(
          claudePolicy,
          tokens.map((t) => t.profileId),
          botTokens.length,
        ),
        tokens,
        apiKeyLast: opts.anthropicKey,
      },
      chatgpt: { order: orderFor(chatgptPolicy, enabledProfiles, profiles.length), profiles },
    },
    withheldSubscriptions: chatgptManaged && enabledProfiles.length === 0 ? ["openai-codex"] : [],
    accountIds: [...tokens.map((t) => t.accountId), ...profiles.map((p) => p.accountId)],
  };
}

// ---------------------------------------------------------------- what the cell reports (PD-11, PD-12, E14)

/** "ChatGPT for bots" (D-10): the account id and profile id are fixed when the admin starts the sign-in. */
export interface PoolSignInFlow {
  accountId: string;
  label: string;
  /** The profile id asked of the cell (`poolProfileId(accountId)`). */
  profileId: string;
}

/** The sign-in flow a `connected` report finishes. */
export interface CellProfileFlow {
  flowId: string;
  /** Null for a sign-in started without a pool account (the Models page card). */
  poolAccount: PoolSignInFlow | null;
}

export interface CellProfileResult {
  /** Whether the pool changed (the cell was then told to re-read its config). */
  changed: boolean;
  /** Usable profiles in a credential state report's list; null when the report carries none (an older cell). */
  usableProfiles: number | null;
}

const FALLBACK_LABEL = "ChatGPT account";
const labelOf = (email: string | null | undefined) =>
  email?.trim().slice(0, POOL_LIMITS.labelMax).trim() || FALLBACK_LABEL;
const planOf = (plan: string | null | undefined) => plan?.trim().toLowerCase().slice(0, 64) || null;

type AccountPatch = Partial<typeof accountPoolAccounts.$inferInsert>;

async function liveProfiles(tx: Tx, provider: PoolProvider): Promise<PoolAccountRow[]> {
  return (await listPoolAccounts(tx, provider)).filter((r) => r.kind === "cell_profile");
}

async function patchAccount(tx: Tx, id: string, patch: AccountPatch): Promise<void> {
  await tx
    .update(accountPoolAccounts)
    .set({ ...patch, updatedAt: new Date().toISOString() })
    .where(eq(accountPoolAccounts.id, id));
}

/** A cell profile row at the end of the order; a full pool leaves the profile out (logged by provider only). */
async function addProfile(
  core: Core,
  tx: Tx,
  input: {
    id?: string;
    provider: PoolProvider;
    label: string;
    origin: "admin" | "adopted";
    cellProfileId: string;
    planType: string | null;
  },
): Promise<PoolAccountRow | null> {
  try {
    return await insertPoolAccount(tx, core.audit, { ...input, kind: "cell_profile" });
  } catch (err) {
    if (err instanceof HttpError && err.code === "too_many_accounts") {
      core.log.warn({ provider: input.provider }, "account pool full; a cell profile was not added");
      return null;
    }
    throw err;
  }
}

async function auditSignedIn(
  core: Core,
  tx: Tx,
  row: Pick<PoolAccountRow, "id" | "provider" | "label" | "origin" | "planType">,
  flowId: string,
): Promise<void> {
  await core.audit.record(tx, {
    action: "account_pool.signed_in",
    resourceType: "account_pool_account",
    resourceId: row.id,
    // The cell completed the flow; the tenant user of tx is the admin who started it.
    clientKind: "agent",
    metadata: {
      provider: row.provider,
      kind: "cell_profile",
      label: row.label,
      origin: row.origin,
      planType: row.planType,
      flowId,
      source: "openclaw_cell",
    },
  });
}

/**
 * A finished sign-in: its profile joins the pool (or, signed in again, is ok again). A replay changes nothing.
 * 07.13.1.1.1 (D-06, D-08): the credential goes through the health writer (`ok`, the reason and failures cleared, the
 * admins told `resolved` when it needed a sign-in), and a sign-in counts as a refresh (fresh tokens: no keep-alive
 * refresh right after it).
 */
async function applySignedIn(
  core: Core,
  tx: Tx,
  provider: PoolProvider,
  profileId: string,
  report: AgentChannelProviderAuthReport,
  flow: CellProfileFlow,
): Promise<boolean> {
  const plan = planOf(report.account?.planType);
  const pool = flow.poolAccount;
  const now = new Date();
  const existing = (await liveProfiles(tx, provider)).find((r) => r.cellProfileId === profileId);
  if (existing) {
    const before = { ...existing };
    const patch: AccountPatch = {};
    if (plan !== null && plan !== existing.planType) patch.planType = plan;
    // The cell listed the profile before this report arrived: the admin's label wins.
    if (pool && existing.origin === "adopted") Object.assign(patch, { origin: "admin", label: pool.label });
    const health = await setCredentialHealth(tx, core, existing, {
      state: "ok",
      source: "openclaw_cell",
      refreshedAt: now,
    });
    if (!health.stateChanged && Object.keys(patch).length === 0) return false;
    if (Object.keys(patch).length > 0) await patchAccount(tx, existing.id, patch);
    await auditSignedIn(core, tx, { ...before, ...patch }, flow.flowId);
    return true;
  }
  if (pool) {
    // A replayed report for an account removed since is not revived.
    const [taken] = await tx
      .select({ id: accountPoolAccounts.id })
      .from(accountPoolAccounts)
      .where(eq(accountPoolAccounts.id, pool.accountId));
    if (taken) return false;
  }
  const row = await addProfile(core, tx, {
    ...(pool ? { id: pool.accountId } : {}),
    provider,
    label: pool?.label ?? labelOf(report.account?.email),
    origin: pool ? "admin" : "adopted",
    cellProfileId: profileId,
    planType: plan,
  });
  if (!row) return false;
  await setCredentialHealth(tx, core, row, { state: "ok", source: "openclaw_cell", refreshedAt: now });
  await auditSignedIn(core, tx, row, flow.flowId);
  return true;
}

/** A reason a credential state report's `usable: true` may lift: the report's own `signed_out` (or none stored). */
const liftedByUsable = (reason: PoolCredentialReason | null) => reason === null || reason === "signed_out";

/**
 * One reported profile's credential (07.13.1.1.1, D-06, D-08), through the health writer:
 *   - `usable: false` → `needs_sign_in` (`signed_out`): audited (`source: openclaw_cell`) and announced once.
 *   - `usable: true` → `ok` when the row is ok, when it was marked by such a report (`signed_out`), or when OpenClaw
 *     renewed the token since (a later expiry). A verdict of a refresh or a provider (`refresh_failed`, `auth_failed`,
 *     `expired`) is not lifted by the cell merely still holding a token: only a new sign-in or a renewal does.
 *   - The reported expiry is stored; a later one than the stored one counts as a refresh (`last_refresh_at`), so a
 *     profile OpenClaw renews on use is not refreshed again needlessly. The transient failure count is kept unless the
 *     token was renewed.
 */
async function reconcileCredential(
  core: Core,
  tx: Tx,
  row: PoolAccountRow,
  p: CellAuthProfileReport,
  now: Date,
): Promise<boolean> {
  const expiresAt = p.expiresAt ? new Date(p.expiresAt) : null;
  const renewed =
    expiresAt !== null &&
    row.credentialExpiresAt !== null &&
    expiresAt.getTime() > new Date(row.credentialExpiresAt).getTime();
  const expiry = {
    ...(expiresAt !== null ? { expiresAt } : {}),
    ...(renewed ? { refreshedAt: now } : {}),
  };
  if (!p.usable) {
    const res = await setCredentialHealth(tx, core, row, {
      state: "needs_sign_in",
      reason: "signed_out",
      source: "openclaw_cell",
      ...expiry,
    });
    return res.stateChanged;
  }
  const ok = row.credentialState === "ok" || renewed || liftedByUsable(row.needsSignInReason);
  const res = await setCredentialHealth(
    tx,
    core,
    row,
    ok
      ? {
          state: "ok",
          source: "openclaw_cell",
          refreshFailures: renewed ? 0 : row.credentialState === "ok" ? row.refreshFailures : 0,
          ...expiry,
        }
      : {
          state: "needs_sign_in",
          reason: row.needsSignInReason ?? "signed_out",
          source: "openclaw_cell",
          ...expiry,
        },
  );
  return res.stateChanged;
}

/**
 * A credential state report's profile list (PD-12, E14): a profile the pool lacks is adopted (only while the
 * subscription is connected), a pool profile the cell no longer holds leaves the pool, and each one's credential
 * follows `usable` (`reconcileCredential`). The report binds to the cell's own organization (the transaction's tenant),
 * so it never writes another organization's rows.
 */
async function reconcileProfiles(
  core: Core,
  tx: Tx,
  provider: PoolProvider,
  report: AgentChannelProviderAuthReport,
  profiles: readonly CellAuthProfileReport[],
): Promise<boolean> {
  const reported = new Map<string, CellAuthProfileReport>();
  for (const p of profiles) if (!reported.has(p.profileId)) reported.set(p.profileId, p);
  const live = await liveProfiles(tx, provider);
  const byProfile = new Map(live.map((r) => [r.cellProfileId, r]));
  const connected = (await subscriptionAccount(tx, report.provider)) !== null;
  const now = new Date();
  let changed = false;

  for (const p of reported.values()) {
    const plan = planOf(p.planType);
    const row = byProfile.get(p.profileId);
    if (row) {
      if (plan !== null && plan !== row.planType) {
        await patchAccount(tx, row.id, { planType: plan });
        await core.audit.record(tx, {
          action: "account_pool.account_updated",
          resourceType: "account_pool_account",
          resourceId: row.id,
          actorKind: "system",
          clientKind: "agent",
          metadata: {
            provider,
            kind: row.kind,
            label: row.label,
            changed: ["planType"],
            planType: plan,
            source: "openclaw_cell",
          },
        });
        row.planType = plan;
        changed = true;
      }
      if (await reconcileCredential(core, tx, row, p, now)) changed = true;
      continue;
    }
    if (!connected) continue;
    const added = await addProfile(core, tx, {
      provider,
      label: labelOf(p.email),
      origin: "adopted",
      cellProfileId: p.profileId,
      planType: plan,
    });
    if (!added) continue;
    await reconcileCredential(core, tx, added, p, now);
    changed = true;
  }

  for (const row of live) {
    if (row.cellProfileId !== null && reported.has(row.cellProfileId)) continue;
    const at = new Date().toISOString();
    await tx
      .update(accountPoolAccounts)
      .set({ removedAt: at, updatedAt: at })
      .where(and(eq(accountPoolAccounts.id, row.id), isNull(accountPoolAccounts.removedAt)));
    await core.audit.record(tx, {
      action: "account_pool.account_removed",
      resourceType: "account_pool_account",
      resourceId: row.id,
      actorKind: "system",
      clientKind: "agent",
      metadata: {
        provider,
        kind: row.kind,
        origin: row.origin,
        label: row.label,
        reason: "not_in_cell",
        source: "openclaw_cell",
      },
    });
    changed = true;
  }
  return changed;
}

/**
 * What a cell's `POST /provider-auth` means for the pool, in the caller's transaction (the one that updates the
 * provider row): a `connected` report of a flow adds or refreshes its profile (the profile id the cell reports, else the
 * one asked for; A-03), and a credential state report with `profiles` reconciles the pool's bot accounts. Any change
 * tells the cell to re-read its config. A report with neither changes nothing (an older cell).
 */
export async function applyCellProfileReport(
  core: Core,
  tx: Tx,
  report: AgentChannelProviderAuthReport,
  flow: CellProfileFlow | null,
): Promise<CellProfileResult> {
  const provider = POOL_OF_SUBSCRIPTION[report.provider];
  const profileId =
    flow && report.state === "connected" ? (report.profileId ?? flow.poolAccount?.profileId ?? null) : null;
  const profiles = report.flowId === null ? (report.profiles ?? null) : null;
  if (!profileId && !profiles) return { changed: false, usableProfiles: null };

  await lockPool(tx, provider);
  let changed = false;
  if (flow && profileId) changed = await applySignedIn(core, tx, provider, profileId, report, flow);
  if (profiles) changed = (await reconcileProfiles(core, tx, provider, report, profiles)) || changed;
  if (changed) await notifyCell(core, tx, "providers.updated", null);
  return {
    changed,
    usableProfiles: profiles ? new Set(profiles.filter((p) => p.usable).map((p) => p.profileId)).size : null,
  };
}

/** The reason a terminal ChatGPT refresh code means (07.13.1.1.1, D-05, D-06, D-08). */
function reasonOfCode(code: CellOAuthRefreshCode | null): PoolCredentialReason {
  switch (code) {
    case "auth_failed":
      return "auth_failed";
    case "refresh_token_expired":
      return "expired";
    case "missing":
      return "signed_out";
    default:
      return "refresh_failed";
  }
}

/** Whether a reported expiry is later than the stored one (or none is stored): OpenClaw renewed the token. */
const laterThan = (stored: string | null, next: Date) =>
  stored === null || next.getTime() > new Date(stored).getTime();

/**
 * 07.18-19 R2.2: the cell's `POST /pool-health`. A Claude token profile OpenClaw refused for an auth failure (revoked,
 * disabled) moves its live pool account to `needs_sign_in` (`auth_failed`), as the Work Zone's `auth_failed` does: it
 * leaves the cell's snapshot and every selection until an admin pastes a new token. One-way: `usable: true` never
 * revives an account (the cell no longer holds its token).
 *
 * 07.13.1.1.1 (D-05, D-06, D-08): `chatgpt` carries each ChatGPT pool profile's refresh result, applied through the one
 * health writer and decided by `state` (never by `code` alone: `fenced` is either):
 *   - `ok`: the credential is ok, the reported expiry stored, the failure count reset; a later expiry than the stored
 *     one (or none reported or stored) counts as a refresh (`last_refresh_at` = now). Never lifts `auth_failed`
 *     (review MD-01: only a new sign-in does).
 *   - `needs_sign_in`: needs a new sign-in, reason `auth_failed` (refused right after a refresh), `expired`
 *     (`refresh_token_expired`), `signed_out` (`missing`) or `refresh_failed`; audited (`source: openclaw_cell`) and
 *     announced to the admins once.
 *   - `transient`: counted and the reported expiry stored (`recordTransientFailure`), never a needs-sign-in (HI-05).
 *
 * Only the transaction's organization (the cell's own) is read and written; unknown, removed or foreign profile ids are
 * ignored. The cell re-reads its config only when a state changed. Ids, labels, states and reasons only, never a token.
 */
export async function applyCellTokenHealth(
  core: Core,
  tx: Tx,
  report: AgentChannelPoolHealthReport,
  now = new Date(),
): Promise<{ changed: number }> {
  let changed = 0;
  const refused = new Set(report.claude.filter((p) => !p.usable).map((p) => p.profileId));
  if (refused.size > 0) {
    await lockPool(tx, "claude");
    const rows = (await listPoolAccounts(tx, "claude")).filter(
      (r) => r.kind === "token" && r.credentialState === "ok" && refused.has(claudeTokenProfileId(r.id)),
    );
    for (const row of rows) {
      const res = await setCredentialHealth(tx, core, row, {
        state: "needs_sign_in",
        reason: "auth_failed",
        source: "openclaw_cell",
      });
      if (res.stateChanged) changed++;
    }
  }

  const chatgpt = report.chatgpt ?? [];
  if (chatgpt.length > 0) {
    await lockPool(tx, "chatgpt");
    const byProfile = new Map((await liveProfiles(tx, "chatgpt")).map((r) => [r.cellProfileId, r] as const));
    const seen = new Set<string>();
    for (const entry of chatgpt) {
      if (seen.has(entry.profileId)) continue;
      seen.add(entry.profileId);
      const row = byProfile.get(entry.profileId);
      if (!row) continue;
      const expiresAt = entry.expiresAt === null ? null : new Date(entry.expiresAt);
      if (entry.state === "transient") {
        const res = await recordTransientFailure(tx, core, row, {
          reportedExpiresAt: expiresAt,
          now,
          source: "openclaw_cell",
        });
        if (res.flipped) changed++;
        continue;
      }
      // Review MD-01: a refused-again verdict (`auth_failed`, reported by the turn that renewed the profile) is lifted
      // only by a new sign-in, never by an `ok` that may have been asked for before it (the keep-alive's answer can
      // land up to 20 minutes later). Any other needs-sign-in reason is revived by a refresh that worked.
      if (
        entry.state === "ok" &&
        row.credentialState === "needs_sign_in" &&
        row.needsSignInReason === "auth_failed"
      ) {
        continue;
      }
      const res =
        entry.state === "ok"
          ? await setCredentialHealth(tx, core, row, {
              state: "ok",
              source: "openclaw_cell",
              ...(expiresAt !== null ? { expiresAt } : {}),
              ...(expiresAt === null || laterThan(row.credentialExpiresAt, expiresAt)
                ? { refreshedAt: now }
                : {}),
            })
          : await setCredentialHealth(tx, core, row, {
              state: "needs_sign_in",
              reason: reasonOfCode(entry.code),
              source: "openclaw_cell",
              ...(expiresAt !== null ? { expiresAt } : {}),
            });
      if (res.stateChanged) changed++;
    }
  }
  // A state changed: the cell re-reads its config (a dead profile leaves the order, a token leaves the snapshot).
  if (changed > 0) await notifyCell(core, tx, "providers.updated", null);
  return { changed };
}
