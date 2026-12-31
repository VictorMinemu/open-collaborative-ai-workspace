import type { AgentCardBrowserSignInLink } from "@ocw/contracts";
import { browserContexts, browserSigninRequests, orgMembers, type Tx, tenantOf } from "@ocw/db";
import { and, eq, inArray, lte } from "drizzle-orm";
import type { Core } from "../../core";
import type { PlatformCardInput, SignInCards } from "../../lib/chat-agent-bridge";
import { conflict, forbidden, notFound } from "../../lib/errors";
import type { SandboxdClient } from "../sandbox";
import { auditClosed, contextById } from "./contexts";
import { deliverPrivateClose } from "./private-close";
import { syncCard } from "./signin-card";
import {
  ensurePending,
  holdInSandboxd,
  live,
  liveRequestOf,
  lookAt,
  releaseSignInHold,
  type SignInDeps,
  type SignInRequest,
} from "./signin-complete";
import { lockRequest, lookNext } from "./signin-steps";
import { announce } from "./takeover";

/**
 * The platform-owned sign-in card (07.8-21; D-07, D-08, D-11 F-10, D-12 U-3 U-6, R1, R9, BRW-03). A bot that reaches a
 * page needing an account looks at it and says what it asks (`ocw_browser_signin`, `signin-ask.ts`); the platform checks
 * that on the page, composes the card with the page's own address, holds the page and waits for the turn's member, who
 * answers on the card (`signin-steps.ts`, ADR-0188). What is here is the card's life and the other way, for what only a
 * person can do (a captcha, a passkey, a window of another company): the member takes control in the live view, does it on
 * the page and hands back, and the bot goes on from what the page shows then.
 *
 * The card's state lives in `browser_signin_requests` (the link every reader sees, composed by `linkOf`) and its status
 * pill on the card row. "Not now" (`skip`), the expiry (`expireSignIns`) and a page that ended first (`stopSignIns`: kill
 * switch, module off, crash, idle) close it; of these only "Not now" delivers a turn. Nothing typed, no cookie and no
 * username ever reaches a column but the sealed secret, a log line, the audit or a turn.
 */

export { announceSignIn, SIGNIN_HOLD_MS } from "./signin-complete";

/** The card the server composes (UI-SPEC Surface 2): the page's host, the bot's reason as plain text, no action. */
export function signInCard(p: {
  host: string;
  botName: string;
  reason: string;
  again: boolean;
}): PlatformCardInput {
  return {
    kind: "browser",
    status: "pending",
    title: `Sign in to ${p.host}${p.again ? " again" : ""}`.slice(0, 200),
    fields: [
      { label: "Site", value: p.host },
      { label: "Why", value: p.reason },
      ...(p.again ? [{ label: "What happened", value: "Your saved sign-in expired." }] : []),
    ],
    actions: [],
    summary: `${p.botName} needs someone to sign in to ${p.host} to continue.`.slice(0, 2000),
  };
}

/** The member took control of a page with their waiting sign-in: the card reads "Signing in…". */
export async function markSigningIn(
  tx: Tx,
  core: Pick<Core, "realtime">,
  p: { contextId: string; userId: string },
): Promise<void> {
  const r = await liveRequestOf(tx, p.contextId, p.userId);
  if (!r || r.status === "signing_in") return;
  await tx
    .update(browserSigninRequests)
    .set({ status: "signing_in" })
    .where(eq(browserSigninRequests.id, r.id));
  await syncCard(tx, core, r, "signing_in");
}

/** Control ended without a hand back (idle, a closed socket, lost access): the card waits again. */
export async function backToWaiting(
  tx: Tx,
  core: Pick<Core, "realtime">,
  p: { contextId: string; userId: string },
): Promise<void> {
  const r = await liveRequestOf(tx, p.contextId, p.userId);
  if (r?.status !== "signing_in") return;
  await tx.update(browserSigninRequests).set({ status: "waiting" }).where(eq(browserSigninRequests.id, r.id));
  await syncCard(tx, core, r, "waiting");
}

/**
 * The member handed control back (the live view's `release`) with their sign-in waiting on this page. Nothing is sealed
 * here (ADR-0188): a cookie that changed under their hands proves nothing. They either only looked, and the card waits as
 * it did, or they did something there, and the bot looks at the page and says what came of it, in a turn of its own.
 *
 * Proof pipeline 55 (F-5, U-2): `endLease` ends the member's takeover lease INSIDE the transaction that makes the page
 * theirs alone (`ensurePending`), never before it: no instance, poll or refresh can read the page as public in between
 * while it holds what the member just typed. Every path that returns calls it once; a throw leaves the caller to end the
 * lease itself.
 */
