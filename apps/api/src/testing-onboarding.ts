import type pg from "pg";

/**
 * Test-only (phase 35, D-16 fixtures rule): ends a personal agent's onboarding interview in an integration test's
 * ephemeral database, for tests that need a normal agent rather than the interview. It writes through the test stack's
 * superuser client, which production code never holds, and is never a production path: the owner cannot skip the
 * interview, and no route or flag makes that possible.
 *
 * A `running` row becomes `status` (`skipped` by default, or `done` with `completed_at`); an ended row is left as it
 * is. Returns the row's final status, or null when the agent has no onboarding row.
 */
export async function endInterviewForTest(
  su: pg.Client,
  agentId: string,
  status: "skipped" | "done" = "skipped",
): Promise<"running" | "done" | "skipped" | null> {
  await su.query(
    `update app.agent_onboarding
        set status = $2,
            updated_at = now(),
            completed_at = case when $2 = 'done' then now() else completed_at end
      where agent_id = $1 and status = 'running'`,
    [agentId, status],
  );
  const { rows } = await su.query<{ status: "running" | "done" | "skipped" }>(
    "select status from app.agent_onboarding where agent_id = $1",
    [agentId],
  );
  return rows[0]?.status ?? null;
}
