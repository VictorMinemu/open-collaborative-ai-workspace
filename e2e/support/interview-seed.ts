import type { APIRequestContext } from "@playwright/test";
import { ONBOARDING_LIMITS } from "../../packages/contracts/src/onboarding";
import { asSuperuser } from "./superuser";

/**
 * Phase 35 (D-16, the fixtures rule; POS-11, POS-12): the one way a test reaches a normal agent now that its owner
 * cannot skip the interview. Every write goes through `asSuperuser`, which refuses every database but the isolated
 * `ocw_e2e` (or the CI loopback `ocw`), so nothing here can reach a real installation, and no flag, route or API change
 * exists behind it.
 *
 * `endInterview` seeds the row directly: it publishes no realtime event and writes no audit, so use it before a page
 * shows the agent (the shared creation helpers call it right after the create). A test that watches an interview end
 * while the page is open uses `expireInterview`, the product's own idle end.
 */

export type InterviewStatus = "running" | "done" | "skipped";

/**
 * Ends the agent's running interview as `skipped` (default) or `done` (`done` also stamps `completed_at`). Only a
 * `running` row changes: an ended row stays as it is. Answers the row's final status, or null when it has none.
 */
export async function endInterview(
  agentId: string,
  status: "skipped" | "done" = "skipped",
): Promise<InterviewStatus | null> {
  if (status !== "skipped" && status !== "done") {
    throw new Error(`endInterview: status must be skipped or done, got ${JSON.stringify(status)}`);
  }
  const completed = status === "done" ? ", completed_at = now()" : "";
  await asSuperuser(
    `update app.agent_onboarding set status = $2, updated_at = now()${completed} where agent_id = $1 and status = 'running'`,
    [agentId, status],
  );
  const read = await asSuperuser<{ status: InterviewStatus }>(
    "select status from app.agent_onboarding where agent_id = $1 order by updated_at desc limit 1",
    [agentId],
  );
  return read.rows[0]?.status ?? null;
}

const SWEEP = "onboarding.sweep";
const RESWEEP_MS = 5_000;

/**
 * Ends the agent's running interview the way the platform does (D-16: the system ends stay): ages the row past
 * `ONBOARDING_LIMITS.idleDays` (one day more; `last_turn_at` only when the interview had a turn), then enqueues an
 * `onboarding.sweep` with an empty payload as pg-boss 12 stores a job (the queue's table from `pgboss.queue`, as
 * `enqueueTimeTick` does). The API's own `runOnboardingSweep` then turns the row `skipped`, audits `onboarding.skipped`
 * with reason `idle`, writes the owner's one `onboarding.paused` notice and publishes `onboarding.updated`, so an open
 * page follows without a reload. The interview's own start job may stamp `last_turn_at` just after the ageing, so while
 * the row still reads `running` it is aged and swept again every 5 s. Waits until the owner's `GET /agents/<id>/onboarding` reads `skipped` (20 s). Throws
 * when the agent has no running interview.
 */
export async function expireInterview(
  api: APIRequestContext,
  agentId: string,
  opts: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<void> {
  const ageAndSweep = async (): Promise<number> => {
    const aged = await asSuperuser(
      "update app.agent_onboarding set started_at = now() - make_interval(days => $2::int), " +
        "last_turn_at = case when last_turn_at is null then null else now() - make_interval(days => $2::int) end " +
        "where agent_id = $1 and status = 'running'",
      [agentId, ONBOARDING_LIMITS.idleDays + 1],
    );
    if (aged.rowCount !== 1) return 0;
    const queue = await asSuperuser<{ table_name: string }>(
      "select table_name from pgboss.queue where name = $1",
      [SWEEP],
    );
    const table = queue.rows[0]?.table_name ?? "";
    if (!/^[a-z_][a-z0-9_]*$/.test(table)) {
      throw new Error(`expireInterview: unexpected queue table ${JSON.stringify(table)} for ${SWEEP}`);
    }
    const job = await asSuperuser(`insert into pgboss.${table} (name, data) values ($1, '{}'::jsonb)`, [
      SWEEP,
    ]);
    if (job.rowCount !== 1) throw new Error(`expireInterview: no ${SWEEP} job enqueued`);
    return 1;
  };
  if ((await ageAndSweep()) !== 1) {
    throw new Error(`expireInterview: agent ${agentId} has no running interview`);
  }

  const deadline = Date.now() + (opts.timeoutMs ?? 20_000);
  let last = "unread";
  let resweepAt = Date.now() + RESWEEP_MS;
  for (;;) {
    const res = await api.get(`/api/v1/agents/${agentId}/onboarding`);
    if (!res.ok()) throw new Error(`expireInterview: onboarding of ${agentId}: ${res.status()}`);
    last = String(((await res.json()) as { status?: unknown }).status);
    if (last === "skipped") return;
    if (Date.now() >= deadline) break;
    if (last === "running" && Date.now() >= resweepAt) {
      await ageAndSweep();
      resweepAt = Date.now() + RESWEEP_MS;
    }
    await new Promise((r) => setTimeout(r, opts.intervalMs ?? 250));
  }
  throw new Error(`expireInterview: the interview of ${agentId} reads ${last}, not skipped, after the sweep`);
}
