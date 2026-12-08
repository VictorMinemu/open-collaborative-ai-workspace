import {
  computeMonth,
  type HrEngineInput,
  type HrEngineOutput,
  type HrRouteIssue,
  MAX_GROUP_PARTICIPANTS,
} from "@ocw/contracts";
import {
  approvalRequests,
  conversations,
  hrMonths,
  hrSettings,
  type Tx,
  tenantOf,
  withSavepoint,
} from "@ocw/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import { ZodError } from "zod";
import type { Core } from "../../core";
import { canonicalHash } from "../../lib/canonical-json";
import { HttpError } from "../../lib/errors";
import type { ApprovalService } from "../approval";
import { agentFactsOf, ensureAgentDm, ensureGroup, loadDirectory } from "../chat";
import { agentResource, type PermissionService } from "../organization";
import { listHrManagers, liveHrAgentId } from "./access";
import { liveRoutes, monthQuotes } from "./fx-store";
import { loadEngineInput } from "./load";
import { HR_MONTH_CONFIRM_KIND, headcountOf } from "./month-kind";
import { askPayerForRate } from "./questions";
import { readHrSettingsRow } from "./settings";
import { timeCutoffFor } from "./time-load";

/**
 * Phase 07.19 (D-09, D-27, D-28, D-34, PD-10, PD-11, PD-12, PD-17; ADR-0054): building a month.
 *
 * - `requestBuild` (a manager's Build now, under the HR lens) creates the period's month when absent and queues ONE
 *   `hr.month_build` job in the same transaction; a month already confirmed (or further) is never rebuilt (409
 *   `month_closed`). The tick (plan 12) queues the same job: the job is the only builder (PD-11).
 * - `runBuild` (the job, user-less, PD-10) first fetches and stores the month's FX rates in a transaction of its own
 *   (07.19 review WR-12: never a network wait under the month lock), then locks the month, loads the stored facts and
 *   rates, runs the pure engine, stores the
 *   canonical input snapshot, its sha256 and the output, sets the month `proposed`, closes the previous build's
 *   pending confirm as gone (`month_rebuilt`, PD-12) and requests `hr.month_confirm` mirrored as ONE platform `hr`
 *   card in the managers' conversation, in reply to nothing (D-34). No HR agent, no manager who can open the
 *   conversation, or a refused post: the request still exists without a card (the panel confirms it) and
 *   `hr.month_unposted` is audited with a code.
 *
 * Audit rows carry ids, periods, codes and counts only (never a name or an amount).
 */

const MONTH_STATUSES_OPEN = ["draft", "proposed"] as const;

/** 409 `month_imported` (07.21, D-25, PD-12): an imported month is closed history; never rebuilt nor reopened. */
export const monthImported = (): HttpError =>
  new HttpError(
    409,
    "month_imported",
    "This month was imported from history; it can't be rebuilt or reopened",
  );

/** The period (`YYYY-MM`) of `now` in `timeZone`. */
export function currentPeriod(timeZone: string, now: Date): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
  }).formatToParts(now);
  const year = parts.find((p) => p.type === "year")?.value ?? "1970";
  const month = parts.find((p) => p.type === "month")?.value ?? "01";
  return `${year}-${month}`;
}

/**
 * Build now (PD-11): the caller holds the HR lens (`asManager`). Returns the month queued for the job. 409 `not_set_up`
 * before setup; 409 `month_imported` for a month brought in from Excel (07.21, PD-12); 409 `month_closed` for a
 * month past `proposed`.
 */
export async function requestBuild(
  core: Pick<Core, "audit" | "jobs">,
  tx: Tx,
  period: string | undefined,
  trigger: "manual" | "fx_manual" = "manual",
): Promise<{ monthId: string; period: string }> {
  const settings = await readHrSettingsRow(tx);
  if (!settings) throw new HttpError(409, "not_set_up", "Set HR up first");
  const p = period ?? currentPeriod(settings.timeZone, new Date());
  await tx
    .insert(hrMonths)
    .values({ organizationId: settings.organizationId, period: p })
    .onConflictDoNothing({ target: [hrMonths.organizationId, hrMonths.period] });
  const [month] = await tx.select().from(hrMonths).where(eq(hrMonths.period, p)).for("update");
  if (!month) throw new Error("hr month insert-or-get found no row");
  // 07.21 (D-25, PD-12): a month brought in from Excel is history: never built, before anything else.
  if (month.importedAt !== null) throw monthImported();
  if (!(MONTH_STATUSES_OPEN as readonly string[]).includes(month.status)) {
    throw new HttpError(409, "month_closed", "This month is already confirmed; it can no longer be rebuilt");
  }
  await core.jobs.sendInTx(tx, "hr.month_build", { organizationId: month.organizationId, monthId: month.id });
  await core.audit.record(tx, {
    action: "hr.month_build_started",
    resourceType: "hr_month",
    resourceId: month.id,
    metadata: { monthId: month.id, period: p, trigger },
  });
  return { monthId: month.id, period: p };
}

