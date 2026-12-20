import {
  WORK_SESSION_GRAINS as G,
  Id,
  PostArtifactResultRequest,
  PostArtifactResultResponse,
  SessionArtifactGrantRequest,
  SessionArtifactLink,
  SessionArtifactLinkRequest,
  SessionArtifactList,
  SessionArtifactPublishPayload,
  SessionArtifactPublishRequest,
  SessionArtifactRedeemQuery,
  SessionArtifactRevokeRequest,
  SessionArtifactShare,
  SessionArtifactTransferStatus,
} from "@ocw/contracts";
import {
  sessionArtifacts,
  type Tx,
  tenantOf,
  sessionArtifactTransfers as transfers,
  workSessions,
} from "@ocw/db";
import { and, eq, sql } from "drizzle-orm";
import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { markDecided } from "../../authz";
import { type App, type Core, tenant } from "../../core";
import { badRequest, conflict, HttpError, notFound } from "../../lib/errors";
import { reserveSessionArtifact } from "../artifact";
import { decidePermission, loadPrincipalFacts, loadRules } from "../organization";
import { artifactStoragePolicy, changeArtifactShare, listSessionArtifacts } from "./artifact-access";
import { issueArtifactLink } from "./artifact-links";
import { redeemSessionArtifact } from "./artifact-redemption";
import { postArtifactResult } from "./artifact-result";
import { resolveArtifactSelection } from "./artifact-selection";
import { sessionFacts } from "./facts";
import { visibilityView } from "./visibility";

export { artifactStoragePolicy } from "./artifact-access";

type Deps = Parameters<typeof resolveArtifactSelection>[0];
const unavailable = () => notFound("Session artifact unavailable");
const params = z.strictObject({ id: Id.toLowerCase() });

type ArtifactAction =
  | "request"
  | "status"
  | "list"
  | "grant"
  | "revoke"
  | "result"
  | "preview_link"
  | "download_link"
  | "link";

async function audit(
  tx: Tx,
  core: Core,
  id: string | undefined,
  operation: ArtifactAction,
  result: "success" | "denied" | "error",
  transferId?: string,
  artifactId?: string,
) {
  const [session] = id
    ? await tx.select({ deviceId: workSessions.deviceId }).from(workSessions).where(eq(workSessions.id, id))
    : [];
  await core.audit.record(tx, {
    action: `work_session.artifact_${operation}`,
    result,
    resourceType: artifactId ? "session_artifact" : "work_session",
    resourceId: artifactId ?? id ?? null,
    sessionId: id ?? null,
    deviceId: session?.deviceId ?? null,
    ...(transferId ? { metadata: { transferId } } : {}),
  });
}

// This response is never a read grant. RLS checks the publisher and published retention.
async function status(tx: Tx, id: string, transferId: string) {
  const { userId } = tenantOf(tx);
  if (!userId) throw unavailable();
  const [session] = await tx
    .select({ id: workSessions.id, createdBy: workSessions.createdBy, deviceId: workSessions.deviceId })
    .from(workSessions)
    .where(eq(workSessions.id, id));
  if (!session) throw unavailable();
  const who = await loadPrincipalFacts(tx, { kind: "user", userId });
  const facts = await sessionFacts(tx, userId, session);
  const rules = await loadRules(tx);
  if (who.deactivated || ![G.VIEW, G.FILES_VIEW].every((p) => decidePermission(who, facts, rules, p).allowed))
    throw unavailable();
  const [row] = await tx
    .select({
      state: transfers.status,
      error: transfers.failure,
      expires: transfers.expiresAt,
      live: sql<boolean>`least(${transfers.expiresAt},${transfers.retireAt})>clock_timestamp()`,
    })
    .from(transfers)
    .where(
      and(
        eq(transfers.id, transferId),
        eq(transfers.workSessionId, id),
        eq(transfers.actorId, userId),
        eq(transfers.commandId, transferId),
      ),
    );
  if (!row) throw unavailable();
  if (row.state === "failed" && row.error)
    return SessionArtifactTransferStatus.parse({ transferId, status: "failed", error: row.error });
  if (row.state === "pending")
    return SessionArtifactTransferStatus.parse(
      row.live
        ? { transferId, status: "pending", expiresAt: new Date(row.expires).toISOString() }
        : { transferId, status: "failed", error: "expired" },
    );
  if (row.state === "published") {
    const [publication] = await tx
      .select({ id: sessionArtifacts.id })
      .from(sessionArtifacts)
      .where(
        and(
          eq(sessionArtifacts.transferId, transferId),
          eq(sessionArtifacts.workSessionId, id),
          eq(sessionArtifacts.actorId, userId),
        ),
      );
    if (publication)
      return SessionArtifactTransferStatus.parse({
        transferId,
        status: "published",
        artifactId: publication.id,
      });
  }
  throw unavailable();
}

