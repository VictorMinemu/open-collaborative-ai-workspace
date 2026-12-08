import {
  AGENT_CARD_SUMMARY_MAX,
  AGENT_CARD_TITLE_MAX,
  type AgentCardField,
  formatMinor,
  type HrCurrency,
  type HrEngineInput,
  HrEngineOutput,
  type HrFxSource,
  HrImportPreview,
  importExplanation,
} from "@ocw/contracts";
import {
  hrFundings,
  hrFxRates,
  hrImports,
  hrMonths,
  hrPayouts,
  hrPayRoutes,
  hrQuestions,
  withSavepoint,
} from "@ocw/db";
import { and, eq, inArray, isNull, ne } from "drizzle-orm";
import type { Core } from "../../core";
import type { PlatformCardInput } from "../../lib/chat-agent-bridge";
import { HttpError } from "../../lib/errors";
import { announceCardMessage, ensureAgentDm, loadDirectory } from "../chat";
import type { PermissionService } from "../organization";
import { liveHrAgentId } from "./access";
import { FX_SOURCE_NAMES, quoteLabel } from "./fx-store";
import type { FundingRow, PayoutRow } from "./hr-cards";
import { periodLabel } from "./month-kind";
import { readHrSettingsRow } from "./settings";

/**
 * Phase 07.19 (D-05, D-08, D-35, PD-10, PD-15; ADR-0054): the `hr.notify` job, the platform telling an operator what
 * to do with a confirmed month's money, as the HR agent and with no model turn (the model never writes payer
 * instructions, T-07.19-14-06). One message per route step, posted in the operator's 1:1 DM with the HR agent
 * (personal amounts reach only the person who must move them, T-07.19-14-03), with ONE platform `hr` card whose rows
 * the operator marks (`hr-cards.ts`).
 *
 * - `funding_send` → the payer of a via-intermediary route: the aggregate to send the intermediary, then its parts
 *   (the pay total's counter-value at the frozen rate, the commission). Only the funding: the payouts are the
 *   intermediary's.
 * - `intermediary` → once the payer marked it sent: what arrived, then each person's amount. The funding receipt and
 *   the payouts are separate rows.
 * - `payouts_direct` → a direct route's payer: each person's amount.
 *
 * Every sentence is composed here from stored rows only: names are the payouts' `payee_label` and the directory's
 * names of the payer and the intermediary, amounts are `formatMinor` of stored integers, the rate and its label are
 * the funding's `hr_fx_rates` row. Ids only in the payload (re-read inside the tenant); the idempotency key
 * `hr:<monthId>:<routeId>:<step>:<confirmation_seq>` makes a retried job the same message. A refused post (no agent,
 * the operator may not use the HR agent) is audited `hr.notify_unposted` with its code and never fails the job: the
 * panel's My payouts lists the same rows.
 */

export type HrNotifyStep = "funding_send" | "intermediary" | "payouts_direct";

export interface HrNotifyData {
  organizationId: string;
  /** Null only for a manager's question (`step: "question"`). */
  monthId: string | null;
  routeId: string | null;
  /** 07.21 (PD-09, PD-12): `import_preview` posts the import's explanation in its creator's DM (`importId`). */
  step: HrNotifyStep | "question" | "import_preview";
  questionId: string | null;
  importId?: string;
  /** 07.21 review WR-02: the preview an `import_preview` job explains (a superseded one posts nothing). */
  previewHash?: string;
}

export interface NotifyDeps {
  core: Pick<Core, "db" | "audit" | "realtime" | "chatAgent">;
  perms: PermissionService;
}

const clip = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

const money = (minor: number, currency: string) => formatMinor(minor, currency as HrCurrency);

/** `28` → `28th`, `1` → `1st`, `22` → `22nd`. */
export function ordinal(day: number): string {
  const tens = day % 100;
  if (tens >= 11 && tens <= 13) return `${day}th`;
  return `${day}${{ 1: "st", 2: "nd", 3: "rd" }[day % 10] ?? "th"}`;
}