/**
 * A manual FX rate's month (07.19-11, PD-03; the caller holds the HR lens): created when absent and queued for a
 * rebuild while it is open; a month past `proposed` keeps its build (`queued: false`).
 */
export async function queueMonthRebuild(
  core: Pick<Core, "audit" | "jobs">,
  tx: Tx,
  period: string,
): Promise<{ monthId: string; queued: boolean }> {
  try {
    return { monthId: (await requestBuild(core, tx, period, "fx_manual")).monthId, queued: true };
  } catch (err) {
    if (!(err instanceof HttpError && (err.code === "month_closed" || err.code === "month_imported"))) {
      throw err;
    }
    const [month] = await tx.select({ id: hrMonths.id }).from(hrMonths).where(eq(hrMonths.period, period));
    if (!month) throw err;
    return { monthId: month.id, queued: false };
  }
}

export interface BuildDeps {
  core: Core;
  approvals: ApprovalService;
  perms: PermissionService;
}

/**
 * The `hr.month_build` job (PD-10, PD-11): see the file comment. Ids only in; re-read inside the tenant. 07.20 (PD-18):
 * `now` fixes the snapshot's time cutoff, min(period end, the organization's yesterday at `now`).
 */
export async function runBuild(
  deps: BuildDeps,
  data: { organizationId: string; monthId: string },
  now?: Date,
): Promise<void> {
  const { core } = deps;
  // 07.19 review WR-12: the network first, in its own short transaction and without the month or its confirm locked:
  // each route's source is read and its rate stored (frozen for the month). A slow source never blocks a Confirm,
  // an input, the tick or a reopen. The build below then uses the stored rates only.
  const fetched = await core.db.withTenant(
    { organizationId: data.organizationId, userId: null },
    async (tx) => {
      const [month] = await tx.select().from(hrMonths).where(eq(hrMonths.id, data.monthId)).limit(1);
      if (!month || !(MONTH_STATUSES_OPEN as readonly string[]).includes(month.status)) return null;
      const settings = await readHrSettingsRow(tx);
      if (!settings) return null;
      return monthQuotes(core, tx, {
        monthId: month.id,
        routes: await liveRoutes(tx),
        settings: { timeZone: settings.timeZone, fxDeviationPercent: settings.fxDeviationPercent },
      });
    },
  );
  if (!fetched) return;
  await core.db.withTenant({ organizationId: data.organizationId, userId: null }, async (tx) => {
    // Lock order (Pitfall 5): a confirm locks its request, then (in `apply`) the month. The job takes the same order:
    // the current pending request first, then the month, so a confirm racing a rebuild waits instead of deadlocking.
    const [peek] = await tx
      .select({ approvalRequestId: hrMonths.approvalRequestId })
      .from(hrMonths)
      .where(eq(hrMonths.id, data.monthId))
      .limit(1);
    if (peek?.approvalRequestId) {
      await tx
        .select({ id: approvalRequests.id })
        .from(approvalRequests)
        .where(eq(approvalRequests.id, peek.approvalRequestId))
        .for("update");
    }
    const [month] = await tx.select().from(hrMonths).where(eq(hrMonths.id, data.monthId)).for("update");
    if (!month || !(MONTH_STATUSES_OPEN as readonly string[]).includes(month.status)) return;
    const settings = await readHrSettingsRow(tx);
    if (!settings) return;

    // D-07, PD-03: the month's FX rates, stored and frozen (a rebuild reuses them) before the engine runs: read from
    // the store only (WR-12; the pass above fetched them). A route left without one carries the reason into the
    // snapshot (a refused jump, nobody to ask), so it recomputes.
    const routes = await liveRoutes(tx);
    const routeById = new Map(routes.map((r) => [r.id, r]));
    const fx = await monthQuotes(core, tx, {
      monthId: month.id,
      routes,
      settings: { timeZone: settings.timeZone, fxDeviationPercent: settings.fxDeviationPercent },
      fetched: fetched.failures,
    });
    const routeIssues: HrRouteIssue[] = [];
    for (const f of fx.failures) {
      if (!routeById.get(f.routeId)?.payerUserId)
        routeIssues.push({ routeId: f.routeId, code: "route_no_payer" });
      if (f.code === "fx_deviation") routeIssues.push({ routeId: f.routeId, code: "fx_deviation" });
    }

    let input: HrEngineInput;
    let output: HrEngineOutput;
    try {
      // 07.20 (D-40, PD-18, Pitfall 1): clock facts up to the organization's yesterday; later days count as worked
      // and Confirm reloads with this same cutoff, so today's taps never stale the month.
      input = await loadEngineInput(tx, {
        period: month.period,
        quotes: fx.quotes,
        routeIssues,
        timeCutoff: timeCutoffFor(month.period, settings.timeZone, now ?? new Date()),
      });
      output = computeMonth(input);
    } catch (err) {
      // An invalid snapshot or an absurd amount is a failed build, never a month (07.19-04 notes).
      const code = err instanceof ZodError ? "invalid_facts" : err instanceof RangeError ? err.message : null;
      if (code === null) throw err;
      await core.audit.record(tx, {
        action: "hr.month_build_failed",
        resourceType: "hr_month",
        resourceId: month.id,
        result: "error",
        metadata: { monthId: month.id, period: month.period, code: code.slice(0, 64) },
      });
      return;
    }

    const previousRequest = month.approvalRequestId;
    const buildSeq = month.buildSeq + 1;
    const [built] = await tx
      .update(hrMonths)
      .set({
        status: "proposed",
        buildSeq,
        snapshot: input,
        snapshotHash: canonicalHash(input),
        output,
        builtAt: sql`now()`,
        proposedAt: sql`now()`,
        approvalRequestId: null,
        cardMessageId: null,
        conversationId: null,
        updatedAt: sql`now()`,
      })
      .where(eq(hrMonths.id, month.id))
      .returning();
    if (!built) throw new Error("hr month update returned no row");
    // PD-12: the previous build's confirm can never apply now (its hash names the old build).
    if (previousRequest) await deps.approvals.closeGone(tx, { ids: [previousRequest] });
    await core.audit.record(tx, {
      action: "hr.month_proposed",
      resourceType: "hr_month",
      resourceId: month.id,
      metadata: {
        monthId: month.id,
        period: month.period,
        buildSeq,
        people: headcountOf(output),
        routes: output.routes.length,
        anomalies: output.anomalies.length,
      },
    });
    // PD-22: the payer of each route the month could not fund is asked once (never a guessed rate).
    const agentId = await liveHrAgentId(tx, settings.agentId);
    for (const f of fx.failures) {
      const route = routeById.get(f.routeId);
      const totals = output.routes.find((r) => r.routeId === f.routeId);
      if (!route || totals?.fundingStatus !== "rate_missing") continue;
      await askPayerForRate({ core, perms: deps.perms }, tx, {
        monthId: month.id,
        period: month.period,
        route,
        code: f.code,
        agentId,
        deviationPercent: settings.fxDeviationPercent,
      });
    }
    await proposeMonth(deps, tx, { monthId: month.id, period: month.period, agentId: settings.agentId });
  });
}

