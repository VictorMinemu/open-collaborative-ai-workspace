import { createRequire } from "node:module";
import { join } from "node:path";
import { asSuperuser, superuserUrl } from "./superuser";

/** A transient barrier scoped to the disposable database under the E2E
 * runner's lock. The real job commits its claim then waits to insert its
 * first part. No test status, grant, receipt or expiry extension is written. */
function isolatedTarget() {
  const url = new URL(superuserUrl(process.env, () => undefined));
  if (
    url.pathname !== "/ocw_e2e" ||
    url.search ||
    url.hash ||
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
    !process.env.COMPOSE_PROJECT_NAME ||
    process.env.OCW_MODEL_PROVIDER !== "mock"
  )
    throw new Error("A disposable local export workspace is required");
  return url.href;
}
export async function beforeFirstPart(check: () => Promise<void>) {
  const req = createRequire(join(import.meta.dirname, "..", "..", "packages", "db", "package.json"));
  const { Client } = req("pg") as {
    Client: new (config: {
      connectionString: string;
    }) => { connect(): Promise<void>; query(sql: string): Promise<unknown>; end(): Promise<void> };
  };
  const connection = new Client({ connectionString: isolatedTarget() });
  await connection.connect();
  try {
    await connection.query("begin");
    await connection.query("set local idle_in_transaction_session_timeout='45s'");
    await connection.query("set local lock_timeout='5s'");
    await connection.query("lock table app.personal_export_parts in share mode");
    await check();
  } finally {
    try {
      await connection.query("rollback");
    } finally {
      await connection.end();
    }
  }
}

export async function preparing(ownerId: string, jobId: string) {
  isolatedTarget();
  const result = await asSuperuser(
    "select e.id from app.personal_exports e join app.personal_export_attempts a on a.organization_id=e.organization_id and a.export_id=e.id and a.generation_id=e.generation_id where e.owner_id=$1 and e.id=$2 and e.status='preparing' and e.retired_at is null and a.finished_at is null and a.lease_until>now()",
    [ownerId, jobId],
  );
  return result.rowCount === 1;
}
export async function expireCopy(ownerId: string, jobId: string) {
  isolatedTarget();
  const result = await asSuperuser(
    "update app.personal_exports set expires_at=clock_timestamp() where owner_id=$1 and id=$2 and status='ready' and retired_at is null and expires_at>clock_timestamp()",
    [ownerId, jobId],
  );
  if (result.rowCount !== 1) throw new Error("Missing ready personal copy");
}

export async function taskRecord(ownerId: string, taskId: string) {
  isolatedTarget();
  const result = await asSuperuser<{
    type: string;
    state: string;
    started_at: Date;
    updated_at: Date;
    finished_at: Date | null;
  }>(
    "select kind as type,status as state,started_at,updated_at,finished_at from app.bot_tasks where requester_user_id=$1 and id=$2",
    [ownerId, taskId],
  );
  const row = result.rows[0];
  if (row?.type !== "task" || row.state !== "done") throw new Error("Expected a completed personal task");
  return JSON.stringify({
    type: row.type,
    state: row.state,
    startedAt: row.started_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    finishedAt: row.finished_at?.toISOString() ?? null,
  });
}