/** `Lena Ortiz 1,240.00 USD, Luca Moreno 7,024.50 USD` (by label, then id). */
export function payoutList(
  payouts: ReadonlyArray<Pick<PayoutRow, "id" | "payeeLabel" | "amountMinor" | "currency">>,
) {
  return [...payouts]
    .sort((a, b) =>
      a.payeeLabel < b.payeeLabel ? -1 : a.payeeLabel > b.payeeLabel ? 1 : a.id < b.id ? -1 : 1,
    )
    .map((p) => `${p.payeeLabel} ${money(p.amountMinor, p.currency)}`)
    .join(", ");
}

/** What the payer of a via route reads (D-08): the aggregate, then the counter-value at the frozen rate and the fee. */
export function fundingSendText(p: {
  period: string;
  intermediary: string;
  funding: Pick<FundingRow, "currency" | "counterValueMinor" | "commissionMinor" | "totalMinor">;
  payTotal: { minor: number; currency: string };
  rate: { value: string; source: HrFxSource; when: string } | null;
  commission: { percent: string; fixedMinor: number };
}): string {
  const f = p.funding;
  const cur = f.currency;
  const rate = p.rate
    ? ` at the ${p.rate.source === "manual" ? "manual" : FX_SOURCE_NAMES[p.rate.source]} rate ${p.rate.value} (${p.rate.when})`
    : "";
  const fixed = p.commission.fixedMinor > 0 ? ` + ${money(p.commission.fixedMinor, cur)}` : "";
  const fee =
    (f.commissionMinor ?? 0) > 0
      ? `, plus ${money(f.commissionMinor ?? 0, cur)} commission (${p.commission.percent} %${fixed})`
      : "";
  // CR-02: a route funded in its own pay currency sends the pay total itself (no conversion, no rate).
  const parts =
    p.rate === null && cur === p.payTotal.currency
      ? `${money(p.payTotal.minor, p.payTotal.currency)} pay total`
      : `${money(f.counterValueMinor ?? 0, cur)} counter-value of ${money(p.payTotal.minor, p.payTotal.currency)}${rate}`;
  return (
    `Please send ${money(f.totalMinor ?? 0, cur)} to ${p.intermediary} for the ${periodLabel(p.period)} pay run: ` +
    `${parts}${fee}. Mark it sent below.`
  );
}

/** What the intermediary reads once the payer marked the funding sent: what arrived, then whom to pay. */
export function intermediaryText(p: {
  period: string;
  payer: string;
  funding: Pick<FundingRow, "currency" | "totalMinor">;
  payouts: ReadonlyArray<Pick<PayoutRow, "id" | "payeeLabel" | "amountMinor" | "currency">>;
}): string {
  return (
    `${p.payer} sent you ${money(p.funding.totalMinor ?? 0, p.funding.currency)} for ${periodLabel(p.period)}. ` +
    `Please confirm you received it, then send: ${payoutList(p.payouts)}. Mark each one paid below.`
  );
}

/** What a direct route's payer reads: whom to pay, by the route's pay-by day. */
export function directText(p: {
  period: string;
  payByDay: number;
  payouts: ReadonlyArray<Pick<PayoutRow, "id" | "payeeLabel" | "amountMinor" | "currency">>;
}): string {
  return (
    `Please pay the ${periodLabel(p.period)} pay run by the ${ordinal(p.payByDay)}: ${payoutList(p.payouts)}. ` +
    "Mark each one paid below."
  );
}

/** The fixed prefix of a manager's question as the person reads it (D-30: always attributed). */
export function questionText(askedBy: string, question: string): string {
  return `Question from HR (asked by ${askedBy}): ${question}`;
}

/**
 * The `question` step (07.19-17, D-30, PD-19): a manager's question (`hr_questions`, kind `free`, still open and not
 * posted) goes to the person's 1:1 DM with the HR agent, prefixed with who asked. Posted as the HR agent with no turn;
 * the idempotency key `hr:question:<id>` makes a retried job the same message. A refused post (no agent, the person
 * may not use it) is audited `hr.notify_unposted` and the question stays open for the panel.
 */