export async function onHandBack(
  deps: SignInDeps,
  p: { organizationId: string; contextId: string; userId: string },
  endLease: (tx: Tx) => Promise<unknown> = async () => {},
): Promise<"none" | "looking" | "waiting"> {
  const { core, client } = deps;
  const tenant = { organizationId: p.organizationId, userId: p.userId };
  const request = await core.db.withTenant(tenant, (tx) => liveRequestOf(tx, p.contextId, p.userId));
  const seen = request
    ? await lookAt(client, {
        orgId: p.organizationId,
        agentId: request.agentId,
        contextId: p.contextId,
      }).catch(() => null)
    : null;
  const out = await core.db.withTenant(tenant, async (tx) => {
    // `endLease` forgets that they typed.
    const page = await contextById(tx, p.contextId);
    const typed = page?.leaseInput === true;
    const r = request ? await lockRequest(tx, request.id) : undefined;
    await endLease(tx);
    // No sign-in of this member waits on the page (a plain takeover): the lease simply ends here.
    if (!r || !live(r) || page?.closedAt !== null) return "none" as const;
    const did = typed || r.step?.kind === "unknown" || seen?.asks === false;
    if (!did) {
      await backToWaiting(tx, core, p);
      return "waiting" as const;
    }
    await lookNext(tx, core, await ensurePending(tx, core, r), "handed_back", {
      ...(typed ? { byHand: true } : {}),
      ...(seen ? { seen: seen.host } : {}),
      ...(r.step?.answered ? { answered: r.step.answered } : {}),
    });
    return "looking" as const;
  });
  if (out === "looking")
    await holdInSandboxd(core, client, {
      orgId: p.organizationId,
      agentId: (request as SignInRequest).agentId,
      contextId: p.contextId,
      hold: true,
    });
  if (out !== "none") await announce(core.bus, p.organizationId, p.contextId);
  return out;
}

/**
 * ADR-0152: a sign-in that ended without success closed the page something was typed in (`end_signin_request`, in this
 * transaction). Its close is audited here and sandboxd closes the page itself.
 */
export async function endTypedPage(tx: Tx, core: Core, client: SandboxdClient | null, r: SignInRequest) {
  if (!r.filledAt) return;
  const page = await contextById(tx, r.contextId);
  if (!page?.privateClosePending) return;
  await auditClosed(tx, core, page, "access_lost", { signInEnded: true });
  await deliverPrivateClose(tx, core, client, page);
}

/** "Not now" (UI-SPEC Surface 2): the requester only, while the card waits; the bot hears it in a card-action turn. */
export async function skip(
  tx: Tx,
  deps: { core: Core; client: SandboxdClient | null },
  p: { messageId: string; userId: string },
): Promise<void> {
  const { core } = deps;
  const [r] = await tx
    .select()
    .from(browserSigninRequests)
    .where(eq(browserSigninRequests.cardMessageId, p.messageId))
    .limit(1)
    .for("update");
  if (!r) throw notFound("Card not found");
  if (r.requesterUserId !== p.userId) {
    throw forbidden("Only the person the bot asked can answer this sign-in", "not_signin_requester");
  }
  if (!live(r)) throw conflict("This sign-in is no longer waiting", "card_already_decided");
  await tx
    .update(browserSigninRequests)
    .set({ status: "skipped", decidedAt: new Date().toISOString() })
    .where(eq(browserSigninRequests.id, r.id));
  await releaseSignInHold(tx, r.contextId);
  await endTypedPage(tx, core, deps.client, r);
  await syncCard(tx, core, r, "skipped");
  await core.audit.record(tx, {
    action: "browser.signin_decided",
    actorKind: "user",
    actorId: p.userId,
    agentId: r.agentId,
    userId: p.userId,
    resourceType: "browser_context",
    resourceId: r.contextId,
    metadata: { requestId: r.id, contextId: r.contextId, host: r.host, outcome: "skipped" },
  });
  const { afterCommit, organizationId } = tenantOf(tx);
  await core.chatAgent.emitCardAction(
    tx,
    {
      messageId: p.messageId,
      outcome: "denied",
      actorUserId: p.userId,
      turnUserId: p.userId,
      signIn: { status: "skipped", host: r.host },
    },
    afterCommit,
  );
  afterCommit(async () => {
    await holdInSandboxd(core, deps.client, {
      orgId: organizationId,
      agentId: r.agentId,
      contextId: r.contextId,
      hold: false,
    });
    await announce(core.bus, organizationId, r.contextId);
  });
}