export function registerArtifactRoutes(app: App, deps: Deps) {
  const { core, hub, perms } = deps;
  const user = {
    config: { authz: "user" as const },
    preHandler: core.identity.requireUser,
    attachValidation: true,
    onRequest: async (_req: FastifyRequest, reply: FastifyReply) => {
      reply.header("Cache-Control", "private, no-store");
      reply.header("Referrer-Policy", "no-referrer");
    },
    errorHandler: (err: unknown) => {
      if ((err as { statusCode?: number }).statusCode === 400) throw badRequest("Check the request.");
      throw err;
    },
  };
  for (const operation of ["redeem", "validate"] as const) {
    app.get(
      `/work-artifacts/${operation}`,
      {
        ...user,
        exposeHeadRoute: false,
        schema: { hide: true, querystring: SessionArtifactRedeemQuery },
      },
      (req, reply) => redeemSessionArtifact(deps, req, reply, operation),
    );
  }
  const schema = { tags: ["work-session"], querystring: z.strictObject({}) };
  async function checked<T>(req: FastifyRequest, action: ArtifactAction, operation: () => Promise<T>) {
    try {
      if (req.validationError) throw badRequest("Check the request.");
      const result = await operation();
      markDecided(req);
      return result;
    } catch (err) {
      const { id, artifactId } =
        z.object({ id: Id, artifactId: Id.optional() }).safeParse(req.params).data ?? {};
      const failed = !(err instanceof HttpError) || err.statusCode >= 500;
      // A failed enqueue rolls back the reservation and every after-commit callback.
      // Record the refusal separately, even if PostgreSQL aborted that transaction.
      await core.db.withTenant(tenant(req), (tx) =>
        audit(tx, core, id, action, failed ? "error" : "denied", undefined, artifactId),
      );
      if (failed) throw unavailable();
      throw err;
    }
  }
  const artifactParams = params.extend({ artifactId: Id.toLowerCase() });
  app.get(
    "/work-sessions/:id/artifacts",
    {
      ...user,
      schema: {
        ...schema,
        params,
        querystring: z.strictObject({ sharing: z.literal("true").optional() }),
        response: { 200: SessionArtifactList },
      },
    },
    async (req) =>
      checked(req, "list", () =>
        core.db.withTenant(tenant(req), async (tx) => {
          const result = await listSessionArtifacts(
            tx,
            deps,
            req.params.id,
            req.query.sharing
              ? {
                  hub,
                  roster: async (session) => {
                    const view = await visibilityView(req, tx, perms, session);
                    return view.viewers.people.map((person) => person.userId);
                  },
                }
              : undefined,
          );
          await audit(tx, core, req.params.id, "list", "success");
          return result;
        }),
      ),
  );
  app.post(
    "/work-sessions/:id/artifacts/:artifactId/result",
    {
      ...user,
      bodyLimit: 1024,
      schema: {
        ...schema,
        params: artifactParams,
        body: PostArtifactResultRequest,
        response: { 200: PostArtifactResultResponse },
      },
    },
    async (req) =>
      checked(req, "result", () =>
        core.db.withTenant(tenant(req), async (tx) => {
          const { id, artifactId } = req.params;
          const { created, receipt } = await postArtifactResult(tx, deps, id, artifactId, req.body);
          if (created) await audit(tx, core, id, "result", "success", undefined, artifactId);
          return receipt;
        }),
      ),
  );
  app.post(
    "/work-sessions/:id/artifacts/:artifactId/links",
    {
      ...user,
      bodyLimit: 1024,
      schema: {
        ...schema,
        params: artifactParams,
        body: SessionArtifactLinkRequest,
        response: { 200: SessionArtifactLink },
      },
    },
    async (req) => {
      const operation =
        req.body?.action === "preview"
          ? "preview_link"
          : req.body?.action === "download"
            ? "download_link"
            : "link";
      return checked(req, operation, () =>
        core.db.withTenant(tenant(req), async (tx) => {
          const { id, artifactId } = req.params;
          const result = await issueArtifactLink(tx, deps, id, artifactId, req.body);
          await audit(tx, core, id, operation, "success", undefined, artifactId);
          return result;
        }),
      );
    },
  );
  app.post(
    "/work-sessions/:id/artifacts/:artifactId/shares",
    {
      ...user,
      bodyLimit: 1024,
      schema: {
        ...schema,
        params: artifactParams,
        body: SessionArtifactGrantRequest,
        response: { 200: SessionArtifactShare },
      },
    },
    async (req) =>
      checked(req, "grant", () =>
        core.db.withTenant(tenant(req), async (tx) => {
          const { id, artifactId } = req.params;
          const result = await changeArtifactShare(tx, deps, id, artifactId, req.body);
          await audit(tx, core, id, "grant", "success", undefined, artifactId);
          return result;
        }),
      ),
  );
  app.delete(
    "/work-sessions/:id/artifacts/:artifactId/shares",
    {
      ...user,
      bodyLimit: 1024,
      schema: {
        ...schema,
        params: artifactParams,
        body: SessionArtifactRevokeRequest,
        response: { 200: SessionArtifactShare },
      },
    },
    async (req) =>
      checked(req, "revoke", () =>
        core.db.withTenant(tenant(req), async (tx) => {
          const { id, artifactId } = req.params;
          const result = await changeArtifactShare(tx, deps, id, artifactId, req.body);
          await audit(tx, core, id, "revoke", "success", undefined, artifactId);
          return result;
        }),
      ),
  );
  app.post(
    "/work-sessions/:id/artifacts",
    {
      ...user,
      bodyLimit: 16384,
      schema: {
        ...schema,
        params,
        body: SessionArtifactPublishRequest,
        response: { 200: SessionArtifactTransferStatus, 202: SessionArtifactTransferStatus },
      },
    },
    async (req, reply) => {
      const controller = new AbortController();
      const cancel = () => controller.abort();
      reply.raw.once("close", cancel);
      try {
        const result = await checked(req, "request", async () => {
          const { id } = req.params;
          const actor = tenant(req);
          // Both transactions must see the policy that was confirmed by the publisher.
          // The second holds the policy read lock through reservation and enqueue.
          const reviewedPolicy = async (tx: Tx) => {
            const policy = await artifactStoragePolicy(tx, core, id);
            if (!policy) throw unavailable();
            if (policy.policyRevision !== req.body.policyRevision)
              throw conflict("Artifact policy changed.", "artifact_policy_changed");
            return policy;
          };
          const before = await core.db.withTenant(actor, async (tx) => {
            await reviewedPolicy(tx);
            const [scope] = await tx
              .select({ deviceId: workSessions.deviceId, projectId: workSessions.projectId })
              .from(workSessions)
              .where(eq(workSessions.id, id));
            const target = scope && (await hub.sessionFileTarget(tx, perms, { ...scope, sessionId: id }));
            return (
              target?.sessionArtifacts && target.checkoutGeneration === req.body.selection.checkoutGeneration
            );
          });
          if (!before) throw unavailable();
          const selection = await resolveArtifactSelection(deps, actor, id, req.body, {
            signal: controller.signal,
          });
          if (!selection) throw unavailable();
          return core.db.withTenant(actor, async (tx) => {
            const current = await reviewedPolicy(tx);
            if (controller.signal.aborted) throw unavailable();
            const { transfer, created } = await reserveSessionArtifact(tx, deps, selection, current);
            const { transferId } = transfer;
            if (created) {
              const payload = SessionArtifactPublishPayload.parse({
                sessionId: id,
                transferId,
                checkoutGeneration: selection.checkoutGeneration,
                selectionIdentity: selection.selection.identity,
                policyRevision: current.policyRevision,
                expiresAt: selection.selection.expiresAt,
              });
              const command = await hub.enqueue(tx, {
                id: transferId,
                kind: "session.artifact.publish",
                workSessionId: id,
                deviceId: selection.deviceId,
                payload,
              });
              if (
                command !== transferId ||
                !(await tx.execute(sql`select app.bind_session_artifact_command(${transferId}) as bound`))
                  .rows[0]?.bound
              )
                throw unavailable();
            }
            if (controller.signal.aborted) throw unavailable();
            await audit(tx, core, id, "request", "success", transferId);
            return transfer;
          });
        });
        return reply.code(result.status === "pending" ? 202 : 200).send(result);
      } finally {
        reply.raw.off("close", cancel);
      }
    },
  );
  app.get(
    "/work-sessions/:id/artifacts/transfers/:transferId",
    {
      ...user,
      schema: {
        ...schema,
        params: params.extend({ transferId: Id.toLowerCase() }),
        response: { 200: SessionArtifactTransferStatus },
      },
    },
    async (req) =>
      checked(req, "status", () =>
        core.db.withTenant(tenant(req), async (tx) => {
          const { id, transferId } = req.params;
          const result = await status(tx, id, transferId);
          await audit(tx, core, id, "status", "success", transferId);
          return result;
        }),
      ),
  );
}