async function postQuestion(deps: NotifyDeps, data: HrNotifyData & { questionId: string }): Promise<void> {
  await deps.core.db.withTenant({ organizationId: data.organizationId, userId: null }, async (tx) => {
    const [q] = await tx.select().from(hrQuestions).where(eq(hrQuestions.id, data.questionId)).limit(1);
    if (q?.kind !== "free" || q.status !== "open" || q.messageId !== null || !q.targetUserId) return;
    const target = q.targetUserId;
    const settings = await readHrSettingsRow(tx);
    const agentId = await liveHrAgentId(tx, settings?.agentId ?? null);
    const unposted = (code: string) =>
      deps.core.audit.record(tx, {
        action: "hr.notify_unposted",
        resourceType: "hr_question",
        resourceId: q.id,
        result: "error",
        metadata: { questionId: q.id, step: "question", code: code.slice(0, 64) },
      });
    if (!agentId) return unposted("no_agent");
    const dir = await loadDirectory(tx);
    const askedBy =
      (q.askedByUserId ? dir.users.get(q.askedByUserId)?.displayName : undefined) ?? "an HR manager";
    const posted = await withSavepoint(
      tx,
      async (sp) => {
        try {
          const dm = await ensureAgentDm(
            sp,
            { audit: deps.core.audit, realtime: deps.core.realtime, perms: deps.perms },
            { agentId, userId: target },
          );
          const msg = await deps.core.chatAgent.postAgentMessageIn(sp, {
            agentId,
            conversationId: dm.conversationId,
            threadRootId: null,
            body: questionText(askedBy, q.text),
            idempotencyKey: `hr:question:${q.id}`,
            onBehalfOfUserId: target,
          });
          return { ok: true as const, conversationId: dm.conversationId, messageId: msg.messageId };
        } catch (err) {
          if (err instanceof HttpError) return { ok: false as const, code: err.code };
          throw err;
        }
      },
      (r) => r.ok,
    );
    if (!posted.ok) return unposted(posted.code);
    await tx
      .update(hrQuestions)
      .set({ conversationId: posted.conversationId, messageId: posted.messageId })
      .where(and(eq(hrQuestions.id, q.id), isNull(hrQuestions.messageId)));
    await deps.core.audit.record(tx, {
      action: "hr.notified",
      resourceType: "hr_question",
      resourceId: q.id,
      agentId,
      metadata: { questionId: q.id, step: "question", messageId: posted.messageId },
    });
  });
}

/** The pointer after an import's explanation: where the manager reviews and confirms it. */
export const IMPORT_PREVIEW_POINTER = "Review it and confirm it in HR › People › Import.";

/**
 * The `import_preview` step (07.21-14; D-25, D-27, PD-08, PD-09, PD-12): the import's stored preview, explained in the
 * words `importExplanation` composes from it (counts, period labels, codes: never a name, a header, a concept or a
 * cell, because the HR agent's model reads that DM, T-07.21-14-07), posted as the HR agent with no turn in the 1:1 DM
 * of the manager who started the import, with a pointer to the panel. Read user-less; the idempotency key
 * `hr:import_preview:<importId>:<previewHash>` posts each preview once (a new preview posts its new explanation). An
 * import no longer previewed posts nothing. A refused post (no agent, the Bots module off) is audited
 * `hr.import_unposted { importId, code }` and never fails the job: the panel shows the same preview.
 */
