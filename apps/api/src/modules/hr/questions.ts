import { hrQuestions, orgMembers, type Tx, tenantOf, withSavepoint } from "@ocw/db";
import { and, eq, isNull } from "drizzle-orm";
import type { Core } from "../../core";
import { HttpError } from "../../lib/errors";
import { ensureAgentDm } from "../chat";
import type { PermissionService } from "../organization";
import { FX_SOURCE_NAMES, type FxFailureCode, type PayRouteRow } from "./fx-store";
import { periodLabel } from "./month-kind";

/**
 * Phase 07.19 (D-07, PD-10, PD-22; ADR-0054): when a month is left without a rate, the platform (as the HR agent)
 * asks the route's payer ONCE, in their DM with the HR agent, recorded as an `hr_questions` row (kind `fx_rate`).
 *
 * - Runs in the build job's user-less transaction; the post goes through chat's own agent checks (`ensureAgentDm`:
 *   the payer may use the HR agent; `postAgentMessageIn`: the bot may post there). A refusal rolls back only the
 *   savepoint and is audited as `hr.fx_rate_unasked` with its code; it never fails the build.
 * - One open question per (month, route) (T-07.19-11-05): a rebuild while it is open asks nothing; the message's
 *   idempotency key `hr:fx:<monthId>:<routeId>` makes a retried post the same message.
 * - A fixed sentence with the period, the pair and the source only: never an amount (T-07.19-11-06).
 */

export const FX_QUESTION_TAIL =
  "Reply with the rate you see and where you saw it, or an HR manager can enter it in the HR panel.";

export type AskOutcome = "asked" | "already_open" | "no_payer" | "unreachable";

/** The fixed question for a route's missing rate (no amount, PD-17). */
export function fxQuestionText(p: {
  period: string;
  route: Pick<PayRouteRow, "payCurrency" | "fundingCurrency" | "fxSource">;
  code: FxFailureCode;
  deviationPercent: string;
}): string {
  const pair = `${p.route.payCurrency} → ${p.route.fundingCurrency ?? p.route.payCurrency}`;
  const run = `the ${periodLabel(p.period)} pay run`;
  const source = p.route.fxSource && p.route.fxSource !== "manual" ? FX_SOURCE_NAMES[p.route.fxSource] : null;
  if (p.code === "fx_manual_needed" || source === null)
    return `I need the ${pair} rate for ${run}. ${FX_QUESTION_TAIL}`;
  if (p.code === "fx_deviation") {
    return (
      `The ${pair} rate from ${source} for ${run} moved more than ${p.deviationPercent} % from the last one, ` +
      `so I did not use it. ${FX_QUESTION_TAIL}`
    );
  }
  return `I could not get the ${pair} rate from ${source} for ${run}. ${FX_QUESTION_TAIL}`;
}

