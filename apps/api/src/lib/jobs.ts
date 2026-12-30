import { Id, IsoDate, MeetingVersion } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { JOB_QUEUE_NAMES, JOB_SCHEMA, type JobQueueName } from "@ocw/db/migrate";
import { sql } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import { fromDrizzle, PgBoss, type TestClock, type WorkOptions } from "pg-boss";
import { z } from "zod";

/**
 * Phase 07.6 (AUTO-01, D-01, D-07, ADR-0028): the job runtime, pg-boss on PostgreSQL.
 *
 * - The `pgboss` schema is installed by `ocw_migrator` (`installJobSchema` in `runMigrations`). The API runs as
 *   `ocw_app` with `migrate: false`, `createSchema: false` and `reindex: false`: it runs no DDL, and refuses to start
 *   when the schema or a catalog queue is missing or the schema version differs (`JobsSchemaError`).
 * - Job tables live outside RLS, so a job carries ids only: each queue has a strict Zod schema of uuids and closed
 *   enums, enforced on send and again before a handler runs. Handlers re-open `withTenant(data.organizationId)` and
 *   re-read by id, so a forged cross-tenant id finds nothing (Pitfall 7).
 * - `sendInTx` enqueues inside the caller's tenant transaction: the job exists only if that transaction commits.
 * - Handlers and global cron ticks run only when `workers` is on (`OCW_JOBS_WORKER`). pg-boss fetches with SKIP
 *   LOCKED and evaluates a cron once per interval across every instance, so replicas never run a job twice.
 */

const Empty = z.object({}).strict();
const MeetingCalendarJob = z.strictObject({
  organizationId: Id,
  ownerUserId: Id,
  calendarId: Id,
  generation: z.int().positive(),
});
const MeetingOccurrenceJob = MeetingCalendarJob.extend({ occurrenceId: Id, revision: MeetingVersion });
const SearchChunkKind = z.enum(["message", "document", "memory_file"]);
const SearchDocumentKind = z.enum(["attachment", "saved_file", "card"]);
const SearchSource = z.object({ organizationId: Id, id: Id, sourceVersion: z.int32().positive() }).strict();
// The SQL backfill cursor is exactly kind:uuid. No arbitrary text or paths in pg-boss.
const SearchCursor = z.string().refine((value) => {
  const [kind, id, extra] = value.split(":");
  return (
    extra === undefined &&
    Id.safeParse(id).success &&
    (SearchChunkKind.safeParse(kind).success || SearchDocumentKind.safeParse(kind).success)
  );
});
/** `hr.time_changed`: the widest date range one time-fact change may cover (PD-20), in days. */
const HR_TIME_CHANGED_MAX_DAYS = 400;
/** `hr.time_notify`: the 07.21 agenda steps, each bound to its `hr_agenda_runs` row (`runId`). */
const HR_AGENDA_STEPS: ReadonlySet<string> = new Set(["chase", "receipt_reminder", "raise_due"]);