async function postImportPreview(
  deps: NotifyDeps,
  data: { organizationId: string; importId: string; previewHash?: string | undefined },
) {
  await deps.core.db.withTenant({ organizationId: data.organizationId, userId: null }, async (tx) => {
    const [imp] = await tx.select().from(hrImports).where(eq(hrImports.id, data.importId)).limit(1);
    if (imp?.status !== "previewed" || imp.previewHash === null || imp.createdBy === null) return;
    // Review WR-02: a job for a preview the manager has since replaced posts nothing.
    if (data.previewHash !== undefined && data.previewHash !== imp.previewHash) return;
    const parsed = HrImportPreview.safeParse(imp.preview);
    if (!parsed.success) return;
    const target = imp.createdBy;
    const unposted = (code: string) =>
      deps.core.audit.record(tx, {
        action: "hr.import_unposted",
        resourceType: "hr_import",
        resourceId: imp.id,
        result: "error",
        metadata: { importId: imp.id, code: code.slice(0, 64) },
      });
    const settings = await readHrSettingsRow(tx);
    const agentId = await liveHrAgentId(tx, settings?.agentId ?? null);
    if (!agentId) return unposted("no_agent");
    const body = `${importExplanation(parsed.data)}\n\n${IMPORT_PREVIEW_POINTER}`;
    const posted = await withSavepoint(
      tx,
      async (sp) => {
        try {
          const dm = await ensureAgentDm(
            sp,
            { audit: deps.core.audit, realtime: deps.core.realtime, perms: deps.perms },
            { agentId, userId: target },
          );
          const msg = await deps.core.chatAgent.postAgentMessageIn(sp, {
            agentId,
            conversationId: dm.conversationId,
            threadRootId: null,
            body,
            idempotencyKey: `hr:import_preview:${imp.id}:${imp.previewHash}`,
            onBehalfOfUserId: target,
          });
          return { ok: true as const, messageId: msg.messageId };
        } catch (err) {
          if (err instanceof HttpError) return { ok: false as const, code: err.code };
          throw err;
        }
      },
      (r) => r.ok,
    );
    if (!posted.ok) return unposted(posted.code);
    await deps.core.audit.record(tx, {
      action: "hr.notified",
      resourceType: "hr_import",
      resourceId: imp.id,
      agentId,
      metadata: { importId: imp.id, step: "import_preview", messageId: posted.messageId },
    });
  });
}

