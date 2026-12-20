import { randomUUID } from "node:crypto";
import {
  BROWSER_LIMITS,
  PrivateSignInCommand,
  PrivateSignInFactor,
  PrivateSignInHeld,
  PrivateSignInOutcome,
  privateSignInAction,
} from "@ocw/contracts";
import {
  signinPrivateHolds as holds,
  browserContexts as pages,
  browserSigninRequests as requests,
  type Tx,
} from "@ocw/db";
import { and, eq, isNull } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { type App, tenant } from "../../core";
import { privatePerson, withPrivateSession } from "../identity";
import { privateBrowserStep } from "../sandbox";
import { contextFor } from "./contexts";
import {
  brokerIntent,
  currentTab,
  failPrivateOperation,
  lockedOperation,
  privateRoot,
  privateUnavailable,
} from "./private-request";
import { endPrivatePage } from "./private-teardown";
import { registerPrivateMail } from "./profile-mail";
import { verifyHeldService } from "./profile-seal";
import type { BrowserRouteDeps } from "./routes";
import { privateSessionState, sealSession } from "./sessions";
import { announceSignIn } from "./signin";

type Facts = Awaited<ReturnType<typeof lockedOperation>>;
type Stage = Facts["hold"]["state"];
type Action = "continue" | "return" | "keep" | "factor";
const busy = {
  factor: "checking_factor",
  continue: "verifying",
  return: "returning",
  keep: "renewing",
} as const;
const renewable = new Set<Stage>(["private", "ready", "factor", "mail"]);

async function transition(tx: Tx, facts: Facts, state: Stage) {
  const [row] = await tx
    .update(holds)
    .set({ state })
    .where(and(eq(holds.id, facts.hold.id), eq(holds.state, facts.hold.state), isNull(holds.closedAt)))
    .returning();
  if (!row) throw privateUnavailable();
  return row;
}

/** The reservation is single-flight. The database lock does not span broker
 * calls. Only its owner can proceed, and a stale command cannot consume or
 * cancel a different step. */
async function begin(
  deps: BrowserRouteDeps,
  req: FastifyRequest,
  input: PrivateSignInCommand,
  action: Action,
) {
  const { core } = deps;
  await privatePerson(core, req);
  const tab = currentTab(deps, req, input);
  if (!tab.active(input.generation)) throw privateUnavailable();
  let stale = false;
  try {
    return await withPrivateSession(core, req, (confirm) =>
      core.db.withTenant(tenant(req), async (tx) => {
        stale = true;
        const facts = await lockedOperation(tx, deps, req, input);
        stale = false;
        const previous = facts.hold.state;
        if (
          (action === "continue" && previous !== "private") ||
          (action === "factor" && (previous !== "factor" || facts.hold.factorAt !== null)) ||
          (action === "return" && previous !== "ready") ||
          (action === "keep" && !renewable.has(previous))
        )
          throw privateUnavailable();
        if (action === "continue") await confirm(await privateSignInAction(input, "use"));
        if (action === "factor") await confirm(await privateSignInAction(input, "factor"));
        const hold = await transition(tx, facts, busy[action]);
        const deadline =
          action === "keep"
            ? Math.min(
                facts.now + 120000,
                Date.parse(facts.request.expiresAt),
                Date.parse(facts.profile.expiresAt),
              )
            : Date.parse(hold.expiresAt);
        if (!tab.active(hold.generation) || deadline <= Date.now()) throw privateUnavailable();
        await core.audit.record(tx, {
          action: `signin_private.${action}`,
          resourceType: "browser_context",
          resourceId: input.contextId,
          agentId: hold.agentId,
          metadata: { requestId: hold.requestId },
        });
        return {
          previous,
          service: facts.service,
          hold: { ...hold, expiresAt: new Date(deadline).toISOString() },
        };
      }),
    );
  } catch (error) {
    if (stale) await failPrivateOperation(deps, req, input);
    throw error;
  }
}
function finish<T>(
  deps: BrowserRouteDeps,
  req: FastifyRequest,
  input: PrivateSignInCommand,
  action: Action,
  run: (tx: Tx, facts: Facts) => Promise<T>,
) {
  return withPrivateSession(deps.core, req, () =>
    deps.core.db.withTenant(tenant(req), async (tx) => {
      const facts = await lockedOperation(tx, deps, req, input);
      if (facts.hold.state !== busy[action]) throw privateUnavailable();
      return run(tx, facts);
    }),
  );
}

async function renew(
  deps: BrowserRouteDeps,
  req: FastifyRequest,
  input: PrivateSignInCommand,
): Promise<PrivateSignInHeld> {
  const init = await begin(deps, req, input, "keep");
  try {
    if (!(await privateBrowserStep(deps.client, brokerIntent(init, "keep")))) throw privateUnavailable();
    return await finish(deps, req, input, "keep", async (tx, facts) => {
      const expiresAt = init.hold.expiresAt;
      if (
        Date.parse(expiresAt) >
        Math.min(Date.parse(facts.request.expiresAt), Date.parse(facts.profile.expiresAt))
      )
        throw privateUnavailable();
      await tx.update(holds).set({ state: init.previous, expiresAt }).where(eq(holds.id, facts.hold.id));
      await tx.update(pages).set({ leaseExpiresAt: expiresAt }).where(eq(pages.id, facts.ctx.id));
      facts.tab.renew(Date.parse(expiresAt));
      return { status: "private" as const, generation: input.generation, expiresAt };
    });
  } catch {
    await failPrivateOperation(deps, req, input);
    throw privateUnavailable();
  }
}

