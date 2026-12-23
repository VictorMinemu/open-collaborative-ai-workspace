import {
  isOrgCredentialMode,
  isPerMemberMode,
  mcpWireTransport,
  projectFields,
  rendersInCell,
  type WatchedCheckSource,
  type WatchedField,
  type WatchedStatus,
} from "@ocw/contracts";
import { mcpServers, type Tx, watchedRecordChanges, watchedRecords, withSavepoint } from "@ocw/db";
import { and, eq, lte, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { CanonicalHashError, canonicalHash } from "../../lib/canonical-json";
import { egressFor } from "../../lib/egress";
import { ensureAgentDm } from "../chat";
import {
  type AccessToken,
  type AccountUse,
  accessTokenFor,
  ConnectorTokenUnavailableError,
  type CredentialKey,
  callTool,
  credentialKeyOf,
  forceRefresh,
  type McpAuth,
  McpUpstreamError,
  markNeedsReconnect,
  orgAccountHolds,
  resolveAccount,
  touchCredential,
} from "../connectors";
import { orgSecretHeaders } from "../mcp";
import type { PermissionService } from "../organization";
import { watchAuthority } from "./accounts";
import { changeCard, changedFields, reconnectCard } from "./cards";
import { emitUpdated, minutes, type ServerRow, type WatchedRow } from "./service";
import { refuseTools } from "./tools";

/** The check's code when the read tool is no longer allowed (fails closed, audited `denied` at every check). */
export const TOOL_NOT_ALLOWED = "tool_not_allowed";

/**
 * Watched-record checks (AUTO-04, D-04, D-07, P-13; Pattern 8, Pitfall 9). A check reads the record through the 07.4
 * connector (the workspace's org-secret headers, the organization's own account for the 07.14 organization modes, or
 * the linker's own member credential under the share rule), projects the watched fields, hashes them (`canonicalHash`,
 * RFC 8785) and compares with the snapshot:
 *
 * - no snapshot yet → the baseline, silently;
 * - same hash → nothing; equal to `last_written_hash` → the bot's own write (07.6-14), silently, once (the marker is
 *   cleared whenever the snapshot moves, so a later change back to the same values is reported: review ME-01);
 * - otherwise → a `watched_record_changes` row and a platform-owned change card in the card's thread by the watch's bot,
 *   then the snapshot moves on.
 *
 * No transaction is open during the network call (read the row in one short transaction, call, then write in another
 * that re-locks the row). Jobs carry ids and the source only; audits carry ids and counts, never a value.
 */

export interface WatchedJobDeps {
  perms: PermissionService;
  /** The zone the change card's "Detected" time is written in (the card is the same for every reader). */
  timeZone?: string;
}

const READ_TIMEOUT_MS = 30_000;
/** Due watches handled per tick (the tick runs every five minutes). */
const TICK_BATCH = 500;

export type ReadOutcome = (
  | { ok: true; record: unknown }
  | { ok: false; status: Extract<WatchedStatus, "not_connected" | "unreachable" | "error">; code: string }
) & {
  /** 07.40 review MD-03 (D-04): the account the read used (its id, audience and surface), for the audit rows. */
  account?: AccountUse;
};

type ReadFailure = Extract<ReadOutcome, { ok: false }>;

const fail = (status: ReadFailure["status"], code: string): ReadFailure => ({
  ok: false,
  status,
  code,
});

function targetOf(server: ServerRow) {
  const wire = mcpWireTransport(server.transport);
  if (!wire) return null;
  return {
    url: server.url ?? "",
    transport: wire,
  };
}

function upstreamFailure(err: unknown): ReadFailure {
  if (err instanceof ConnectorTokenUnavailableError) return fail("unreachable", "token_unavailable");
  if (err instanceof McpUpstreamError) {
    if (err.code === "timeout" || err.code === "upstream_error") return fail("unreachable", err.code);
    return fail("error", err.code);
  }
  return fail("error", "connector_error");
}

/** The tool's text as JSON (structured content when the server sent only that); never a partial document. */
export function parseResult(result: { content: string; truncated: boolean; isError: boolean }): ReadOutcome {
  if (result.isError) {
    return fail(
      "error",
      /not[\s_-]?found|no such|unknown/iu.test(result.content) ? "record_not_found" : "connector_error",
    );
  }
  if (result.truncated) return fail("error", "unreadable");
  try {
    return { ok: true, record: JSON.parse(result.content) as unknown };
  } catch {
    return fail("error", "unreadable");
  }
}

/** A connector tool's raw answer (or why it could not be called). */
export type CallOutcome = (
  | { ok: true; result: { content: string; truncated: boolean; isError: boolean } }
  | Extract<ReadOutcome, { ok: false }>
) & { account?: AccountUse };

type WatchAccess = {
  organizationId: string;
  userId: string;
  conversationId: string;
  /**
   * A per-member connector: the member's own account. An organization-account connector: the organization account the
   * call is bound to (a write-back's approved account), or null to resolve it (a check), after which the call stays
   * bound to the account it resolved.
   */
  connectionId: string | null;
  server: ServerRow;
};

/**
 * A queued dispatch, credential refresh, retry or in-flight read can outlive the grant. For an organization-account
 * connector, `orgAccount` (the account the call is bound to) must still be the account `userId` resolves to for the
 * watch's readers (07.40 security review, TOCTOU): a team account the readers left no longer answers.
 */
async function checkAccess(
  core: Core,
  p: WatchAccess,
  orgAccount: string | null = null,
): Promise<ReadFailure | null> {
  const org = isOrgCredentialMode(p.server.authMode);
  const access = await core.db.withTenant(
    { organizationId: p.organizationId, userId: p.userId },
    async (tx) => {
      const a = await watchAuthority(tx, p.server, p.userId, p.conversationId, org ? null : p.connectionId);
      if (a.code || !org || orgAccount === null) return a;
      const holds = await orgAccountHolds(tx, {
        server: p.server,
        userId: p.userId,
        conversationId: p.conversationId,
        accountId: orgAccount,
      });
      return holds ? a : ({ code: "connector_error" } as const);
    },
  );
  if (access.code === "connector_error") return fail("error", "connector_unavailable");
  if (access.code)
    return fail("not_connected", access.code === "member_account" ? "share_revoked" : "needs_reconnect");
  return null;
}

/**
 * Calls one tool of a connector as `userId` (the linker for checks, the caller for previews, the requester for 07.6-14's
 * compare-and-set): an org-secret server with the workspace's headers; a per-member one with that member's own
 * credential (one forced refresh on a 401, then `needs_reconnect`). Only 07.4's `callTool` through the egress guard
 * (T-07.6-07-03). The tool and share rules are the caller's (checked before).
 *
 * 07.14 (D-04, D-07, D-08): an organization-account server (`org_oauth`, `org_client_credentials`) is called with the
 * organization's token only (`credentialKeyOf` by the stored mode), never with `userId`'s own account, and only while
 * it is switched on. Its credential is an admin's to fix, so a refused one (not connected, `needs_reconnect`, or a
 * second 401 after the one forced refresh) fails `connector_unavailable`: an error, never a member's reconnect.
 */
export async function callWith(
  core: Core,
  p: WatchAccess & {
    tool: string;
    arguments: Record<string, unknown>;
    timeoutMs?: number;
  },
): Promise<CallOutcome> {
  const principal = { organizationId: p.organizationId, userId: p.userId };
  const org = isOrgCredentialMode(p.server.authMode);
  const denied = await checkAccess(core, p, org ? p.connectionId : null);
  if (denied) return denied;
  const call = { name: p.tool, arguments: p.arguments };
  const target = targetOf(p.server);
  if (!target) return fail("error", "connector_error");
  const egress = egressFor(core.env);
  const run = (auth: McpAuth, redact: readonly string[]) =>
    callTool(egress, target, auth, call, { timeoutMs: p.timeoutMs ?? READ_TIMEOUT_MS, redact });

  if (rendersInCell(p.server.authMode)) {
    const headers = await core.db.withTenant({ organizationId: p.organizationId, userId: p.userId }, (tx) =>
      orgSecretHeaders(core, tx, p.server.id),
    );
    if (!headers) return fail("error", "connector_unavailable");
    try {
      return { ok: true, result: await run({ headerName: "", headerValue: "", extraHeaders: headers }, []) };
    } catch (err) {
      return upstreamFailure(err);
    }
  }

  if (org && !p.server.orgEnabled) return fail("error", "connector_unavailable");
  // 07.40 review MD-03 (D-04): an organization mode resolves the organization's account the way the proxy does (the
  // candidates in `userId`'s audience, a team or named-people account only where every reader of the watch's
  // conversation is in its audience, then `pickAccount`); a member mode keeps `userId`'s own bound account (the share
  // rule, checked by `checkAccess`). Never another person's account.
  let key: CredentialKey;
  let account: AccountUse | undefined;
  if (org) {
    const resolved = await core.db.withTenant(principal, (tx) =>
      resolveAccount(tx, {
        server: p.server,
        userId: p.userId,
        custodies: ORG_CUSTODY,
        readers: { kind: "conversation", conversationId: p.conversationId },
        surface: "watched_record",
        // 07.40 security review (TOCTOU): a write-back's approved account, exactly, or nothing.
        ...(p.connectionId !== null ? { boundAccountId: p.connectionId } : {}),
      }),
    );
    if (!("account" in resolved)) return fail("error", "connector_unavailable");
    key = resolved.key;
    account = resolved.use;
  } else {
    key = credentialKeyOf(p.server, principal, { connectionId: p.connectionId });
    if (p.connectionId) account = { accountId: p.connectionId, audience: "owner", surface: "watched_record" };
  }
  // From here on the call is bound to the account it resolved: every re-check asks for that same account.
  const bound = org && account ? account.accountId : null;
  const refusedCredential = (reason: string): ReadFailure => ({
    ...(org ? fail("error", "connector_unavailable") : fail("not_connected", reason)),
    ...(account ? { account } : {}),
  });
  const unauthorized = (err: unknown) => err instanceof McpUpstreamError && err.code === "unauthorized";
  const withToken = (t: Extract<AccessToken, { ok: true }>) =>
    run({ headerName: t.headerName, headerValue: t.headerValue }, t.secretParts);
  try {
    const token = await accessTokenFor(core, key);
    if (!token.ok) return refusedCredential(token.reason);
    // 07.14 review CR-01: a credential checked against another URL than the target's is never sent.
    if (token.url !== target.url) return refusedCredential("needs_reconnect");
    let result: Awaited<ReturnType<typeof run>>;
    try {
      const stale = await checkAccess(core, p, bound);
      if (stale) return stale;
      result = await withToken(token);
    } catch (err) {
      if (!unauthorized(err)) throw err;
      // A 401 on a token that still looked valid: exactly one forced refresh and one retry (07.4 D-01).
      const fresh = await forceRefresh(core, key);
      if (!fresh.ok || fresh.url !== target.url) return refusedCredential("needs_reconnect");
      try {
        const stale = await checkAccess(core, p, bound);
        if (stale) return stale;
        result = await withToken(fresh);
      } catch (retryErr) {
        if (!unauthorized(retryErr)) throw retryErr;
        await markNeedsReconnect(core, { ...key, code: "upstream_unauthorized" });
        return refusedCredential("needs_reconnect");
      }
    }
    await core.db.withTenant({ organizationId: p.organizationId, userId: p.userId }, (tx) =>
      touchCredential(tx, key),
    );
    return { ok: true, result, ...(account ? { account } : {}) };
  } catch (err) {
    return { ...upstreamFailure(err), ...(account ? { account } : {}) };
  }
}

const ORG_CUSTODY: ReadonlySet<"org"> = new Set(["org"]);

/** Reads one record through a connector as `userId`: `callWith` on the read tool, its answer parsed as JSON. */
export async function readWith(
  core: Core,
  p: WatchAccess & {
    readTool: string;
    idArg: string;
    externalRef: string;
    timeoutMs?: number;
  },
): Promise<ReadOutcome> {
  const called = await callWith(core, {
    organizationId: p.organizationId,
    userId: p.userId,
    server: p.server,
    conversationId: p.conversationId,
    connectionId: p.connectionId,
    tool: p.readTool,
    arguments: { [p.idArg]: p.externalRef },
    ...(p.timeoutMs !== undefined ? { timeoutMs: p.timeoutMs } : {}),
  });
  if (!called.ok) return called;
  // 07.40 security review (TOCTOU): an organization account is re-checked as the very account the read used.
  const orgAccount = isOrgCredentialMode(p.server.authMode) ? (called.account?.accountId ?? null) : null;
  if (isOrgCredentialMode(p.server.authMode) && orgAccount === null)
    return fail("error", "connector_unavailable");
  const read = (await checkAccess(core, p, orgAccount)) ?? parseResult(called.result);
  return called.account ? { ...read, account: called.account } : read;
}

/** A watch's read: the share rule first for per-member connectors (Pitfall 8), then the connector. */
export async function readRecord(
  core: Core,
  w: WatchedRow,
  server: ServerRow,
  opts: { timeoutMs?: number } = {},
): Promise<ReadOutcome> {
  // Before every call: the read tool is still read-only, not destructive, not a dangerous name and granted to the
  // watch's bot (a re-probe or a revoked grant since the link fails closed; `checkWatchedRecord` audits it).
  const refused = await core.db.withTenant({ organizationId: w.organizationId }, (tx) =>
    refuseTools(tx, { serverId: server.id, agentId: w.agentId, readTool: w.readTool }),
  );
  if (refused) return fail("error", TOOL_NOT_ALLOWED);
  return readWith(core, {
    organizationId: w.organizationId,
    userId: w.checkAsUserId,
    connectionId: w.checkConnectionId,
    conversationId: w.conversationId,
    server,
    readTool: w.readTool,
    idArg: w.idArg,
    externalRef: w.externalRef,
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
  });
}

/** "Reconnect to keep watching" for the linker only, in their DM with the watch's bot; never in the shared thread. */
async function tellLinker(core: Core, deps: WatchedJobDeps, tx: Tx, w: WatchedRow, server: ServerRow) {
  try {
    await withSavepoint(
      tx,
      async (sp) => {
        const dm = await ensureAgentDm(
          sp,
          { audit: core.audit, realtime: core.realtime, perms: deps.perms },
          { agentId: w.agentId, userId: w.checkAsUserId },
        );
        const card = reconnectCard({
          recordId: w.externalRef,
          connectorName: server.name,
          serverId: server.id,
        });
        await core.chatAgent.postAgentMessageIn(sp, {
          agentId: w.agentId,
          conversationId: dm.conversationId,
          threadRootId: null,
          body: card.summary,
          idempotencyKey: `watched:${w.id}:reconnect:${Date.now()}`,
          onBehalfOfUserId: w.checkAsUserId,
          card,
          cardPlatformOwned: true,
        });
      },
      () => true,
    );
  } catch (err) {
    // A courtesy: the watch is paused either way (status `not_connected`, shown on the strip).
    core.log.warn(
      { watchedRecordId: w.id, code: (err as { code?: string })?.code ?? "error" },
      "watched record: reconnect notice not posted",
    );
  }
}

/**
 * One check of one watch (the `watched.check` job; idempotent: a retry after commit finds the same hash). The row may
 * be gone (unlinked) or hidden by RLS (a forged cross-tenant id): then nothing happens.
 */
export async function checkWatchedRecord(
  core: Core,
  deps: WatchedJobDeps,
  p: { organizationId: string; watchedRecordId: string; source: WatchedCheckSource },
): Promise<void> {
  const loaded = await core.db.withTenant({ organizationId: p.organizationId }, async (tx) => {
    const [w] = await tx
      .select()
      .from(watchedRecords)
      .where(eq(watchedRecords.id, p.watchedRecordId))
      .limit(1);
    if (!w) return null;
    const [server] = await tx.select().from(mcpServers).where(eq(mcpServers.id, w.mcpServerId)).limit(1);
    return server ? { w, server } : null;
  });
  if (!loaded) return;
  const { server } = loaded;

  // Outside any transaction: the network read.
  const outcome = await readRecord(core, loaded.w, server);

  await core.db.withTenant(
    { organizationId: p.organizationId, userId: loaded.w.checkAsUserId },
    async (tx) => {
      const [w] = await tx
        .select()
        .from(watchedRecords)
        .where(eq(watchedRecords.id, p.watchedRecordId))
        .for("update")
        .limit(1);
      if (!w) return;
      const now = new Date();
      const timing = {
        checkedAt: now.toISOString(),
        nextCheckAt: new Date(now.getTime() + minutes(w.checkIntervalMinutes)).toISOString(),
      };
      const auditMeta = {
        conversationId: w.conversationId,
        cardMessageId: w.cardMessageId,
        source: p.source,
      };
      // 07.40 review MD-03 (D-04): the account the read used, its audience and the surface.
      const accountMeta = outcome.account ?? {};

      const failed = async (status: Extract<ReadOutcome, { ok: false }>["status"], code: string) => {
        await tx
          .update(watchedRecords)
          .set({ lastStatus: status, ...timing })
          .where(eq(watchedRecords.id, w.id));
        const transition = w.lastStatus !== status;
        // A refused tool is audited at every check (a call the platform would not make); others once per transition.
        if (transition || code === TOOL_NOT_ALLOWED) {
          await core.audit.record(tx, {
            action: status === "not_connected" ? "watched_record.paused" : "watched_record.check_failed",
            resourceType: "watched_record",
            resourceId: w.id,
            userId: w.checkAsUserId,
            result: code === TOOL_NOT_ALLOWED ? "denied" : "error",
            metadata: { ...auditMeta, ...accountMeta, status, code },
          });
        }
        // Only the linker can fix their own connection; a revoked share is their own choice (nothing to tell). The
        // organization's account is an admin's to fix (07.14 D-08): no member is ever asked to reconnect it.
        if (
          transition &&
          status === "not_connected" &&
          code !== "share_revoked" &&
          isPerMemberMode(server.authMode)
        ) {
          await tellLinker(core, deps, tx, w, server);
        }
        await emitUpdated(core, tx, w);
      };

      if (!outcome.ok) return failed(outcome.status, outcome.code);
      // The share may have been revoked while the remote read was in flight.
      const current = await watchAuthority(
        tx,
        server,
        w.checkAsUserId,
        w.conversationId,
        w.checkConnectionId,
      );
      if (current.code === "connector_error") return failed("error", "connector_unavailable");
      if (current.code)
        return failed(
          "not_connected",
          current.code === "member_account" ? "share_revoked" : "needs_reconnect",
        );
      // 07.40 security review (TOCTOU): the organization account the read used must still be the one the watch's
      // readers resolve to, here, before anything read with it is stored or posted.
      if (
        isOrgCredentialMode(server.authMode) &&
        !(
          outcome.account &&
          (await orgAccountHolds(tx, {
            server,
            userId: w.checkAsUserId,
            conversationId: w.conversationId,
            accountId: outcome.account.accountId,
          }))
        )
      )
        return failed("error", "connector_unavailable");

      const fields = w.fields as unknown as WatchedField[];
      const projection = projectFields(outcome.record, fields);
      let hash: string;
      try {
        hash = canonicalHash(projection);
      } catch (err) {
        if (err instanceof CanonicalHashError) return failed("error", err.code);
        throw err;
      }

      const quiet = async () => {
        await tx
          .update(watchedRecords)
          .set({
            snapshot: projection.fields,
            snapshotHash: hash,
            lastStatus: "ok",
            ...timing,
            // ME-01: `last_written_hash` is one-shot. Once the snapshot moves (to the bot's write, observed here, or to
            // any other state), it no longer stands for the record, so a later change back to those values is
            // reported. A write still in flight sets it again in `written()`.
            ...(hash !== w.snapshotHash ? { lastWrittenHash: null } : {}),
          })
          .where(eq(watchedRecords.id, w.id));
        await emitUpdated(core, tx, w);
      };
      // The baseline, an unchanged record, or the bot's own last write (07.6-14): nothing to report.
      if (w.snapshotHash === null || hash === w.snapshotHash || hash === w.lastWrittenHash) return quiet();
      const before = (w.snapshot ?? {}) as Record<string, unknown>;
      const changed = changedFields(fields, before, projection.fields);
      if (changed.length === 0) return quiet();

      const card = changeCard({
        recordId: w.externalRef,
        connectorName: server.name,
        fields,
        before,
        after: projection.fields,
        source: p.source,
        detectedAt: now,
        timeZone: deps.timeZone ?? "UTC",
        conversationId: w.conversationId,
        cardMessageId: w.cardMessageId,
      });
      let messageId: string;
      try {
        messageId = await withSavepoint(
          tx,
          async (sp) =>
            (
              await core.chatAgent.postAgentMessageIn(sp, {
                agentId: w.agentId,
                conversationId: w.conversationId,
                threadRootId: w.cardMessageId,
                body: card.summary,
                idempotencyKey: `watched:${w.id}:${hash}:${w.snapshotHash}`,
                onBehalfOfUserId: w.checkAsUserId,
                card,
                cardPlatformOwned: true,
              })
            ).messageId,
          () => true,
        );
      } catch (err) {
        // The bot can no longer post here (removed, disabled, the linker lost the board): the snapshot stays, so the
        // change is reported once it can.
        core.log.warn(
          { watchedRecordId: w.id, code: (err as { code?: string })?.code ?? "error" },
          "watched record: change card not posted",
        );
        return failed("error", "bot_cannot_post");
      }
      await tx.insert(watchedRecordChanges).values({
        organizationId: w.organizationId,
        watchedRecordId: w.id,
        detectedAt: now.toISOString(),
        source: p.source,
        before,
        after: projection.fields,
        beforeHash: w.snapshotHash,
        afterHash: hash,
        messageId,
      });
      await tx
        .update(watchedRecords)
        .set({
          snapshot: projection.fields,
          snapshotHash: hash,
          lastStatus: "changed",
          lastChangedAt: now.toISOString(),
          ...timing,
          // ME-01: a state that is not the bot's write was seen, so its last write no longer stands for the record.
          lastWrittenHash: null,
        })
        .where(eq(watchedRecords.id, w.id));
      await core.audit.record(tx, {
        action: "watched_record.changed",
        resourceType: "watched_record",
        resourceId: w.id,
        userId: w.checkAsUserId,
        metadata: { ...auditMeta, ...accountMeta, fieldCount: changed.length },
      });
      await emitUpdated(core, tx, w);
    },
  );
}

/**
 * The global tick: due watches (ids only, `app.due_watched_records`), each claimed in its organization's transaction
 * (its next check moves on) and enqueued there, so a slow check never makes the next tick enqueue it twice.
 */
export async function watchedTick(core: Core, now = new Date()): Promise<number> {
  const due = await core.db.pool.query<{ id: string; organization_id: string }>(
    "select id, organization_id from app.due_watched_records($1, $2)",
    [TICK_BATCH, now.toISOString()],
  );
  let queued = 0;
  for (const row of due.rows) {
    try {
      const sent = await core.db.withTenant({ organizationId: row.organization_id }, async (tx) => {
        const claimed = await tx
          .update(watchedRecords)
          .set({
            nextCheckAt: sql`now() + make_interval(mins => ${watchedRecords.checkIntervalMinutes})`,
          })
          .where(and(eq(watchedRecords.id, row.id), lte(watchedRecords.nextCheckAt, now.toISOString())))
          .returning({ id: watchedRecords.id });
        if (claimed.length === 0) return false;
        await core.jobs.sendInTx(tx, "watched.check", {
          organizationId: row.organization_id,
          watchedRecordId: row.id,
          source: "schedule",
        });
        return true;
      });
      if (sent) queued++;
    } catch (err) {
      core.log.warn({ watchedRecordId: row.id, err: { name: (err as Error)?.name } }, "watched tick failed");
    }
  }
  return queued;
}

/** `watched.tick` every five minutes (UTC) → `watched.check` per due watch; both handlers. */
export function registerWatchedJobs(core: Core, deps: WatchedJobDeps): void {
  core.jobs.schedule("watched.tick", "*/5 * * * *");
  core.jobs.work("watched.tick", async () => {
    await watchedTick(core);
  });
  core.jobs.work("watched.check", (data) => checkWatchedRecord(core, deps, data));
}