/** The `hr.notify` job (see the file comment); the `question` step is a manager's question (07.19-17). */
export async function runNotify(deps: NotifyDeps, data: HrNotifyData): Promise<void> {
  if (data.step === "question") {
    if (data.questionId !== null) await postQuestion(deps, { ...data, questionId: data.questionId });
    return;
  }
  if (data.step === "import_preview") {
    if (data.importId !== undefined) {
      await postImportPreview(deps, {
        organizationId: data.organizationId,
        importId: data.importId,
        previewHash: data.previewHash,
      });
    }
    return;
  }
  if (data.routeId === null || data.monthId === null) return;
  const step = data.step;
  const routeId = data.routeId;
  const monthId = data.monthId;
  await deps.core.db.withTenant({ organizationId: data.organizationId, userId: null }, async (tx) => {
    const [month] = await tx.select().from(hrMonths).where(eq(hrMonths.id, monthId)).limit(1);
    const [route] = await tx.select().from(hrPayRoutes).where(eq(hrPayRoutes.id, routeId)).limit(1);
    if (!month || !route || !["confirmed", "paying"].includes(month.status)) return;
    const [funding] = await tx
      .select()
      .from(hrFundings)
      .where(
        and(eq(hrFundings.monthId, month.id), eq(hrFundings.routeId, routeId), ne(hrFundings.status, "void")),
      )
      .limit(1);
    const payouts = await tx
      .select()
      .from(hrPayouts)
      .where(
        and(eq(hrPayouts.monthId, month.id), eq(hrPayouts.routeId, routeId), ne(hrPayouts.status, "void")),
      );
    const dir = await loadDirectory(tx);
    const nameOf = (id: string | null, fallback: string) =>
      (id ? dir.users.get(id)?.displayName : undefined) ?? fallback;
    const run = periodLabel(month.period);
    const routeName = clip(route.name, 60);

    const posts: Array<{
      operator: string;
      title: string;
      body: string;
      fields: AgentCardField[];
      cardRows: { funding: "send" | "receive" | null; payoutIds: string[] };
    }> = [];
    const unposted = (code: string) =>
      deps.core.audit.record(tx, {
        action: "hr.notify_unposted",
        resourceType: "hr_month",
        resourceId: month.id,
        result: "error",
        metadata: { monthId: month.id, routeId, step, code: code.slice(0, 64) },
      });

    if (step === "funding_send") {
      if (!funding || funding.totalMinor === null || funding.sentAt !== null || funding.sendCardMessageId)
        return;
      if (!funding.payerUserId) return;
      const output = HrEngineOutput.parse(month.output);
      const pay = output.routes.find((r) => r.routeId === routeId)?.pay ?? {};
      const snapshotRoute = (month.snapshot as HrEngineInput | null)?.routes.find(
        (r) => r.routeId === routeId,
      );
      // WR-06: the pay currency the month was built and confirmed with; never a sum across currencies.
      const payCurrency = (snapshotRoute?.payCurrency ?? route.payCurrency) as HrCurrency;
      const payMinor = pay[payCurrency];
      if (payMinor === undefined) return unposted("currency_unknown");
      const payTotal = { minor: payMinor, currency: payCurrency };
      const [rate] = funding.fxRateId
        ? await tx.select().from(hrFxRates).where(eq(hrFxRates.id, funding.fxRateId)).limit(1)
        : [];
      const settings = await readHrSettingsRow(tx);
      const label = rate ? quoteLabel(rate.source, new Date(rate.rateAt), settings?.timeZone ?? "UTC") : null;
      const intermediary = nameOf(funding.intermediaryUserId, "the intermediary");
      posts.push({
        operator: funding.payerUserId,
        title: `Funding to send · ${routeName} · ${run}`,
        body: fundingSendText({
          period: month.period,
          intermediary,
          funding,
          payTotal,
          rate:
            rate && label
              ? { value: rate.rate, source: rate.source, when: label.slice(label.indexOf(", ") + 2) }
              : null,
          commission: {
            percent: snapshotRoute?.commissionPercent ?? route.commissionPercent ?? "0",
            fixedMinor: snapshotRoute?.commissionFixedMinor ?? route.commissionFixedMinor ?? 0,
          },
        }),
        fields: [
          { label: "Funding", value: `${money(funding.totalMinor, funding.currency)} to ${intermediary}` },
          {
            label: "Payouts",
            value: clip(
              `${intermediary} pays ${payouts.length} ${payouts.length === 1 ? "person" : "people"}: ` +
                money(payTotal.minor, payTotal.currency),
              500,
            ),
          },
        ],
        cardRows: { funding: "send", payoutIds: [] },
      });
    } else if (step === "intermediary") {
      if (!funding || funding.sentAt === null || funding.receiveCardMessageId) return;
      if (!funding.intermediaryUserId) return;
      const payer = nameOf(funding.payerUserId, "The payer");
      posts.push({
        operator: funding.intermediaryUserId,
        title: `Funding and payouts · ${routeName} · ${run}`,
        body: intermediaryText({ period: month.period, payer, funding, payouts }),
        fields: [
          { label: "Funding", value: `${money(funding.totalMinor ?? 0, funding.currency)} from ${payer}` },
          {
            label: "Payouts",
            value: `${payouts.length} ${payouts.length === 1 ? "person" : "people"}: ${totalsOf(payouts)}`,
          },
        ],
        cardRows: { funding: "receive", payoutIds: payouts.map((p) => p.id) },
      });
    } else {
      // WR-06: each confirmed payout's own operator (snapshotted at Confirm), never the route's payer as it is now.
      const open = payouts.filter((p) => p.cardMessageId === null && p.operatorUserId !== null);
      const operators = [...new Set(open.map((p) => p.operatorUserId as string))].sort();
      for (const operator of operators) {
        const theirs = open.filter((p) => p.operatorUserId === operator);
        posts.push({
          operator,
          title: `Payouts · ${routeName} · ${run}`,
          body: directText({ period: month.period, payByDay: route.payByDay, payouts: theirs }),
          fields: [
            {
              label: "Payouts",
              value: `${theirs.length} ${theirs.length === 1 ? "person" : "people"}: ${totalsOf(theirs)}`,
            },
          ],
          cardRows: { funding: null, payoutIds: theirs.map((p) => p.id) },
        });
      }
    }
    if (posts.length === 0) return;

    const settings = await readHrSettingsRow(tx);
    const agentId = await liveHrAgentId(tx, settings?.agentId ?? null);
    if (!agentId) return unposted("no_agent");
    const postStep = async (target: (typeof posts)[number]): Promise<void> => {
      const card: PlatformCardInput = {
        kind: "hr",
        title: clip(target.title, AGENT_CARD_TITLE_MAX),
        summary: clip(target.body, AGENT_CARD_SUMMARY_MAX),
        fields: target.fields,
        status: "pending",
        actions: [{ kind: "open", label: "Open in panel", target: `/hr/payouts?period=${month.period}` }],
      };
      const posted = await withSavepoint(
        tx,
        async (sp) => {
          try {
            const dm = await ensureAgentDm(
              sp,
              { audit: deps.core.audit, realtime: deps.core.realtime, perms: deps.perms },
              { agentId, userId: target.operator },
            );
            const msg = await deps.core.chatAgent.postAgentMessageIn(sp, {
              agentId,
              conversationId: dm.conversationId,
              threadRootId: null,
              body: clip(target.body, AGENT_CARD_SUMMARY_MAX),
              // A direct route's step is per operator (WR-06); a funding step has one.
              idempotencyKey:
                `hr:${month.id}:${routeId}:${step}:${month.confirmationSeq}` +
                (step === "payouts_direct" ? `:${target.operator}` : ""),
              onBehalfOfUserId: target.operator,
              card,
              cardPlatformOwned: true,
            });
            return { ok: true as const, messageId: msg.messageId };
          } catch (err) {
            if (err instanceof HttpError) return { ok: false as const, code: err.code };
            throw err;
          }
        },
        (r) => r.ok,
      );
      if (!posted.ok) {
        await unposted(posted.code);
        return;
      }

      // The rows name their card, then the card is re-announced with its `hr` link (the post's frame had none yet).
      if (target.cardRows.funding === "send" && funding) {
        await tx
          .update(hrFundings)
          .set({ sendCardMessageId: posted.messageId })
          .where(and(eq(hrFundings.id, funding.id), isNull(hrFundings.sendCardMessageId)));
      }
      if (target.cardRows.funding === "receive" && funding) {
        await tx
          .update(hrFundings)
          .set({ receiveCardMessageId: posted.messageId })
          .where(and(eq(hrFundings.id, funding.id), isNull(hrFundings.receiveCardMessageId)));
      }
      if (target.cardRows.payoutIds.length > 0) {
        await tx
          .update(hrPayouts)
          .set({ cardMessageId: posted.messageId })
          .where(and(inArray(hrPayouts.id, target.cardRows.payoutIds), isNull(hrPayouts.cardMessageId)));
      }
      await announceCardMessage(tx, deps.core, posted.messageId);
      await deps.core.audit.record(tx, {
        action: "hr.notified",
        resourceType: "hr_month",
        resourceId: month.id,
        agentId,
        metadata: { monthId: month.id, routeId, step, messageId: posted.messageId },
      });
    };
    for (const target of posts) await postStep(target);
  });
}

/** `2,440.00 EUR` (+ another currency's total when a route pays two). */
function totalsOf(payouts: ReadonlyArray<Pick<PayoutRow, "amountMinor" | "currency">>): string {
  const by = new Map<string, number>();
  for (const p of payouts) by.set(p.currency, (by.get(p.currency) ?? 0) + p.amountMinor);
  return [...by.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([currency, minor]) => money(minor, currency))
    .join(" + ");
}