export const JOB_QUEUES = {
  "automation.tick": Empty,
  "automation.fire": z.object({ organizationId: Id, runId: Id }).strict(),
  "automation.inbound": z.object({ organizationId: Id, eventId: Id }).strict(),
  "mailbox.tick": Empty,
  "mailbox.poll": z.object({ organizationId: Id, mailboxId: Id }).strict(),
  "watched.tick": Empty,
  // A literal enum here: the contracts' watched-record source (07.6-01) lands in the same wave.
  "watched.check": z
    .object({
      organizationId: Id,
      watchedRecordId: Id,
      source: z.enum(["access", "schedule", "write", "manual"]),
    })
    .strict(),
  "work_session.summarize": z
    .object({ organizationId: Id, workSessionId: Id, mode: z.enum(["auto", "manual"]) })
    .strict(),
  "maintenance.daily": Empty,
  // Phase 07.7 (D-11, ADR-0027): the hop timeouts' tick; it reads `app.expired_agent_chain_hops` (ids only).
  "consult.tick": Empty,
  // 07.28. An empty model id requests word extraction only, even with no inference service.
  "search.embed": SearchSource.extend({ kind: SearchChunkKind }),
  "search.document": SearchSource.extend({ kind: SearchDocumentKind }),
  "search.backfill": z
    .object({
      organizationId: Id,
      model: z
        .string()
        .max(256)
        .regex(/^(?:[\w-][\w.-]*(?:\/[\w-][\w.-]*)?(?:@[\w.-]+)?)?$/),
      after: SearchCursor.optional(),
    })
    .strict(),
  "search.sweep": Empty,
  "web.eval": z.object({ organizationId: Id, runId: Id }).strict(),
  "web.cache_purge": Empty,
  // Phase 07.16 (D-09, PD-16): a bot session's state changed; the handler refreshes its card and decides a wake (ids
  // only; the worker is registered by 07.16-20).
  "work_session.bot_sync": z.object({ organizationId: Id, workSessionId: Id }).strict(),
  // Phase 07.17 (D-04, PD-09): one opened item's own bot turn (ids only; the worker is registered by 07.17-17).
  "automation.item": z.object({ organizationId: Id, itemId: Id }).strict(),
  // Phase 07.17.1.1.2 (D-02, D-03, PD-06): a long task's next turn (ids only; the handler decides under the task's row
  // lock, so an extra or stale job delivers nothing) and the minute tick reading `app.due_bot_tasks` (the workers and
  // the schedule are registered by 07.17.1.1.2-09).
  "bot_task.continue": z.object({ organizationId: Id, taskId: Id }).strict(),
  "bot_task.tick": Empty,
  // Phase 07.13.1.1.1 (D-06, D-07, D-09; ADR-0048): the pool keep-alive (the 6-hourly tick reads
  // `app.pool_keepalive_orgs` and asks each organization's cell to refresh its ChatGPT profiles), the daily Claude token
  // expiry warnings (`app.expiring_pool_tokens`) and the per-member ChatGPT keep-alive (`app.due_chatgpt_plan_credentials`,
  // one job per credential through the serialized refresh). Ids only; the workers and schedules are registered by plan 06.
  "account_pool.keepalive_tick": Empty,
  "account_pool.keepalive": z.object({ organizationId: Id }).strict(),
  "account_pool.daily": Empty,
  "chatgpt_plan.keepalive_tick": Empty,
  "chatgpt_plan.keepalive": z.object({ organizationId: Id, userId: Id, credentialId: Id }).strict(),
  // Phase 07.19 (D-28, PD-10, PD-11; ADR-0054): the minute tick reading `app.due_hr_orgs`, one month build (Build now
  // and the tick both enqueue it; the job is the only builder) and one proactive HR post (the payer's funding
  // instructions, the intermediary's, a direct route's payouts, or an agent question). Ids and closed enums only; the
  // workers and the schedule are registered by the HR module (plans 08, 12, 14).
  "hr.tick": Empty,
  "hr.month_build": z.object({ organizationId: Id, monthId: Id }).strict(),
  "hr.notify": z
    .object({
      organizationId: Id,
      // 07.19-17: a manager's question (`step: "question"`) belongs to no month.
      monthId: Id.nullable(),
      routeId: Id.nullable(),
      // Phase 07.21 (D-25, D-27, PD-09, PD-12): `import_preview` posts an import's explanation in the manager's DM.
      step: z.enum(["funding_send", "intermediary", "payouts_direct", "question", "import_preview"]),
      questionId: Id.nullable(),
      // Phase 07.21: optional so every 07.19 producer's payload still parses; required for `import_preview`.
      importId: Id.optional(),
      // 07.21 review WR-02: the preview this job explains; a newer stored preview supersedes it (nothing posts).
      previewHash: z
        .string()
        .regex(/^[0-9a-f]{64}$/)
        .optional(),
    })
    .strict()
    .refine((d) => d.step !== "import_preview" || d.importId !== undefined, {
      message: "import_preview names its import",
      path: ["importId"],
    }),
  // Phase 07.20 (D-26, D-40, PD-20, PD-21; ADR-0055): the 15-minute time tick reading `app.due_hr_time_orgs`, one
  // proactive time post (each step's handler and its only producer ship together, plans 06, 09, 12, 15) and one
  // time-fact change of a person over a date range (the user-less reconciliation, plan 10). Ids, closed enums and dates
  // only: never a time, a reason, a note or a name.
  "hr.time_tick": Empty,
  "hr.time_notify": z
    .object({
      organizationId: Id,
      step: z.enum([
        "correction_review",
        "time_corrected",
        "absence_review",
        "absence_decided",
        "unclosed_day",
        "presence",
        "managers_unclosed",
        "anomaly_digest",
        "absence_policy",
        // Phase 07.21 (D-03, D-23, D-40, D-41, D-44, PD-11): the month's agenda, each post bound to its `hr_agenda_runs`
        // row (once per ref).
        "chase",
        "receipt_reminder",
        "raise_due",
      ]),
      questionId: Id.nullable(),
      correctionId: Id.nullable(),
      absenceId: Id.nullable(),
      // Phase 07.21: optional so every 07.20 producer's payload still parses; required for the three agenda steps.
      runId: Id.optional(),
    })
    .strict()
    .refine((d) => !HR_AGENDA_STEPS.has(d.step) || d.runId !== undefined, {
      message: "an agenda step names its run",
      path: ["runId"],
    }),
  "hr.time_changed": z
    .object({ organizationId: Id, personId: Id, from: IsoDate, to: IsoDate })
    .strict()
    .refine((d) => d.to >= d.from, { message: "to before from", path: ["to"] })
    .refine((d) => Date.parse(d.to) - Date.parse(d.from) <= HR_TIME_CHANGED_MAX_DAYS * 86_400_000, {
      message: "range too long",
      path: ["to"],
    }),
  // Phase 07.21 (D-20, D-23, D-24, PD-04, PD-09, PD-10; ADR-0056): the accept hook's link (user-less: the person whose
  // invitation matches gets the new user), the onboarding posts (the invite notice, the profile ask, the managers'
  // completeness notice) and the receipt posts (the recipient's question, the operator's problem). Ids and closed enums
  // only: never an e-mail, a profile value, a note or a file name.
  "hr.onboarding_start": z.object({ organizationId: Id, invitationId: Id, userId: Id }).strict(),
  "hr.onboarding_notify": z
    .object({
      organizationId: Id,
      step: z.enum(["invite", "profile_ask", "profile_status", "revoke_invite"]),
      personId: Id,
      proposalId: Id.nullable(),
      userId: Id.nullable(),
    })
    .strict(),
  "hr.receipt_notify": z
    .object({ organizationId: Id, step: z.enum(["ask", "problem"]), payoutId: Id })
    .strict(),
  // Phase 07.18.1 (D-03, ADR-0048, ADR-0057): the daily tick reading `app.due_server_chatgpt_accounts` and one
  // keep-alive per server-held ChatGPT pool account (ids only; the server refreshes the sealed bundle itself).
  "account_pool.server_chatgpt_keepalive_tick": Empty,
  "account_pool.server_chatgpt_keepalive": z.object({ organizationId: Id, accountId: Id }).strict(),
  // Phase 07.22 (D-21; ADR-0058): fail a project creation its device never answered (the handler re-reads it by id in
  // a user-less tenant transaction and settles it only while still pending). Ids only: never a project or device name,
  // a clone URL or a folder.
  "work_project.creation_expire": z.object({ organizationId: Id, creationId: Id }).strict(),
  // Phase 07.24 (D-07, D-08, D-11, D-33; ADR-0060). Ids only: never a notice title or body, a question, its options or
  // an answer, a zone or a digest time.
  // - A snoozed notice's return (`startAfter` = its time; `app.unsnooze_notice` reopens it only if still snoozed and
  //   due, so a stale job after a re-snooze changes nothing; the worker is registered by plan 22).
  "notice.unsnooze": z.object({ organizationId: Id, noticeId: Id }).strict(),
  // - The 15-minute digest sweep reading `app.due_notice_digests` and the daily purge calling `app.purge_done_notices`
  //   (cron ticks; the workers and schedules are registered by plan 29).
  "notice.digest": Empty,
  "notice.purge": Empty,
  // - A question's expiry after 7 days (`startAfter` = `expires_at`; the handler settles it only while still open; the
  //   worker is registered by plan 15).
  "question.expire": z.object({ organizationId: Id, questionId: Id }).strict(),
  // Phase 07.26 (D-02, D-03, D-19, D-27, D-28). Ids only: never a name, a URL, a note, a locale, a file name or text.
  // The owner-only tables (`agent_onboarding`, `assistant_imports`) are read only in their owner's own tenant
  // transaction, so those payloads carry the owner's id (`userId` = the row's owner).
  // - The interview's first turn (the worker is registered by plan 10).
  "agent.onboarding_start": z.object({ organizationId: Id, onboardingId: Id, userId: Id }).strict(),
  // - The hourly idle sweep calling `app.expire_onboarding` (cron tick; plan 22).
  "onboarding.sweep": Empty,
  // - One import's parse in the bounded worker (plan 11).
  "assistant_import.parse": z.object({ organizationId: Id, userId: Id, importId: Id }).strict(),
  // - The import review turn in the import chat (plan 11).
  "assistant_import.turn": z.object({ organizationId: Id, userId: Id, importId: Id }).strict(),
  // - The sweep reading `app.due_assistant_import_sweeps` (cron tick; plan 26).
  "assistant_import.sweep": Empty,
  // - A proposal's unauthenticated discovery through egress (plan 15; the proposer comes from its `connector.add`
  //   request, never from the payload).
  "connector_proposal.discover": z.object({ organizationId: Id, proposalId: Id }).strict(),
  // - The follow-up of an approved proposal: the proposer's notice and the Connect card (handler plan 28, enqueue plan 29).
  "connector_proposal.approved": z.object({ organizationId: Id, proposalId: Id }).strict(),
  // - The expiry tick calling `app.expire_connector_proposals` (cron tick; plan 29).
  "connector_proposal.expire": Empty,
  // Phase 07.27 (D-36, D-38, D-46). Ids only: never a skill name, a title, a URL, a ref, a path or file text. None is a
  // global cron tick: each payload names its organization, and the plans that own a sweep enqueue it per organization.
  // The owner-only tables (`skill_imports` and their items and files) are read only in their owner's own tenant
  // transaction, so that payload carries the owner's id.
  // - One import's parse in the bounded worker, sent by the ZIP upload and Git import routes (plans 16, 28).
  "skill_import.parse": z.object({ organizationId: Id, importId: Id, ownerUserId: Id }).strict(),
  // - A share's offers to each recipient, sent when a share is created (plan 12).
  "skill_offer.fanout": z.object({ organizationId: Id, shareId: Id }).strict(),
  // - A required rule's notices to the people it newly covers, sent when the rule is created (plan 12).
  "skill_required.fanout": z.object({ organizationId: Id, installId: Id }).strict(),
  // - The object sweep through `app.skill_object_live` and `app.skill_expire_staged`: for one skill after a delete, or
  //   organization-wide without `skillId`, rescheduled daily per organization (plan 27).
  "skill_object.sweep": z.object({ organizationId: Id, skillId: Id.optional() }).strict(),
  // - The review expiry through `app.expire_skill_reviews`, sent at each review's expiry (enqueued by plan 17, handled
  //   by plan 32).
  "skill_review.expire": z.object({ organizationId: Id }).strict(),
  // ADR-0067. The worker reads the current notice and rechecks the session before delivery.
  "file_rendition.sweep": Empty,
  "work_session.scratch_scan": Empty,
  "work_session.scratch_expire": z.strictObject({ organizationId: Id, projectId: Id, sessionId: Id }),
  "approval.push": z.strictObject({ organizationId: Id, userId: Id, noticeId: Id }),
  "approval.expire": z.strictObject({ organizationId: Id, approvalId: Id }),
  "bot_chat_queue.sweep": Empty,
  "memory_growth.tick": Empty,
  "memory_growth.run": z.strictObject({ organizationId: Id, ownerUserId: Id, agentId: Id, runId: Id }),
  "memory_growth.completed": z.strictObject({ organizationId: Id, workSessionId: Id, receiptId: Id }),
  "background.tick": Empty,
  "background.source": z.discriminatedUnion("kind", [
    z.strictObject({ organizationId: Id, kind: z.literal("coordination"), caseId: Id, recipientId: Id }),
    z.strictObject({ organizationId: Id, kind: z.literal("board"), messageId: Id, after: Id.optional() }),
    z.strictObject({ organizationId: Id, kind: z.literal("event"), eventId: Id, after: Id.optional() }),
  ]),
  "background.review": z.strictObject({ organizationId: Id, occurrenceId: Id }),
  "background.reconcile": z.union([
    z.strictObject({ organizationId: Id, occurrenceId: Id }),
    z.strictObject({ organizationId: Id, executionId: Id }),
  ]),
  "background.helper": z.strictObject({ organizationId: Id, helperId: Id }),
  // 07.34. Content, addresses, provider identities and credentials stay outside pg-boss.
  "messaging.tick": Empty,
  "messaging.maintain": z.strictObject({ organizationId: Id, linkId: Id }),
  "messaging.deliver": z.strictObject({ organizationId: Id, outboxId: Id }),
  // Phase 34: a personal link's sync window; never a chat, a number or text.
  "messaging.personal.sync": z.strictObject({
    organizationId: Id,
    linkId: Id,
    reason: z.enum(["linked", "history", "scope", "follow_up", "read"]),
  }),
  // Phase 34: the minute purge of personal WhatsApp text past its retention and the follow-up sync sweep.
  "messaging.personal.tick": Empty,
  // Phase 34-16: one approved personal draft, sent at most once (the owner's ids and the draft id; never the text).
  "messaging.personal.send": z.strictObject({ organizationId: Id, userId: Id, draftId: Id }),
  "personal_export.build": z.strictObject({ organizationId: Id, exportId: Id, generationId: Id }),
  "personal_export.sweep": Empty,
  "file_share.index": z.strictObject({
    organizationId: Id,
    itemId: Id,
    generation: z.int32().positive(),
    version: z.int32().positive(),
  }),
  "adaptive_review.sweep": Empty,
  // Device folder preparation and expiry. No filesystem paths cross the queue.
  "local_folder.supervise": z.strictObject({ organizationId: Id, ownerId: Id, preparationId: Id }),
  "local_folder.sweep": z.strictObject({ organizationId: Id, ownerId: Id, preparationId: Id, objectId: Id }),
  "signin.close": z.strictObject({ organizationId: Id, contextId: Id, agentId: Id }),
  "mini_app.sweep": Empty,
  // ADR-0186: the next step of the night review one person keeps of one mini app, taken again from the rows.
  "app_review.tick": Empty,
  "app_review.advance": z.strictObject({ organizationId: Id, userId: Id, appId: Id }),
  // Calendar and native delivery jobs re-read current state from identifiers.
  "meeting.due": Empty,
  "meeting.refresh": MeetingCalendarJob,
  "meeting.prepare": MeetingOccurrenceJob,
  "meeting.notify": MeetingOccurrenceJob,
  "notice.native_sweep": Empty,
  "notice.native_alert": z.strictObject({ organizationId: Id, userId: Id, deliveryId: Id }),
  "work_session.approval_scan": Empty,
  // ADR-0178: turns waiting for usage, an account or a new sign-in.
  "work_session.pause_scan": Empty,
  "work_session.archive_scan": Empty,
  "device.reconcile_sessions": z.strictObject({ organizationId: Id, deviceId: Id, ownerUserId: Id }),
  // Phase 07.41 (D-04, ADR-0115): the hourly registry mirror sync. Public data, no tenant: the payload is empty.
  "connector_registry.sync": Empty,
  // 07.43-06,11. The request and waiter stay under tenant RLS, workers only receive their ids.
  "advanced_connection.notify_admins": z.strictObject({ organizationId: Id, requestId: Id }),
  "advanced_connection.wake": z.strictObject({ organizationId: Id, waiterId: Id, userId: Id }),
  "advanced_connection.expire": Empty,
  // Phase 07.45 (D-10, D-37): materialize the build's skill catalog into one organization (`skills/catalog-sync.ts`),
  // enqueued for every organization at API start and after setup. The payload key follows the repo's `organizationId`.
  "skills.catalog_sync": z.object({ organizationId: Id }).strict(),
  // ADR-0151: one step of a request between two people. `userId` is whose transaction it runs in: the recipient for all
  // but `return`, which posts in the sender's own chat. The worker decides everything again from the rows.
  "person_request.step": z.strictObject({
    organizationId: Id,
    requestId: Id,
    userId: Id,
    step: z.enum(["deliver", "run", "watch", "sync", "return"]),
    run: z.int().min(0).max(50),
  }),
  "agent_turn.lost_sweep": Empty,
  "agent_chat.title_sweep": Empty,
  // ADR-0158: a child session finished what its parent asked, or ended; its answer goes to the parent (ids only).
  "work_session.child_result": z.object({ organizationId: Id, workSessionId: Id }).strict(),
  // ADR-0187: which models each provider has today. The tick reads `app.due_model_checks`; ids only.
  "provider_models.tick": Empty,
  "provider_models.check": z.object({ organizationId: Id }).strict(),
  // ADR-0198: one person's look for something new. The tick is `background.tick`; ids only.
  "pulse.look": z.strictObject({ organizationId: Id, pulseId: Id }),
} as const satisfies Record<JobQueueName, z.ZodType>;

