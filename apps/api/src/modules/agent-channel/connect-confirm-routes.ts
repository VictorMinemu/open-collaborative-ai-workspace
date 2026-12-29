import {
  ConnectAgainBody,
  ConnectCancelBody,
  ConnectConfirmBody,
  ConnectDecisionAnswer,
  type ConnectErrorCode,
  ConnectorAccountAudience,
  ConnectUndoBody,
  type ConnectWidget,
  Id,
  isApiConnector,
  isProviderHostedMode,
  usesOAuthSignIn,
} from "@ocw/contracts";
import { connectorAccountAudiences, connectorAccounts, mcpServers, type Tx, tenantOf } from "@ocw/db";
import { and, asc, eq } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { markDecided } from "../../authz";
import { type App, authOf, type Core, tenant } from "../../core";
import { canonicalHash } from "../../lib/canonical-json";
import { randomToken } from "../../lib/crypto";
import { conflict, forbidden, HttpError, notFound } from "../../lib/errors";
import {
  accountVersionOf,
  advancedWayIn,
  apiMemberTarget,
  attachAdvancedWaiter,
  cancelApiEdit,
  decideAccountAudience,
  disconnectBotAccount,
  latestApiVersion,
  mayConfigureBotAccount,
  saveApiConnectorEdit,
} from "../connectors";
// 07.40's manage decisions and writers are not on the connectors module's public index (plan 13's note): they are the
// very functions its manage routes (`account-routes.ts`) call, imported from their own files.
import {
  type AccountAudienceDecision,
  type AccountAudienceRefusal,
  decideAccountManage,
  decideAudienceChange,
} from "../connectors/account-rights";
import {
  accountAudienceOf,
  changeAccountAudience,
  disconnectSharedAccount,
  isSharedAccount,
  revokeAccountTarget,
  revokeSharedGrant,
  type SharedGrant,
} from "../connectors/account-store";
import { disconnect, disconnectOrg } from "../connectors/credentials";
import type { PermissionService } from "../organization";
import { newUndoHash } from "./connect-complete";
import { continuationMarks } from "./connect-marks";
import { loadDecidableRequest } from "./connect-origin";
import { CONNECT_STATION } from "./connect-pipeline";
import {
  type AnyConnectRequestRow,
  actionHashOf,
  auditTargetOf,
  type ConnectRequestChange,
  ConnectStoredChange,
  expiresAtFor,
  isSessionRequest,
  loadAnyConnectRequest,
  serverWideningOf,
  sortedAudience,
  transition,
  undoUntil,
} from "./connect-requests";
import { updateConnectCard } from "./connect-view";
import { connectionsHashOf } from "./connections";
import { publicListGate } from "./public-list";

/**
 * Phase 07.41-16 (D-03, R-03, R-04; CC-12): the person's decisions on a confirmation card and on a receipt, under
 * `/api/v1/connect/:requestId/…`. Each route is the asker's alone (the request is loaded as the caller under the
 * owner-only policy of `app.connect_requests`: anyone else, an admin or another organization gets 404), is one audited
 * call (`connector.connect_decided`, ids and codes only) and changes access only through 07.40's writers, whose own
 * audits stay the record of the change.
 *
 * - `confirm {actionHash}`: a confirm card in state idle, not expired, carrying the hash bound to the request, the
 *   account and the stored change (`connectionsHashOf`). The change is decided again at the tap, as the asker, on the
 *   account's audience as it is now (it must still be the card's "before", else 409 `changed_since`): a grant with
 *   `decideAudienceChange`, a revoke with `decideAccountManage` on the current and the remaining audience, a disconnect
 *   with `decideAccountManage` (a shared account) or ownership (a personal one). A refusal answers 07.40's code (403
 *   `audience_not_allowed`, 409 otherwise) and the card fails with "not allowed"; nothing changes. Otherwise the change
 *   is applied (`changeAccountAudience`, `revokeAccountTarget`, `disconnectSharedAccount`, or the member's own
 *   `disconnect` / the organization disconnect, which run their own transactions), the card becomes the receipt (Undo
 *   for 24 hours on a grant or revoke; Connect again on a disconnect, R-04) and the bot hears one card action.
 * - `cancel {actionHash}`: the confirm card becomes cancelled ("Cancelled. Nothing changed."); no card action.
 * - `undo {undoHash}` (one use: the hash is cleared in the transaction that applies the undo): reverses exactly the
 *   diff the confirm stored (`change.applied`) or, for a connect receipt, removes that account through the member's own
 *   `disconnect` or, for a shared account (07.41 review HI-02), 07.40's `disconnectSharedAccount` after
 *   `decideAccountManage` as the tapper, while its audience is still the one connected. Refused 409 `undo_expired` after the window, 409 `changed_since` when the account's audience changed
 *   since (its version: the audience kind and every target row with its creation time; Undo then disappears from the
 *   receipt and nothing else changes), and 07.40's code when the right is gone (nothing changes; the next tap decides
 *   again).
 * - `connect-again {actionHash}`: a disconnect receipt (or an undone connect) becomes the sign-in widget again with the
 *   old label and audience and a fresh hash, after station 2 (`decideAccountAudience`) is decided again. 07.41 review
 *   ME-01: a key server becomes the key field instead (hash from `actionHashOf`, as the key route recomputes it), after
 *   the first pass's gates again: the public list's (`publicListGate`) and, after outside content, the asker alone.
 */

/** Decisions per member and minute (07.40's manage writes allow 30). */
const CONNECT_DECISIONS_PER_MINUTE = 30;
const CARD_NOT_FOUND = "Card not found";
const NOT_DECIDABLE = "This card can't do that";
const EXPIRED = "This card expired. Ask again to make the change.";
const UNDO_EXPIRED = "This change can no longer be undone.";
const CHANGED_SINCE = "Access to this account changed since. Nothing was changed.";
const NOT_ALLOWED = "You can't do this anymore. Ask an admin if you need it.";

const cardNotFound = () => notFound(CARD_NOT_FOUND, "card_not_found");
const notDecidable = () => conflict(NOT_DECIDABLE, "card_not_decidable");
const changedSince = () => conflict(CHANGED_SINCE, "changed_since");

