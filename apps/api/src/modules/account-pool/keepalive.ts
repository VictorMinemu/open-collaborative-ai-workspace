import { randomInt, randomUUID } from "node:crypto";
import { AccountPoolKeepAliveEvent, AgentChannelEventTypes, cellTopic, POOL_KEEPALIVE } from "@ocw/contracts";
import { accountPoolAccounts } from "@ocw/db";
import { and, asc, eq, isNull } from "drizzle-orm";
import type { Core } from "../../core";
import type { PoolAccountRow } from "./store";

/**
 * The bots' ChatGPT pool keep-alive (07.13.1.1.1, D-06; ADR-0048). Every 6 hours (`POOL_KEEPALIVE.tickCron`, UTC) the
 * tick lists the organizations with a live, enabled cell profile (`app.pool_keepalive_orgs`, ids only) and enqueues one
 * `account_pool.keepalive` job per organization, jittered over 45 minutes and single per organization and 6-hour window.
 * The job re-reads the organization's profiles in its own tenant transaction and asks its cell, with one
 * `account_pool.keepalive.v1` command (profile ids only), to refresh the ones that are due with OpenClaw's own refresh
 * and lock. The token never leaves the cell; the cell answers on `POST /pool-health` (`applyCellTokenHealth`).
 *
 * Due is strict (a failed OpenClaw refresh leaves the credential dead until a new sign-in, so never refresh more often
 * than needed): a credential state `ok` profile whose expiry is known and within 24 hours, or that has no recorded
 * refresh in the last 3 days (never refreshed counts as idle). An unknown expiry alone is not due.
 */

const KEEPALIVE_ORG_LIMIT = 1000;
const KEEPALIVE_SINGLETON_SECONDS = POOL_KEEPALIVE.intervalMs / 1000;
/** `account_pool.daily`: once a day at a fixed UTC minute (the Claude token expiry warnings, `expiry.ts`). */
export const POOL_DAILY_CRON = "43 4 * * *";

export const keepAliveSingletonKey = (organizationId: string) => `account_pool.keepalive:${organizationId}`;

/** Whether a cell profile is due for a keep-alive refresh now (see the module comment). */
export function keepAliveDue(
  row: Pick<PoolAccountRow, "credentialState" | "credentialExpiresAt" | "lastRefreshAt">,
  now: Date,
): boolean {
  if (row.credentialState !== "ok") return false;
  const t = now.getTime();
  if (
    row.credentialExpiresAt !== null &&
    new Date(row.credentialExpiresAt).getTime() - t < POOL_KEEPALIVE.refreshWithinMs
  )
    return true;
  return (
    row.lastRefreshAt === null || t - new Date(row.lastRefreshAt).getTime() >= POOL_KEEPALIVE.idleRefreshMs
  );
}

/**
 * The 6-hourly tick: one `account_pool.keepalive { organizationId }` per organization with a live, enabled cell
 * profile, each enqueued in that organization's transaction with a random `startAfter` in [now, now + 45 min) and the
 * per-organization singleton key. A failure is logged by organization id and the next organization goes on.
 */
export async function keepAliveTick(core: Core, now = new Date()): Promise<number> {
  const orgs = await core.db.pool.query<{ organization_id: string }>(
    "select organization_id from app.pool_keepalive_orgs($1, $2)",
    [KEEPALIVE_ORG_LIMIT, now.toISOString()],
  );
  let queued = 0;
  for (const { organization_id: organizationId } of orgs.rows) {
    try {
      const startAfter = new Date(now.getTime() + randomInt(POOL_KEEPALIVE.jitterMs));
      const id = await core.db.withTenant({ organizationId, userId: null }, (tx) =>
        core.jobs.sendInTx(
          tx,
          "account_pool.keepalive",
          { organizationId },
          {
            singletonKey: keepAliveSingletonKey(organizationId),
            singletonSeconds: KEEPALIVE_SINGLETON_SECONDS,
            startAfter,
          },
        ),
      );
      if (id) queued++;
    } catch (err) {
      core.log.warn(
        { organizationId, err: { name: (err as Error)?.name } },
        "account pool keep-alive tick failed for an organization",
      );
    }
  }
  return queued;
}

export interface OrgKeepAliveResult {
  /** The command's request id; null when nothing was due (no command). */
  requestId: string | null;
  profileIds: string[];
}

/**
 * One organization's keep-alive: in its tenant transaction, the live, enabled `ok` cell profiles that are due, sent to
 * its cell as one `account_pool.keepalive.v1` command (`cellId` = the organization, a 6-hour `startBefore` so a late
 * replay is ignored). Nothing due, no command.
 */
export async function runOrgKeepAlive(
  core: Core,
  data: { organizationId: string },
  now = new Date(),
): Promise<OrgKeepAliveResult> {
  const { organizationId } = data;
  const result = await core.db.withTenant({ organizationId, userId: null }, async (tx) => {
    const rows = await tx
      .select()
      .from(accountPoolAccounts)
      .where(
        and(
          eq(accountPoolAccounts.organizationId, organizationId),
          eq(accountPoolAccounts.kind, "cell_profile"),
          eq(accountPoolAccounts.enabled, true),
          isNull(accountPoolAccounts.removedAt),
        ),
      )
      .orderBy(
        asc(accountPoolAccounts.priority),
        asc(accountPoolAccounts.createdAt),
        asc(accountPoolAccounts.id),
      );
    const profileIds = rows
      .filter((r) => r.cellProfileId !== null && keepAliveDue(r, now))
      .map((r) => r.cellProfileId as string);
    if (profileIds.length === 0) return { requestId: null, profileIds };
    const requestId = randomUUID();
    const payload = AccountPoolKeepAliveEvent.omit({ seq: true }).parse({
      type: AgentChannelEventTypes.accountPoolKeepAlive,
      organizationId,
      cellId: organizationId,
      requestId,
      startBefore: new Date(now.getTime() + POOL_KEEPALIVE.intervalMs).toISOString(),
      profileIds,
    });
    await core.realtime.appendEvent(
      tx,
      cellTopic(organizationId),
      AgentChannelEventTypes.accountPoolKeepAlive,
      payload,
    );
    return { requestId, profileIds };
  });
  if (result.requestId) {
    core.log.info(
      { organizationId, requestId: result.requestId },
      `keep-alive requested for ${result.profileIds.length} bot account(s)`,
    );
  }
  return result;
}

/** Extra daily work registered by the module (the Claude token expiry pass, Task 3). */
export interface AccountPoolJobDeps {
  daily?: (core: Core) => Promise<unknown>;
}

/**
 * `account_pool.keepalive_tick` on `POOL_KEEPALIVE.tickCron` → `account_pool.keepalive` per organization, and
 * `account_pool.daily` once a day. Registered during module registration, before `core.jobs` starts.
 */
export function registerAccountPoolJobs(core: Core, deps: AccountPoolJobDeps = {}): void {
  core.jobs.schedule("account_pool.keepalive_tick", POOL_KEEPALIVE.tickCron);
  core.jobs.work("account_pool.keepalive_tick", async () => {
    await keepAliveTick(core);
  });
  core.jobs.work("account_pool.keepalive", async (data) => {
    await runOrgKeepAlive(core, data);
  });
  const daily = deps.daily;
  if (daily) {
    core.jobs.schedule("account_pool.daily", POOL_DAILY_CRON);
    core.jobs.work("account_pool.daily", async () => {
      await daily(core);
    });
  }
}
