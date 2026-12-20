import {
  PrivateMailboxChoices,
  PrivateMailIntent,
  PrivateSignInCommand,
  PrivateSignInOutcome,
  privateSignInAction,
} from "@ocw/contracts";
import { signinPrivateHolds as holds } from "@ocw/db";
import { eq } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { type App, tenant } from "../../core";
import { privatePerson, withPrivateSession } from "../identity";
import { privateBrowserStep } from "../sandbox";
import {
  brokerIntent,
  currentTab,
  failPrivateOperation,
  lockedOperation,
  privateRoot,
  privateUnavailable,
} from "./private-request";
import type { BrowserRouteDeps } from "./routes";

async function authorizeMail(
  deps: BrowserRouteDeps,
  req: FastifyRequest,
  input: PrivateMailIntent,
): Promise<PrivateSignInOutcome> {
  const { core, mail } = deps,
    { operation, mailboxId, binding } = input;
  if (!mail) throw privateUnavailable();
  const reservation = await withPrivateSession(core, req, (confirm) =>
    core.db.withTenant(tenant(req), async (tx) => {
      const facts = await lockedOperation(tx, deps, req, operation);
      if (facts.hold.state !== "mail") throw privateUnavailable();
      await confirm(await privateSignInAction(operation, "mail", mailboxId, binding));
      // The suppressing receipt and the owner's choice commit before the
      // application is allowed to initiate a single private delivery.
      await mail.reserve(tx, facts, input);
      await tx.update(holds).set({ state: "checking_mail" }).where(eq(holds.id, facts.hold.id));
      await core.audit.record(tx, {
        action: "signin_private.mail_reserved",
        resourceType: "mailbox",
        resourceId: mailboxId,
        agentId: facts.hold.agentId,
        metadata: { requestId: facts.request.id },
      });
      return brokerIntent(facts, "mail");
    }),
  );
  try {
    if (!(await privateBrowserStep(deps.client, reservation))) throw privateUnavailable();
    return await withPrivateSession(core, req, () =>
      core.db.withTenant(tenant(req), async (tx) => {
        const { hold } = await lockedOperation(tx, deps, req, operation);
        if (hold.state !== "checking_mail" || hold.mailAt) throw privateUnavailable();
        return { status: "waiting_mail" as const };
      }),
    );
  } catch {
    await failPrivateOperation(deps, req, operation);
    return { status: "manual" };
  }
}
async function verifyMail(
  deps: BrowserRouteDeps,
  req: FastifyRequest,
  input: PrivateMailIntent,
): Promise<PrivateSignInOutcome> {
  const { core, mail } = deps,
    { operation } = input;
  if (!mail) throw privateUnavailable();
  await privatePerson(core, req);
  if (!currentTab(deps, req, operation).active(operation.generation)) throw privateUnavailable();
  const claim = await withPrivateSession(core, req, () =>
    core.db.withTenant(tenant(req), async (tx) => {
      const facts = await lockedOperation(tx, deps, req, operation);
      if (facts.hold.state !== "checking_mail" || facts.hold.mailAt) throw privateUnavailable();
      const claim = await mail.claim(tx, facts, input);
      await tx
        .update(holds)
        .set({ mailAt: new Date(facts.now).toISOString() })
        .where(eq(holds.id, facts.hold.id));
      return claim;
    }),
  );
  try {
    if (!currentTab(deps, req, operation).active(operation.generation)) throw privateUnavailable();
    const result = await claim.read();
    if (!result) throw privateUnavailable();
    return await withPrivateSession(core, req, () =>
      core.db.withTenant(tenant(req), async (tx) => {
        const facts = await lockedOperation(tx, deps, req, operation);
        await mail.complete(tx, facts, input, claim.claimId, result);
        if (!facts.tab.active(operation.generation) || Date.parse(facts.hold.expiresAt) <= Date.now())
          throw privateUnavailable();
        await tx.update(holds).set({ state: "ready" }).where(eq(holds.id, facts.hold.id));
        return { status: "ready" as const };
      }),
    );
  } catch {
    await core.db.withTenant(tenant(req), (tx) => mail.failed(tx, claim.claimId));
    await failPrivateOperation(deps, req, operation);
    return { status: "manual" };
  }
}
export function registerPrivateMail(app: App, deps: BrowserRouteDeps) {
  const route = {
    config: { authz: "user" as const },
    preHandler: [deps.core.identity.requireUser],
    bodyLimit: 4096,
  };
  const tags = ["browser"];
  app.post(
    `${privateRoot}/mailboxes`,
    { ...route, schema: { tags, body: PrivateSignInCommand, response: { 200: PrivateMailboxChoices } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const { core, mail } = deps;
      await privatePerson(core, req);
      if (!mail) throw privateUnavailable();
      return core.db.withTenant(tenant(req), async (tx) =>
        mail.options(tx, await lockedOperation(tx, deps, req, req.body)),
      );
    },
  );
  for (const intent of ["mail", "verify-mail"] as const)
    app.post(
      `${privateRoot}/${intent}`,
      { ...route, schema: { tags, body: PrivateMailIntent, response: { 200: PrivateSignInOutcome } } },
      async (req, reply) => {
        reply.header("cache-control", "no-store");
        return (intent === "mail" ? authorizeMail : verifyMail)(deps, req, req.body);
      },
    );
}