/** Asks the route's payer for the month's rate (see the file comment). */
export async function askPayerForRate(
  deps: { core: Pick<Core, "audit" | "realtime" | "chatAgent">; perms: PermissionService },
  tx: Tx,
  p: {
    monthId: string;
    period: string;
    route: PayRouteRow;
    code: FxFailureCode;
    agentId: string | null;
    deviationPercent: string;
  },
): Promise<AskOutcome> {
  const { core, perms } = deps;
  const payerId = p.route.payerUserId;
  if (!payerId) return "no_payer";
  const [open] = await tx
    .select({ id: hrQuestions.id })
    .from(hrQuestions)
    .where(
      and(
        eq(hrQuestions.kind, "fx_rate"),
        eq(hrQuestions.monthId, p.monthId),
        eq(hrQuestions.routeId, p.route.id),
        eq(hrQuestions.status, "open"),
      ),
    )
    .limit(1);
  if (open) return "already_open";

  const unasked = async (code: string): Promise<AskOutcome> => {
    await core.audit.record(tx, {
      action: "hr.fx_rate_unasked",
      resourceType: "hr_month",
      resourceId: p.monthId,
      result: "error",
      metadata: { monthId: p.monthId, routeId: p.route.id, code: code.slice(0, 64) },
    });
    return "unreachable";
  };
  const agentId = p.agentId;
  if (!agentId) return unasked("no_agent");

  const text = fxQuestionText(p);
  const asked = await withSavepoint(
    tx,
    async (sp) => {
      try {
        const dm = await ensureAgentDm(
          sp,
          { audit: core.audit, realtime: core.realtime, perms },
          { agentId, userId: payerId },
        );
        // The platform posts it as the HR agent (no turn: the model neither writes nor reads it before the reply).
        const posted = await core.chatAgent.postAgentMessageIn(sp, {
          agentId,
          conversationId: dm.conversationId,
          threadRootId: null,
          body: text,
          idempotencyKey: `hr:fx:${p.monthId}:${p.route.id}`,
          onBehalfOfUserId: payerId,
        });
        const [question] = await sp
          .insert(hrQuestions)
          .values({
            organizationId: tenantOf(sp).organizationId,
            kind: "fx_rate",
            targetUserId: payerId,
            askedByAgentId: agentId,
            routeId: p.route.id,
            monthId: p.monthId,
            text,
            conversationId: dm.conversationId,
            messageId: posted.messageId,
          })
          .returning({ id: hrQuestions.id });
        if (!question) throw new Error("hr question insert returned no row");
        return { ok: true as const, questionId: question.id };
      } catch (err) {
        if (err instanceof HttpError) return { ok: false as const, code: err.code };
        throw err;
      }
    },
    (r) => r.ok,
  );
  if (!asked.ok) return unasked(asked.code);
  await core.audit.record(tx, {
    action: "hr.fx_rate_asked",
    resourceType: "hr_question",
    resourceId: asked.questionId,
    agentId,
    metadata: { questionId: asked.questionId, monthId: p.monthId, routeId: p.route.id, code: p.code },
  });
  return "asked";
}

// ---------------------------------------------------------------- a manager's question (07.19-17)

/** Whether `userId` is an active member of this organization (someone the HR agent can message). */
export async function isActiveMember(tx: Tx, userId: string): Promise<boolean> {
  const [m] = await tx
    .select({ userId: orgMembers.userId })
    .from(orgMembers)
    .where(and(eq(orgMembers.userId, userId), isNull(orgMembers.deactivatedAt)))
    .limit(1);
  return m !== undefined;
}

/**
 * Phase 07.19-17 (D-30, D-35, PD-10, PD-19): a manager's question to a person through `ocw_hr_ask`, recorded as an
 * `hr_questions` row (kind `free`, the person, their account, the manager who asked and the HR agent) and handed to the
 * `hr.notify` job, which posts it in the person's DM with the HR agent as an attributed platform post ("Question from
 * HR (asked by <manager>): …"). The caller holds the HR lens for the manager and already claimed the side-effecting
 * call (a tainted turn never gets here). Audited `hr.question_asked` with ids only (never the text).
 */
export async function askPerson(
  core: Pick<Core, "audit" | "jobs">,
  tx: Tx,
  p: {
    personId: string;
    targetUserId: string;
    askedByUserId: string;
    agentId: string;
    eventId: string;
    text: string;
  },
): Promise<string> {
  const { organizationId } = tenantOf(tx);
  const [question] = await tx
    .insert(hrQuestions)
    .values({
      organizationId,
      kind: "free",
      personId: p.personId,
      targetUserId: p.targetUserId,
      askedByUserId: p.askedByUserId,
      askedByAgentId: p.agentId,
      text: p.text,
    })
    .returning({ id: hrQuestions.id });
  if (!question) throw new Error("hr question insert returned no row");
  await core.jobs.sendInTx(tx, "hr.notify", {
    organizationId,
    monthId: null,
    routeId: null,
    step: "question",
    questionId: question.id,
  });
  await core.audit.record(tx, {
    action: "hr.question_asked",
    resourceType: "hr_question",
    resourceId: question.id,
    actorKind: "agent",
    actorId: p.agentId,
    agentId: p.agentId,
    metadata: { questionId: question.id, personId: p.personId, eventId: p.eventId },
  });
  return question.id;
}
