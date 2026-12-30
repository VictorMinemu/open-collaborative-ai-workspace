import { ConnectErrorCode, isAgentCardRoute } from "@ocw/contracts";
import { connectorAccounts, conversations, messageCardFollows, messages, type Tx, tenantOf } from "@ocw/db";
import { eq } from "drizzle-orm";
import type { Core } from "../../core";
import { canonicalHash } from "../../lib/canonical-json";
import type { ConnectCards } from "../../lib/chat-agent-bridge";
import { randomToken } from "../../lib/crypto";
import { HttpError } from "../../lib/errors";
import { createConversationAccess } from "../chat";
import { accountVersionOf } from "../connectors";
import { isSharedAccount } from "../connectors/account-store";
import { notifyUsers } from "../notification";
import type { PermissionService } from "../organization";
import { chatRouteOf, sessionRouteOf } from "./connect-card";
import { continuationMarks } from "./connect-marks";
import { readsSession } from "./connect-origin";
import { providerLabelMismatch } from "./connect-pipeline";
import {
  type AnyConnectRequestRow,
  expiresAtFor,
  isSessionRequest,
  loadAnyConnectRequest,
  transition,
  undoUntil,
} from "./connect-requests";
import { updateConnectCard } from "./connect-view";

/**
 * Phase 07.41 (D-02 stations 7–8, D-03, R-03; CC-10 … CC-12): how a connect request's sign-in ends.
 *
 * - `failConnectRequest`: the request fails with a closed `ConnectErrorCode` (the card words it and offers Try again
 *   when it is retryable). An idle or failed request passes through pending (the transition table has no idle →
 *   failed), so a refused tap and a cancelled sign-in end in the same place. A request whose card already expired is
 *   marked expired instead. No bot turn is started.
 * - `completeConnectRequest`: the account is saved and its tools probed (the callback did both before calling): the
 *   request becomes the receipt (done, `connected`, the account id, the provider's account name when it is not the
 *   one asked for, 07.41-18, and a one-use Undo
 *   for 24 hours, 07.41-16: `undo_hash`, `undo_until`) and the bot gets one
 *   `agent.card_action.v1` with `connected`, for the asker, carrying the request's taint and the originating turn's
 *   live marks into the new turn (`continuationMarks`), so it continues the original request.
 * - `registerConnectCards`: the `ConnectCards` provider the connectors module's OAuth callback calls through the bridge
 *   (it never imports this module). Both act only on the transaction user's own request (owner RLS), only while it is
 *   pending under the flow record's hash and server, and answer the card's chat route (validated as an internal app
 *   route) so the browser lands back in the chat, or null (then the callback's own Settings redirect stands).
 *
 * 07.42-19 (ADR-0117 §6): a session's request ends the same way in its session. It is loaded even when the author lost
 * the session meanwhile, so the card closes, but then the route is null. No bot is told and no turn starts.
 */

/** A fresh one-use Undo hash (64 hex characters, the contract's `ActionHash`), 07.41-16. */
export const newUndoHash = (requestId: string): string =>
  canonicalHash({ v: 1, undo: requestId, nonce: randomToken(16) });

const lapsed = (row: AnyConnectRequestRow, now = Date.now()): boolean =>
  row.expiresAt !== null && new Date(row.expiresAt).getTime() <= now;

/** What a failed start or save says on its card: a full set of accounts says so (ADR-0191), the rest can be tried again. */
export const failureOf = (err: unknown): ConnectErrorCode =>
  err instanceof HttpError && err.code === "connector_account_cap" ? err.code : "service_down";

/**
 * Fails `row` with `code` and updates its card, in the caller's transaction (as the asker). Null when the request is
 * not open (done, cancelled, superseded, expired) or moved meanwhile.
 */
export async function failConnectRequest<R extends AnyConnectRequestRow>(
  tx: Tx,
  core: Core,
  row: R,
  code: ConnectErrorCode,
): Promise<R | null> {
  const widget = row.widget;
  let current: R | null = row;
  if (current.state !== "idle" && current.state !== "pending" && current.state !== "failed") return null;
  if (lapsed(current)) {
    const expired = await transition(tx, current, { widget, state: "expired" });
    if (expired) await updateConnectCard(tx, core, expired);
    return null;
  }
  if (current.state !== "pending") current = await transition(tx, current, { widget, state: "pending" });
  if (!current) return null;
  const failed = await transition(tx, current, { widget, state: "failed" }, { resultCode: code });
  if (failed) await updateConnectCard(tx, core, failed);
  return failed;
}