/** A person explicitly returns the clean service session. The protected page
 * never supplies storage state, gets resumed or receives ordinary input. */
async function handBack(
  deps: BrowserRouteDeps,
  req: FastifyRequest,
  input: PrivateSignInCommand,
  init: Awaited<ReturnType<typeof begin>>,
) {
  const { client, core } = deps;
  const contextId = randomUUID();
  const target = { orgId: init.hold.organizationId, agentId: init.hold.agentId };
  if (!client) throw privateUnavailable();
  const { kept, host } = await finish(deps, req, input, "return", async (_tx, facts) => {
    // The only reviewed handler is the isolated synthetic service. Its fresh
    // cookie is scoped to a single, locked, blank context under the requester.
    const host = facts.request.host;
    const state = privateSessionState(
      JSON.stringify({
        cookies: [
          {
            name: "__Host-ocw-fixture",
            domain: host,
            path: "/",
            value: randomUUID(),
            secure: true,
            httpOnly: true,
            sameSite: "Strict",
            expires: Math.floor(Math.min(facts.now + 3600000, Date.parse(facts.profile.expiresAt)) / 1000),
          },
        ],
        origins: [],
      }),
      host,
    );
    if (!state) throw privateUnavailable();
    return { kept: state, host };
  });
  try {
    await client.call(
      "contextOpen",
      {
        contextId,
        target,
        memberId: init.hold.userId,
        siteLock: host,
        storageState: kept.state,
        viewport: { width: BROWSER_LIMITS.expandedWidth, height: BROWSER_LIMITS.expandedHeight },
      },
      { timeoutMs: 5500 },
    );
    return await finish(deps, req, input, "return", async (tx, facts) => {
      const { hold, request, turn, profile } = facts;
      const session = await sealSession(tx, core, {
        userId: hold.userId,
        agentId: hold.agentId,
        siteKey: host,
        contextId,
        kept,
        profile,
      });
      const now = new Date(facts.now).toISOString();
      await tx.update(holds).set({ state: "closed", closedAt: now }).where(eq(holds.id, hold.id));
      await tx
        .update(requests)
        .set({
          status: "signed_in",
          sessionId: session.sessionId,
          sessionExpiresAt: session.expiresAt,
          decidedAt: now,
        })
        .where(eq(requests.id, request.id));
      if (!(await endPrivatePage(tx, core, client, input.contextId, input.generation, true)))
        throw privateUnavailable();
      const clean = await contextFor(tx, {
        turn,
        host,
        secure: true,
        provisionalId: contextId,
        session: { id: session.sessionId, siteKey: host },
      });
      if (
        !clean?.created ||
        clean.context.id !== contextId ||
        !facts.tab.active(hold.generation) ||
        Date.parse(hold.expiresAt) <= Date.now()
      )
        throw privateUnavailable();
      await announceSignIn(tx, core, request, session, true);
      return { status: "complete" as const };
    });
  } catch {
    await client.call("contextClose", { contextId, target }, { timeoutMs: 5000 }).catch(() => {});
    throw privateUnavailable();
  }
}
export async function confirmProfileOperation(
  deps: BrowserRouteDeps,
  req: FastifyRequest,
  input: PrivateSignInCommand,
  action: "continue" | "return" | "factor",
  answer?: string,
): Promise<PrivateSignInOutcome> {
  const operation = await begin(deps, req, input, action);
  try {
    const intent = action === "continue" ? "sign_in" : action === "factor" ? "factor" : "hand_back";
    if (!(await privateBrowserStep(deps.client, brokerIntent(operation, intent)))) throw privateUnavailable();
    if (action === "return") return await handBack(deps, req, input, operation);
    const status = await finish(deps, req, input, action, async (tx, facts) => {
      const result = await verifyHeldService(deps.core, tx, facts.hold, answer);
      if (
        result === "manual" ||
        !facts.tab.active(input.generation) ||
        Date.parse(facts.hold.expiresAt) <= Date.now()
      )
        throw privateUnavailable();
      await transition(tx, facts, result);
      if (action === "factor")
        await tx
          .update(holds)
          .set({ factorAt: new Date(facts.now).toISOString() })
          .where(eq(holds.id, facts.hold.id));
      return result;
    });
    return { status };
  } catch {
    await failPrivateOperation(deps, req, input);
    return { status: "manual" };
  }
}
export function registerProfileOperations(app: App, deps: BrowserRouteDeps) {
  registerPrivateMail(app, deps);
  const route = {
    config: { authz: "user" as const },
    preHandler: [deps.core.identity.requireUser],
    bodyLimit: 4096,
  };
  const schema = { tags: ["browser"], body: PrivateSignInCommand };
  app.post(
    `${privateRoot}/factor`,
    { ...route, schema: { ...schema, body: PrivateSignInFactor, response: { 200: PrivateSignInOutcome } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return confirmProfileOperation(deps, req, req.body.operation, "factor", req.body.answer);
    },
  );
  for (const intent of ["continue", "return"] as const)
    app.post(
      `${privateRoot}/${intent}`,
      { ...route, schema: { ...schema, response: { 200: PrivateSignInOutcome } } },
      async (req, reply) => {
        reply.header("cache-control", "no-store");
        return confirmProfileOperation(deps, req, req.body, intent);
      },
    );
  app.post(
    `${privateRoot}/keep`,
    { ...route, schema: { ...schema, response: { 200: PrivateSignInHeld } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return renew(deps, req, req.body);
    },
  );
}
