import { createHash } from "node:crypto";
import {
  AgentChannelEventTypes,
  cellTopic,
  type ModelRef,
  ONBOARDING_ANCHOR_TITLES,
  ONBOARDING_LIMITS,
  onboardingAnchorText,
  onboardingLanguage,
  PRIVATE_BOT_CHAT_KINDS,
} from "@ocw/contracts";
import { agentOnboarding, agentTurns, conversationMembers, type Tx, tenantOf } from "@ocw/db";
import { and, eq } from "drizzle-orm";
import type { Core } from "../../core";
import type { AgentMention, PlatformCardInput } from "../../lib/chat-agent-bridge";
import type { JobContext, JobData } from "../../lib/jobs";
import { findAgent, ONBOARDING_RETRY_SECONDS, onboardingStartKey } from "../agent";
import { convTopic, createConversationAccess } from "../chat";
import type { MemoryService } from "../memory";
import type { PermissionService } from "../organization";
import { buildMentionEvents } from "./mentions";

/**
 * Phase 07.26 (D-01, D-02, D-03, D-37, D-43, D-44; AGS4-01): the onboarding interview's turns. The
 * `agent.onboarding_start` worker posts the platform anchor in the person's DM with their new personal agent once the
 * agent is ready and delivers one turn on it (`trigger: "onboarding"`, origin `onboarding` with the interview row as
 * its ref), as that person, unattended; the turn carries the interview blocks and the person's context.
 *
 * The job is ids-only (`{ organizationId, onboardingId, userId }`, userId = the owner): the row is owner-only under RLS,
 * so the handler opens its transaction as the owner and decides everything again under the row's lock:
 * - the row missing or not `running` → nothing;
 * - the run's turn already delivered (its event id is derived from the row and its run) → nothing;
 * - the run already has a turn (the owner wrote before the job ran, so their own message carried the interview) →
 *   nothing, no retry;
 * - the agent deleted, not personal, not the owner's, `error` or `disabled` → nothing, nothing queued;
 * - the agent still `provisioning` → one retry job about `ONBOARDING_RETRY_SECONDS` later while the run is younger than
 *   `ONBOARDING_LIMITS.startRetries` steps (a retry key of its own, so an in-flight base job never hides it);
 *   `applyCellStatus(ready)` is the other path (D-44);
 * - the DM no longer readable by the owner or without the agent → nothing.
 * Then the platform `generic` anchor card (idempotent per run) and one mention built like a task continuation, appended
 * to `cell:<org>`. Nothing here carries the anchor's sentence, the skill or the person's context into a job, an audit or
 * a log line (ids only).
 */
export interface OnboardingTurnsDeps {
  perms: PermissionService;
  modelLabel?: ((ref: ModelRef) => string) | undefined;
  memory: MemoryService;
}

/** What one `agent.onboarding_start` run did (tests and the log). */
export type OnboardingStartOutcome = "delivered" | "retry" | "none";

/**
 * The interview turn's event id of a run: a UUID of version 8 (RFC 9562, custom) from SHA-256 under its own domain
 * prefix (`taskEventId`'s recipe), so retries, duplicate jobs and the ready trigger never deliver a run twice.
 */
export function onboardingEventId(rowId: string, runs: number): string {
  const h = createHash("sha256").update(`ocw.onboarding.turn\u0000${rowId}\u0000${runs}`).digest();
  h[6] = ((h[6] ?? 0) & 0x0f) | 0x80;
  h[8] = ((h[8] ?? 0) & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString("hex");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

async function delivered(tx: Tx, eventId: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: agentTurns.eventId })
    .from(agentTurns)
    .where(and(eq(agentTurns.organizationId, tenantOf(tx).organizationId), eq(agentTurns.eventId, eventId)))
    .limit(1);
  return row !== undefined;
}

