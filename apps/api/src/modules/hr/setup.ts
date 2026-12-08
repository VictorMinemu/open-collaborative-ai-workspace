import {
  HR_PRESET_A,
  HR_PROFILE_PRESET_A,
  type HrSettings,
  type HrSetupRequest,
  type ModelProviderKind,
} from "@ocw/contracts";
import {
  hrAbsencePolicies,
  hrCalendars,
  hrGroups,
  hrPayRoutes,
  hrSettings,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { asc, eq, isNull, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import type { Core } from "../../core";
import { HttpError } from "../../lib/errors";
import { botModels, createTeamAgent, isModelAllowed } from "../agent";
import type { PermissionService } from "../organization";
import { liveHrAgentId } from "./access";
import { hasPayRoutes } from "./pay-routes";
import {
  HR_PERSONA_CAPABILITIES,
  HR_PERSONA_DESCRIPTION,
  HR_PERSONA_INSTRUCTIONS,
  HR_PERSONA_NAME,
} from "./persona";
import { readHrSettingsRow, storeNextRun, toSettingsView } from "./settings";
import { createWorkersChannel, mayCreateChannels } from "./workers-channel";

/**
 * Phase 07.19 (D-04, D-10, D-29, D-32, PD-24; ADR-0054): `POST /hr/setup`. In one transaction, under the HR lens the
 * route already holds: the settings row when absent; the HR agent when absent or removed (Opus 5.5 when the
 * organization allows it, else its default bot model, else 409 `no_model` and nothing is written); preset A as
 * configuration only (settings values, two routes without payer or intermediary, two groups with their ladder) when
 * asked and the organization has neither groups nor routes; and the next calc instant (`next_run_at`, 07.19-12) when
 * the row has none yet or the preset changed the schedule. Repeating it changes nothing.
 *
 * 07.20 (D-30, D-41, PD-13, PD-17, PD-30): when the settings say preset A and the organization has no calendar yet
 * (a first preset A setup, or one set up in 07.19), the preset's time structure is added once
 * (`applyPresetATime`): one empty calendar per preset group, the vacation policy slots with no allowance, the break
 * types and the morning check time and, when the resolver allows the caller `channel.create`, the workers channel.
 * Never a holiday date or an allowance number; never `clock_from` (PD-31).
 *
 * 07.21 (D-02, D-21, PD-07): applying preset A also stores its seven profile fields (`HR_PROFILE_PRESET_A`, no bank
 * field) when the list is empty. Organizations set up on preset A before 07.21 got them from the migration; a list a
 * manager changed afterwards (emptied included) is never overwritten by a later setup.
 */

const HR_MODEL = { provider: "anthropic", modelId: "claude-opus-5-5" } as const;

/** D-10: Opus 5.5 when allowed, else the organization's default bot model, else 409 `no_model`. */
async function hrModel(core: Core, tx: Tx): Promise<{ provider: ModelProviderKind; modelId: string }> {
  if (await isModelAllowed(core, tx, HR_MODEL.provider, HR_MODEL.modelId)) return HR_MODEL;
  const fallback = (await botModels(core, tx)).find((m) => m.isDefault);
  if (!fallback) {
    throw new HttpError(409, "no_model", "Allow a model for bots in Settings › Models before setting HR up");
  }
  return { provider: fallback.provider, modelId: fallback.modelId };
}

async function hasGroups(tx: Tx): Promise<boolean> {
  const [row] = await tx.select({ id: hrGroups.id }).from(hrGroups).limit(1);
  return row !== undefined;
}

/** Preset A's routes and groups (configuration only: no amount, payer, intermediary or person). */
async function applyPresetA(tx: Tx, settingsId: string): Promise<void> {
  const { organizationId } = tenantOf(tx);
  const routeIds = new Map<string, string>();
  for (const [key, route] of Object.entries(HR_PRESET_A.routes)) {
    const [row] = await tx
      .insert(hrPayRoutes)
      .values({
        organizationId,
        name: route.name,
        kind: route.kind,
        payerUserId: null,
        intermediaryUserId: null,
        payCurrency: route.payCurrency,
        fundingCurrency: route.fundingCurrency,
        fxSource: route.fxSource,
        commissionPercent: route.commissionPercent,
        commissionFixedMinor: route.commissionFixedMinor,
        payByDay: route.payByDay,
      })
      .returning({ id: hrPayRoutes.id });
    if (!row) throw new Error("preset route insert failed");
    routeIds.set(key, row.id);
  }
  for (const group of HR_PRESET_A.groups) {
    await tx.insert(hrGroups).values({
      organizationId,
      name: group.name,
      defaultRouteId: routeIds.get(group.defaultRoute) ?? null,
      timePolicy: group.timePolicy,
      currency: group.currency,
      ladder: group.ladder.map((level) => ({ name: level.name, requiresApproval: level.requiresApproval })),
    });
  }
  // 07.21 (D-21, PD-07): the preset's profile fields, only into an empty list (never over a manager's choice).
  const [current] = await tx.select().from(hrSettings).where(eq(hrSettings.id, settingsId)).limit(1);
  const stored: unknown = current?.profileFields;
  const profileFields =
    Array.isArray(stored) && stored.length === 0 ? { profileFields: HR_PROFILE_PRESET_A } : {};
  await tx
    .update(hrSettings)
    .set({ ...HR_PRESET_A.settings, ...profileFields, preset: "A", updatedAt: sql`now()` })
    .where(eq(hrSettings.id, settingsId));
}

async function hasCalendars(tx: Tx): Promise<boolean> {
  const [row] = await tx.select({ id: hrCalendars.id }).from(hrCalendars).limit(1);
  return row !== undefined;
}

/** The name preset A gives the workers channel it creates. */
const PRESET_WORKERS_CHANNEL = "workers";

/**
 * Preset A's time structure (configuration only, D-41): an empty calendar per preset group found by name (set as the
 * group's calendar), the organization's and each such group's vacation policy with no allowance (Not set), the break
 * types, the morning check time and, when the caller may create channels and none is set, the workers channel. A name
 * already taken by another channel leaves the workers channel for a manager to choose in Settings.
 */
async function applyPresetATime(
  core: Core,
  tx: Tx,
  ctx: { perms: PermissionService; req: FastifyRequest; userId: string },
  settingsId: string,
): Promise<void> {
  const { organizationId } = tenantOf(tx);
  const groups = await tx
    .select({ id: hrGroups.id, name: hrGroups.name })
    .from(hrGroups)
    .where(isNull(hrGroups.archivedAt))
    .orderBy(asc(hrGroups.id));
  const policyGroups: string[] = [];
  for (const calendar of HR_PRESET_A.time.calendars) {
    const group = groups.find((g) => g.name === calendar.group);
    if (!group) continue;
    const [row] = await tx
      .insert(hrCalendars)
      .values({ organizationId, name: calendar.name })
      .returning({ id: hrCalendars.id });
    if (!row) throw new Error("preset calendar insert failed");
    await tx.update(hrGroups).set({ calendarId: row.id }).where(eq(hrGroups.id, group.id));
    policyGroups.push(group.id);
  }
  const { typeKey, accrual, yearStartMonth } = HR_PRESET_A.time.vacationPolicy;
  await tx
    .insert(hrAbsencePolicies)
    .values(
      [null, ...policyGroups].map((groupId) => ({
        organizationId,
        typeKey,
        groupId,
        daysPerYearHalves: null,
        accrual,
        carryOverCapHalves: null,
        yearStartMonth,
        updatedBy: ctx.userId,
      })),
    )
    .onConflictDoNothing();
  await tx
    .update(hrSettings)
    .set({
      timeCheckTime: HR_PRESET_A.time.timeCheckTime,
      breakTypes: [...HR_PRESET_A.time.breakTypes],
      updatedAt: sql`now()`,
    })
    .where(eq(hrSettings.id, settingsId));
  const [settings] = await tx
    .select({ workers: hrSettings.workersConversationId })
    .from(hrSettings)
    .where(eq(hrSettings.id, settingsId))
    .limit(1);
  if (settings?.workers || !(await mayCreateChannels(ctx.perms, ctx.req, tx))) return;
  try {
    await createWorkersChannel(core, ctx.perms, tx, ctx.req, PRESET_WORKERS_CHANNEL);
  } catch (err) {
    // The insert skipped the taken name without a database error, so the transaction carries on.
    if (err instanceof HttpError && err.code === "channel_exists") return;
    throw err;
  }
}

export async function setupHr(
  core: Core,
  tx: Tx,
  actor: { userId: string; sessionId: string | null },
  request: HrSetupRequest,
  ctx: { perms: PermissionService; req: FastifyRequest },
): Promise<HrSettings> {
  let row = await readHrSettingsRow(tx);
  let agentId = await liveHrAgentId(tx, row?.agentId ?? null);
  let agentCreated = false;
  if (!agentId) {
    // Decided before any write: a refusal leaves nothing behind (the transaction rolls back anyway).
    const model = await hrModel(core, tx);
    const { row: agent } = await createTeamAgent(
      core,
      tx,
      {
        name: HR_PERSONA_NAME,
        description: HR_PERSONA_DESCRIPTION,
        instructions: HR_PERSONA_INSTRUCTIONS,
        modelProvider: model.provider,
        modelId: model.modelId,
        unit: null,
        ownerUserId: null,
        capabilities: { ...HR_PERSONA_CAPABILITIES },
      },
      actor,
    );
    agentId = agent.id;
    agentCreated = true;
  }
  if (!row) {
    const [inserted] = await tx
      .insert(hrSettings)
      .values({ organizationId: tenantOf(tx).organizationId, agentId })
      .returning();
    if (!inserted) throw new Error("hr settings insert failed");
    row = inserted;
  } else if (row.agentId !== agentId) {
    await tx.update(hrSettings).set({ agentId, updatedAt: sql`now()` }).where(eq(hrSettings.id, row.id));
  }
  let presetApplied = false;
  if (request.preset === "A" && !(await hasGroups(tx)) && !(await hasPayRoutes(tx))) {
    await applyPresetA(tx, row.id);
    presetApplied = true;
  }
  // 07.20 (D-30): the time structure, once, for preset A organizations (new or set up in 07.19).
  let timeApplied = false;
  if ((presetApplied || row.preset === "A") && !(await hasCalendars(tx))) {
    await applyPresetATime(core, tx, { ...ctx, userId: actor.userId }, row.id);
    timeApplied = true;
  }
  // D-28: the schedule starts at setup (the preset may have moved the calc day, time or zone).
  if (presetApplied || row.nextRunAt === null) await storeNextRun(tx, row.id);
  if (agentCreated || presetApplied || timeApplied) {
    await core.audit.record(tx, {
      action: "hr.setup",
      resourceType: "hr_settings",
      resourceId: row.id,
      agentId,
      // `timeApplied` only when it happened, so a setup without preset A audits exactly as in 07.19.
      metadata: {
        agentId,
        agentCreated,
        preset: request.preset ?? null,
        presetApplied,
        ...(timeApplied ? { timeApplied } : {}),
      },
    });
  }
  return toSettingsView(tx, await readHrSettingsRow(tx));
}