/** Requests the confirm and posts its card where the managers read it; without a place to post, the panel decides it. */
async function proposeMonth(
  deps: BuildDeps,
  tx: Tx,
  m: { monthId: string; period: string; agentId: string | null },
): Promise<void> {
  const { core, approvals, perms } = deps;
  const agentId = await liveHrAgentId(tx, m.agentId);
  const base = {
    kind: HR_MONTH_CONFIRM_KIND,
    resourceId: m.monthId,
    requestedByAgentId: agentId,
    requestedForUserId: null,
    eventId: null,
  };
  const unposted = async (code: string) => {
    const req = await approvals.request(tx, base);
    await setPosted(tx, m.monthId, { approvalRequestId: req.id, cardMessageId: null, conversationId: null });
    await core.audit.record(tx, {
      action: "hr.month_unposted",
      resourceType: "hr_month",
      resourceId: m.monthId,
      result: "error",
      metadata: { monthId: m.monthId, period: m.period, approvalId: req.id, code },
    });
  };
  if (!agentId) return unposted("no_agent");
  const target = await managersConversation(core, perms, tx, { agentId });
  if ("code" in target) return unposted(target.code);

  // The post runs chat's agent checks: a refusal (the bot left a configured channel, a rule denies it) rolls back only
  // this savepoint, and the confirm is requested without a card instead.
  const posted = await withSavepoint(
    tx,
    async (sp) => {
      try {
        // WR-05: the card's summary is composed for the readers of the conversation it goes to.
        await sp
          .update(hrMonths)
          .set({ conversationId: target.conversationId })
          .where(eq(hrMonths.id, m.monthId));
        const req = await approvals.request(sp, {
          ...base,
          card: { agentId, conversationId: target.conversationId, threadRootMessageId: null },
        });
        return { ok: true as const, req };
      } catch (err) {
        if (err instanceof HttpError) return { ok: false as const, code: err.code };
        throw err;
      }
    },
    (r) => r.ok,
  );
  if (!posted.ok) return unposted(`post_refused:${posted.code}`.slice(0, 64));
  await setPosted(tx, m.monthId, {
    approvalRequestId: posted.req.id,
    cardMessageId: posted.req.cardMessageId,
    conversationId: target.conversationId,
  });
  await tx
    .update(hrSettings)
    .set({ managersConversationId: target.conversationId, updatedAt: sql`now()` })
    .where(eq(hrSettings.organizationId, tenantOf(tx).organizationId));
}

