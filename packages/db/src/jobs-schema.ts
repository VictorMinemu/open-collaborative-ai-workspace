import pg from "pg";
import { PgBoss } from "pg-boss";

/**
 * Phase 07.6 (AUTO-01, D-01, D-07, ADR-0028): the job runtime's schema. pg-boss lives in its own `pgboss` schema, outside
 * RLS, so job payloads carry ids only (the API enforces it per queue in `apps/api/src/lib/jobs.ts`).
 *
 * The schema is installed and migrated here, by `ocw_migrator`, on every `runMigrations` (the compose `migrate`
 * service, the test databases, the e2e harness). The API runs pg-boss as `ocw_app` with `migrate: false`, so the app
 * role never needs CREATE: it gets DML on the tables, USAGE on the schema and sequences and EXECUTE on the functions.
 */
export const JOB_SCHEMA = "pgboss";

/**
 * Every queue the API uses. The migrator creates each one; the API only checks they exist at start, so a new queue
 * name ships with the release that adds it and is created by that release's migrate step.
 */
export const JOB_QUEUE_NAMES = [
  "automation.tick",
  "automation.fire",
  "automation.inbound",
  "mailbox.tick",
  "mailbox.poll",
  "watched.tick",
  "watched.check",
  "work_session.summarize",
  "maintenance.daily",
  // 07.7: hop timeouts, ADR-0027 (one global tick; the worker and its schedule are registered by 07.7-09).
  "consult.tick",
  // 07.28. Search index, evaluation and cache maintenance. Only ids, versions and empty ticks.
  "search.embed",
  "search.document",
  "search.backfill",
  "search.sweep",
  "web.eval",
  "web.cache_purge",
  // 07.16 (D-09, PD-16): a bot session's state changed; the handler refreshes its card and decides a wake (ids only).
  "work_session.bot_sync",
  // 07.17 (D-04, PD-09): one opened item's own bot turn (ids only).
  "automation.item",
  // 07.17.1.1.2 (D-02, D-03, ADR-0042): a long task's next turn, and the minute tick that finds lost wakes, overdue
  // turns and expired tasks (ids only; the workers are registered by 07.17.1.1.2-09).
  "bot_task.continue",
  "bot_task.tick",
  // 07.13.1.1.1 (D-06, D-07, D-09, ADR-0048): the pool and per-member ChatGPT keep-alive, ids only (workers by plan 06).
  "account_pool.keepalive_tick",
  "account_pool.keepalive",
  "account_pool.daily",
  "chatgpt_plan.keepalive_tick",
  "chatgpt_plan.keepalive",
  // 07.19 (D-28, PD-10, ADR-0054): the minute tick, one month build, one proactive HR post (ids only).
  "hr.tick",
  "hr.month_build",
  "hr.notify",
  // 07.20 (D-26, D-40, PD-20, PD-21, ADR-0055): the 15-minute time tick, one proactive time post, one time-fact change
  // (ids only).
  "hr.time_tick",
  "hr.time_notify",
  "hr.time_changed",
  // 07.21 (D-20, D-23, PD-04, PD-09, ADR-0056): the accept hook's link, the onboarding posts, the receipt posts (ids only).
  "hr.onboarding_start",
  "hr.onboarding_notify",
  "hr.receipt_notify",
  // 07.18.1 (D-03, ADR-0048, ADR-0057): the server's own keep-alive of its server-held ChatGPT pool accounts (the daily
  // tick reads `app.due_server_chatgpt_accounts`; one job per account through the serialized refresh), ids only.
  "account_pool.server_chatgpt_keepalive_tick",
  "account_pool.server_chatgpt_keepalive",
  // 07.22 (D-21, ADR-0058): fail a creation the device never answered (ids only).
  "work_project.creation_expire",
  // 07.24 (D-07, D-11, D-33): notice snooze return, the 15-minute digest sweep, the daily done-notice purge, question
  // expiry (ids only).
  "notice.unsnooze",
  "notice.digest",
  "notice.purge",
  "question.expire",
  // 07.26 (D-02, D-19, D-27, D-28): the interview's first turn and idle sweep, the import parse, review turn and sweep,
  // the proposal discovery, approval follow-up and expiry (ids only).
  "agent.onboarding_start",
  "onboarding.sweep",
  "assistant_import.parse",
  "assistant_import.turn",
  "assistant_import.sweep",
  "connector_proposal.discover",
  "connector_proposal.approved",
  "connector_proposal.expire",
  // 07.27 (D-36): skill import parse, share offer and required-rule fan-outs, object sweep, review expiry (ids only).
  "skill_import.parse",
  "skill_offer.fanout",
  "skill_required.fanout",
  "skill_object.sweep",
  "skill_review.expire",
  // 07.31 (ADR-0067). Recheck a notice on delivery and settle an expired approval by id.
  "file_rendition.sweep",
  "work_session.scratch_scan",
  "work_session.scratch_expire",
  "approval.push",
  "approval.expire",
  "bot_chat_queue.sweep",
  "memory_growth.tick",
  "memory_growth.run",
  "memory_growth.completed",
  // ADR-0068. Private actors are resolved under a tenant, never trusted from a job.
  "background.tick",
  "background.source",
  "background.review",
  "background.reconcile",
  "background.helper",
  // 07.34. Bounded discovery and tenant-bound private work.
  "messaging.tick",
  "messaging.maintain",
  "messaging.deliver",
  // Phase 34: one personal WhatsApp sync window (ids and a reason only).
  "messaging.personal.sync",
  // Phase 34: the personal retention purge and follow-up sync sweep (no identity, no content).
  "messaging.personal.tick",
  // Phase 34-16: one approved personal WhatsApp send (organization, owner and draft ids only).
  "messaging.personal.send",
  // ADR-0074. Discovery ticks carry no identity. Per-resource jobs carry only a stable generation.
  "personal_export.build",
  "personal_export.sweep",
  "file_share.index",
  "adaptive_review.sweep",
  // Device folder preparation and expiry. No filesystem paths cross the queue.
  "local_folder.supervise",
  "local_folder.sweep",
  // A closed, immutable private context. Only its broker needs to be contacted.
  "signin.close",
  "mini_app.sweep",
  "app_review.tick",
  "app_review.advance",
  // Calendar and native delivery jobs re-read current state from identifiers.
  "meeting.due",
  "meeting.refresh",
  "meeting.prepare",
  "meeting.notify",
  "notice.native_sweep",
  "notice.native_alert",
  "work_session.approval_scan",
  "work_session.pause_scan",
  "work_session.archive_scan",
  // Recover a committed identity change even if the API stops before notifying the session owner.
  "device.reconcile_sessions",
  // 07.41 (D-04, ADR-0115): the hourly public registry mirror sync, a global tick with an empty payload (the worker and
  // its schedule are registered by 07.41-11; off when OCW_MCP_REGISTRY_URL is off).
  "connector_registry.sync",
  "advanced_connection.notify_admins",
  "advanced_connection.wake",
  "advanced_connection.expire",
  // 07.45 (D-10, D-37): the per-organization built-in skill catalog sync (ids only). Appended last, not beside the
  // 07.27 skill queues, so the pinned positions of the queues after them stay where the tests expect them.
  "skills.catalog_sync",
  // ADR-0151: the steps of a request between two people through their agents (ids only).
  "person_request.step",
  // ADR-0156. Private chat turns whose cell went silent; ids are read from the database, never from the job.
  "agent_turn.lost_sweep",
  // ADR-0156. Chats that still carry the rule-based title.
  "agent_chat.title_sweep",
  // ADR-0158: a child session's answer on its way to its parent (ids only).
  "work_session.child_result",
  // ADR-0187: the tick that finds the organizations whose providers are due, and one organization's check (ids only).
  "provider_models.tick",
  "provider_models.check",
  // ADR-0198: one person's look for something new (ids only).
  "pulse.look",
] as const;
export type JobQueueName = (typeof JOB_QUEUE_NAMES)[number];

