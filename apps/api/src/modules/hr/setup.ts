import { HR_PRESET_A, type HrSettings, type HrSetupRequest, type ModelProviderKind } from "@ocw/contracts";
import { hrGroups, hrPayRoutes, hrSettings, type Tx, tenantOf } from "@ocw/db";
import { eq, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { HttpError } from "../../lib/errors";
import { botModels, createTeamAgent, isModelAllowed } from "../agent";
import { liveHrAgentId } from "./access";
import { hasPayRoutes } from "./pay-routes";
import {
  HR_PERSONA_CAPABILITIES,
  HR_PERSONA_DESCRIPTION,
  HR_PERSONA_INSTRUCTIONS,
  HR_PERSONA_NAME,
} from "./persona";
import { readHrSettingsRow, storeNextRun, toSettingsView } from "./settings";

/**
 * Phase 07.19 (D-04, D-10, D-29, D-32, PD-24; ADR-0054): `POST /hr/setup`. In one transaction, under the HR lens the
 * route already holds: the settings row when absent; the HR agent when absent or removed (Opus 5.5 when the
 * organization allows it, else its default bot model, else 409 `no_model` and nothing is written); preset A as
 * configuration only (settings values, two routes without payer or intermediary, two groups with their ladder) when
 * asked and the organization has neither groups nor routes; and the next calc instant (`next_run_at`, 07.19-12) when
 * the row has none yet or the preset changed the schedule. Repeating it changes nothing.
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
  await tx
    .update(hrSettings)
    .set({ ...HR_PRESET_A.settings, preset: "A", updatedAt: sql`now()` })
    .where(eq(hrSettings.id, settingsId));
}

export async function setupHr(
  core: Core,
  tx: Tx,
  actor: { userId: string; sessionId: string | null },
  request: HrSetupRequest,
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
  // D-28: the schedule starts at setup (the preset may have moved the calc day, time or zone).
  if (presetApplied || row.nextRunAt === null) await storeNextRun(tx, row.id);
  if (agentCreated || presetApplied) {
    await core.audit.record(tx, {
      action: "hr.setup",
      resourceType: "hr_settings",
      resourceId: row.id,
      agentId,
      metadata: { agentId, agentCreated, preset: request.preset ?? null, presetApplied },
    });
  }
  return toSettingsView(tx, await readHrSettingsRow(tx));
}