export type QueueName = keyof typeof JOB_QUEUES;

/**
 * Per-queue retry options set on every job of the queue at send (pg-boss's defaults otherwise: 2 retries, no delay).
 * 07.17.1.1.2 code review WR-03: a long task's continuation retries twice with backoff (about 15 s, then 30 s); its
 * last attempt stops the task as `error` (`runTaskContinuation`).
 */
const QUEUE_RETRY: Partial<
  Record<QueueName, { retryLimit: number; retryDelay: number; retryBackoff: boolean }>
> = {
  // ADR-0158: a parent whose device still takes its skills gets the answer a little later.
  "work_session.child_result": { retryLimit: 6, retryDelay: 10, retryBackoff: true },
  "device.reconcile_sessions": { retryLimit: 8, retryDelay: 5, retryBackoff: true },
  // The archive ledger alone decides whether a failed attempt can be retried.
  "personal_export.build": { retryLimit: 0, retryDelay: 0, retryBackoff: false },
  "signin.close": { retryLimit: 3, retryDelay: 10, retryBackoff: true },
  "notice.native_alert": { retryLimit: 2, retryDelay: 30, retryBackoff: true },
  "approval.push": { retryLimit: 2, retryDelay: 10, retryBackoff: true },
  "background.review": { retryLimit: 2, retryDelay: 10, retryBackoff: true },
  "background.helper": { retryLimit: 2, retryDelay: 10, retryBackoff: true },
  "background.reconcile": { retryLimit: 2, retryDelay: 15, retryBackoff: true },
  "background.source": { retryLimit: 3, retryDelay: 10, retryBackoff: true },
  "bot_task.continue": { retryLimit: 2, retryDelay: 15, retryBackoff: true },
  // Phase 34: a personal sync window beyond the running-worker cap waits (about 10 s, 20 s, 40 s ... up to ~10 min).
  "messaging.personal.sync": { retryLimit: 6, retryDelay: 10, retryBackoff: true },
  // Phase 34-16: one attempt only. A retry finds the draft past `queued` and sends nothing (never resent, ADR-0070).
  "messaging.personal.send": { retryLimit: 0, retryDelay: 0, retryBackoff: false },
  "person_request.step": { retryLimit: 5, retryDelay: 5, retryBackoff: true },
};
export type JobData<Q extends QueueName> = z.infer<(typeof JOB_QUEUES)[Q]>;

