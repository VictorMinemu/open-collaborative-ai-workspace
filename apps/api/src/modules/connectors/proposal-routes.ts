import {
  ConnectorProposal,
  ConnectorProposalAdminList,
  ConnectorProposalAdminView,
  ConnectorProposalList,
  ConnectorProposalStatus,
  CreateConnectorProposalRequest,
  CreateMcpServerRequest,
  IdParams,
  McpServer,
  PROPOSAL_SENTENCES,
  ProposalApproveRequest,
  ProposalRefusalCode,
  ProposalRejectRequest,
  ProposalTestRequest,
  ProposalTestResponse,
} from "@ocw/contracts";
import { connectorProposals, type Tx } from "@ocw/db";
import { and, eq, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { markDecided } from "../../authz";
import { type App, authOf, type Core, tenant } from "../../core";
import { badRequest, conflict, HttpError, notFound } from "../../lib/errors";
import { type ApprovalService, actionHash } from "../approval";
import { audienceAtom, createMcpServer } from "../mcp";
import { orgResource, type PermissionService } from "../organization";
import { CONNECTOR_ADD, lockRequestRow, type ProposalRow, requestAgain, withProposer } from "./proposal-kind";
import { proposalRegistryClient, verifyProposalLabels } from "./proposal-source";
import { consumeTestRecord, runProposalTest } from "./proposal-test";
import {
  adminRow,
  adminViews,
  agentNameOf,
  createConnectorProposal,
  listMyProposals,
  listProposalsForAdmin,
  proposalView,
  rejectProposal,
  withdrawProposal,
} from "./proposals";

const tags = ["connectors"];
/** Proposals per member per minute (each one reaches the proposed server once, through discovery). */
const CREATE_PER_MINUTE = 10;
/** Tests and approvals per admin per minute, per route: they reach an admin-tested URL (not a port scanner). */
const ADMIN_PER_MINUTE = 10;

const proposalNotFound = () => notFound("Proposal not found", "proposal_not_found");
const refusal = (code: ProposalRefusalCode) => conflict(PROPOSAL_SENTENCES[code], code);

/** The admin view of one row (proposer and decider names). */
async function adminView(tx: Tx, p: ProposalRow): Promise<ConnectorProposalAdminView> {
  const [view] = await adminViews(tx, [p]);
  if (!view) throw new Error("admin view of a proposal returned nothing");
  return view;
}

/** A pending, unexpired proposal of the caller's organization, through the admin lens; 404 / 409 otherwise. */
async function pendingForAdmin(tx: Tx, id: string): Promise<ProposalRow> {
  const p = await adminRow(tx, id);
  if (!p) throw proposalNotFound();
  if (p.status !== "pending") throw refusal("already_decided");
  if (new Date(p.expiresAt).getTime() <= Date.now()) throw refusal("proposal_expired");
  return p;
}

/**
 * Phase 07.26 (D-27, D-28, D-47, D-51, D-58; AGS4-05): the proposal routes under `/api/v1`.
 *
 * - `POST /connector-proposals` (`connector.connect`): a member proposes a server by URL (from Settings; the offer
 *   card calls `createConnectorProposal` itself with its chat and agent).
 * - `GET /connector-proposals/:id`: decided in the handler: with `mcp.manage` (the resolver, per request) the admin
 *   view through the DEFINER lens; otherwise the proposer's own row (RLS); else 404.
 * - `POST /connector-proposals/:id/test` (`mcp.manage`): the pinned URL with the admin's settings (headers for that
 *   request only); a pass answers a test id valid 15 minutes.
 * - `POST /connector-proposals/:id/approve` (`mcp.manage`): consumes the fresh test id (a missing, foreign or used one
 *   is `test_stale`), creates the server with the proposal's URL (`url: row.url`; the body has none), stages it on the
 *   proposal and decides the `connector.add` request, all in one transaction (any refusal rolls the server back).
 * - `POST /connector-proposals/:id/reject` (`mcp.manage`): `rejectProposal`, with the optional reason (≤ 280).
 * - `GET /connector-proposals?status=` (`mcp.manage`): the organization's proposals through the DEFINER lens.
 * - the member's own list (under `/me`) and `POST /connector-proposals/:id/withdraw` (any member): the caller's own
 *   proposals; the proposer-only RLS decides (anyone else's is 404).
 *
 * Nothing here writes a note, a reason or a URL into a log line.
 */
export function registerProposalRoutes(
  app: App,
  core: Core,
  deps: { perms: PermissionService; approvals: ApprovalService },
): void {
  const { perms, approvals } = deps;
  const registry = proposalRegistryClient(core);
  /**
   * A rate-limited route counted per signed-in person after its permission (the 07.14 `limitedAdmin` shape). Each
   * route gets a COPY of the preHandler array: the rate-limit plugin appends its hook to the route's own array.
   */
  const limited = (bucket: string, permission: "connector.connect" | "mcp.manage" | null, max: number) => ({
    config: {
      authz: "user" as const,
      rateLimit: {
        max,
        timeWindow: "1 minute",
        hook: "preHandler" as const,
        keyGenerator: (r: FastifyRequest) => `${bucket}:${r.auth?.userId ?? r.ip}`,
      },
    },
    preHandler:
      permission === null
        ? [core.identity.requireUser]
        : [core.identity.requireUser, perms.requirePermission(permission)],
  });

  app.get(
    "/me/connector-proposals",
    {
      config: { authz: "user" as const },
      preHandler: [core.identity.requireUser],
      schema: { tags, response: { 200: ConnectorProposalList } },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return core.db.withTenant(tenant(req), async (tx) => {
        // The caller's own proposals: the proposer-only RLS of this session is the decision.
        markDecided(req);
        return listMyProposals(tx, authOf(req).userId);
      });
    },
  );

  app.post(
    "/connector-proposals/:id/withdraw",
    {
      ...limited("proposal-withdraw", null, CREATE_PER_MINUTE),
      logLevel: "info",
      schema: { tags, params: IdParams, response: { 200: ConnectorProposal } },
    },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        // The proposer lens decides: anyone else's proposal is not found.
        markDecided(req);
        return withdrawProposal(core, tx, { proposalId: req.params.id, userId: authOf(req).userId });
      }),
  );

  app.get(
    "/connector-proposals",
    {
      config: { authz: "user" as const },
      preHandler: [core.identity.requireUser, perms.requirePermission("mcp.manage")],
      schema: {
        tags,
        querystring: z.strictObject({ status: ConnectorProposalStatus.optional() }),
        response: { 200: ConnectorProposalAdminList },
      },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return core.db.withTenant(tenant(req), (tx) => listProposalsForAdmin(tx, { status: req.query.status }));
    },
  );

  app.post(
    "/connector-proposals/:id/reject",
    {
      ...limited("proposal-reject", "mcp.manage", ADMIN_PER_MINUTE),
      logLevel: "info",
      schema: {
        tags,
        params: IdParams,
        body: ProposalRejectRequest,
        response: { 200: ConnectorProposalAdminView },
      },
    },
    async (req) => {
      const auth = authOf(req);
      const view = await core.db.withTenant(tenant(req), async (tx) =>
        adminView(
          tx,
          await rejectProposal(core, tx, {
            proposalId: req.params.id,
            deciderUserId: auth.userId,
            reason: req.body.reason ?? null,
          }),
        ),
      );
      // Ids only: never the reason.
      req.log.info({ proposalId: view.id }, "connector proposal rejected");
      return view;
    },
  );

  app.post(
    "/connector-proposals",
    {
      ...limited("proposal-create", "connector.connect", CREATE_PER_MINUTE),
      logLevel: "info",
      schema: { tags, body: CreateConnectorProposalRequest, response: { 200: ConnectorProposal } },
    },
    async (req) => {
      const auth = authOf(req);
      const b = req.body;
      // The labels the admin will trust are checked against the URL first (outside the transaction: the registry is an
      // outbound call); the stored registry version is the record's.
      const { registryVersion } = await verifyProposalLabels(registry, b);
      return core.db.withTenant(tenant(req), (tx) =>
        createConnectorProposal(core, tx, {
          proposerUserId: auth.userId,
          url: b.url,
          note: b.note ?? null,
          source: b.source,
          ...(b.registryName !== undefined ? { registryName: b.registryName } : {}),
          ...(registryVersion !== undefined ? { registryVersion } : {}),
          ...(b.directoryId !== undefined ? { directoryId: b.directoryId } : {}),
          // The chat and agent a proposal came from are set only by the offer card (plan 28), which reads them from
          // its own turn: a typed id here would point a later Connect card at a conversation of the caller's choice.
        }),
      );
    },
  );

  app.get(
    "/connector-proposals/:id",
    {
      config: { authz: "user" as const },
      preHandler: [core.identity.requireUser],
      schema: {
        tags,
        params: IdParams,
        response: { 200: z.union([ConnectorProposalAdminView, ConnectorProposal]) },
      },
    },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        const id = req.params.id;
        const admin = await perms.can(req, tx, "mcp.manage", orgResource());
        markDecided(req);
        if (admin) {
          const p = await adminRow(tx, id);
          if (p) return adminView(tx, p);
        }
        // The proposer's own row (proposer-only RLS): anyone else reads nothing.
        const [own] = await tx
          .select()
          .from(connectorProposals)
          .where(
            and(eq(connectorProposals.id, id), eq(connectorProposals.proposerUserId, authOf(req).userId)),
          )
          .limit(1);
        if (!own) throw proposalNotFound();
        return proposalView(own, await agentNameOf(tx, own.agentId));
      }),
  );

  app.post(
    "/connector-proposals/:id/test",
    {
      ...limited("proposal-test", "mcp.manage", ADMIN_PER_MINUTE),
      logLevel: "info",
      schema: { tags, params: IdParams, body: ProposalTestRequest, response: { 200: ProposalTestResponse } },
    },
    async (req) => {
      const auth = authOf(req);
      const p = await core.db.withTenant(tenant(req), (tx) => pendingForAdmin(tx, req.params.id));
      const { response, outcome } = await runProposalTest(core, {
        proposal: { id: p.id, url: p.url, urlKey: p.urlKey },
        adminId: auth.userId,
        body: req.body,
      });
      // The outcome code only: never a setting, a header or server text.
      req.log.info({ proposalId: p.id, outcome }, "connector proposal tested");
      return response;
    },
  );

  app.post(
    "/connector-proposals/:id/approve",
    {
      ...limited("proposal-approve", "mcp.manage", ADMIN_PER_MINUTE),
      logLevel: "info",
      schema: { tags, params: IdParams, body: ProposalApproveRequest, response: { 200: McpServer } },
    },
    async (req) => {
      const auth = authOf(req);
      const body = req.body;
      const server = await core.db.withTenant(tenant(req), async (tx) => {
        // Lock order of every outcome (`lockRequestRow`): the request first, then read the proposal again.
        await lockRequestRow(tx, (await pendingForAdmin(tx, req.params.id)).approvalRequestId);
        const row = await pendingForAdmin(tx, req.params.id);
        const test = await consumeTestRecord(core, body.testId, {
          proposalId: row.id,
          urlKey: row.urlKey,
          authMode: body.authMode,
          transport: body.transport,
          adminId: auth.userId,
        });
        if (!test) throw refusal("test_stale");
        if (!row.approvalRequestId) throw refusal("test_required");

        const audience = body.audience ?? { kind: "user" as const, userId: row.proposerUserId };
        if (audience.kind === "user" && audience.userId !== row.proposerUserId)
          throw badRequest("Choose the proposer, teams or everyone", "invalid_audience");
        const original = await approvals.get(tx, row.approvalRequestId, auth.userId);
        const identity = [row.id, row.urlKey, row.proposerUserId];
        if (original.status !== "pending" || original.actionHash !== actionHash(CONNECTOR_ADD, identity))
          throw refusal("already_decided");

        // The pinned URL (D-28): the proposal's, never anything from the body.
        const { clientCredentials: _cc, headers, ...settings } = body.settings;
        const input = CreateMcpServerRequest.safeParse({
          name: body.name,
          transport: body.transport,
          authMode: body.authMode,
          ...settings,
          headers: headers ?? [],
          audience,
          url: row.url,
        });
        if (!input.success) {
          throw badRequest(input.error.issues[0]?.message ?? "Invalid server settings", "validation_error");
        }
        const created = await createMcpServer(core, tx, { ...input.data, url: row.url });

        // Staged before the decision: `apply` records the approval only with a server here.
        const staged = await withProposer(tx, row.proposerUserId, () =>
          tx
            .update(connectorProposals)
            .set({ serverId: created.id, updatedAt: sql`now()` })
            .where(and(eq(connectorProposals.id, row.id), eq(connectorProposals.status, "pending")))
            .returning({ id: connectorProposals.id }),
        );
        if (staged.length === 0) throw refusal("already_decided");

        let decided: Awaited<ReturnType<ApprovalService["decide"]>>;
        try {
          // A review supplies the audience for the first time. Keep the original request immutable and close
          // it when the staged, audience-bound action replaces it in the same locked transaction.
          const boundId = await requestAgain(tx, approvals, row);
          if (!boundId) throw refusal("proposal_expired");
          await approvals.closeGone(tx, { ids: [row.approvalRequestId] });
          decided = await approvals.decide(tx, {
            id: boundId,
            deciderUserId: auth.userId,
            outcome: "approved",
            actionHash: actionHash(CONNECTOR_ADD, [...identity, audienceAtom(audience)]),
          });
        } catch (err) {
          if (err instanceof HttpError && err.code === "approval_already_decided")
            throw refusal("already_decided");
          if (err instanceof HttpError && err.code === "approval_expired") throw refusal("proposal_expired");
          throw err;
        }
        if (decided.status !== "applied") {
          // Rolls the server back with everything else.
          const code = ProposalRefusalCode.safeParse(decided.resultCode);
          throw code.success
            ? refusal(code.data)
            : conflict("The proposal couldn't be approved", "approve_failed");
        }
        return created;
      });
      req.log.info({ proposalId: req.params.id, serverId: server.id }, "connector proposal approved");
      return server;
    },
  );
}