/**
 * Where the request's card is read, the way the web builds permalinks; null unless it is an internal app route. Built
 * from stored ids alone. A session's is answered only while the transaction's user may read it.
 */
async function cardRouteOf(
  tx: Tx,
  perms: PermissionService,
  row: AnyConnectRequestRow,
): Promise<string | null> {
  if (isSessionRequest(row)) {
    const route = sessionRouteOf(row.workSessionId, row.id);
    return route && isAgentCardRoute(route) && (await readsSession(tx, perms, row.workSessionId))
      ? route
      : null;
  }
  if (!row.cardMessageId) return null;
  const [conv] = await tx
    .select({
      kind: conversations.kind,
      parentConversationId: conversations.parentConversationId,
      rootMessageId: conversations.rootMessageId,
    })
    .from(conversations)
    .where(eq(conversations.id, row.conversationId))
    .limit(1);
  const [message] = await tx
    .select({ threadId: messages.threadId, deletedAt: messages.deletedAt })
    .from(messages)
    .where(eq(messages.id, row.cardMessageId))
    .limit(1);
  if (!conv || !message || message.deletedAt) return null;
  const route = chatRouteOf({
    kind: conv.kind,
    conversationId: row.conversationId,
    parentConversationId: conv.parentConversationId,
    rootMessageId: conv.rootMessageId,
    messageId: row.cardMessageId,
    messageThreadId: message.threadId,
  });
  return route && isAgentCardRoute(route) ? route : null;
}

/** The transaction user's own request the flow record names, when the record's hash (and server) still match it. */
async function requestOf(
  tx: Tx,
  p: { requestId: string; actionHash: string; userId: string; serverId?: string },
): Promise<AnyConnectRequestRow | null> {
  if (tenantOf(tx).userId !== p.userId) return null;
  const row = await loadAnyConnectRequest(tx, p.requestId, { lock: true });
  if (!row || row.askerUserId !== p.userId || row.actionHash !== p.actionHash) return null;
  if (p.serverId !== undefined && row.serverId !== p.serverId) return null;
  return row;
}

/**
 * 07.41 review HI-02: whether the Undo route can remove the account a connect just saved (read as the asker): their own
 * personal account, or a shared one (07.40's shared disconnect, decided again at the tap). 07.41-25: or a bot's fixed
 * account (the bot's Disconnect, D-30 decided again at the tap). Anything else gets no Undo.
 *
 * 07.41-25 security review: `version` is the version the storing transaction sealed (`accountVersionOf` of the row it
 * returned). The account is undoable only while it is still at that version (an account re-sealed or replaced since
 * gets no Undo), and that version is what the Undo route compares again before it removes anything.
 */
async function undoable(tx: Tx, accountId: string, userId: string, version: string): Promise<boolean> {
  const [account] = await tx
    .select({
      id: connectorAccounts.id,
      custody: connectorAccounts.custody,
      ownerUserId: connectorAccounts.ownerUserId,
      aadForm: connectorAccounts.aadForm,
      method: connectorAccounts.method,
      connectedAt: connectorAccounts.connectedAt,
    })
    .from(connectorAccounts)
    .where(eq(connectorAccounts.id, accountId))
    .limit(1);
  if (!account || accountVersionOf(account) !== version) return false;
  return (
    account.custody === "bot" ||
    (account.custody === "member" && account.ownerUserId === userId) ||
    isSharedAccount(account)
  );
}

