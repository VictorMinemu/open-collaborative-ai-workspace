import {
  CONNECTOR_PROPOSAL_LIMITS,
  type ConnectorProposal,
  type ConnectorProposalAuthHint,
  type ConnectorProposalSource,
  composeNoticeTitle,
  EventTypes,
  normalizeConnectorUrl,
  PROPOSAL_SENTENCES,
  type ProposalRefusalCode,
} from "@ocw/contracts";
import { agents, approvalRequests, connectorProposals, mcpServers, type Tx, tenantOf } from "@ocw/db";
import { and, count, eq, gt, isNotNull, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { egressFor } from "../../lib/egress";
import { badRequest, conflict, HttpError } from "../../lib/errors";
import { createNoticeWriter } from "../../lib/notices";
import type { ApprovalService } from "../approval";
import { checkMcpUrl, isMemberProposableUrl } from "../mcp";
import type { PermissionService } from "../organization";
import { listTools, McpUpstreamError } from "./mcp-client";
import { discover } from "./oauth";
import {
  CONNECTOR_ADD,
  CONNECTOR_PROPOSAL_RESOURCE,
  createConnectorAddKind,
  hostOfUrl,
  memberNames,
  type ProposalRow,
  proposalDeciders,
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
 * `registerProposals` registers the `connector.add` kind on the approval service and the `connector_proposal.discover`
 * worker, and records the deps (`proposalDepsOf`) so callers outside the module need only `core`.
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

export function registerProposals(core: Core, deps: ProposalDeps) {
  depsByCore.set(core, deps);
  deps.approvals.register(createConnectorAddKind({ core, perms: deps.perms }));
  core.jobs.work("connector_proposal.discover", (data) => discoverProposal(core, data));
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
  if (!agentId) return null;
  const [a] = await tx.select({ name: agents.name }).from(agents).where(eq(agents.id, agentId)).limit(1);
  return a?.name ?? null;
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
async function catalogServerWithKey(tx: Tx, urlKey: string): Promise<{ id: string; name: string } | null> {
  const servers = await tx
    .select({ id: mcpServers.id, name: mcpServers.name, url: mcpServers.url })
    .from(mcpServers)
    .where(isNotNull(mcpServers.url));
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

  const existing = await catalogServerWithKey(tx, urlKey);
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