/**
 * The sweep (no user, one organization): sign-ins that waited 15 minutes expire; their pages are released from the
 * hold (the card reads "No one signed in within 15 minutes"). No turn is delivered. Returns the pages released, for
 * sandboxd.
 */
export async function expireSignIns(
  tx: Tx,
  core: Core,
  client: SandboxdClient | null,
  nowMs = Date.now(),
): Promise<Array<{ agentId: string; contextId: string }>> {
  const rows = await tx
    .update(browserSigninRequests)
    .set({ status: "expired", decidedAt: new Date(nowMs).toISOString() })
    .where(
      and(
        inArray(browserSigninRequests.status, ["waiting", "signing_in"]),
        lte(browserSigninRequests.expiresAt, new Date(nowMs).toISOString()),
      ),
    )
    .returning();
  for (const r of rows) {
    await releaseSignInHold(tx, r.contextId);
    await endTypedPage(tx, core, client, r);
    await syncCard(tx, core, r, "expired");
    await core.audit.record(tx, {
      action: "browser.signin_decided",
      actorKind: "system",
      agentId: r.agentId,
      userId: r.requesterUserId,
      resourceType: "browser_context",
      resourceId: r.contextId,
      metadata: { requestId: r.id, contextId: r.contextId, host: r.host, outcome: "expired" },
    });
  }
  return rows.map((r) => ({ agentId: r.agentId, contextId: r.contextId }));
}

/**
 * The sign-in links of `browser` cards (the bridge provider chat asks): composed from the request and its page, the
 * same for every reader (no viewer field). A request past its expiry reads `expired` before the sweep writes it.
 */
export async function signInLinksOf(
  tx: Tx,
  messageIds: readonly string[],
  nowMs = Date.now(),
): Promise<Map<string, AgentCardBrowserSignInLink>> {
  const out = new Map<string, AgentCardBrowserSignInLink>();
  if (messageIds.length === 0) return out;
  const rows = await tx
    .select({
      r: browserSigninRequests,
      secure: browserContexts.secure,
      requesterName: orgMembers.displayName,
    })
    .from(browserSigninRequests)
    .innerJoin(browserContexts, eq(browserContexts.id, browserSigninRequests.contextId))
    // 07.8-26: the requester's name, so every reader's card words "Only {person} can sign in here." (a member who left
    // has no row: the card then says "the person the bot asked").
    .leftJoin(orgMembers, eq(orgMembers.userId, browserSigninRequests.requesterUserId))
    .where(inArray(browserSigninRequests.cardMessageId, [...messageIds]));
  const iso = (v: string | Date | null) => (v === null ? null : new Date(String(v)).toISOString());
  for (const { r, secure, requesterName } of rows) {
    if (!r.cardMessageId) continue;
    const expired = (r.status === "waiting" || r.status === "signing_in") && !live(r, nowMs);
    out.set(r.cardMessageId, {
      contextId: r.contextId,
      host: r.host,
      secure,
      requesterId: r.requesterUserId,
      status: expired ? "expired" : r.status,
      expiresAt: iso(r.expiresAt) as string,
      sessionExpiresAt: r.status === "signed_in" ? iso(r.sessionExpiresAt) : null,
      stopReason: r.status === "stopped" ? (r.stopReason ?? null) : null,
      ...(r.endNote ? { note: r.endNote } : {}),
      ...(requesterName ? { requesterName: requesterName.slice(0, 200) } : {}),
      step:
        !expired && (r.status === "waiting" || r.status === "signing_in") && r.step
          ? { no: r.stepNo, kind: r.step.kind }
          : null,
      // A request past its expiry the sweep has not written yet was decided by the clock at its expiry.
      decidedAt: expired ? iso(r.expiresAt) : iso(r.decidedAt ?? null),
    });
  }
  return out;
}

/** The provider chat reads sign-in cards through (registered on the bridge by the browser module). */
export function signInCardsProvider(deps: { core: Core; client: SandboxdClient | null }): SignInCards {
  return {
    linkOf: (tx, messageIds) => signInLinksOf(tx, messageIds),
    skip: (tx, input) => skip(tx, deps, input),
  };
}