type AccountRow = typeof connectorAccounts.$inferSelect;
type SharedAudience = Extract<ConnectorAccountAudience, { kind: "company" | "units" | "people" }>;
type Principal = { kind: "user"; userId: string };

/** 07.40's refusal as this route's answer: 403 for a right, 409 for the account's state; its own code either way. */
function refusalError(refusal: AccountAudienceRefusal): HttpError {
  return refusal.status === 403
    ? new HttpError(403, refusal.code, NOT_ALLOWED, refusal.denial)
    : new HttpError(409, refusal.code, NOT_ALLOWED);
}

const lapsed = (row: AnyConnectRequestRow, now = Date.now()): boolean =>
  row.expiresAt !== null && new Date(row.expiresAt).getTime() <= now;

const targetsOf = (a: ConnectorAccountAudience): string[] =>
  a.kind === "units" ? a.unitIds : a.kind === "people" ? a.userIds : [];

const sameAudience = (a: ConnectorAccountAudience, b: ConnectorAccountAudience): boolean =>
  canonicalHash(sortedAudience(a)) === canonicalHash(sortedAudience(b));

const withTargets = (kind: "units" | "people", ids: readonly string[]): SharedAudience =>
  kind === "units"
    ? { kind: "units", unitIds: [...new Set(ids)].sort() }
    : { kind: "people", userIds: [...new Set(ids)].sort() };

/**
 * What a confirm applied, kept next to the stored change (`change.applied`, not strict), so Undo reverses exactly that:
 * the targets a grant added (or `company` when it widened to everyone) or a revoke removed, and the account's audience
 * version right after the change.
 */
const ConnectApplied = z.object({
  added: z
    .union([
      z.object({ kind: z.enum(["units", "people"]), ids: z.array(Id).min(1) }),
      z.object({ kind: z.literal("company") }),
    ])
    .optional(),
  removed: z.object({ kind: z.enum(["units", "people"]), ids: z.array(Id).min(1) }).optional(),
  version: z.string().min(1),
});
type ConnectApplied = z.infer<typeof ConnectApplied>;

/**
 * The version of an account's audience: its kind and every target row with its creation time. A change through 07.40
 * replaces or removes rows (`changeAccountAudience` re-inserts them all, `revokeAccountTarget` deletes one), so any edit
 * since moves the version, while a token refresh (which touches `updated_at`) does not.
 */
async function audienceVersionOf(tx: Tx, accountId: string): Promise<string | null> {
  const [account] = await tx
    .select({ audienceKind: connectorAccounts.audienceKind })
    .from(connectorAccounts)
    .where(eq(connectorAccounts.id, accountId))
    .limit(1);
  if (!account) return null;
  const rows = await tx
    .select({
      kind: connectorAccountAudiences.kind,
      targetId: connectorAccountAudiences.targetId,
      createdAt: connectorAccountAudiences.createdAt,
    })
    .from(connectorAccountAudiences)
    .where(
      and(
        eq(connectorAccountAudiences.organizationId, tenantOf(tx).organizationId),
        eq(connectorAccountAudiences.accountId, accountId),
      ),
    )
    .orderBy(asc(connectorAccountAudiences.kind), asc(connectorAccountAudiences.targetId));
  return canonicalHash({
    v: 1,
    kind: account.audienceKind,
    targets: rows.map((r) => [r.kind, r.targetId, new Date(r.createdAt).toISOString()]),
  });
}

/** The account the request names, held until commit (`for update`) so a refresh or a second change waits; RLS-read. */
async function heldAccount(tx: Tx, accountId: string | null): Promise<AccountRow | null> {
  if (!accountId) return null;
  const [row] = await tx
    .select()
    .from(connectorAccounts)
    .where(eq(connectorAccounts.id, accountId))
    .for("update");
  return row ?? null;
}

/** One `connector.connect_decided` row: ids and codes only (never a label, a service, a URL or an audience). */
async function auditDecision(
  tx: Tx,
  core: Core,
  row: AnyConnectRequestRow,
  widget: ConnectWidget,
  decision: "confirmed" | "cancelled" | "refused" | "undone" | "connect_again",
  code?: string,
): Promise<void> {
  await core.audit.record(tx, {
    action: "connector.connect_decided",
    resourceType: "connect_request",
    resourceId: row.id,
    ...auditTargetOf(row),
    metadata: { requestId: row.id, widget, decision, ...(code ? { code } : {}) },
  });
}

/**
 * The bot hears one approved card action for the asker's confirm (R-05: the request's taint and, 07.41 review HI-01,
 * the originating turn's live marks are carried, `continuationMarks`). A session's card has no bot to tell.
 */
async function emitConfirmed(tx: Tx, core: Core, row: AnyConnectRequestRow, userId: string): Promise<void> {
  if (isSessionRequest(row) || !row.cardMessageId) return;
  const marks = await continuationMarks(tx, row);
  await core.chatAgent.emitCardAction(
    tx,
    {
      messageId: row.cardMessageId,
      outcome: "approved",
      actorUserId: userId,
      tainted: marks.tainted,
      memberData: marks.memberData,
      sessionOutputRead: marks.sessionOutputRead,
    },
    tenantOf(tx).afterCommit,
  );
}

/** A confirm card's request that `actionHash` may decide (409 otherwise); expiry is checked by the caller first. */
function confirmChangeOf(row: AnyConnectRequestRow, actionHash: string): ConnectStoredChange {
  if (row.widget !== "confirm" || row.state !== "idle") throw notDecidable();
  const parsed = ConnectStoredChange.safeParse(row.change);
  if (!parsed.success || !row.accountId || !row.actionHash || row.actionHash !== actionHash)
    throw notDecidable();
  // The stored change must still be the one the hash bound (the card states exactly this).
  if (
    connectionsHashOf({ requestId: row.id, accountId: row.accountId, change: parsed.data }) !== row.actionHash
  )
    throw notDecidable();
  return parsed.data;
}