/** See the file's comment: the receipt, then the bot's card action. */
export async function completeConnectRequest(
  tx: Tx,
  core: Core,
  perms: PermissionService,
  p: Parameters<ConnectCards["complete"]>[1],
): Promise<{ route: string | null }> {
  const row = await requestOf(tx, p);
  if (!row) return { route: null };
  const route = await cardRouteOf(tx, perms, row);
  if (row.state !== "pending") return { route };
  if (lapsed(row)) {
    // The card expired while the person was away: the account stays saved; the card says it expired.
    const expired = await transition(tx, row, { widget: row.widget, state: "expired" });
    if (expired) await updateConnectCard(tx, core, expired);
    return { route };
  }
  // 07.41-18 (Pitfall 8): the provider's account name is kept only when it is not the one asked for (an address, or a
  // `name@` local part), so the receipt shows the mismatch line with Undo; a match, or a label that names no account,
  // stores nothing.
  const providerLabel = providerLabelMismatch(row.label, p.providerLabel?.trim() || null);
  const undo = await undoable(tx, p.accountId, p.userId, p.accountVersion);
  const done = await transition(
    tx,
    row,
    { widget: "receipt", state: "done" },
    {
      station: 8,
      outcome: "connected",
      accountId: p.accountId,
      providerLabel,
      resultCode: null,
      expiresAt: null,
      // 07.41-16 (UI-SPEC W5): Undo of a fresh connect removes that account, once, for 24 hours; 07.41 review HI-02:
      // only an account the Undo route can remove (the asker's own, or a shared one), never a receipt that always fails.
      // 07.41-25 security review: the version of the account this connect sealed is kept with the Undo, and Undo removes
      // only that version.
      ...(undo
        ? {
            undoHash: newUndoHash(row.id),
            undoUntil: undoUntil(Date.now()),
            candidate: { ...(row.candidate ?? {}), accountVersion: p.accountVersion },
          }
        : { undoHash: null, undoUntil: null }),
    },
  );
  if (!done) return { route };
  await updateConnectCard(tx, core, done);
  // A session has no bot to continue: its timeline heard of the receipt above.
  if (!isSessionRequest(done) && done.cardMessageId) {
    // R-05 (07.41 review HI-01): the request's taint and the originating turn's marks as they stand now, so a turn that
    // read outside content, a member's data or a session's output after posting the card never continues clean.
    const marks = await continuationMarks(tx, done);
    await core.chatAgent.emitCardAction(
      tx,
      {
        messageId: done.cardMessageId,
        outcome: "approved",
        actorUserId: p.userId,
        turnUserId: p.userId,
        connected: { service: done.service, label: done.label, language: done.language },
        // Set on the re-run turn rows before the event is appended.
        tainted: marks.tainted,
        memberData: marks.memberData,
        sessionOutputRead: marks.sessionOutputRead,
      },
      tenantOf(tx).afterCommit,
    );
  }
  return { route };
}

/** See the file's comment: the request fails, no turn. An unknown code fails as `service_down`. */
export async function failConnectSignIn(
  tx: Tx,
  core: Core,
  perms: PermissionService,
  p: Parameters<ConnectCards["fail"]>[1],
): Promise<{ route: string | null }> {
  const row = await requestOf(tx, p);
  if (!row) return { route: null };
  const route = await cardRouteOf(tx, perms, row);
  if (row.state !== "pending") return { route };
  const parsed = ConnectErrorCode.safeParse(p.code);
  await failConnectRequest(tx, core, row, parsed.success ? parsed.data : "service_down");
  return { route };
}

/** Wakes act under the asker's RLS lens. The server, audience, label and hash were
 * bound at the original ask and are checked again at the tap and callback. */
async function wakeAdvanced(tx: Tx, core: Core, p: Parameters<ConnectCards["wakeAdvanced"]>[1]) {
  const row = await loadAnyConnectRequest(tx, p.requestId, { lock: true });
  if (row?.widget !== "waiting_admin" || row.wayIn !== "advanced" || row.state !== "idle") return false;
  const expired = p.action === "expire" || lapsed(row);
  const release = !expired && p.action === "release" && !!row.serverId && !!row.actionHash;
  const next = release
    ? await transition(
        tx,
        row,
        { widget: "sign_in", state: "idle" },
        { station: 6, expiresAt: expiresAtFor("sign_in") },
      )
    : await transition(
        tx,
        row,
        { widget: "waiting_admin", state: expired ? "expired" : "cancelled" },
        { actionHash: null },
      );
  if (!next) return false;
  await updateConnectCard(tx, core, next);
  // Idle → idle leaves the coarse status unchanged, so updateConnectCard will not notify.
  if (release && !isSessionRequest(next) && next.cardMessageId) {
    const followers = await tx
      .select({ userId: messageCardFollows.userId })
      .from(messageCardFollows)
      .where(eq(messageCardFollows.messageId, next.cardMessageId));
    await notifyUsers(
      tx,
      { core, access: createConversationAccess(core) },
      {
        kind: "card_updated",
        connectionReady: true,
        conversationId: next.conversationId,
        messageId: next.cardMessageId,
        actor: { kind: "agent", id: next.agentId },
        userIds: [next.askerUserId, ...followers.map((r) => r.userId)],
      },
    );
  }
  return release;
}

/** Registers the `ConnectCards` provider (once, at module creation). */
export function registerConnectCards(core: Core, perms: PermissionService): void {
  core.chatAgent.registerConnectCards({
    wakeAdvanced: (tx, input) => wakeAdvanced(tx, core, input),
    complete: (tx, input) => completeConnectRequest(tx, core, perms, input),
    fail: (tx, input) => failConnectSignIn(tx, core, perms, input),
  });
}
