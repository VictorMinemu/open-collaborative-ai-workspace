import { randomInt, randomUUID } from "node:crypto";
import { AccountPoolKeepAliveEvent, AgentChannelEventTypes, cellTopic, POOL_KEEPALIVE } from "@ocw/contracts";
import { accountPoolAccounts } from "@ocw/db";
import { and, asc, eq, isNull } from "drizzle-orm";
import type { Core } from "../../core";
import { runTokenExpiryPass } from "./expiry";
import { keepAliveServerChatgpt } from "./server-chatgpt";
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

// ---------------------------------------------------------------- 07.18.1 (D-03): server-held ChatGPT accounts

/** `account_pool.server_chatgpt_keepalive_tick`: once a day at a fixed UTC minute. */
export const SERVER_CHATGPT_KEEPALIVE_CRON = "37 3 * * *";
export const serverChatgptKeepAliveKey = (accountId: string) =>
  `account_pool.server_chatgpt_keepalive:${accountId}`;
const SERVER_CHATGPT_DAILY_MAX = 1000;
const SERVER_CHATGPT_SPREAD_MS = 3_600_000;
const SERVER_CHATGPT_SINGLETON_SECONDS = 3600;

export interface ServerChatgptKeepAliveTickResult {
  listed: number;
  queued: number;
}

/**
 * The daily tick (07.18.1, D-03; ADR-0048): the due server-held ChatGPT accounts (`app.due_server_chatgpt_accounts`:
 * live, enabled, `ok`, last refreshed 3 days ago or expiring within 24 hours; ids only, at most 1000, oldest first);
 * one `account_pool.server_chatgpt_keepalive { organizationId, accountId }` per account, enqueued in that account's
 * tenant transaction with a random `startAfter` within the next hour and the singleton key
 * `account_pool.server_chatgpt_keepalive:<accountId>` for an hour (a repeated tick adds no duplicate). A failure is
 * logged by account id and the next account goes on.
 */
export async function serverChatgptKeepAliveTick(
  core: Core,
  now = new Date(),
): Promise<ServerChatgptKeepAliveTickResult> {
  const due = await core.db.pool.query<{ id: string; organization_id: string }>(
    "select id, organization_id from app.due_server_chatgpt_accounts($1, $2)",
    [SERVER_CHATGPT_DAILY_MAX, now.toISOString()],
  );
  const result: ServerChatgptKeepAliveTickResult = { listed: due.rows.length, queued: 0 };
  for (const { id: accountId, organization_id: organizationId } of due.rows) {
    try {
      const id = await core.db.withTenant({ organizationId, userId: null }, (tx) =>
        core.jobs.sendInTx(
          tx,
          "account_pool.server_chatgpt_keepalive",
          { organizationId, accountId },
          {
            singletonKey: serverChatgptKeepAliveKey(accountId),
            singletonSeconds: SERVER_CHATGPT_SINGLETON_SECONDS,
            startAfter: new Date(now.getTime() + randomInt(SERVER_CHATGPT_SPREAD_MS)),
          },
        ),
      );
      if (id) result.queued++;
    } catch (err) {
      core.log.warn(
        { accountId, err: { name: (err as Error)?.name } },
        "chatgpt pool keep-alive could not be queued",
      );
    }
  }
  if (result.listed > 0) core.log.info(result, "chatgpt pool keep-alive tick");
  return result;
}

/**
 * `account_pool.keepalive_tick` on `POOL_KEEPALIVE.tickCron` → `account_pool.keepalive` per organization,
 * `account_pool.daily` once a day (the Claude token expiry pass, `expiry.ts`), and (07.18.1)
 * `account_pool.server_chatgpt_keepalive_tick` daily → `account_pool.server_chatgpt_keepalive` per due account.
 * Registered during module registration, before `core.jobs` starts.
 */
export function registerAccountPoolJobs(core: Core): void {
  core.jobs.schedule("account_pool.keepalive_tick", POOL_KEEPALIVE.tickCron);
  core.jobs.work("account_pool.keepalive_tick", async () => {
    await keepAliveTick(core);
  });
  core.jobs.work("account_pool.keepalive", async (data) => {
    await runOrgKeepAlive(core, data);
  });
  core.jobs.schedule("account_pool.daily", POOL_DAILY_CRON);
  core.jobs.work("account_pool.daily", async () => {
    await runTokenExpiryPass(core);
  });
  // 07.18.1 (D-03): the server keeps its own ChatGPT accounts alive; two at once per instance, so a slow token endpoint
  // never holds every renewal.
  core.jobs.schedule("account_pool.server_chatgpt_keepalive_tick", SERVER_CHATGPT_KEEPALIVE_CRON);
  core.jobs.work("account_pool.server_chatgpt_keepalive_tick", async () => {
    await serverChatgptKeepAliveTick(core);
  });
  core.jobs.work(
    "account_pool.server_chatgpt_keepalive",
    async (data) => {
      await keepAliveServerChatgpt(core, data);
    },
    { localConcurrency: 2 },
  );
}
