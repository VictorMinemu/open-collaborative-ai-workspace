import {
  DEFAULT_DICTATION_DAILY_MINUTES,
  DEFAULT_DICTATION_LANGUAGE,
  DICTATION_MAX_MS,
  type DictationLanguageCode,
  DictationSettings,
  MyDictation,
  UpdateDictationSettingsRequest,
  UpdateMyDictationPreferencesRequest,
} from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { type App, authOf, type Core, tenant } from "../../core";
import type { ModelGateway } from "../model-gateway";
import { orgResource, type PermissionService } from "../organization";
import { loadDictationLanguage, saveDictationLanguage } from "./preferences";
import {
  dictationChoice,
  dictationError,
  dictationSettingsView,
  loadDictationSettingsRow,
  saveDictationSettings,
} from "./settings";
import { msUsedToday } from "./usage";
import type { WhisperHealth } from "./whisper-health";

/**
 * 07.13.1.1.5 (D-02 … D-04):
 * - `GET` / `PUT /dictation/settings`: the organization's engine, model, default language, daily cap and keys; admins
 *   only (`provider.manage`, the permission of Settings › Models). Every change is audited
 *   `dictation.settings_updated { changed, keyChanged }`: key names and whether the key changed, never a key or a value.
 * - `GET /me/dictation`, `PUT /me/dictation-preferences`: the caller's own state and language, decided with
 *   `dictation.use` (the Dictation module's deny included). Bots and devices never reach them (`requireUser`).
 */
export function registerDictationRoutes(
  app: App,
  core: Core,
  deps: { gateway: ModelGateway; health: WhisperHealth; perms: PermissionService },
): void {
  const { gateway, health, perms } = deps;
  const tags = ["dictation"];
  const manage = {
    config: { authz: "user" as const },
    onRequest: core.identity.requireUser,
    preHandler: perms.requirePermission("provider.manage"),
  };

  app.get(
    "/dictation/settings",
    { ...manage, schema: { tags, response: { 200: DictationSettings } } },
    async (req) =>
      core.db.withTenant(tenant(req), (tx) => dictationSettingsView(tx, gateway, core.env, health)),
  );

  app.put(
    "/dictation/settings",
    {
      ...manage,
      schema: { tags, body: UpdateDictationSettingsRequest, response: { 200: DictationSettings } },
    },
    async (req) => {
      // Probed before the transaction: a slow or absent engine never holds a row lock.
      if (req.body.engine === "self_hosted" && !(await health.reachable()))
        throw dictationError("dictation_self_hosted_unavailable");
      return core.db.withTenant(tenant(req), async (tx) => {
        const auth = authOf(req);
        const { view, changed, keyChanged } = await saveDictationSettings(
          tx,
          core,
          gateway,
          req.body,
          auth,
          health,
        );
        if (changed.length > 0 || keyChanged) {
          await core.audit.record(tx, {
            action: "dictation.settings_updated",
            resourceType: "dictation_settings",
            resourceId: auth.organizationId,
            sessionId: auth.sessionId,
            metadata: { changed, keyChanged },
          });
        }
        return view;
      });
    },
  );

  /** The caller's dictation right now (the caller already holds `dictation.use`). */
  async function myDictation(tx: Tx, userId: string): Promise<MyDictation> {
    const row = await loadDictationSettingsRow(tx);
    const choice = dictationChoice(row, core.env, await gateway.transcriptionModelsKeys(tx));
    const language = await loadDictationLanguage(tx, userId);
    const orgDefaultLanguage = (row?.defaultLanguage ?? DEFAULT_DICTATION_LANGUAGE) as DictationLanguageCode;
    // Review IN-05: the self-hosted engine counts only while it answers (the cached 30 s probe), so nobody records
    // into an engine that is down.
    const engineUp = choice?.engine !== "self_hosted" || (await health.reachable());
    return {
      available: choice !== null && engineUp,
      engine: choice?.engine ?? null,
      language,
      effectiveLanguage: language ?? orgDefaultLanguage,
      orgDefaultLanguage,
      dailyMinutesCap: row?.dailyMinutesCap ?? DEFAULT_DICTATION_DAILY_MINUTES,
      secondsUsedToday: Math.floor((await msUsedToday(tx, userId)) / 1000),
      maxSeconds: DICTATION_MAX_MS / 1000,
    };
  }

  app.get(
    "/me/dictation",
    {
      config: { authz: "user" },
      onRequest: core.identity.requireUser,
      schema: { tags, response: { 200: MyDictation } },
    },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        await perms.assertCan(req, tx, "dictation.use", orgResource());
        return myDictation(tx, authOf(req).userId);
      }),
  );

  app.put(
    "/me/dictation-preferences",
    {
      config: { authz: "user" },
      onRequest: core.identity.requireUser,
      schema: { tags, body: UpdateMyDictationPreferencesRequest, response: { 200: MyDictation } },
    },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        await perms.assertCan(req, tx, "dictation.use", orgResource());
        await saveDictationLanguage(tx, req.body.language);
        return myDictation(tx, authOf(req).userId);
      }),
  );
}