/** How a confirmed change is applied: in the decision's transaction, or after it through 07.40's own transactions. */
type ConfirmPlan =
  | { kind: "refused"; error: HttpError }
  | { kind: "grant"; account: AccountRow; from: ConnectorAccountAudience; to: SharedAudience }
  | { kind: "revoke"; account: AccountRow; removed: { kind: "units" | "people"; ids: string[] } }
  | { kind: "disconnect_shared"; account: AccountRow }
  | { kind: "disconnect_member"; account: AccountRow }
  | { kind: "disconnect_org"; account: AccountRow }
  /** 07.41-25 (gap A): a bot's fixed account, removed through the bot's own Disconnect (D-30 decided again inside). */
  | { kind: "disconnect_bot"; account: AccountRow; agentId: string };

const refusedBy = (decision: AccountAudienceDecision): ConfirmPlan | null =>
  decision.allowed ? null : { kind: "refused", error: refusalError(decision.refusal) };

/**
 * Decides the stored change again, now, as the asker (T-07.41-16-03): the account must still exist and its audience must
 * still be the card's "before" (`changed_since` otherwise), and 07.40's decision must allow it today.
 */
async function decideConfirm(
  tx: Tx,
  perms: PermissionService,
  principal: Principal,
  account: AccountRow | null,
  change: ConnectStoredChange,
): Promise<ConfirmPlan> {
  if (!account) return { kind: "refused", error: changedSince() };
  if (change.kind === "disconnect" && account.custody === "member") {
    if (account.ownerUserId !== principal.userId)
      return { kind: "refused", error: forbidden(NOT_ALLOWED, "audience_not_allowed") };
    return { kind: "disconnect_member", account };
  }
  if (change.kind === "disconnect" && account.custody === "bot") {
    // 07.41-25 (gap A): still the bot's account the card named, and D-30 still allows the asker (never a second rule).
    const agentId = account.agentId;
    if (!agentId || change.before.kind !== "bot" || change.before.agentId !== agentId)
      return { kind: "refused", error: changedSince() };
    const may = await mayConfigureBotAccount(tx, perms, { userId: principal.userId, agentId });
    if (may === "not_found") return { kind: "refused", error: changedSince() };
    if (may !== "allowed") return { kind: "refused", error: forbidden(NOT_ALLOWED, "audience_not_allowed") };
    return { kind: "disconnect_bot", account, agentId };
  }
  if (account.custody !== "org") return { kind: "refused", error: conflict(NOT_ALLOWED, "audience_fixed") };
  const current = await accountAudienceOf(tx, account);
  if (!sameAudience(current, change.before)) return { kind: "refused", error: changedSince() };

  if (change.kind === "disconnect") {
    const refused = refusedBy(await decideAccountManage(tx, perms, principal, current));
    if (refused) return refused;
    return isSharedAccount(account)
      ? { kind: "disconnect_shared", account }
      : { kind: "disconnect_org", account };
  }
  if (!isSharedAccount(account)) return { kind: "refused", error: conflict(NOT_ALLOWED, "audience_fixed") };
  const after = change.after;
  if (!after || (after.kind !== "company" && after.kind !== "units" && after.kind !== "people"))
    return { kind: "refused", error: changedSince() };

  if (change.kind === "grant") {
    const refused = refusedBy(await decideAudienceChange(tx, perms, principal, current, after));
    if (refused) return refused;
    return { kind: "grant", account, from: current, to: after };
  }

  // revoke: exactly the targets the card removes, never the last one.
  if (current.kind !== "units" && current.kind !== "people")
    return { kind: "refused", error: changedSince() };
  const removing = new Set(targetsOf(change.target));
  const ids = targetsOf(current).filter((id) => removing.has(id));
  const rest = targetsOf(current).filter((id) => !removing.has(id));
  if (ids.length === 0 || ids.length !== removing.size) return { kind: "refused", error: changedSince() };
  if (rest.length === 0) return { kind: "refused", error: conflict(NOT_ALLOWED, "audience_empty") };
  const manage = refusedBy(await decideAccountManage(tx, perms, principal, current));
  if (manage) return manage;
  const narrowed = refusedBy(
    await decideAccountManage(tx, perms, principal, withTargets(current.kind, rest)),
  );
  if (narrowed) return narrowed;
  return { kind: "revoke", account, removed: { kind: current.kind, ids } };
}

/** The receipt a confirmed change becomes (`set` for `transition`). */
function receiptOf(
  row: AnyConnectRequestRow,
  change: ConnectStoredChange,
  applied: ConnectApplied | null,
): Omit<ConnectRequestChange, "widget" | "state"> {
  const undoable = change.kind !== "disconnect";
  return {
    station: CONNECT_STATION.resume,
    outcome: change.kind === "grant" ? "granted" : change.kind === "revoke" ? "revoked" : "disconnected",
    audience: change.after as Record<string, unknown> | null,
    change: { ...change, ...(applied ? { applied } : {}) } as unknown as Record<string, unknown>,
    resultCode: null,
    expiresAt: null,
    // R-04: a disconnect is never undone; it offers Connect again.
    undoHash: undoable ? newUndoHash(row.id) : null,
    undoUntil: undoable ? undoUntil(Date.now()) : null,
  };
}

/** Fails a pending confirm (`not_allowed`, or `service_down` when 07.40's own transaction failed) and audits it. */
async function failPending(
  tx: Tx,
  core: Core,
  pending: AnyConnectRequestRow,
  code: ConnectErrorCode,
  auditCode: string,
): Promise<void> {
  const failed = await transition(tx, pending, { widget: "confirm", state: "failed" }, { resultCode: code });
  if (failed) await updateConnectCard(tx, core, failed);
  await auditDecision(tx, core, pending, "confirm", "refused", auditCode);
}

/**
 * Undo is refused for good (`changed_since`): the receipt stays what it was, without Undo, and records why (the
 * existing "not allowed" result); nothing else changes.
 */
async function dropUndo(tx: Tx, core: Core, row: AnyConnectRequestRow): Promise<void> {
  const pending = await transition(tx, row, { widget: "receipt", state: "pending" });
  const done = pending
    ? await transition(
        tx,
        pending,
        { widget: "receipt", state: "done" },
        { undoHash: null, undoUntil: null, resultCode: "not_allowed" },
      )
    : null;
  if (done) await updateConnectCard(tx, core, done);
  await auditDecision(tx, core, row, "receipt", "refused", "changed_since");
}