async function setPosted(
  tx: Tx,
  monthId: string,
  v: { approvalRequestId: string; cardMessageId: string | null; conversationId: string | null },
): Promise<void> {
  await tx
    .update(hrMonths)
    .set({ ...v, updatedAt: sql`now()` })
    .where(eq(hrMonths.id, monthId));
}

/**
 * Where the month card goes (D-27, D-28, D-36): a managers channel an admin configured in the settings (a `channel`,
 * still live); otherwise the conversation of the managers who may use the HR agent (`bot.read`) and the agent: one
 * manager → their DM with the agent (`ensureAgentDm`); two or more → ONE group of them all with the agent
 * (`ensureGroup`, created by the first manager by id). Returns a code instead when there is nobody to tell.
 */
export async function managersConversation(
  core: Pick<Core, "audit" | "realtime">,
  perms: PermissionService,
  tx: Tx,
  p: { agentId: string },
): Promise<{ conversationId: string } | { code: string }> {
  const settings = await readHrSettingsRow(tx);
  if (settings?.managersConversationId) {
    const [configured] = await tx
      .select({ id: conversations.id })
      .from(conversations)
      .where(
        and(
          eq(conversations.id, settings.managersConversationId),
          eq(conversations.kind, "channel"),
          isNull(conversations.archivedAt),
        ),
      )
      .limit(1);
    if (configured) return { conversationId: configured.id };
  }
  const managers = await listHrManagers(tx, perms);
  if (managers.length === 0) return { code: "no_managers" };
  const bot = (await loadDirectory(tx)).agents.get(p.agentId);
  if (!bot || bot.deleted || bot.status === "disabled") return { code: "no_agent" };
  const readers: string[] = [];
  for (const userId of managers) {
    const reading = await perms.decide(
      tx,
      { kind: "user", userId },
      "bot.read",
      agentResource(agentFactsOf(bot), userId),
    );
    if (reading.allowed) readers.push(userId);
  }
  readers.sort();
  const [first, ...others] = readers;
  if (!first) return { code: "bot_not_readable" };
  const chat = { audit: core.audit, realtime: core.realtime };
  if (others.length === 0) {
    const dm = await ensureAgentDm(tx, { ...chat, perms }, { agentId: p.agentId, userId: first });
    return { conversationId: dm.conversationId };
  }
  if (readers.length + 1 > MAX_GROUP_PARTICIPANTS) return { code: "too_many_managers" };
  const group = await ensureGroup(tx, chat, {
    creatorId: first,
    members: [
      ...others.map((id) => ({ kind: "user" as const, id })),
      { kind: "agent" as const, id: p.agentId },
    ],
  });
  return { conversationId: group.conv.id };
}
