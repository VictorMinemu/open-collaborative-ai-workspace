import {
  CreateSignInProfile,
  IdParams,
  RemoveSignInProfile,
  ReplaceSignInProfile,
  ShareSignInProfile,
  SignInProfileSaved,
  SignInProfiles,
} from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import type { FastifyRequest } from "fastify";
import { type App, tenant } from "../../core";
import { privatePerson } from "../identity";
import { userResource } from "../organization";
import { registerPrivateRequestRoutes } from "./private-request";
import { registerProfileOperations } from "./profile-operation";
import { changeSignInProfile, createSignInProfile, listSignInProfiles } from "./profiles";
import type { BrowserRouteDeps } from "./routes";

export function registerProfileRoutes(app: App, deps: BrowserRouteDeps) {
  const { core, client, perms } = deps;
  registerPrivateRequestRoutes(app, deps);
  registerProfileOperations(app, deps);
  const route = {
    config: { authz: "user" as const },
    preHandler: [core.identity.requireUser],
    bodyLimit: 32 * 1024,
  };
  const tags = ["browser"];
  const root = "/browser/sign-ins";
  const response = { 200: SignInProfileSaved };
  async function owner<T>(req: FastifyRequest, fn: (tx: Tx) => Promise<T>) {
    const { userId } = await privatePerson(core, req);
    return core.db.withTenant(tenant(req), async (tx) => {
      await perms.assertCan(req, tx, "account.manage", userResource(userId, userId));
      return fn(tx);
    });
  }
  app.get(root, { ...route, schema: { tags, response: { 200: SignInProfiles } } }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    return owner(req, (tx) => listSignInProfiles(tx, core));
  });
  app.post(
    root,
    { ...route, schema: { tags, body: CreateSignInProfile, response: { 201: SignInProfileSaved } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const saved = await owner(req, (tx) => createSignInProfile(core, tx, req, req.body));
      return reply.code(201).send(saved);
    },
  );
  app.put(
    `${root}/:id`,
    { ...route, schema: { tags, params: IdParams, body: ReplaceSignInProfile, response } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return owner(req, (tx) =>
        changeSignInProfile(core, tx, req, client, req.params.id, { intent: "replace", input: req.body }),
      );
    },
  );
  app.post(
    `${root}/:id/share`,
    { ...route, schema: { tags, params: IdParams, body: ShareSignInProfile, response } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return owner(req, (tx) =>
        changeSignInProfile(core, tx, req, client, req.params.id, { intent: "share", input: req.body }),
      );
    },
  );
  app.post(
    `${root}/:id/remove`,
    { ...route, schema: { tags, params: IdParams, body: RemoveSignInProfile, response } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return owner(req, (tx) =>
        changeSignInProfile(core, tx, req, client, req.params.id, { intent: "remove", input: req.body }),
      );
    },
  );
}