/** How an Undo reverses exactly what its confirm applied, and the audience it leaves. */
type UndoPlan =
  | { kind: "refused"; error: HttpError }
  | { kind: "change"; from: ConnectorAccountAudience; to: SharedAudience; audience: ConnectorAccountAudience }
  | { kind: "revoke"; targets: "units" | "people"; ids: string[]; audience: ConnectorAccountAudience };

/**
 * Decides an Undo again, now, as the asker, on the account's current audience (which the version check found to be the
 * one the confirm left):
 * - a grant that added targets: they are removed (`revokeAccountTarget` each), decided like a revoke (the current and
 *   the remaining audience); one that widened to everyone goes back to the card's "before" (`decideAudienceChange`);
 * - a revoke: the removed targets are added back (`decideAudienceChange` to the current audience plus them), only while
 *   the asker may still give them.
 */
async function decideUndo(
  tx: Tx,
  perms: PermissionService,
  principal: Principal,
  account: AccountRow,
  change: ConnectStoredChange,
  applied: ConnectApplied,
): Promise<UndoPlan> {
  const current = await accountAudienceOf(tx, account);
  const refused = (d: AccountAudienceDecision): UndoPlan | null =>
    d.allowed ? null : { kind: "refused", error: refusalError(d.refusal) };

  if (change.kind === "grant" && applied.added?.kind === "company") {
    const before = change.before;
    if (before.kind !== "units" && before.kind !== "people")
      return { kind: "refused", error: changedSince() };
    const denied = refused(await decideAudienceChange(tx, perms, principal, current, before));
    if (denied) return denied;
    return { kind: "change", from: current, to: before, audience: before };
  }
  if (change.kind === "grant" && applied.added && "ids" in applied.added) {
    const { kind, ids } = applied.added;
    if (current.kind !== kind) return { kind: "refused", error: changedSince() };
    const adding = new Set(ids);
    const present = targetsOf(current).filter((id) => adding.has(id));
    const rest = targetsOf(current).filter((id) => !adding.has(id));
    if (present.length !== adding.size) return { kind: "refused", error: changedSince() };
    if (rest.length === 0) return { kind: "refused", error: conflict(NOT_ALLOWED, "audience_empty") };
    const remaining = withTargets(kind, rest);
    const manage = refused(await decideAccountManage(tx, perms, principal, current));
    if (manage) return manage;
    const narrowed = refused(await decideAccountManage(tx, perms, principal, remaining));
    if (narrowed) return narrowed;
    return { kind: "revoke", targets: kind, ids: present, audience: remaining };
  }
  if (change.kind === "revoke" && applied.removed) {
    const { kind, ids } = applied.removed;
    if (current.kind !== kind) return { kind: "refused", error: changedSince() };
    const to = withTargets(kind, [...targetsOf(current), ...ids]);
    const denied = refused(await decideAudienceChange(tx, perms, principal, current, to));
    if (denied) return denied;
    return { kind: "change", from: current, to, audience: to };
  }
  return { kind: "refused", error: notDecidable() };
}

/**
 * 07.41-25 security review: whether `account` (held `for update`) is still the very credential the connect sealed, by
 * the version its storing transaction computed and the receipt kept (`candidate.accountVersion`). Missing = no.
 */
function stillConnectedVersion(
  row: AnyConnectRequestRow,
  account: Pick<AccountRow, "id" | "connectedAt">,
): string | null {
  const version = (row.candidate as { accountVersion?: unknown } | null)?.accountVersion;
  return typeof version === "string" && accountVersionOf(account) === version ? version : null;
}

/**
 * The audience Connect again asks for: a disconnected account's audience before the disconnect (a connections card's
 * "before"), or the connect request's own (the asker alone when none was stored). Null when it cannot be read.
 */
function oldAudienceOf(row: AnyConnectRequestRow): ConnectorAccountAudience | null {
  if (row.intent === "connections") {
    const change = ConnectStoredChange.safeParse(row.change);
    return change.success ? change.data.before : null;
  }
  if (row.audience === null) return { kind: "owner" };
  const stored = ConnectorAccountAudience.safeParse(row.audience);
  return stored.success ? stored.data : null;
}

/** The route options every decision shares (a fresh config per route: the rate-limit plugin appends to it). */
function decisionRoute<B extends z.ZodTypeAny>(core: Core, body: B) {
  return {
    config: {
      authz: "user" as const,
      rateLimit: {
        max: CONNECT_DECISIONS_PER_MINUTE,
        timeWindow: "1 minute",
        hook: "preHandler" as const,
        keyGenerator: (r: FastifyRequest) => `connect-decide:${r.auth?.userId ?? r.ip}`,
      },
    },
    onRequest: core.identity.requireUser,
    logLevel: "info" as const,
    schema: {
      tags: ["chat"],
      params: z.object({ requestId: Id }),
      body,
      response: { 200: ConnectDecisionAnswer },
    },
  };
}

