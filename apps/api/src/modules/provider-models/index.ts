import { ModelCheck, ProviderParams, UpdateModelCheckRequest } from "@ocw/contracts";
import { type ApiModule, authOf, type Core, tenant } from "../../core";
import { notFound } from "../../lib/errors";
import { createPermissionService } from "../organization";
import { checkOrganization, type ModelCheckPorts, registerModelCheckJobs } from "./check";
import { isCheckedProvider, loadLists, lockList, saveList, toModelCheck } from "./store";

export { cellModelInfo } from "./cell-info";
export { applySubscriptionModels, type ModelCheckPorts, queueModelCheck } from "./check";
export {
  claudePoolModelIds,
  type KnownModels,
  loadKnownModels,
  loadLists,
  lockListOf,
  modelFactsOf,
  readsImages,
  recordChoice,
  toModelCheck,
} from "./store";

/**
 * provider-models module (ADR-0187): what models each connected provider has, checked every day. It reads lists only and
 * offers what is new; nobody's model changes because of it.
 */
export function createProviderModelsModule(core: Core, ports: ModelCheckPorts): ApiModule {
  const perms = createPermissionService(core);
  const guard = {
    config: {
      authz: "user" as const,
      rateLimit: { max: 10, timeWindow: "1 minute" },
    },
    preHandler: [core.identity.requireUser, perms.requirePermission("provider.manage")],
  };
  const schema = { tags: ["agent"], params: ProviderParams, response: { 200: ModelCheck } };
  const checkedOf = (provider: string) => {
    if (!isCheckedProvider(provider))
      throw notFound("This provider's models are added by hand", "not_checked");
    return provider;
  };

  return {
    name: "provider-models",
    register(app) {
      registerModelCheckJobs(core, ports);

      // "Check now": the same check as every day, for one provider.
      app.post("/model-providers/:provider/check", { ...guard, schema }, async (req) => {
        const provider = checkedOf(req.params.provider);
        const { organizationId } = authOf(req);
        await checkOrganization(core, ports, organizationId, { only: provider });
        return core.db.withTenant(tenant(req), async (tx) => {
          const row = (await loadLists(tx)).get(provider);
          if (!row) throw notFound("Provider not configured");
          return toModelCheck(row);
        });
      });

      app.patch(
        "/model-providers/:provider/check",
        { ...guard, schema: { ...schema, body: UpdateModelCheckRequest } },
        async (req) => {
          const provider = checkedOf(req.params.provider);
          return core.db.withTenant(tenant(req), async (tx) => {
            const before = await lockList(tx, provider);
            if (!before) throw notFound("Provider not configured");
            const { autoAdd } = req.body;
            if (before.autoAdd !== autoAdd) {
              await saveList(tx, provider, { autoAdd });
              await core.audit.record(tx, {
                action: "model_provider.auto_add_changed",
                resourceType: "model_provider",
                resourceId: null,
                sessionId: authOf(req).sessionId,
                metadata: { provider, autoAdd },
              });
            }
            return toModelCheck({ ...before, autoAdd });
          });
        },
      );
    },
  };
}