/**
 * Standard queues only: a partitioned queue's `create_queue` runs CREATE TABLE as the caller, which `ocw_app` cannot
 * (and must not) do. Completed jobs are kept two days, then deleted by pg-boss's maintenance.
 */
const QUEUE_RETENTION = { deleteAfterSeconds: 172_800 } as const;

/** Async migrations (BAM) a pg-boss upgrade may queue, e.g. concurrent index builds: waited for, bounded. */
const BAM_WAIT_MS = 5 * 60_000;

async function waitForAsyncMigrations(boss: PgBoss): Promise<void> {
  const until = Date.now() + BAM_WAIT_MS;
  for (;;) {
    const status = await boss.getBamStatus();
    const open = status.filter((s) => s.status === "pending" || s.status === "in_progress");
    if (open.every((s) => s.count === 0)) return;
    if (Date.now() > until) {
      throw new Error("pg-boss async migrations did not finish in 5 minutes; run the migrate service again");
    }
    await new Promise((r) => setTimeout(r, 250));
  }
}

/**
 * Installs or upgrades pg-boss in `pgboss`, creates every catalog queue and grants `ocw_app` what it needs. Idempotent:
 * it runs on every migrate, so a pg-boss upgrade's new objects are granted and a new queue name is created.
 */
export async function installJobSchema(
  migratorUrl: string,
  log: (msg: string) => void = (m) => console.log(m),
): Promise<void> {
  log("migrate: pg-boss schema and job queues");
  const boss = new PgBoss({
    connectionString: migratorUrl,
    schema: JOB_SCHEMA,
    migrate: true,
    supervise: false,
    schedule: false,
    registerInstance: false,
    max: 2,
  });
  const errors: unknown[] = [];
  boss.on("error", (err) => errors.push(err));
  await boss.start();
  try {
    await waitForAsyncMigrations(boss);
    for (const name of JOB_QUEUE_NAMES) {
      const queue = await boss.getQueue(name);
      if (!queue) {
        await boss.createQueue(name, { policy: "standard", ...QUEUE_RETENTION });
      } else if (queue.partition) {
        throw new Error(
          `job queue ${name} is partitioned; the API role cannot use it (drop and re-run migrate)`,
        );
      } else {
        await boss.updateQueue(name, QUEUE_RETENTION);
      }
    }
  } finally {
    await boss.stop({ graceful: false });
  }
  if (errors.length > 0) throw errors[0];

  const client = new pg.Client({ connectionString: migratorUrl });
  await client.connect();
  try {
    await client.query(`
      GRANT USAGE ON SCHEMA ${JOB_SCHEMA} TO ocw_app;
      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${JOB_SCHEMA} TO ocw_app;
      GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA ${JOB_SCHEMA} TO ocw_app;
      GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA ${JOB_SCHEMA} TO ocw_app;
    `);
  } finally {
    await client.end();
  }
}