/** The API's queues are exactly the migrator's catalog (a mismatch fails the build). */
type Exact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const queuesMatchCatalog: Exact<QueueName, JobQueueName> = true;
void queuesMatchCatalog;

/** The queues a global cron tick may target (UTC, registered at `start()` when workers are on). */
export type TickQueue =
  | "memory_growth.tick"
  | "background.tick"
  | "automation.tick"
  | "meeting.due"
  | "mailbox.tick"
  | "watched.tick"
  | "maintenance.daily"
  | "file_rendition.sweep"
  | "work_session.approval_scan"
  | "work_session.pause_scan"
  | "work_session.archive_scan"
  | "work_session.scratch_scan"
  | "consult.tick"
  | "search.sweep"
  | "mini_app.sweep"
  | "app_review.tick"
  | "web.cache_purge"
  | "bot_task.tick"
  | "bot_chat_queue.sweep"
  | "agent_turn.lost_sweep"
  | "agent_chat.title_sweep"
  | "account_pool.keepalive_tick"
  | "account_pool.daily"
  | "provider_models.tick"
  | "chatgpt_plan.keepalive_tick"
  | "hr.tick"
  | "hr.time_tick"
  | "account_pool.server_chatgpt_keepalive_tick"
  | "notice.digest"
  | "notice.purge"
  | "notice.native_sweep"
  | "onboarding.sweep"
  | "assistant_import.sweep"
  | "personal_export.sweep"
  | "adaptive_review.sweep"
  | "connector_proposal.expire"
  | "advanced_connection.expire"
  | "messaging.tick"
  | "messaging.personal.tick"
  | "connector_registry.sync";

