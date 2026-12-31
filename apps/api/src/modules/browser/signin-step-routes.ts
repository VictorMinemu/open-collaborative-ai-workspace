import { BrowserSignInAnswer, BrowserSignInView, Id } from "@ocw/contracts";
import { z } from "zod";
import { type App, tenant } from "../../core";
import { HttpError } from "../../lib/errors";
import { privatePerson } from "../identity";
import { userResource } from "../organization";
import type { BrowserRouteDeps } from "./routes";
import { answerStep, viewOf, watchCard } from "./signin-steps";

/**
 * The sign-in card's own step (ADR-0152), for the person it asks only: anyone else, an admin included, gets the same 404
 * as for a card that does not exist. Read apart from the card because every reader of the conversation gets the card.
 * An answer carries passwords and codes: the browser's own signed-in session only, never an API token or an
 * impersonated one; no request body is logged, and nothing of it is ever in a response.
 */
export function registerSignInStepRoutes(app: App, deps: BrowserRouteDeps) {
  const { core, client, perms } = deps;
  const route = {
    config: { authz: "user" as const },
    preHandler: [core.identity.requireUser],
    bodyLimit: 64 * 1024,
  };
  const tags = ["browser"];
  const path = "/browser/sign-in-requests/:messageId";
  const params = z.object({ messageId: Id });
  const response = { 200: BrowserSignInView };

  app.get(path, { ...route, schema: { tags, params, response } }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    const { userId, organizationId } = await privatePerson(core, req);
    const view = await core.db.withTenant(tenant(req), async (tx) => {
      await perms.assertCan(req, tx, "account.manage", userResource(userId, userId));
      return viewOf(tx, { messageId: req.params.messageId, userId });
    });
    // The card looks every few seconds: a wait that began in the live view, or before this instance did, goes on.
    if (view.step?.kind === "approval")
      await watchCard({ core, client }, { organizationId, userId }, req.params.messageId);
    return view;
  });

  app.post(
    path,
    { ...route, schema: { tags, params, body: BrowserSignInAnswer, response } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const { userId, organizationId } = await privatePerson(core, req);
      await core.db.withTenant(tenant(req), (tx) =>
        perms.assertCan(req, tx, "account.manage", userResource(userId, userId)),
      );
      return answerStep(
        { core, client },
        { organizationId, userId },
        { messageId: req.params.messageId, answer: req.body },
      ).catch((err) => {
        // Why a tap did nothing: the refusal's own code and the card, never a word of the answer or of the page.
        if (err instanceof HttpError)
          req.log.info({ messageId: req.params.messageId, code: err.code }, "sign-in step refused");
        throw err;
      });
    },
  );
}
