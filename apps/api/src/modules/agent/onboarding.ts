import {
  EventTypes,
  isPrivateBotChat,
  isProfileCommand,
  ONBOARDING_INTERVIEW_REQUIRED,
  ONBOARDING_LIMITS,
  type OnboardingActionRequest,
  OnboardingState,
  type OnboardingTrigger,
  type OnboardingUpdatedEvent,
  PROFILE_FILE_NAME,
  type TurnOnboardingBlock,
} from "@ocw/contracts";
import {
  agentOnboarding,
  agents,
  conversationMembers,
  conversations,
  memoryFiles,
  memoryScopes,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { ensureDm } from "../chat";
import { personalAccess } from "../messaging/personal-state";
import type { PermissionService } from "../organization";
import { systemSkills } from "../skills";
import { onboardingLocaleFor, profileCommandLocale } from "./onboarding-locale";
import { buildPersonContext } from "./person-context";

/**
 * Phase 07.26 (D-01, D-02, D-03, D-13, D-37, D-43, D-44, D-57; AGS4-01): the onboarding interview of a personal agent,
 * the API side of its state. One owner-only `agent_onboarding` row per agent × owner (RLS: tenant AND owner, strict):
 * nobody but the owner reads or changes it, an admin and a user-less session included, so every read here runs as the
 * owner (the caller's own transaction, or `asOwner` for the one user-less caller, `applyCellStatus`).
 *
 * - `beginOnboarding` (create and the offer): the row `running`, one ids-only `agent.onboarding_start` job, the audit
 *   and the owner's event, all in the caller's transaction (D-01: no message is fabricated here).
 * - `onboardingStateOf` / `onboardingAction` (07.26-22): the owner's route; start from the offer, decline it. The skip
 *   of the first interview (no confirmed `PROFILE.md` yet) is refused and audited (Phase 35 D-16, D-20).
 * - `queueStartOnReady`: the cell reported the agent `ready`; the start job is queued again at once when the running row
 *   has no turn yet (D-44).
 * - `onboardingBlocksFor`: the interview blocks of one owner turn, only in the row's conversation while it runs (D-03,
 *   Pitfall 14), counting the turn; `/perfil` restarts it first (`restartOnCommand`, D-11) and the 40th turn is the
 *   last (D-03).
 * - `completeOnboarding`: the owner saved the profile; the row is `done`. Its next few owner turns in the same
 *   conversation still carry the skill, led by an after-save note (Phase 33 WR-01, `afterSaveBlock`).
 *
 * This file imports neither `memory`, `identity` nor `agent-channel` (each of them imports `agent`). Audits and events
 * carry ids only, never the skill, the person's context or a message.
 */

/** The provisioning wait's backoff step (D-44: about ten tries over five minutes). */
export const ONBOARDING_RETRY_SECONDS = 30;

type OnboardingRow = typeof agentOnboarding.$inferSelect;

/**
 * Runs `fn` with `app.user_id` set to `ownerUserId` (transaction-local), then restores the previous value: the
 * `withPersonalOwner` lens of memory/access.ts, copied because `agent` must not import `memory`. Used only where a
 * user-less transaction must read that one owner's own interview row (`queueStartOnReady`).
 */
async function asOwner<T>(tx: Tx, ownerUserId: string, fn: () => Promise<T>): Promise<T> {
  const res = await tx.execute(sql`select current_setting('app.user_id', true) as uid`);
  const previous = ((res.rows[0] as { uid: string | null } | undefined)?.uid ?? "") as string;
  if (previous === ownerUserId) return fn();
  await tx.execute(sql`select set_config('app.user_id', ${ownerUserId}, true)`);
  try {
    return await fn();
  } finally {
    await tx.execute(sql`select set_config('app.user_id', ${previous}, true)`);
  }
}

/** The start job's key for a run (D-44): the same run never has two different base keys. */
export const onboardingStartKey = (rowId: string, runs: number): string => `onboarding:${rowId}:${runs}`;

/** `onboarding.updated { agentId }` on the owner's own stream only (never `org:`): ids only, the client refetches. */
export async function publishOnboarding(
  tx: Tx,
  core: Pick<Core, "realtime">,
  ownerUserId: string,
  agentId: string,
): Promise<void> {
  const ev: OnboardingUpdatedEvent = { agentId };
  await core.realtime.appendEvent(tx, `user:${ownerUserId}`, EventTypes.onboardingUpdated, ev);
}

/**
 * The (agent, owner) row set `running` in the caller's transaction, which runs as that owner (RLS shows the owner's row
 * only): a new row is run 1; an existing one gets one more run, no turn yet, the given conversation, a new `started_at`
 * and no `last_turn_at` / `completed_at`. `locale` is replaced only when given. Writes only the row.
 */
async function markRunning(
  tx: Tx,
  p: { agentId: string; ownerUserId: string; conversationId: string; locale: string | null },
): Promise<{ id: string; runs: number }> {
  const { organizationId } = tenantOf(tx);
  const [row] = await tx
    .insert(agentOnboarding)
    .values({
      organizationId,
      agentId: p.agentId,
      ownerUserId: p.ownerUserId,
      status: "running",
      conversationId: p.conversationId,
      locale: p.locale,
      runs: 1,
      turns: 0,
    })
    .onConflictDoUpdate({
      target: [agentOnboarding.organizationId, agentOnboarding.agentId, agentOnboarding.ownerUserId],
      set: {
        status: "running",
        runs: sql`${agentOnboarding.runs} + 1`,
        turns: 0,
        conversationId: p.conversationId,
        ...(p.locale !== null ? { locale: p.locale } : {}),
        startedAt: sql`now()`,
        lastTurnAt: null,
        completedAt: null,
        updatedAt: sql`now()`,
      },
    })
    .returning({ id: agentOnboarding.id, runs: agentOnboarding.runs });
  if (!row) throw new Error("onboarding row upsert returned no row");
  return row;
}

/**
 * Starts (or restarts) the interview of `agentId` with its owner, in the caller's transaction, which runs as that owner
 * (`markRunning`). Then one ids-only `agent.onboarding_start` job (`singletonKey onboarding:<row>:<runs>`, about 5 s
 * later), the audit `onboarding.started { agentId, trigger }` and `onboarding.updated` for the owner. A failure rolls
 * the caller back.
 */
export async function beginOnboarding(
  tx: Tx,
  core: Pick<Core, "jobs" | "audit" | "realtime">,
  p: {
    agentId: string;
    ownerUserId: string;
    conversationId: string;
    locale: string | null;
    trigger: OnboardingTrigger;
  },
): Promise<{ id: string; runs: number }> {
  const { organizationId } = tenantOf(tx);
  const row = await markRunning(tx, p);
  await core.jobs.sendInTx(
    tx,
    "agent.onboarding_start",
    { organizationId, onboardingId: row.id, userId: p.ownerUserId },
    {
      singletonKey: onboardingStartKey(row.id, row.runs),
      startAfter: new Date(Date.now() + ONBOARDING_LIMITS.startDelaySeconds * 1000),
    },
  );
  await auditStarted(tx, core, { agentId: p.agentId, ownerUserId: p.ownerUserId, trigger: p.trigger });
  await publishOnboarding(tx, core, p.ownerUserId, p.agentId);
  return row;
}

/** `onboarding.started { agentId, trigger }` (D-13): ids and the closed trigger code only. */
async function auditStarted(
  tx: Tx,
  core: Pick<Core, "audit">,
  p: { agentId: string; ownerUserId: string; trigger: OnboardingTrigger },
): Promise<void> {
  await core.audit.record(tx, {
    action: "onboarding.started",
    resourceType: "agent",
    resourceId: p.agentId,
    actorKind: "user",
    actorId: p.ownerUserId,
    userId: p.ownerUserId,
    agentId: p.agentId,
    metadata: { agentId: p.agentId, trigger: p.trigger },
  });
}

/**
 * Why an interview became `skipped` (audit `onboarding.skipped { agentId, reason }`, D-13): a closed set. The owner's
 * moves are the decline of the one-time offer (Phase 35 D-18) and the skip of a re-run after a confirmed profile
 * (`skipped`, D-20); the first interview's skip is refused (D-16). `turn_limit` and `idle` are the system's ends.
 */
export type OnboardingSkipReason = "skipped" | "declined" | "turn_limit" | "idle";

/**
 * `onboarding.skipped { agentId, reason }` (D-13). The owner's own move (`skipped` on a re-run, `declined`) is the
 * owner's; the stops (`turn_limit`, `idle`) are the platform's, on the owner's interview.
 */
export async function auditSkipped(
  tx: Tx,
  core: Pick<Core, "audit">,
  p: { agentId: string; ownerUserId: string; reason: OnboardingSkipReason },
): Promise<void> {
  const byOwner = p.reason === "skipped" || p.reason === "declined";
  await core.audit.record(tx, {
    action: "onboarding.skipped",
    resourceType: "agent",
    resourceId: p.agentId,
    ...(byOwner ? { actorKind: "user" as const, actorId: p.ownerUserId } : { actorKind: "system" as const }),
    userId: p.ownerUserId,
    agentId: p.agentId,
    metadata: { agentId: p.agentId, reason: p.reason },
  });
}

/**
 * Phase 35 (D-16, D-20): the owner's refused skip of the first interview, `onboarding.skip_refused { agentId, status }`
 * with result `denied` and the locked row's status (null without a row). Ids and the closed status only.
 */
async function auditSkipRefused(
  tx: Tx,
  core: Pick<Core, "audit">,
  p: { agentId: string; ownerUserId: string; status: OnboardingRow["status"] | null },
): Promise<void> {
  await core.audit.record(tx, {
    action: "onboarding.skip_refused",
    resourceType: "agent",
    resourceId: p.agentId,
    actorKind: "user",
    actorId: p.ownerUserId,
    userId: p.ownerUserId,
    agentId: p.agentId,
    result: "denied",
    metadata: { agentId: p.agentId, status: p.status },
  });
}

/**
 * Phase 35 (D-20): whether the owner has a confirmed profile with the agent, the live root `PROFILE.md` (any casing) of
 * their personal memory scope with it, through the caller's own lens (owner-only rows). The web's interview gate reads
 * the same file, so both agree on which interview is the first one.
 */
export async function hasConfirmedProfile(tx: Tx, agentId: string, ownerUserId: string): Promise<boolean> {
  const [file] = await tx
    .select({ id: memoryFiles.id })
    .from(memoryFiles)
    .innerJoin(memoryScopes, eq(memoryScopes.id, memoryFiles.scopeId))
    .where(
      and(
        eq(memoryScopes.kind, "personal"),
        eq(memoryScopes.agentId, agentId),
        eq(memoryScopes.ownerUserId, ownerUserId),
        isNull(memoryFiles.deletedAt),
        sql`lower(${memoryFiles.path}) = lower(${PROFILE_FILE_NAME})`,
      ),
    )
    .limit(1);
  return file !== undefined;
}

/** One interview per (agent, owner) decided at a time: two clicks or a click and a `/perfil` never both apply. */
async function lockInterview(tx: Tx, agentId: string, ownerUserId: string): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtext(${`ocw:onboarding:${agentId}:${ownerUserId}`}))`,
  );
}

/**
 * The owner's view of the interview (D-02, D-60; UI-SPEC R2), read through the caller's own lens (the owner-only policy
 * shows the owner's row only). No row: the one-time offer stands (`offered: true`, status and conversation null). A row,
 * whatever its status: the offer is gone.
 */
export async function onboardingStateOf(
  tx: Tx,
  p: { agentId: string; ownerUserId: string },
): Promise<OnboardingState> {
  const [row] = await tx
    .select({ status: agentOnboarding.status, conversationId: agentOnboarding.conversationId })
    .from(agentOnboarding)
    .where(and(eq(agentOnboarding.agentId, p.agentId), eq(agentOnboarding.ownerUserId, p.ownerUserId)))
    .limit(1);
  return OnboardingState.parse(
    row
      ? { status: row.status, conversationId: row.conversationId, offered: false }
      : { status: null, conversationId: null, offered: true },
  );
}

/**
 * The owner's action on the interview of their own personal agent (D-01, D-02, D-13, D-44, D-60), in the caller's
 * transaction (as the owner; the route decided the agent is theirs). Answers the new state, or the refusal.
 *
 * - `start`: no row, or a `skipped` / `done` one → `beginOnboarding` (trigger `offer`) in the agent's first chat, the
 *   owner's DM with it; a `running` row is left as it is.
 * - `skip` (Phase 35 D-16, D-20): before any confirmed `PROFILE.md` (the first interview, whatever the row's state, or
 *   no row) nothing changes, no event is published, one `onboarding.skip_refused` audit is recorded and the refusal
 *   `ONBOARDING_INTERVIEW_REQUIRED` is returned, never thrown, so the audit commits with the caller's transaction.
 *   After a confirmed profile (a re-run), a `running` row becomes `skipped` (audit reason `skipped`); otherwise nothing.
 * - `decline`: no row → a `skipped` row in the DM (audit reason `declined`), so the offer is gone for good; a row →
 *   nothing.
 *
 * Every actual change announces `onboarding.updated` to the owner; a call that changes nothing writes nothing but the
 * refused skip's audit. Nothing but the row, its job, its audit and its event is written here (D-12).
 */
export async function onboardingAction(
  tx: Tx,
  core: Pick<Core, "jobs" | "audit" | "realtime">,
  p: {
    agentId: string;
    ownerUserId: string;
    action: OnboardingActionRequest["action"];
    locale: string | null;
  },
): Promise<OnboardingActionResult> {
  await lockInterview(tx, p.agentId, p.ownerUserId);
  const row = await lockRow(tx, p.agentId, p.ownerUserId);
  const dm = async () =>
    (
      await ensureDm(
        tx,
        { audit: core.audit, realtime: core.realtime },
        { agentId: p.agentId, userId: p.ownerUserId },
      )
    ).conv.id;
  switch (p.action) {
    case "start":
      if (row?.status !== "running") {
        await beginOnboarding(tx, core, {
          agentId: p.agentId,
          ownerUserId: p.ownerUserId,
          conversationId: await dm(),
          locale: await onboardingLocaleFor(tx, p.ownerUserId, p.locale),
          trigger: "offer",
        });
      }
      break;
    case "skip":
      if (!(await hasConfirmedProfile(tx, p.agentId, p.ownerUserId))) {
        await auditSkipRefused(tx, core, {
          agentId: p.agentId,
          ownerUserId: p.ownerUserId,
          status: row?.status ?? null,
        });
        return { refused: ONBOARDING_INTERVIEW_REQUIRED };
      }
      if (row?.status === "running" && (await stopRunning(tx, row.id))) {
        await auditSkipped(tx, core, { agentId: p.agentId, ownerUserId: p.ownerUserId, reason: "skipped" });
        await publishOnboarding(tx, core, p.ownerUserId, p.agentId);
      }
      break;
    case "decline":
      if (!row) {
        const [inserted] = await tx
          .insert(agentOnboarding)
          .values({
            organizationId: tenantOf(tx).organizationId,
            agentId: p.agentId,
            ownerUserId: p.ownerUserId,
            status: "skipped",
            conversationId: await dm(),
            locale: p.locale,
            runs: 1,
            turns: 0,
          })
          .onConflictDoNothing()
          .returning({ id: agentOnboarding.id });
        if (inserted) {
          await auditSkipped(tx, core, {
            agentId: p.agentId,
            ownerUserId: p.ownerUserId,
            reason: "declined",
          });
          await publishOnboarding(tx, core, p.ownerUserId, p.agentId);
        }
      }
      break;
  }
  return { state: await onboardingStateOf(tx, p) };
}

/** What `onboardingAction` answers: the new state, or the owner's refused skip of the first interview (D-16). */
export type OnboardingActionResult =
  | { state: OnboardingState }
  | { refused: typeof ONBOARDING_INTERVIEW_REQUIRED };

/** A `running` row becomes `skipped` (conditional: a row another call already stopped stays as it is). */
async function stopRunning(tx: Tx, rowId: string): Promise<boolean> {
  const stopped = await tx
    .update(agentOnboarding)
    .set({ status: "skipped", updatedAt: sql`now()` })
    .where(and(eq(agentOnboarding.id, rowId), eq(agentOnboarding.status, "running")))
    .returning({ id: agentOnboarding.id });
  return stopped.length > 0;
}

/**
 * From `applyCellStatus` on a real transition to `ready` (D-44, Pitfall 1): for a personal agent, through its owner's
 * lens (the cell's transaction is user-less), the start job is queued again with the run's own key and no delay when
 * the running row has had no turn yet, so the provisioning wait ends as soon as the cell knows the agent. The handler
 * decides everything again under the row's lock, so an extra job delivers nothing.
 */
export async function queueStartOnReady(
  tx: Tx,
  core: Core,
  agent: { id: string; scope: string; ownerUserId: string | null },
): Promise<boolean> {
  const owner = agent.ownerUserId;
  if (agent.scope !== "personal" || !owner) return false;
  const row = await asOwner(tx, owner, async () => {
    const [r] = await tx
      .select({ id: agentOnboarding.id, runs: agentOnboarding.runs })
      .from(agentOnboarding)
      .where(
        and(
          eq(agentOnboarding.agentId, agent.id),
          eq(agentOnboarding.ownerUserId, owner),
          eq(agentOnboarding.status, "running"),
          eq(agentOnboarding.turns, 0),
        ),
      )
      .limit(1);
    return r ?? null;
  });
  if (!row) return false;
  await core.jobs.sendInTx(
    tx,
    "agent.onboarding_start",
    { organizationId: tenantOf(tx).organizationId, onboardingId: row.id, userId: owner },
    { singletonKey: onboardingStartKey(row.id, row.runs) },
  );
  return true;
}

/** The (agent, owner) row through the transaction's own lens, locked; null when it is not visible. */
async function lockRow(tx: Tx, agentId: string, ownerUserId: string): Promise<OnboardingRow | null> {
  const [row] = await tx
    .select()
    .from(agentOnboarding)
    .where(and(eq(agentOnboarding.agentId, agentId), eq(agentOnboarding.ownerUserId, ownerUserId)))
    .for("update")
    .limit(1);
  return row ?? null;
}

/**
 * Whether `conversationId` is one of `ownerId`'s one-human chats with `agentId`: a private bot chat (`isPrivateBotChat`:
 * the DM or an agent chat) the agent belongs to, whose one and only human member is the owner. The `isOneHumanDm` rule
 * of agent-channel/memory-files.ts, re-stated here because `agent` must not import `agent-channel`.
 */
async function isOwnersChatWith(
  tx: Tx,
  conversationId: string,
  agentId: string,
  ownerId: string,
): Promise<boolean> {
  const [conv] = await tx
    .select({ kind: conversations.kind })
    .from(conversations)
    .where(eq(conversations.id, conversationId))
    .limit(1);
  if (!conv || !isPrivateBotChat(conv.kind)) return false;
  const members = await tx
    .select({ kind: conversationMembers.memberKind, id: conversationMembers.memberId })
    .from(conversationMembers)
    .where(eq(conversationMembers.conversationId, conversationId));
  const humans = members.filter((m) => m.kind === "user");
  return (
    humans.length === 1 &&
    humans[0]?.id === ownerId &&
    members.some((m) => m.kind === "agent" && m.id === agentId)
  );
}

/**
 * The `/perfil` (or `/profile`) restart (D-11, D-43): the owner typed the command in one of their one-human chats with
 * their own live personal agent, so the interview runs again there (`markRunning`: one more run, no turn yet, this
 * conversation), audited `onboarding.started { agentId, trigger: "command" }` and announced to the owner. No start job:
 * the person's own message is the anchor and its turn carries the blocks. Anything else (a team bot, someone else's
 * agent, a group or another kind of chat) does nothing and the message stays a normal message. Runs as the owner.
 */
export async function restartOnCommand(
  tx: Tx,
  core: Pick<Core, "audit" | "realtime">,
  p: {
    agent: { id: string; scope: string; ownerUserId: string | null };
    ownerId: string;
    conversationId: string;
    /** The typed command (`/perfil` says Spanish by itself, D-21). */
    command?: string;
  },
): Promise<boolean> {
  if (p.agent.scope !== "personal" || p.agent.ownerUserId !== p.ownerId) return false;
  if (!(await isOwnersChatWith(tx, p.conversationId, p.agent.id, p.ownerId))) return false;
  await lockInterview(tx, p.agent.id, p.ownerId);
  // D-21: the run keeps its language; a run without one takes the owner's saved language, else the command's.
  const current = await lockRow(tx, p.agent.id, p.ownerId);
  await markRunning(tx, {
    agentId: p.agent.id,
    ownerUserId: p.ownerId,
    conversationId: p.conversationId,
    locale: current?.locale
      ? null
      : await onboardingLocaleFor(tx, p.ownerId, null, profileCommandLocale(p.command ?? "")),
  });
  await auditStarted(tx, core, { agentId: p.agent.id, ownerUserId: p.ownerId, trigger: "command" });
  await publishOnboarding(tx, core, p.ownerId, p.agent.id);
  return true;
}

/**
 * The interview blocks of one turn of `agentId` for `ownerId` (D-03): only when the agent is a live personal agent of
 * `ownerId` and its row (read through the transaction's own lens: the turn's human is the owner here, anyone else sees
 * no row) is `running`, in this very conversation (an agent chat the owner opens mid-interview carries none, Pitfall 14).
 * The turn is counted (`turns + 1`, `last_turn_at`); a turn the daily limit later refuses still counts (the 40-turn stop
 * is a bound, not a bill). The person's context is built as the owner; without one there is no block.
 *
 * 07.26-22: the owner's own message (`personMessage`: a mention or reply mode, never a delivery the platform built)
 * that is exactly `/perfil` or `/profile` restarts the interview in this conversation first (`restartOnCommand`), so
 * this same turn carries the blocks with the current profile (D-11, D-43). A running row that already had
 * `ONBOARDING_LIMITS.maxTurns` interview turns becomes `skipped` here (audit reason `turn_limit`, no notice) and the
 * turn carries none (D-03). A `done` row in this conversation goes to `afterSaveBlock` (Phase 33 WR-01).
 */
export async function onboardingBlocksFor(
  tx: Tx,
  p: {
    agentId: string;
    ownerId: string;
    conversationId: string;
    messageBody: string;
    /** The turn answers the person's own message (trigger `mention` or `reply_mode`). */
    personMessage: boolean;
    perms: PermissionService;
    core: Core;
  },
): Promise<TurnOnboardingBlock | null> {
  const [agent] = await tx
    .select({ scope: agents.scope, ownerUserId: agents.ownerUserId })
    .from(agents)
    .where(and(eq(agents.id, p.agentId), isNull(agents.deletedAt)))
    .limit(1);
  if (agent?.scope !== "personal" || agent.ownerUserId !== p.ownerId) return null;
  if (p.personMessage && isProfileCommand(p.messageBody)) {
    await restartOnCommand(tx, p.core, {
      agent: { id: p.agentId, ...agent },
      ownerId: p.ownerId,
      conversationId: p.conversationId,
      command: p.messageBody,
    });
  }
  const row = await lockRow(tx, p.agentId, p.ownerId);
  if (!row || row.conversationId !== p.conversationId) return null;
  if (row.status === "done") return afterSaveBlock(tx, p, row);
  if (row.status !== "running") return null;
  if (row.turns >= ONBOARDING_LIMITS.maxTurns) {
    if (await stopRunning(tx, row.id)) {
      await auditSkipped(tx, p.core, { agentId: p.agentId, ownerUserId: p.ownerId, reason: "turn_limit" });
      await publishOnboarding(tx, p.core, p.ownerId, p.agentId);
    }
    return null;
  }
  const skill = await interviewSkill(tx, p);
  if (!skill) return null;
  const personContext = await buildPersonContext(tx, {
    userId: p.ownerId,
    agentId: p.agentId,
    locale: row.locale,
    perms: p.perms,
  });
  if (!personContext) return null;
  await tx
    .update(agentOnboarding)
    .set({ turns: sql`${agentOnboarding.turns} + 1`, lastTurnAt: sql`now()`, updatedAt: sql`now()` })
    .where(eq(agentOnboarding.id, row.id));
  return { skill, personContext };
}

/** Phase 34 (D-05): the onboarding folder's step 8, spliced in only when the owner may use personal WhatsApp. */
const WHATSAPP_STEP_FILE = "whatsapp-step.md";
/** The line step 8 goes before; it becomes step 9 once WhatsApp is offered. */
const LAST_QUESTIONS = "\n8. **Last questions**";

/**
 * The onboarding skill as `ownerId` gets it (Phase 34 D-05, T-34-19-02): `SKILL.md` unchanged, unless `personalAccess`
 * passes (the organization switch on and the resolver allowing `messaging.personal`), in the caller's transaction. Then
 * the folder's `whatsapp-step.md` goes right after step 7's paragraph and "Last questions" becomes step 9. The version is
 * the skill's own (the hash covers every file of the folder), so it names the folder either way. A text without the
 * marker line is left as it is: the step is never appended somewhere else.
 */
async function interviewSkill(
  tx: Tx,
  p: { ownerId: string; perms: PermissionService; core: Core },
): Promise<TurnOnboardingBlock["skill"] | null> {
  const skill = (await systemSkills()).internal("onboarding");
  if (!skill) return null;
  const plain = { name: skill.name, version: skill.version, text: skill.text };
  const step = skill.files.find((f) => f.name === WHATSAPP_STEP_FILE)?.text;
  if (!step || skill.text.split(LAST_QUESTIONS).length !== 2) return plain;
  if (!(await personalAccess({ core: p.core, perms: p.perms }, tx, p.ownerId)).ok) return plain;
  return { ...plain, text: skill.text.replace(LAST_QUESTIONS, () => `\n${step}9. **Last questions**`) };
}

/**
 * The server's line that leads the skill text in the turns right after Save (Phase 33 WR-01): the interview is over and
 * only the skill's "After Save" steps remain. Model-facing, English, never shown to the person.
 */
export const ONBOARDING_AFTER_SAVE_NOTE =
  "Tandem note: the person pressed Save on the profile card, so the interview is over and their profile is saved. " +
  'Do not ask interview questions or propose a profile again. Follow only the "After Save" section below, from the ' +
  "step you reached; once those steps are done, simply help them.";

/**
 * Phase 33 WR-01: the blocks of the owner's turns right after Save. A `done` row in this conversation (the caller
 * checked both) still carries the skill, led by `ONBOARDING_AFTER_SAVE_NOTE`, and the person's context, for at most
 * `ONBOARDING_LIMITS.afterSaveTurns` turns within `ONBOARDING_LIMITS.afterSaveHours` of `completed_at`.
 * `completeOnboarding` resets `turns` to 0, so the same counter bounds the window; the window is counted (and decided
 * on the database's clock) before anything else is built.
 */
async function afterSaveBlock(
  tx: Tx,
  p: { agentId: string; ownerId: string; perms: PermissionService; core: Core },
  row: OnboardingRow,
): Promise<TurnOnboardingBlock | null> {
  const { afterSaveTurns, afterSaveHours } = ONBOARDING_LIMITS;
  if (row.turns >= afterSaveTurns || row.completedAt === null) return null;
  const counted = await tx
    .update(agentOnboarding)
    .set({ turns: sql`${agentOnboarding.turns} + 1`, lastTurnAt: sql`now()`, updatedAt: sql`now()` })
    .where(
      and(
        eq(agentOnboarding.id, row.id),
        eq(agentOnboarding.status, "done"),
        sql`${agentOnboarding.turns} < ${afterSaveTurns}`,
        sql`${agentOnboarding.completedAt} > now() - make_interval(hours => ${afterSaveHours}::int)`,
      ),
    )
    .returning({ id: agentOnboarding.id });
  if (counted.length === 0) return null;
  // The same composed skill as the interview's turns, so the window reads one text.
  const skill = await interviewSkill(tx, p);
  if (!skill) return null;
  const personContext = await buildPersonContext(tx, {
    userId: p.ownerId,
    agentId: p.agentId,
    locale: row.locale,
    perms: p.perms,
  });
  if (!personContext) return null;
  return {
    skill: { ...skill, text: `${ONBOARDING_AFTER_SAVE_NOTE}\n\n${skill.text}` },
    personContext,
  };
}

/**
 * The owner saved the profile (D-07, D-13): the running row of (agent, owner) becomes `done` with `completed_at`, audited
 * `onboarding.completed { agentId }` and announced to the owner. No row, or a row not running: nothing. Runs as the
 * owner (the save route's transaction, or the owner's approved decision).
 */
export async function completeOnboarding(
  tx: Tx,
  core: Core,
  p: { agentId: string; ownerUserId: string },
): Promise<boolean> {
  const row = await lockRow(tx, p.agentId, p.ownerUserId);
  if (row?.status !== "running") return false;
  await tx
    .update(agentOnboarding)
    // `turns` restarts at 0: it now counts the after-save turns (WR-01, `afterSaveBlock`).
    .set({ status: "done", turns: 0, completedAt: sql`now()`, updatedAt: sql`now()` })
    .where(eq(agentOnboarding.id, row.id));
  await core.audit.record(tx, {
    action: "onboarding.completed",
    resourceType: "agent",
    resourceId: p.agentId,
    actorKind: "user",
    actorId: p.ownerUserId,
    userId: p.ownerUserId,
    agentId: p.agentId,
    metadata: { agentId: p.agentId },
  });
  await publishOnboarding(tx, core, p.ownerUserId, p.agentId);
  return true;
}
