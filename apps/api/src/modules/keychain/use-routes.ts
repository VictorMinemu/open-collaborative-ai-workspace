import { IdParams, KeyUseDecision, KeyUses, KeyUsesQuery, Ok } from "@ocw/contracts";
import { z } from "zod";
import { type App, type Core, tenant } from "../../core";
import { privatePerson } from "../identity";
import { type PermissionService, userResource } from "../organization";
import { decideKeyUse, listKeyUses, revokeKeyUse } from "./key-use";
import type { KeychainDeps } from "./routes";

export function registerKeyUseRoutes(app: App, core: Core, perms: PermissionService, deps: KeychainDeps) {
  const user = { config: { authz: "user" as const }, preHandler: [core.identity.requireUser] };
  const tags = ["keychain"];
  app.get(
    "/keychain/uses",
    { ...user, schema: { tags, querystring: KeyUsesQuery, response: { 200: KeyUses } } },
    async (req) => {
      const { userId } = await privatePerson(core, req);
      return core.db.withTenant(tenant(req), async (tx) => {
        await perms.assertCan(req, tx, "account.manage", userResource(userId, userId));
        return listKeyUses(tx, core, req.query.cursor);
      });
    },
  );
  app.post(
    "/keychain/uses/:id/decision",
    { ...user, schema: { tags, params: IdParams, body: KeyUseDecision, response: { 200: Ok } } },
    async (req) => {
      const { userId } = await privatePerson(core, req);
      await core.db.withTenant(tenant(req), async (tx) => {
        await perms.assertCan(req, tx, "account.manage", userResource(userId, userId));
        const id = await decideKeyUse(tx, core, req, req.params.id, req.body);
        if (id && deps.resumeKeyUse) await deps.resumeKeyUse(tx, id);
      });
      return { ok: true as const };
    },
  );
  app.post(
    "/keychain/uses/grants/:id/revoke",
    { ...user, schema: { tags, params: IdParams, body: z.strictObject({}), response: { 200: Ok } } },
    async (req) => {
      const { userId } = await privatePerson(core, req);
      await core.db.withTenant(tenant(req), async (tx) => {
        await perms.assertCan(req, tx, "account.manage", userResource(userId, userId));
        await revokeKeyUse(tx, core, req.params.id);
      });
      return { ok: true as const };
    },
  );
}
