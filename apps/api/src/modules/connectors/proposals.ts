import {
  CONNECTOR_PROPOSAL_LIMITS,
  type ConnectorProposal,
  type ConnectorProposalAdminList,
  type ConnectorProposalAdminView,
  type ConnectorProposalAuthHint,
  type ConnectorProposalList,
  type ConnectorProposalSource,
  type ConnectorProposalStatus,
  composeNoticeTitle,
  EventTypes,
  normalizeConnectorUrl,
  PROPOSAL_SENTENCES,
  type ProposalRefusalCode,
} from "@ocw/contracts";
import { agents, approvalRequests, connectorProposals, mcpServers, type Tx, tenantOf } from "@ocw/db";
import { and, count, desc, eq, gt, inArray, isNotNull, or, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { egressFor } from "../../lib/egress";
import { badRequest, conflict, HttpError, notFound } from "../../lib/errors";
import { createNoticeWriter } from "../../lib/notices";
import type { ApprovalService } from "../approval";
import { checkMcpUrl, isMemberProposableUrl, usableMcpServerSql } from "../mcp";
import type { PermissionService } from "../organization";
import { listTools, McpUpstreamError } from "./mcp-client";
import { discover } from "./oauth";
import {
  CONNECTOR_ADD,
  CONNECTOR_PROPOSAL_RESOURCE,
  createConnectorAddKind,
  hostOfUrl,
  lockOutcomeStreams,
  lockRequestRow,
  memberNames,
  type ProposalRow,
  proposalDeciders,
  recordRejection,
  storedHint,
  withProposer,
} from "./proposal-kind";
import { publicOnly } from "./proposal-test";

export { withProposer } from "./proposal-kind";

/**
 * Phase 07.26 (D-27, D-28, D-51, D-58; AGS4-05): members propose a connector the organization does not have yet. A
 * proposal is a pending `connector.add` approval an admin decides with a pinned URL after a passing test; member URLs
 * are public https only (D-51). The service the agent channel's connector cards (`proposals`) and the proposal
 * routes use.
 *
 * `registerProposals` registers the `connector.add` kind on the approval service, the `connector_proposal.discover`
 * worker and the `connector_proposal.expire` worker with its hourly tick, and records the deps (`proposalDepsOf`) so
 * callers outside the module need only `core`.
 */

export interface ProposalDeps {
  perms: PermissionService;
  approvals: ApprovalService;
}

const depsByCore = new WeakMap<Core, ProposalDeps>();

/** The deps `registerProposals` recorded for this core (throws before registration: a wiring error). */
export function proposalDepsOf(core: Core): ProposalDeps {
  const deps = depsByCore.get(core);
  if (!deps) throw new Error("connector proposals are not registered on this core");
  return deps;
}

const DISCOVERY_TIMEOUT_MS = 5_000;
/** The expiry sweep's backstop tick (UTC, hourly): each proposal also has its own job at its `expires_at`. */
const EXPIRE_CRON = "23 * * * *";

export function registerProposals(core: Core, deps: ProposalDeps) {
  depsByCore.set(core, deps);
  deps.approvals.register(createConnectorAddKind({ core, perms: deps.perms, approvals: deps.approvals }));
  core.jobs.work("connector_proposal.discover", (data) => discoverProposal(core, data));
  core.jobs.work("connector_proposal.expire", async () => {
    await expireProposals(core);
  });
  core.jobs.schedule("connector_proposal.expire", EXPIRE_CRON);
  return {
    /** A member's proposal (the offer card's Propose, plan 28): see `createConnectorProposal`. */
    create: (tx: Tx, input: CreateProposalInput) => createConnectorProposal(core, tx, input),
  };
}

/** The connectors module's proposal service (what `registerProposals` returns). */
export type ConnectorProposals = ReturnType<typeof registerProposals>;

// ---------------------------------------------------------------- views

const iso = (v: string | Date) => new Date(v).toISOString();
const isoOrNull = (v: string | Date | null) => (v === null ? null : iso(v));

/** A proposal as its proposer sees it (`ConnectorProposal`). */
export function proposalView(p: ProposalRow, agentName: string | null): ConnectorProposal {
  return {
    id: p.id,
    url: p.url,
    host: hostOfUrl(p.url),
    note: p.note,
    source: p.source,
    registryName: p.registryName,
    registryVersion: p.registryVersion,
    directoryId: p.directoryId as ConnectorProposal["directoryId"],
    authHint: storedHint(p.authHint),
    status: p.status,
    reason: p.reason,
    serverId: p.serverId,
    conversationId: p.conversationId,
    agentId: p.agentId,
    agentName,
    createdAt: iso(p.createdAt),
    decidedAt: isoOrNull(p.decidedAt),
    expiresAt: iso(p.expiresAt),
  };
}

/** The name of the agent a proposal came from, when the reader's lens shows it. */
export async function agentNameOf(tx: Tx, agentId: string | null): Promise<string | null> {
  return (await agentNamesOf(tx, [agentId])).get(agentId ?? "") ?? null;
}

/** The names of the agents proposals came from (tenant RLS), by agent id. */
async function agentNamesOf(tx: Tx, agentIds: readonly (string | null)[]): Promise<Map<string, string>> {
  const ids = [...new Set(agentIds.filter((id): id is string => id !== null))];
  if (ids.length === 0) return new Map();
  const rows = await tx
    .select({ id: agents.id, name: agents.name })
    .from(agents)
    .where(inArray(agents.id, ids));
  return new Map(rows.map((a) => [a.id, a.name]));
}

/** One `app.connector_proposals_for_admin` row (snake_case, as the function returns it) as the table's row shape. */
function rowFromRaw(r: Record<string, unknown>): ProposalRow {
  const s = (k: string) => (r[k] === null || r[k] === undefined ? null : String(r[k]));
  const t = (k: string) =>
    r[k] === null || r[k] === undefined ? null : new Date(r[k] as string).toISOString();
  return {
    id: String(r.id),
    organizationId: String(r.organization_id),
    proposerUserId: String(r.proposer_user_id),
    url: String(r.url),
    urlKey: String(r.url_key),
    note: s("note"),
    source: r.source as ProposalRow["source"],
    registryName: s("registry_name"),
    registryVersion: s("registry_version"),
    directoryId: s("directory_id"),
    conversationId: s("conversation_id"),
    agentId: s("agent_id"),
    authHint: (r.auth_hint ?? null) as ProposalRow["authHint"],
    status: r.status as ProposalRow["status"],
    serverId: s("server_id"),
    decidedBy: s("decided_by"),
    decidedAt: t("decided_at"),
    reason: s("reason"),
    approvalRequestId: s("approval_request_id"),
    expiresAt: t("expires_at") as string,
    createdAt: t("created_at") as string,
    updatedAt: t("updated_at") as string,
  };
}

/**
 * The admins' lens (D-58): the caller's organization's proposals through the SECURITY DEFINER function, filtered by
 * status when one is given. Call ONLY after the resolver allowed `mcp.manage` for this request (every request decides
 * again; nothing is cached).
 */
async function adminRows(tx: Tx, status: ConnectorProposalStatus | null): Promise<ProposalRow[]> {
  const res = await tx.execute(sql`select * from app.connector_proposals_for_admin(${status})`);
  return (res.rows as Record<string, unknown>[]).map(rowFromRaw);
}

/** One proposal of the caller's organization through the admins' lens (same rule as `adminRows`). */
export async function adminRow(tx: Tx, id: string): Promise<ProposalRow | null> {
  const res = await tx.execute(
    sql`select * from app.connector_proposals_for_admin(null) where id = ${id}::uuid`,
  );
  const raw = res.rows[0] as Record<string, unknown> | undefined;
  return raw ? rowFromRaw(raw) : null;
}

/** The admin views of these rows (proposer and decider names from the directory, the agent's name). */
export async function adminViews(
  tx: Tx,
  rows: readonly ProposalRow[],
): Promise<ConnectorProposalAdminView[]> {
  const names = await memberNames(
    tx,
    rows.flatMap((p) => [p.proposerUserId, ...(p.decidedBy ? [p.decidedBy] : [])]),
  );
  const agentNames = await agentNamesOf(
    tx,
    rows.map((p) => p.agentId),
  );
  return rows.map((p) => ({
    ...proposalView(p, p.agentId ? (agentNames.get(p.agentId) ?? null) : null),
    proposer: { id: p.proposerUserId, name: names.get(p.proposerUserId) ?? "A member" },
    decidedBy: p.decidedBy ? { id: p.decidedBy, name: names.get(p.decidedBy) ?? "A member" } : null,
    approvalRequestId: p.approvalRequestId,
  }));
}

// ---------------------------------------------------------------- lists (D-58, UI-SPEC § 7.2, § 7.3)

const DECIDED_KEPT_DAYS = 30;
const MY_LIST_MAX = 200;

/** When a decided proposal was decided (an expiry the sweep has not stamped yet counts from its last change). */
const decidedOn = (p: ProposalRow) => new Date(p.decidedAt ?? p.updatedAt).getTime();

/** Pending first (newest first), then decided ones, most recently decided first. */
function byListOrder(a: ProposalRow, b: ProposalRow): number {
  const pa = a.status === "pending";
  const pb = b.status === "pending";
  if (pa !== pb) return pa ? -1 : 1;
  if (pa) return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
  return decidedOn(b) - decidedOn(a);
}

/**
 * A member's own proposals (`GET /me/connector-proposals`), through the proposer-only RLS of the caller's session:
 * the waiting ones (newest first), then those decided in the last 30 days, at most 200.
 */
export async function listMyProposals(tx: Tx, userId: string): Promise<ConnectorProposalList> {
  const rows = await tx
    .select()
    .from(connectorProposals)
    .where(
      and(
        eq(connectorProposals.proposerUserId, userId),
        or(
          eq(connectorProposals.status, "pending"),
          gt(
            sql`coalesce(${connectorProposals.decidedAt}, ${connectorProposals.updatedAt})`,
            sql`now() - make_interval(days => ${DECIDED_KEPT_DAYS})`,
          ),
        ),
      ),
    )
    .orderBy(
      sql`(${connectorProposals.status} = 'pending') desc`,
      sql`coalesce(${connectorProposals.decidedAt}, ${connectorProposals.createdAt}) desc`,
      desc(connectorProposals.id),
    )
    .limit(MY_LIST_MAX);
  const agentNames = await agentNamesOf(
    tx,
    rows.map((p) => p.agentId),
  );
  return {
    proposals: [...rows]
      .sort(byListOrder)
      .map((p) => proposalView(p, p.agentId ? (agentNames.get(p.agentId) ?? null) : null)),
  };
}

/**
 * The organization's proposals for an admin (`GET /connector-proposals?status=`), through the DEFINER lens: with a
 * status, those (newest first, at most 500); without one, the pending ones and those decided in the last 30 days.
 * `pendingCount` is the organization's waiting proposals. Call ONLY after the resolver allowed `mcp.manage`.
 */
export async function listProposalsForAdmin(
  tx: Tx,
  q: { status?: ConnectorProposalStatus | undefined },
): Promise<ConnectorProposalAdminList> {
  const since = Date.now() - DECIDED_KEPT_DAYS * 24 * 60 * 60 * 1000;
  const rows = q.status
    ? await adminRows(tx, q.status)
    : (await adminRows(tx, null))
        .filter((p) => p.status === "pending" || decidedOn(p) > since)
        .sort(byListOrder);
  const counted = await tx.execute(
    sql`select count(*)::int as n from app.connector_proposals_for_admin('pending')`,
  );
  const pendingCount = Number((counted.rows[0] as { n?: number } | undefined)?.n ?? 0);
  return { proposals: await adminViews(tx, rows), pendingCount };
}

// ---------------------------------------------------------------- create

export interface CreateProposalInput {
  proposerUserId: string;
  url: string;
  note?: string | null | undefined;
  source: ConnectorProposalSource;
  registryName?: string | undefined;
  registryVersion?: string | undefined;
  directoryId?: string | undefined;
  conversationId?: string | undefined;
  agentId?: string | undefined;
}

/** A refusal of a proposal (409) with its fixed sentence (UI-SPEC § 6.4, § 7.1). */
const refused = (code: ProposalRefusalCode, details?: unknown) =>
  details === undefined
    ? conflict(PROPOSAL_SENTENCES[code], code)
    : new HttpError(409, code, PROPOSAL_SENTENCES[code], details);

/** The partial unique index that keeps one pending proposal per organization × URL key (plan 04). */
const PENDING_URL_INDEX = "connector_proposals_pending_url_uq";

/** The name of the constraint a Postgres unique violation (direct or wrapped by Drizzle) reports, else null. */
function uniqueViolationOn(err: unknown): string | null {
  let e: unknown = err;
  for (let i = 0; i < 4 && e && typeof e === "object"; i++) {
    const pg = e as { code?: unknown; constraint?: unknown; cause?: unknown };
    if (pg.code === "23505") return typeof pg.constraint === "string" ? pg.constraint : "";
    e = pg.cause;
  }
  return null;
}

/**
 * The catalog server a proposal would duplicate (D-27): the first of the organization's MCP servers whose URL has the
 * same normalised key. A tenant read of the catalog (every member reads it), compared in memory with the contract's key.
 */
async function catalogServerWithKey(
  tx: Tx,
  urlKey: string,
  proposer: string,
): Promise<{ id: string; name: string } | null> {
  const servers = await tx
    .select({ id: mcpServers.id, name: mcpServers.name, url: mcpServers.url })
    .from(mcpServers)
    .where(and(isNotNull(mcpServers.url), usableMcpServerSql(proposer)));
  const hit = servers.find((sv) => sv.url !== null && normalizeConnectorUrl(sv.url) === urlKey);
  return hit ? { id: hit.id, name: hit.name } : null;
}

/**
 * A member's proposal (D-27, D-51), in the caller's tenant transaction, checked in this order (each refusal leaves no
 * row, request, job, audit or notice behind):
 *
 * 1. The URL must pass `checkMcpUrl` and `isMemberProposableUrl` (400 `url_not_allowed`).
 * 2. Nothing the organization already has: a catalog server with the same normalised URL is 409 `already_available`
 *    with `details: { serverId, name }` (the member's Connect).
 * 3. Under the organization's proposal advisory lock (keyed by its id, so two concurrent proposals never both
 *    pass a cap): the proposer's own pending proposals (proposer lens) under 5 (`member_pending_cap`), and the
 *    organization's pending, unexpired `connector.add` requests under 50 (`org_pending_cap`; a count only, never a row of
 *    another proposer).
 * 4. The insert, in a savepoint: the partial unique index on pending URL keys turns a second proposer into
 *    `already_proposed` without aborting the caller's transaction.
 *
 * Then requests the `connector.add` approval for the proposer (never an agent: a bot deletion never closes a member's
 * proposal), enqueues the discovery and the proposal's expiry (`connector_proposal.expire` at `expires_at`), audits
 * `connector.proposed { proposalId }`, leaves one notice per `mcp.manage` holder (the proposer excepted) and announces
 * the change on the proposer's stream.
 */
export async function createConnectorProposal(
  core: Core,
  tx: Tx,
  input: CreateProposalInput,
): Promise<ConnectorProposal> {
  const deps = proposalDepsOf(core);
  const proposer = input.proposerUserId;
  const url = input.url.trim();
  const urlKey = normalizeConnectorUrl(url);
  const member = isMemberProposableUrl(url, {
    production: core.env.NODE_ENV === "production",
    testHosts: core.env.OCW_EGRESS_TEST_HOSTS,
  });
  if (!urlKey || !checkMcpUrl(url).ok || !member.ok) {
    throw badRequest(PROPOSAL_SENTENCES.url_not_allowed, "url_not_allowed");
  }
  const { organizationId } = tenantOf(tx);
  const note = input.note?.trim() || null;

  const existing = await catalogServerWithKey(tx, urlKey, proposer);
  if (existing) throw refused("already_available", { serverId: existing.id, name: existing.name });

  // One organization's proposals serialise here: both caps are read under it (T-0726-29-D).
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtext(${`ocw:connector_proposals:${organizationId}`}))`,
  );
  const mine = await withProposer(tx, proposer, async () => {
    const [r] = await tx
      .select({ n: count() })
      .from(connectorProposals)
      .where(and(eq(connectorProposals.proposerUserId, proposer), eq(connectorProposals.status, "pending")));
    return r?.n ?? 0;
  });
  if (mine >= CONNECTOR_PROPOSAL_LIMITS.perMember) throw refused("member_pending_cap");
  const [org] = await tx
    .select({ n: count() })
    .from(approvalRequests)
    .where(
      and(
        eq(approvalRequests.kind, CONNECTOR_ADD),
        eq(approvalRequests.status, "pending"),
        gt(approvalRequests.expiresAt, sql`now()`),
      ),
    );
  if ((org?.n ?? 0) >= CONNECTOR_PROPOSAL_LIMITS.perOrg) throw refused("org_pending_cap");

  // Stream lock order (07.5-16): every `user:` stream this transaction appends to (the approval's announcement, the
  // notices, the proposer's event), ascending, before the first append.
  const deciders = await proposalDeciders(tx, deps.perms);
  await core.realtime.lockStreams(
    tx,
    [...new Set([...deciders, proposer])].sort().map((id) => `user:${id}`),
  );

  let row: ProposalRow | undefined;
  try {
    row = await withProposer(tx, proposer, () =>
      tx.transaction(async (sp) => {
        const [inserted] = await sp
          .insert(connectorProposals)
          .values({
            organizationId,
            proposerUserId: proposer,
            url,
            urlKey,
            note,
            source: input.source,
            registryName: input.registryName ?? null,
            registryVersion: input.registryVersion ?? null,
            directoryId: input.directoryId ?? null,
            conversationId: input.conversationId ?? null,
            agentId: input.agentId ?? null,
            expiresAt: sql`now() + make_interval(days => ${CONNECTOR_PROPOSAL_LIMITS.days})`,
          })
          .returning();
        return inserted;
      }),
    );
  } catch (err) {
    if (uniqueViolationOn(err) === PENDING_URL_INDEX) throw refused("already_proposed");
    throw err;
  }
  if (!row) throw new Error("connector proposal insert returned no row");

  const request = await deps.approvals.request(tx, {
    kind: CONNECTOR_ADD,
    resourceId: row.id,
    requestedByAgentId: null,
    requestedForUserId: proposer,
    eventId: null,
  });
  const [stored] = await withProposer(tx, proposer, () =>
    tx
      .update(connectorProposals)
      .set({ approvalRequestId: request.id })
      .where(eq(connectorProposals.id, row.id))
      .returning(),
  );
  if (!stored) throw new Error("connector proposal update returned no row");

  await core.jobs.sendInTx(tx, "connector_proposal.discover", { organizationId, proposalId: row.id });
  // Its expiry, on time (D-27): the queue's payload is empty (a sweep through `app.expire_connector_proposals`), so the
  // job names nothing; the hourly tick is the backstop.
  await core.jobs.sendInTx(
    tx,
    "connector_proposal.expire",
    {},
    { startAfter: new Date(row.expiresAt), singletonKey: row.id },
  );
  await core.audit.record(tx, {
    action: "connector.proposed",
    resourceType: CONNECTOR_PROPOSAL_RESOURCE,
    resourceId: row.id,
    metadata: { proposalId: row.id },
  });

  const names = await memberNames(tx, [proposer]);
  const host = hostOfUrl(url);
  const writer = core.notices ?? createNoticeWriter(core);
  for (const adminId of deciders) {
    if (adminId === proposer) continue;
    await writer.write(tx, {
      userId: adminId,
      kind: "connector.proposed",
      title: composeNoticeTitle("connector.proposed", { person: names.get(proposer) ?? "A member", host }),
      body: note,
      link: { kind: "connector_proposal", proposalId: row.id },
      dedupeKey: `connector.proposed:${row.id}`,
    });
  }
  await core.realtime.appendEvent(tx, `user:${proposer}`, EventTypes.connectorProposalUpdated, {
    proposalId: row.id,
  });
  return proposalView(stored, await agentNameOf(tx, stored.agentId));
}

// ---------------------------------------------------------------- discovery

/**
 * What an unauthenticated look at the URL tells (D-27, D-51), through egress with no private-host exception
 * (`publicOnly`): an answer lists the tools (`none`), a 401 leads to the protected-resource metadata and its
 * authorization server (`oauth` + that server's host), anything else is `unreachable`. Only these closed shapes leave.
 */
async function probeHint(core: Core, url: string): Promise<NonNullable<ConnectorProposalAuthHint>> {
  const egress = publicOnly(egressFor(core.env));
  try {
    const tools = await listTools(
      egress,
      { url, transport: "streamable-http" },
      { headerName: "", headerValue: "" },
      { timeoutMs: DISCOVERY_TIMEOUT_MS },
    );
    return { kind: "none", tools: tools.length };
  } catch (err) {
    if (!(err instanceof McpUpstreamError) || err.code !== "unauthorized") return { kind: "unreachable" };
    try {
      const found = await discover(
        egress,
        url,
        err.wwwAuthenticate ? { wwwAuthenticate: err.wwwAuthenticate } : {},
      );
      const host = hostOfUrl(found.issuer);
      return host === "unknown" ? { kind: "unreachable" } : { kind: "oauth", host };
    } catch {
      return { kind: "unreachable" };
    }
  }
}

/**
 * The `connector_proposal.discover` job: learns the proposer from the proposal's `connector.add` request (never from
 * the payload), reads the pending row under the proposer's lens, looks at the URL outside any transaction, then
 * records the hint while the row is still pending and tells the proposer.
 */
export async function discoverProposal(
  core: Core,
  data: { organizationId: string; proposalId: string },
): Promise<void> {
  const { organizationId, proposalId } = data;
  const found = await core.db.withTenant({ organizationId, userId: null }, async (tx) => {
    const [req] = await tx
      .select({ proposer: approvalRequests.requestedForUserId })
      .from(approvalRequests)
      .where(and(eq(approvalRequests.kind, CONNECTOR_ADD), eq(approvalRequests.resourceId, proposalId)))
      .limit(1);
    const proposer = req?.proposer;
    if (!proposer) return null;
    const p = await withProposer(tx, proposer, async () => {
      const [r] = await tx
        .select({ url: connectorProposals.url, status: connectorProposals.status })
        .from(connectorProposals)
        .where(eq(connectorProposals.id, proposalId))
        .limit(1);
      return r ?? null;
    });
    return p && p.status === "pending" ? { proposer, url: p.url } : null;
  });
  if (!found) return;
  const hint = await probeHint(core, found.url);
  await core.db.withTenant({ organizationId, userId: null }, (tx) =>
    withProposer(tx, found.proposer, async () => {
      const updated = await tx
        .update(connectorProposals)
        .set({ authHint: hint, updatedAt: sql`now()` })
        .where(and(eq(connectorProposals.id, proposalId), eq(connectorProposals.status, "pending")))
        .returning({ id: connectorProposals.id });
      if (updated.length === 0) return;
      await core.realtime.appendEvent(tx, `user:${found.proposer}`, EventTypes.connectorProposalUpdated, {
        proposalId,
      });
    }),
  );
}

// ---------------------------------------------------------------- outcomes (D-27, D-28)

const proposalNotFound = () => notFound("Proposal not found", "proposal_not_found");

/**
 * An admin rejects a pending proposal with an optional reason (D-28), in the caller's tenant transaction, ONLY after
 * the route's resolver allowed `mcp.manage`. The row is read through the admins' lens (404 `proposal_not_found`; a
 * decided one is 409 `already_decided`, a past expiry 409 `proposal_expired`); the proposal's `connector.add` request
 * is decided `denied` with the reason as its note, so the kind's `settled` hook records the outcome exactly as for the
 * generic decision (status, reason, audit `connector.rejected { proposalId }`, the proposer's notice and event). A
 * proposal whose request is gone or no longer open is rejected directly, the same way. Answers the decided row.
 */
export async function rejectProposal(
  core: Core,
  tx: Tx,
  input: { proposalId: string; deciderUserId: string; reason: string | null },
): Promise<ProposalRow> {
  const { approvals, perms } = proposalDepsOf(core);
  const found = await adminRow(tx, input.proposalId);
  if (!found) throw proposalNotFound();
  // Lock order (`lockRequestRow`): the request, then the streams, then the proposal.
  await lockRequestRow(tx, found.approvalRequestId);
  const p = await adminRow(tx, input.proposalId);
  if (!p) throw proposalNotFound();
  if (p.status !== "pending") throw refused("already_decided");
  if (new Date(p.expiresAt).getTime() <= Date.now()) throw refused("proposal_expired");

  // The request as this decider is shown it (a pending one past its expiry reads `expired`).
  const request = p.approvalRequestId
    ? await approvals.get(tx, p.approvalRequestId, input.deciderUserId).catch((err: unknown) => {
        if (err instanceof HttpError) return null;
        throw err;
      })
    : null;
  if (request?.status === "pending") {
    try {
      await approvals.decide(tx, {
        id: request.id,
        deciderUserId: input.deciderUserId,
        outcome: "denied",
        actionHash: request.actionHash,
        ...(input.reason ? { note: input.reason } : {}),
      });
    } catch (err) {
      if (err instanceof HttpError && err.code === "approval_already_decided")
        throw refused("already_decided");
      if (err instanceof HttpError && err.code === "approval_expired") throw refused("proposal_expired");
      throw err;
    }
  } else {
    await lockOutcomeStreams(core, tx, [
      p.proposerUserId,
      input.deciderUserId,
      ...(await proposalDeciders(tx, perms)),
    ]);
    await recordRejection(core, tx, p, { deciderUserId: input.deciderUserId, reason: input.reason });
  }
  const decided = await adminRow(tx, p.id);
  if (decided?.status !== "rejected") throw refused("already_decided");
  return decided;
}

/**
 * The proposer takes a waiting proposal back (D-27), in their own tenant transaction: the proposer-only RLS decides
 * (anyone else's, or an unknown id, is 404 `proposal_not_found`); a decided one is 409 `already_decided`. Marks it
 * `withdrawn`, closes its `connector.add` request (`closeGone`: `proposal_withdrawn`, so it leaves the admins'
 * inbox), audits `connector.withdrawn { proposalId }` and announces the change on the proposer's stream.
 */
export async function withdrawProposal(
  core: Core,
  tx: Tx,
  input: { proposalId: string; userId: string },
): Promise<ConnectorProposal> {
  const { approvals, perms } = proposalDepsOf(core);
  const own = async () => {
    const [r] = await tx
      .select()
      .from(connectorProposals)
      .where(
        and(eq(connectorProposals.id, input.proposalId), eq(connectorProposals.proposerUserId, input.userId)),
      )
      .limit(1);
    return r ?? null;
  };
  const found = await own();
  if (!found) throw proposalNotFound();
  // Lock order (`lockRequestRow`): the request, then the streams, then the proposal.
  await lockRequestRow(tx, found.approvalRequestId);
  await lockOutcomeStreams(core, tx, [input.userId, ...(await proposalDeciders(tx, perms))]);
  const [p] = await tx
    .select()
    .from(connectorProposals)
    .where(
      and(eq(connectorProposals.id, input.proposalId), eq(connectorProposals.proposerUserId, input.userId)),
    )
    .for("update");
  if (!p) throw proposalNotFound();
  if (p.status !== "pending") throw refused("already_decided");
  const [withdrawn] = await tx
    .update(connectorProposals)
    .set({ status: "withdrawn", decidedAt: sql`now()`, updatedAt: sql`now()` })
    .where(and(eq(connectorProposals.id, p.id), eq(connectorProposals.status, "pending")))
    .returning();
  if (!withdrawn) throw refused("already_decided");
  if (withdrawn.approvalRequestId) await approvals.closeGone(tx, { ids: [withdrawn.approvalRequestId] });
  await core.audit.record(tx, {
    action: "connector.withdrawn",
    resourceType: CONNECTOR_PROPOSAL_RESOURCE,
    resourceId: withdrawn.id,
    metadata: { proposalId: withdrawn.id },
  });
  await core.realtime.appendEvent(tx, `user:${input.userId}`, EventTypes.connectorProposalUpdated, {
    proposalId: withdrawn.id,
  });
  return proposalView(withdrawn, await agentNameOf(tx, withdrawn.agentId));
}

interface ExpiredRow {
  organization_id: string;
  id: string;
  proposer_user_id: string;
  url: string;
}

/**
 * The expiry sweep (D-27): `app.expire_connector_proposals` moves every due pending proposal, across organizations, to
 * `expired` (at most 500 per call; a second call returns nothing) and answers each one's organization, proposer and
 * URL. Then, per organization in a user-less tenant transaction: the proposal gets its `decided_at`, its request closes
 * (`closeGone`: `proposal_expired`), audit `connector.expired { proposalId }` (actor system), the proposer's
 * `connector.expired` notice (the URL is used for its host only) and event. One organization's failure is logged (ids
 * and a count only) and never holds back the others. Answers how many proposals expired.
 */
export async function expireProposals(core: Core): Promise<number> {
  const { approvals, perms } = proposalDepsOf(core);
  const res = await core.db.pool.query<ExpiredRow>(
    "select organization_id, id, proposer_user_id, url from app.expire_connector_proposals(now())",
  );
  const byOrg = new Map<string, ExpiredRow[]>();
  for (const r of res.rows) byOrg.set(r.organization_id, [...(byOrg.get(r.organization_id) ?? []), r]);
  for (const [organizationId, rows] of byOrg) {
    try {
      await core.db.withTenant({ organizationId, userId: null }, async (tx) => {
        const sorted = [...rows].sort((a, b) => a.id.localeCompare(b.id));
        const requests = new Map<string, string | null>();
        for (const r of sorted) {
          const [p] = await withProposer(tx, r.proposer_user_id, () =>
            tx
              .select({ approvalRequestId: connectorProposals.approvalRequestId })
              .from(connectorProposals)
              .where(eq(connectorProposals.id, r.id)),
          );
          requests.set(r.id, p?.approvalRequestId ?? null);
        }
        // Lock order (`lockRequestRow`): the requests, then the streams, then the proposals.
        for (const r of sorted) await lockRequestRow(tx, requests.get(r.id) ?? null);
        await lockOutcomeStreams(core, tx, [
          ...sorted.map((r) => r.proposer_user_id),
          ...(await proposalDeciders(tx, perms)),
        ]);
        const writer = core.notices ?? createNoticeWriter(core);
        for (const r of sorted) {
          await withProposer(tx, r.proposer_user_id, () =>
            tx
              .update(connectorProposals)
              .set({ decidedAt: sql`coalesce(${connectorProposals.decidedAt}, now())` })
              .where(and(eq(connectorProposals.id, r.id), eq(connectorProposals.status, "expired"))),
          );
          const requestId = requests.get(r.id);
          if (requestId) await approvals.closeGone(tx, { ids: [requestId] });
          await core.audit.record(tx, {
            action: "connector.expired",
            resourceType: CONNECTOR_PROPOSAL_RESOURCE,
            resourceId: r.id,
            metadata: { proposalId: r.id },
          });
          await writer.write(tx, {
            userId: r.proposer_user_id,
            kind: "connector.expired",
            title: composeNoticeTitle("connector.expired", { host: hostOfUrl(r.url) }),
            link: { kind: "connector_proposal", proposalId: r.id },
            dedupeKey: `connector.expired:${r.id}`,
          });
          await core.realtime.appendEvent(
            tx,
            `user:${r.proposer_user_id}`,
            EventTypes.connectorProposalUpdated,
            {
              proposalId: r.id,
            },
          );
        }
      });
    } catch (err) {
      core.log.error(
        { err, organizationId, expired: rows.length },
        "connector proposals: expiry follow-up failed",
      );
    }
  }
  return res.rows.length;
}
