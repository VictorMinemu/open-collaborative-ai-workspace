import {
  type AppearanceChoice,
  AppearanceUpdate,
  CompanyAppearance,
  EMPTY_APPEARANCE,
  AppearanceChoice as Schema,
} from "@ocw/contracts";
import { organizationAppearance, type Tx, tenantOf } from "@ocw/db";
import { type App, type Core, tenant } from "../../core";
import type { PermissionService } from "./permissions/service";

/**
 * ADR-0163: how the app looks by default for everyone in the company. Every member receives it with `GET /me`; only
 * who holds `rule.manage` (admins, never delegated) changes it, audited with the names of the values that moved. A
 * person's own choice always wins over it.
 */
export async function companyAppearance(tx: Tx): Promise<AppearanceChoice> {
  const [row] = await tx
    .select({
      theme: organizationAppearance.theme,
      accent: organizationAppearance.accent,
      font: organizationAppearance.font,
      textSize: organizationAppearance.textSize,
      chatStyle: organizationAppearance.chatStyle,
      clock: organizationAppearance.clock,
    })
    .from(organizationAppearance)
    .limit(1);
  return row ? Schema.parse(row) : { ...EMPTY_APPEARANCE };
}

export function registerAppearanceRoutes(app: App, core: Core, perms: PermissionService): void {
  const tags = ["organization"];
  const preHandler = [core.identity.requireUser, perms.requirePermission("rule.manage")];

  app.get(
    "/organization/appearance",
    { config: { authz: "user" }, preHandler, schema: { tags, response: { 200: CompanyAppearance } } },
    async (req) => core.db.withTenant(tenant(req), (tx) => companyAppearance(tx)),
  );

  app.put(
    "/organization/appearance",
    {
      config: { authz: "user" },
      preHandler,
      schema: { tags, body: AppearanceUpdate, response: { 200: CompanyAppearance } },
    },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        const before = await companyAppearance(tx);
        const after = { ...before, ...req.body };
        const changed = (Object.keys(after) as (keyof AppearanceChoice)[])
          .filter((key) => after[key] !== before[key])
          .sort();
        if (changed.length === 0) return before;
        const { organizationId } = tenantOf(tx);
        const set = { ...req.body, updatedAt: new Date().toISOString() };
        await tx
          .insert(organizationAppearance)
          .values({ organizationId, ...set })
          .onConflictDoUpdate({ target: organizationAppearance.organizationId, set });
        await core.audit.record(tx, {
          action: "organization.appearance_updated",
          resourceType: "organization",
          resourceId: organizationId,
          metadata: { changed },
        });
        return companyAppearance(tx);
      }),
  );
}