export interface JobContext {
  /** Aborted when pg-boss gives up on the job (expiry or shutdown past the grace period). */
  signal: AbortSignal;
  jobId: string;
  /** This attempt (0 for the first). A handler that throws is retried while `retryCount < retryLimit`. */
  retryCount: number;
  /** The queue's retries after the first attempt (pg-boss's `retryLimit`, 2 by default). */
  retryLimit: number;
}

/** True on a job's last attempt: a handler that throws now is not retried (07.6 review A MD-02). */
export const lastAttempt = (ctx: Pick<JobContext, "retryCount" | "retryLimit"> | undefined): boolean =>
  !ctx || ctx.retryCount >= ctx.retryLimit;

export type JobHandler<Q extends QueueName> = (data: JobData<Q>, ctx: JobContext) => Promise<void>;

export interface SendOptions {
  singletonKey?: string;
  singletonSeconds?: number;
  startAfter?: Date;
}

type WorkerOptions = Pick<
  WorkOptions,
  "batchSize" | "localConcurrency" | "pollingIntervalSeconds" | "burstWhenReadyExceeds"
>;

export interface Jobs {
  /** Enqueues in `tx` (a `withTenant` transaction): the job exists only if it commits. Refuses non-ids payloads. */
  sendInTx<Q extends QueueName>(
    tx: Tx,
    queue: Q,
    data: JobData<Q>,
    opts?: SendOptions,
  ): Promise<string | null>;
  /**
   * Registers the queue's handler (call during module registration); it runs only when workers are on.
   * `localConcurrency` is how many jobs of this queue one instance runs at once (default 1): a queue whose jobs wait on
   * the network (a mail server, a model) needs more than one, so one slow job never holds every tenant's.
   */
  work<Q extends QueueName>(queue: Q, handler: JobHandler<Q>, opts?: WorkerOptions): void;
  /** A global tick in UTC, applied at `start()` when workers are on. Per-automation schedules live in `app`. */
  schedule(queue: TickQueue, cron: string): void;
  /** Test helper: fetches and runs every available job of `queue` in-process, completing or failing each. */
  drain(queue: QueueName, opts?: { max?: number }): Promise<number>;
  start(): Promise<void>;
  /** Graceful: in-flight handlers finish (up to 8 s) before the pool closes; queued jobs stay for the next start. */
  stop(): Promise<void>;
}