/** One attempt of an `agent.onboarding_start` job (the worker's body). */
export async function deliverOnboardingStart(
  core: Core,
  deps: OnboardingTurnsDeps,
  data: JobData<"agent.onboarding_start">,
  ctx?: JobContext,
): Promise<OnboardingStartOutcome> {
  void ctx;
  const { organizationId, onboardingId, userId: owner } = data;
  const outcome = await core.db.withTenant({ organizationId, userId: owner }, async (tx) => {
    // Lock order of a person's post in the same chat (07.26-42): the conversation stream first (`lockNextSeq`), then
    // the interview row (`onboardingBlocksFor`). Taking the row first deadlocked with the owner writing in the DM.
    const [seen] = await tx
      .select({ conversationId: agentOnboarding.conversationId })
      .from(agentOnboarding)
      .where(eq(agentOnboarding.id, onboardingId))
      .limit(1);
    if (!seen) return "none" as const;
    await core.realtime.lockStreams(tx, [convTopic(seen.conversationId)]);
    const [row] = await tx
      .select()
      .from(agentOnboarding)
      .where(eq(agentOnboarding.id, onboardingId))
      .for("update")
      .limit(1);
    if (row?.status !== "running" || row.ownerUserId !== owner) return "none" as const;
    // The run moved to another chat meanwhile: that run has its own start (or its own anchor message).
    if (row.conversationId !== seen.conversationId) return "none" as const;
    // The owner wrote first (meeting 2026-12-28): their own message already carried the interview, so it is the run's
    // anchor (D-43, as for `/perfil`). An anchor posted after it would hide it from the stage's step, and a second
    // opening turn would run beside theirs. The stream lock above orders this read after any owner post.
    if (row.turns > 0) return "none" as const;
    const eventId = onboardingEventId(row.id, row.runs);
    if (await delivered(tx, eventId)) return "none" as const;

    const agent = await findAgent(tx, row.agentId);
    if (agent?.scope !== "personal" || agent.ownerUserId !== owner) return "none" as const;
    if (agent.status === "error" || agent.status === "disabled") return "none" as const;
    if (agent.status === "provisioning") {
      const elapsedMs = Date.now() - new Date(row.startedAt).getTime();
      const windowMs = ONBOARDING_LIMITS.startRetries * ONBOARDING_RETRY_SECONDS * 1000;
      if (elapsedMs >= windowMs) return "none" as const;
      const step = Math.max(0, Math.floor(elapsedMs / (ONBOARDING_RETRY_SECONDS * 1000))) + 1;
      await core.jobs.sendInTx(
        tx,
        "agent.onboarding_start",
        { organizationId, onboardingId: row.id, userId: owner },
        {
          singletonKey: `${onboardingStartKey(row.id, row.runs)}:r${step}`,
          startAfter: new Date(Date.now() + ONBOARDING_RETRY_SECONDS * 1000),
        },
      );
      return "retry" as const;
    }

    // The confused-deputy rule: the interview runs only where the owner still reads, with the agent still a member.
    const readable = await createConversationAccess(core).isReadable(tx, owner, row.conversationId, {
      kinds: PRIVATE_BOT_CHAT_KINDS,
    });
    if (!readable) return "none" as const;
    const [membership] = await tx
      .select({ id: conversationMembers.memberId })
      .from(conversationMembers)
      .where(
        and(
          eq(conversationMembers.conversationId, row.conversationId),
          eq(conversationMembers.memberKind, "agent"),
          eq(conversationMembers.memberId, agent.id),
        ),
      )
      .limit(1);
    if (!membership) return "none" as const;

    // D-43: every turn anchors on a stored message; here a platform-owned info card, one per run, in the run's
    // language (Phase 35 D-21): the card and the message the first turn answers speak the owner's language.
    const language = onboardingLanguage(row.locale);
    const sentence = onboardingAnchorText(agent.name, row.locale);
    const anchor = await core.chatAgent.postAgentMessageIn(tx, {
      agentId: agent.id,
      conversationId: row.conversationId,
      threadRootId: null,
      body: sentence,
      idempotencyKey: onboardingStartKey(row.id, row.runs),
      onBehalfOfUserId: owner,
      origin: { kind: "onboarding", refId: row.id, turnEventId: null },
      cardPlatformOwned: true,
      card: {
        kind: "generic",
        title: ONBOARDING_ANCHOR_TITLES[language],
        summary: sentence,
        status: "info",
        fields: [],
        actions: [],
      } satisfies PlatformCardInput,
    });

    const mention: AgentMention = {
      organizationId,
      conversationId: row.conversationId,
      threadRootId: anchor.messageId,
      messageId: anchor.messageId,
      agentIds: [agent.id],
      author: { kind: "user", id: owner, displayName: "" },
      body: sentence,
      createdAt: new Date().toISOString(),
      delivery: "dm",
      trigger: "onboarding",
      origin: { kind: "onboarding", ref: row.id },
      taintedAtStart: false,
      eventId,
    };
    const events = await buildMentionEvents(tx, mention, {
      core,
      perms: deps.perms,
      modelLabel: deps.modelLabel,
      memory: deps.memory,
    });
    const [ev] = events;
    // The daily limit (or a bot gone meanwhile): no turn; the mention path answers the limit itself.
    if (!ev) return "none" as const;
    await core.realtime.appendEvent(tx, cellTopic(organizationId), AgentChannelEventTypes.mention, ev, {
      actorUserId: owner,
    });
    return "delivered" as const;
  });
  if (outcome !== "none") {
    core.log.info({ onboardingId, outcome }, "onboarding start");
  }
  return outcome;
}

export function registerOnboardingTurns(core: Core, deps: OnboardingTurnsDeps): void {
  core.jobs.work("agent.onboarding_start", async (data, ctx) => {
    await deliverOnboardingStart(core, deps, data, ctx);
  });
}