/** Registers confirm, cancel, undo and connect-again inside `registerConnectUserRoutes`' `/api/v1` scope. */
export function registerConnectConfirmRoutes(
  scope: App,
  core: Core,
  deps: { perms: PermissionService },
): void {
  const { perms } = deps;

  // ------------------------------------------------------------------------------------------------ confirm
  scope.post(
    "/connect/:requestId/confirm",
    decisionRoute(core, ConnectConfirmBody),
    async (req, reply): Promise<ConnectDecisionAnswer> => {
      reply.header("cache-control", "no-store");
      const { requestId } = req.params;
      const { actionHash } = req.body;
      const { organizationId, userId } = authOf(req);
      const principal: Principal = { kind: "user", userId };

      const decided = await core.db.withTenant(tenant(req), async (tx) => {
        const row = await loadDecidableRequest(tx, perms, requestId, { lock: true });
        if (!row) throw cardNotFound();
        markDecided(req);
        if (row.widget === "confirm" && row.state === "idle" && lapsed(row)) {
          const expired = await transition(tx, row, { widget: "confirm", state: "expired" });
          if (expired) await updateConnectCard(tx, core, expired);
          return { kind: "error" as const, error: conflict(EXPIRED, "card_expired") };
        }
        if (row.change?.kind === "update") {
          if (
            row.widget !== "confirm" ||
            row.state !== "idle" ||
            row.actionHash !== actionHash ||
            isSessionRequest(row)
          )
            throw notDecidable();
          // DNS runs outside the row lock. The version writer verifies this exact
          // card again before publishing and closes it in the same transaction.
          return { kind: "update" as const };
        }
        const change = confirmChangeOf(row, actionHash);
        // One use (T-07.41-16-02): the move to pending is optimistic on the row this tap decided from.
        const pending = await transition(tx, row, { widget: "confirm", state: "pending" }, { station: 7 });
        if (!pending) throw notDecidable();

        const plan = await decideConfirm(tx, perms, principal, await heldAccount(tx, row.accountId), change);
        if (plan.kind === "refused") {
          await failPending(tx, core, pending, "not_allowed", plan.error.code);
          return { kind: "error" as const, error: plan.error };
        }
        if (
          plan.kind === "disconnect_member" ||
          plan.kind === "disconnect_org" ||
          plan.kind === "disconnect_bot"
        ) {
          // 07.40's member removal and organization disconnect run their own transactions: the card shows the
          // change under way, and the receipt follows once they have answered.
          await updateConnectCard(tx, core, pending);
          return { kind: "later" as const, plan, pending, change };
        }

        let grant: SharedGrant | null = null;
        let applied: ConnectApplied | null = null;
        if (plan.kind === "grant") {
          await changeAccountAudience(tx, core, {
            row: plan.account,
            from: plan.from,
            to: plan.to,
            changedBy: userId,
          });
          const added =
            plan.to.kind === "company" || plan.from.kind !== plan.to.kind
              ? ({ kind: "company" } as const)
              : {
                  kind: plan.to.kind,
                  ids: targetsOf(plan.to).filter((id) => !targetsOf(plan.from).includes(id)),
                };
          applied = { added, version: (await audienceVersionOf(tx, plan.account.id)) ?? "" };
        } else if (plan.kind === "revoke") {
          for (const id of plan.removed.ids) {
            await revokeAccountTarget(tx, core, {
              row: plan.account,
              kind: plan.removed.kind === "units" ? "unit" : "user",
              targetId: id,
            });
          }
          applied = { removed: plan.removed, version: (await audienceVersionOf(tx, plan.account.id)) ?? "" };
        } else {
          grant = await disconnectSharedAccount(tx, core, plan.account);
        }
        const done = await transition(
          tx,
          pending,
          { widget: "receipt", state: "done" },
          receiptOf(row, change, applied),
        );
        if (!done) throw notDecidable();
        await updateConnectCard(tx, core, done);
        await auditDecision(tx, core, done, "confirm", "confirmed");
        await emitConfirmed(tx, core, done, userId);
        return { kind: "done" as const, grant, serverId: plan.account.serverId };
      });

      if (decided.kind === "error") throw decided.error;
      if (decided.kind === "update") {
        const claim = async (tx: Tx) => {
          const current = await loadDecidableRequest(tx, perms, requestId, { lock: true });
          if (
            current?.widget !== "confirm" ||
            current.state !== "idle" ||
            current.actionHash !== actionHash ||
            current.change?.kind !== "update" ||
            lapsed(current)
          )
            return null;
          return transition(tx, current, { widget: "confirm", state: "pending" }, { station: 7 });
        };
        try {
          await saveApiConnectorEdit(
            core,
            { organizationId, userId },
            {
              requestId,
              actionHash,
              complete: async (tx) => {
                const pending = await claim(tx);
                if (!pending) return false;
                const done = await transition(
                  tx,
                  pending,
                  { widget: "receipt", state: "done" },
                  {
                    station: CONNECT_STATION.resume,
                    outcome: "updated",
                    resultCode: null,
                    expiresAt: null,
                    undoHash: null,
                    undoUntil: null,
                  },
                );
                if (!done) return false;
                await updateConnectCard(tx, core, done);
                await auditDecision(tx, core, done, "confirm", "confirmed");
                await emitConfirmed(tx, core, done, userId);
                return true;
              },
            },
          );
          return { ok: true };
        } catch (error) {
          if (error instanceof HttpError) {
            await core.db.withTenant(tenant(req), async (tx) => {
              const pending = await claim(tx);
              if (pending)
                await failPending(
                  tx,
                  core,
                  pending,
                  error.code === "edit_conflict" ? "edit_conflict" : "not_allowed",
                  error.code,
                );
            });
          }
          throw error;
        }
      }
      if (decided.kind === "done") {
        // After the commit, best effort: the account is gone whatever the issuer answers.
        if (decided.grant) await revokeSharedGrant(core, decided.serverId, decided.grant);
        return { ok: true };
      }

      // A personal account, the organization's primary account or (07.41-25) a bot's fixed account: their own
      // disconnects, then the receipt.
      const { plan, pending, change } = decided;
      let removed = false;
      let failure: ConnectErrorCode | null = null;
      try {
        const result =
          plan.kind === "disconnect_bot"
            ? await disconnectBotAccount(core, perms, {
                organizationId,
                userId,
                agentId: plan.agentId,
                serverId: plan.account.serverId,
              }).catch((err: unknown) => {
                // 404: the account or the bot is gone; 403: D-30 no longer allows the asker. Nothing was removed.
                if (err instanceof HttpError) return null;
                throw err;
              })
            : plan.kind === "disconnect_member"
              ? await disconnect(core, {
                  organizationId,
                  userId,
                  serverId: plan.account.serverId,
                  connectionId: plan.account.id,
                })
              : await disconnectOrg(core, {
                  organizationId,
                  serverId: plan.account.serverId,
                  actingUserId: userId,
                  accountId: plan.account.id,
                });
        removed = result !== null;
        if (!removed) failure = "not_allowed";
      } catch {
        failure = "service_down";
      }
      await core.db.withTenant(tenant(req), async (tx) => {
        const current = await loadAnyConnectRequest(tx, pending.id, { lock: true });
        if (current?.widget !== "confirm" || current.state !== "pending") return;
        if (failure) {
          await failPending(
            tx,
            core,
            current,
            failure,
            failure === "not_allowed" ? "changed_since" : failure,
          );
          return;
        }
        const done = await transition(
          tx,
          current,
          { widget: "receipt", state: "done" },
          receiptOf(current, change, null),
        );
        if (!done) return;
        await updateConnectCard(tx, core, done);
        await auditDecision(tx, core, done, "confirm", "confirmed");
        await emitConfirmed(tx, core, done, userId);
      });
      if (failure === "not_allowed") throw changedSince();
      if (failure) throw conflict("The service did not answer. Try again later.", "service_down");
      return { ok: true };
    },
  );

  // ------------------------------------------------------------------------------------------------ cancel
  scope.post(
    "/connect/:requestId/cancel",
    decisionRoute(core, ConnectCancelBody),
    async (req, reply): Promise<ConnectDecisionAnswer> => {
      reply.header("cache-control", "no-store");
      const { requestId } = req.params;
      const { actionHash } = req.body;
      const refused = await core.db.withTenant(tenant(req), async (tx) => {
        const row = await loadDecidableRequest(tx, perms, requestId, { lock: true });
        if (!row) throw cardNotFound();
        markDecided(req);
        if (row.widget === "confirm" && row.state === "idle" && lapsed(row)) {
          const expired = await transition(tx, row, { widget: "confirm", state: "expired" });
          if (expired) await updateConnectCard(tx, core, expired);
          return conflict(EXPIRED, "card_expired");
        }
        if (
          row.widget !== "confirm" ||
          row.state !== "idle" ||
          !row.actionHash ||
          row.actionHash !== actionHash
        )
          throw notDecidable();
        if (row.change?.kind === "update") await cancelApiEdit(tx, requestId, actionHash);
        const pending = await transition(tx, row, { widget: "confirm", state: "pending" });
        const cancelled = pending
          ? await transition(tx, pending, { widget: "confirm", state: "cancelled" }, { resultCode: null })
          : null;
        if (!cancelled) throw notDecidable();
        await updateConnectCard(tx, core, cancelled);
        await auditDecision(tx, core, cancelled, "confirm", "cancelled");
        return null;
      });
      if (refused) throw refused;
      return { ok: true };
    },
  );
  // ------------------------------------------------------------------------------------------------ undo
  scope.post(
    "/connect/:requestId/undo",
    decisionRoute(core, ConnectUndoBody),
    async (req, reply): Promise<ConnectDecisionAnswer> => {
      reply.header("cache-control", "no-store");
      const { requestId } = req.params;
      const { undoHash } = req.body;
      const { organizationId, userId } = authOf(req);
      const principal: Principal = { kind: "user", userId };

      const decided = await core.db.withTenant(tenant(req), async (tx) => {
        const row = await loadDecidableRequest(tx, perms, requestId, { lock: true });
        if (!row) throw cardNotFound();
        markDecided(req);
        if (
          row.widget !== "receipt" ||
          row.state !== "done" ||
          !row.undoHash ||
          row.undoHash !== undoHash ||
          (row.outcome !== "connected" && row.outcome !== "granted" && row.outcome !== "revoked")
        )
          throw notDecidable();
        if (!row.undoUntil || Date.parse(row.undoUntil) <= Date.now())
          return { kind: "error" as const, error: conflict(UNDO_EXPIRED, "undo_expired") };

        if (row.outcome === "connected") {
          const account = await heldAccount(tx, row.accountId);
          if (account && isSharedAccount(account)) {
            // 07.41 review HI-02: a shared account this card connected is removed through 07.40's shared disconnect,
            // decided again now as the asker (`decideAccountManage`), and only while its audience is still the one
            // the card connected it for (any change since is someone else's to keep: `changed_since`).
            // 07.41-25 security review: and only the credential it sealed, at that version (a re-seal since is someone
            // else's to keep).
            const current = await accountAudienceOf(tx, account);
            const connectedFor = oldAudienceOf(row);
            if (
              !connectedFor ||
              !sameAudience(current, connectedFor) ||
              stillConnectedVersion(row, account) === null
            ) {
              await dropUndo(tx, core, row);
              return { kind: "error" as const, error: changedSince() };
            }
            const manage = await decideAccountManage(tx, perms, principal, current);
            if (!manage.allowed) {
              await auditDecision(tx, core, row, "receipt", "refused", manage.refusal.code);
              return { kind: "error" as const, error: refusalError(manage.refusal) };
            }
            const grant = await disconnectSharedAccount(tx, core, account);
            const pending = await transition(
              tx,
              row,
              { widget: "receipt", state: "pending" },
              { undoHash: null },
            );
            const undone = pending
              ? await transition(
                  tx,
                  pending,
                  { widget: "receipt", state: "done" },
                  { outcome: "undone", undoHash: null, undoUntil: null, resultCode: null },
                )
              : null;
            if (!undone) throw notDecidable();
            await updateConnectCard(tx, core, undone);
            await auditDecision(tx, core, undone, "receipt", "undone");
            return { kind: "done" as const, grant, serverId: account.serverId };
          }
          // 07.41-25 (gap A): Undo of a bot's fixed account this card connected removes it through the bot's own
          // Disconnect (`disconnectBotAccount`: D-30 decided again as the tapper, then its own transactions), only while
          // it is still the bot's account the card connected (else `changed_since`).
          if (account?.custody === "bot") {
            const connectedFor = oldAudienceOf(row);
            // 07.41-25 security review: only the very account this card connected, at the version it saved (held
            // `for update` here; a replacement since is someone else's to keep).
            const version = stillConnectedVersion(row, account);
            if (
              connectedFor?.kind !== "bot" ||
              connectedFor.agentId !== account.agentId ||
              version === null
            ) {
              await dropUndo(tx, core, row);
              return { kind: "error" as const, error: changedSince() };
            }
            const pending = await transition(
              tx,
              row,
              { widget: "receipt", state: "pending" },
              { undoHash: null },
            );
            if (!pending) throw notDecidable();
            await updateConnectCard(tx, core, pending);
            return {
              kind: "later" as const,
              pending,
              account,
              bot: { agentId: connectedFor.agentId, version },
              undoHash: row.undoHash,
            };
          }
          // Undo of a personal connect removes that account, the asker's own, through 07.40's member removal (its
          // own transactions): the hash is spent now, so a second tap finds nothing to undo.
          if (account?.custody !== "member" || account.ownerUserId !== userId) {
            await dropUndo(tx, core, row);
            return { kind: "error" as const, error: changedSince() };
          }
          const pending = await transition(
            tx,
            row,
            { widget: "receipt", state: "pending" },
            { undoHash: null },
          );
          if (!pending) throw notDecidable();
          await updateConnectCard(tx, core, pending);
          return { kind: "later" as const, pending, account, bot: null, undoHash: row.undoHash };
        }

        const change = ConnectStoredChange.safeParse(row.change);
        const applied = ConnectApplied.safeParse((row.change as { applied?: unknown } | null)?.applied);
        if (!change.success || !applied.success) throw notDecidable();
        const account = await heldAccount(tx, row.accountId);
        // T-07.41-16-04: someone else's edit since (any audience write moves the version) is never undone over.
        if (
          !account ||
          !isSharedAccount(account) ||
          (await audienceVersionOf(tx, account.id)) !== applied.data.version
        ) {
          await dropUndo(tx, core, row);
          return { kind: "error" as const, error: changedSince() };
        }
        const plan = await decideUndo(tx, perms, principal, account, change.data, applied.data);
        if (plan.kind === "refused") {
          await auditDecision(tx, core, row, "receipt", "refused", plan.error.code);
          return { kind: "error" as const, error: plan.error };
        }
        if (plan.kind === "change") {
          await changeAccountAudience(tx, core, {
            row: account,
            from: plan.from,
            to: plan.to,
            changedBy: userId,
          });
        } else {
          for (const id of plan.ids) {
            await revokeAccountTarget(tx, core, {
              row: account,
              kind: plan.targets === "units" ? "unit" : "user",
              targetId: id,
            });
          }
        }
        const pending = await transition(
          tx,
          row,
          { widget: "receipt", state: "pending" },
          { undoHash: null },
        );
        const undone = pending
          ? await transition(
              tx,
              pending,
              { widget: "receipt", state: "done" },
              {
                outcome: "undone",
                audience: plan.audience as Record<string, unknown>,
                undoHash: null,
                undoUntil: null,
                resultCode: null,
              },
            )
          : null;
        if (!undone) throw notDecidable();
        await updateConnectCard(tx, core, undone);
        await auditDecision(tx, core, undone, "receipt", "undone");
        return { kind: "done" as const, grant: null, serverId: account.serverId };
      });

      if (decided.kind === "error") throw decided.error;
      if (decided.kind === "done") {
        // After the commit, best effort: a removed shared account's grant is revoked at its issuer.
        if (decided.grant) await revokeSharedGrant(core, decided.serverId, decided.grant);
        return { ok: true };
      }

      // Undo of a connect: the member's own Disconnect (`connector.disconnected`), or the bot's (07.41-25,
      // `connector.bot_account_disconnected`, D-30 decided again inside), then the receipt.
      const { pending, account, bot } = decided;
      let failure: "gone" | "refused" | "error" | null = null;
      try {
        if (bot !== null) {
          // The same version again, checked before the grant is revoked and under the row lock before the delete.
          await disconnectBotAccount(core, perms, {
            organizationId,
            userId,
            agentId: bot.agentId,
            serverId: account.serverId,
            expectedVersion: bot.version,
          });
        } else {
          const removed = await disconnect(core, {
            organizationId,
            userId,
            serverId: account.serverId,
            connectionId: account.id,
          });
          if (!removed) failure = "gone";
        }
      } catch (err) {
        // A bot Disconnect answers 404 when the account or the bot is gone, 403 when D-30 no longer allows the tapper.
        failure =
          err instanceof HttpError && err.statusCode === 404
            ? "gone"
            : err instanceof HttpError && err.statusCode === 403
              ? "refused"
              : "error";
      }
      await core.db.withTenant(tenant(req), async (tx) => {
        const current = await loadAnyConnectRequest(tx, pending.id, { lock: true });
        if (current?.widget !== "receipt" || current.state !== "pending") return;
        const set: Omit<ConnectRequestChange, "widget" | "state"> =
          failure === "error" || failure === "refused"
            ? // The account is still there: Undo stays offered, with the same hash, for another try.
              { undoHash: decided.undoHash }
            : failure === "gone"
              ? { undoHash: null, undoUntil: null, resultCode: "not_allowed" }
              : { outcome: "undone", undoHash: null, undoUntil: null, resultCode: null };
        const done = await transition(tx, current, { widget: "receipt", state: "done" }, set);
        if (!done) return;
        await updateConnectCard(tx, core, done);
        if (failure)
          await auditDecision(
            tx,
            core,
            done,
            "receipt",
            "refused",
            failure === "gone" ? "changed_since" : failure === "refused" ? "not_allowed" : "service_down",
          );
        else await auditDecision(tx, core, done, "receipt", "undone");
      });
      if (failure === "gone") throw changedSince();
      if (failure === "refused") throw forbidden(NOT_ALLOWED, "not_allowed");
      if (failure) throw conflict("The service did not answer. Try again later.", "service_down");
      return { ok: true };
    },
  );

  // ------------------------------------------------------------------------------------------------ connect again
  scope.post(
    "/connect/:requestId/connect-again",
    decisionRoute(core, ConnectAgainBody),
    async (req, reply): Promise<ConnectDecisionAnswer> => {
      reply.header("cache-control", "no-store");
      const { requestId } = req.params;
      const { actionHash } = req.body;
      const { userId } = authOf(req);
      const refused = await core.db.withTenant(tenant(req), async (tx) => {
        const row = await loadDecidableRequest(tx, perms, requestId, { lock: true });
        if (!row) throw cardNotFound();
        markDecided(req);
        // R-04: Connect again follows a disconnect, or an undone connect; never a grant or a revoke.
        const reconnectable =
          row.outcome === "disconnected" || (row.outcome === "undone" && row.intent === "connect");
        if (
          row.widget !== "receipt" ||
          row.state !== "done" ||
          !reconnectable ||
          !row.serverId ||
          !row.actionHash ||
          row.actionHash !== actionHash
        )
          throw notDecidable();
        const audience = oldAudienceOf(row);
        if (!audience) throw notDecidable();
        // 07.41 review ME-01: what the first pass decided before its card is decided again. After outside content only
        // the asker's own account (R-05).
        if (row.tainted && audience.kind !== "owner") {
          await auditDecision(tx, core, row, "receipt", "refused", "outside_content");
          return forbidden(NOT_ALLOWED, "outside_content");
        }
        // Station 2 again: the old audience is decided now, as the asker.
        const rights = await decideAccountAudience(tx, perms, { kind: "user", userId }, audience);
        if (!rights.allowed) {
          await auditDecision(tx, core, row, "receipt", "refused", rights.refusal.code);
          return refusalError(rights.refusal);
        }
        // The server as it is now: the public list's gate (its host shown again, never after outside content until
        // connected), and the way in it takes (a key server asks for the key, never a sign-in that cannot start).
        const [server] = await tx
          .select({
            id: mcpServers.id,
            registryName: mcpServers.registryName,
            url: mcpServers.url,
            authMode: mcpServers.authMode,
            installOrigin: mcpServers.installOrigin,
            transport: mcpServers.transport,
          })
          .from(mcpServers)
          .where(eq(mcpServers.id, row.serverId))
          .limit(1);
        const gate = server ? await publicListGate(tx, server, userId, row.tainted) : null;
        if (!server || !gate?.ok) {
          await auditDecision(
            tx,
            core,
            row,
            "receipt",
            "refused",
            gate?.ok === false ? gate.reason : "not_allowed",
          );
          return forbidden(NOT_ALLOWED, "not_allowed");
        }
        const hosted = isProviderHostedMode(server.authMode)
          ? await advancedWayIn(core, tx, {
              organizationId: row.organizationId,
              userId,
              serverId: server.id,
              entryId: "",
              said: row.service,
            })
          : null;
        if (hosted?.kind === "unavailable" || hosted?.kind === "refused") {
          await auditDecision(tx, core, row, "receipt", "refused", "not_allowed");
          return forbidden(NOT_ALLOWED, "not_allowed");
        }
        const keyed = !hosted && (row.wayIn === "key" || !usesOAuthSignIn(server.authMode));
        const widget: ConnectWidget =
          hosted && hosted.kind !== "ready" ? hosted.kind : keyed ? "secret" : "sign_in";
        // An old receipt must never replay its previous account or draft binding.
        const api = isApiConnector(server.transport);
        const version = api ? await latestApiVersion(tx, server.id) : null;
        const target =
          api && audience.kind === "owner" ? await apiMemberTarget(tx, userId, server.id, row.label) : null;
        if ((api && !version) || target === "connected") {
          await auditDecision(tx, core, row, "receipt", "refused", "not_allowed");
          return forbidden(NOT_ALLOWED, "not_allowed");
        }
        const wayIn = hosted ? "advanced" : keyed ? "key" : api ? "company_app" : row.wayIn;
        const apiAgain = randomToken(16);
        const candidate = version
          ? {
              apiVersionId: version.id,
              draftSha256: version.definitionSha256,
              apiAgain,
              ...(target ? { apiReconnect: target } : {}),
            }
          : {
              ...Object.fromEntries(
                // The earlier receipt's account version names a credential this new sign-in never sealed.
                Object.entries((row.candidate ?? {}) as Record<string, unknown>).filter(
                  ([k]) => k !== "unreviewed" && k !== "accountVersion",
                ),
              ),
              ...(gate.unreviewed ? { unreviewed: gate.unreviewed } : {}),
            };
        const pending = await transition(tx, row, { widget: "receipt", state: "pending" });
        const signIn = pending
          ? await transition(
              tx,
              pending,
              { widget, state: "idle" },
              {
                station: CONNECT_STATION.signIn,
                audience: rights.audience as Record<string, unknown>,
                wayIn,
                candidate,
                actionHash: version
                  ? actionHashOf({
                      requestId: row.id,
                      serverId: server.id,
                      label: row.label,
                      audience: rights.audience,
                      wayIn,
                      draftSha256: version.definitionSha256,
                      apiAgain,
                      apiReconnect: target ?? undefined,
                    })
                  : keyed
                    ? // The key route recomputes the hash of what the card states (`statedHashOf`): no server widening
                      // (a widening the first card stated is not this card's), the public-list host shown now.
                      actionHashOf({
                        requestId: row.id,
                        serverId: row.serverId,
                        label: row.label,
                        audience: rights.audience,
                        wayIn: "key",
                        unreviewed: gate.unreviewed,
                      })
                    : // A fresh hash: a flow record or a tap of the earlier sign-in never completes this one.
                      canonicalHash({
                        v: 1,
                        requestId: row.id,
                        serverId: row.serverId,
                        label: row.label,
                        audience: sortedAudience(rights.audience),
                        wayIn,
                        ...(gate.unreviewed ? { unreviewed: gate.unreviewed } : {}),
                        again: randomToken(16),
                      }),
                expiresAt: expiresAtFor(widget),
                outcome: null,
                // 07.41-18 review: a server widening the first card stated is not this card's (its hash binds none).
                ...(serverWideningOf(row.change) ? { change: null } : {}),
                undoHash: null,
                undoUntil: null,
                accountId: null,
                providerLabel: null,
                resultCode: null,
              },
            )
          : null;
        if (!signIn) throw notDecidable();
        if (hosted) await attachAdvancedWaiter(core, tx, signIn);
        await updateConnectCard(tx, core, signIn);
        await auditDecision(tx, core, signIn, "receipt", "connect_again");
        return null;
      });
      if (refused) throw refused;
      return { ok: true };
    },
  );
}
