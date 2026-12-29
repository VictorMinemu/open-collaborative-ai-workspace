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