export class JobsSchemaError extends Error {
  constructor(detail: string) {
    super(
      `pg-boss schema missing or outdated: run the migrate service (docker compose run --rm migrate). ${detail}`,
    );
    this.name = "JobsSchemaError";
  }
}

const STOP_TIMEOUT_MS = 8_000;

export function createJobs(opts: {
  connectionString: string;
  workers: boolean;
  log: FastifyBaseLogger;
  /** Test hook: pg-boss's TestClock (it attaches to the schema with DDL, so only for a role that owns it). */
  clock?: TestClock;
}): Jobs {
  const { log, workers } = opts;
  const boss = new PgBoss({
    connectionString: opts.connectionString,
    schema: JOB_SCHEMA,
    migrate: false,
    createSchema: false,
    reindex: false,
    max: 4,
    supervise: true,
    schedule: workers,
    instanceName: workers ? "api-worker" : "api",
    ...(opts.clock ? { clock: opts.clock } : {}),
  });
  boss.on("error", (err) => log.error({ err }, "jobs: pg-boss error"));
  boss.on("warning", (w) => log.warn({ warning: w }, "jobs: pg-boss warning"));

  const handlers = new Map<
    QueueName,
    // biome-ignore lint/suspicious/noExplicitAny: one registry for every queue; each entry is typed at `work()`.
    { handler: JobHandler<any>; options: WorkerOptions }
  >();
  const ticks = new Map<TickQueue, string>();
  let started = false;

  function schemaOf(queue: QueueName) {
    const schema = (JOB_QUEUES as Record<string, z.ZodType>)[queue];
    if (!schema) throw new Error(`unknown job queue: ${String(queue)}`);
    return schema;
  }

  async function attach(queue: QueueName) {
    const entry = handlers.get(queue);
    if (!entry) return;
    const schema = schemaOf(queue);
    const opts = {
      ...entry.options,
      // The retry count and limit, so a handler knows its last attempt (MD-02).
      includeMetadata: true as const,
    };
    await boss.work(queue, opts, async (batch) => {
      for (const job of batch) {
        await entry.handler(schema.parse(job.data), {
          signal: job.signal,
          jobId: job.id,
          retryCount: job.retryCount,
          retryLimit: job.retryLimit,
        });
      }
    });
  }

  return {
    async sendInTx(tx, queue, data, sendOpts = {}) {
      const parsed = schemaOf(queue).parse(data) as object;
      return boss.send(queue, parsed, {
        db: fromDrizzle(tx, sql),
        ...QUEUE_RETRY[queue],
        ...(sendOpts.singletonKey ? { singletonKey: sendOpts.singletonKey } : {}),
        ...(sendOpts.singletonSeconds ? { singletonSeconds: sendOpts.singletonSeconds } : {}),
        ...(sendOpts.startAfter ? { startAfter: sendOpts.startAfter } : {}),
      });
    },

    work(queue, handler, workOpts = {}) {
      schemaOf(queue);
      if (handlers.has(queue)) throw new Error(`job queue ${queue} already has a handler`);
      handlers.set(queue, {
        handler,
        options: {
          ...workOpts,
          batchSize: workOpts.batchSize ?? 1,
          localConcurrency: Math.max(1, workOpts.localConcurrency ?? 1),
        },
      });
      if (started && workers)
        void attach(queue).catch((err) => log.error({ err, queue }, "jobs: work failed"));
    },

    schedule(queue, cron) {
      schemaOf(queue);
      ticks.set(queue, cron);
      if (started && workers)
        void boss
          .schedule(queue, cron, {}, { tz: "UTC" })
          .catch((err) => log.error({ err, queue }, "jobs: schedule failed"));
    },

    async drain(queue, drainOpts = {}) {
      const entry = handlers.get(queue);
      if (!entry) throw new Error(`job queue ${queue} has no handler`);
      const schema = schemaOf(queue);
      const max = drainOpts.max ?? 100;
      let ran = 0;
      while (ran < max) {
        const [job] = await boss.fetch<object>(queue, { batchSize: 1, includeMetadata: true });
        if (!job) break;
        ran++;
        try {
          await entry.handler(schema.parse(job.data), {
            signal: job.signal ?? new AbortController().signal,
            jobId: job.id,
            retryCount: job.retryCount,
            retryLimit: job.retryLimit,
          });
          await boss.complete(queue, job);
        } catch (err) {
          await boss.fail(queue, job, { message: err instanceof Error ? err.message : String(err) });
        }
      }
      return ran;
    },

    async start() {
      try {
        await boss.start();
      } catch (err) {
        await boss.stop({ graceful: false }).catch(() => {});
        const message = err instanceof Error ? err.message : String(err);
        if (/not installed|requires migrations/i.test(message)) throw new JobsSchemaError(message);
        throw err;
      }
      // The migrator created every queue; reading them back is the idempotent check (no write, no DDL).
      const present = new Set((await boss.getQueues([...JOB_QUEUE_NAMES])).map((q) => q.name));
      const missing = JOB_QUEUE_NAMES.filter((n) => !present.has(n));
      if (missing.length > 0) {
        await boss.stop({ graceful: false }).catch(() => {});
        throw new JobsSchemaError(`missing job queues: ${missing.join(", ")}`);
      }
      started = true;
      if (!workers) return;
      for (const [queue, cron] of ticks) await boss.schedule(queue, cron, {}, { tz: "UTC" });
      for (const queue of handlers.keys()) await attach(queue);
    },

    async stop() {
      if (!started) return;
      started = false;
      await boss.stop({ graceful: true, timeout: STOP_TIMEOUT_MS });
    },
  };
}
