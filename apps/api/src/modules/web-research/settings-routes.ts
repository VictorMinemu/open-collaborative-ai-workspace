import { WebResearchSettingsPatch, WebResearchSettingsView } from "@ocw/contracts";
import { type App, authOf, type Core, tenant } from "../../core";
import { badRequest, HttpError } from "../../lib/errors";
import type { PermissionService } from "../organization";
import { saveWebResearchSettings, settingsView } from "./settings";

export function registerWebResearchSettingsRoutes(app: App, core: Core, perms: PermissionService) {
  const manage = {
    config: { authz: "user" as const },
    onRequest: core.identity.requireUser,
    preHandler: perms.requirePermission("bot.manage"),
  };
  const response = { 200: WebResearchSettingsView };
  app.get(
    "/web-research/settings",
    { ...manage, schema: { tags: ["web-research"], response } },
    async (req) => core.db.withTenant(tenant(req), (tx) => settingsView(tx, core)),
  );
  app.patch(
    "/web-research/settings",
    { ...manage, schema: { tags: ["web-research"], response } },
    async (req) => {
      const parsed = WebResearchSettingsPatch.safeParse(req.body);
      if (!parsed.success) {
        if (
          parsed.error.issues.some((issue) => issue.code === "too_big" && issue.path[0] === "researchLimits")
        )
          throw new HttpError(
            422,
            "limit_above_max",
            "Choose limits at or below the maximum for each depth.",
          );
        throw badRequest("Invalid web search settings.", "validation_error");
      }
      const patch = parsed.data;
      const { organizationId, sessionId, userId } = authOf(req);
      return core.db.withTenant(tenant(req), async (tx) => {
        await saveWebResearchSettings(tx, core.env, patch, userId);
        const changed = (["providers", "firstEngine", "researchLimits"] as const).filter(
          (field) => patch[field] !== undefined,
        );
        await core.audit.record(tx, {
          action: "web_research.settings_update",
          resourceType: "web_research_settings",
          resourceId: organizationId,
          sessionId,
          metadata: { providers: Object.keys(patch.providers ?? {}), changed },
        });
        return settingsView(tx, core);
      });
    },
  );
}
