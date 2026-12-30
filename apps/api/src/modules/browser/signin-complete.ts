import {
  BROWSER_LIMITS,
  BROWSER_SIGNIN_LIMITS,
  type SandboxdContextSignIn,
  type SandboxdSignInResult,
} from "@ocw/contracts";
import {
  browserContexts,
  browserSessions,
  browserSigninRequests,
  type Tx,
  tenantOf,
  withSavepoint,
} from "@ocw/db";
import { and, eq, inArray, isNull, ne } from "drizzle-orm";
import type { Core } from "../../core";
import { conflict } from "../../lib/errors";
import { inSite, siteOf } from "../../lib/site";
import { type SandboxdClient, SandboxdRefusedError } from "../sandbox";
import { auditClosed, closeContext, contextById, validHost } from "./contexts";
import { browserSessionAad, exportScopeOf, keepForScope, lockOf, sealSession } from "./sessions";
import { syncCard } from "./signin-card";
import { keepDraft } from "./signin-vault";
import { announce } from "./takeover";

/**
 * The two ends every sign-in of a bot's browser shares (ADR-0152), whether the person answered a card, a saved sign-in was
 * used or they did it on the page: `ensurePending` makes the page theirs alone before anything is typed, and
 * `completeSignIn` seals what the site gave, once.
 */

export type SignInRequest = typeof browserSigninRequests.$inferSelect;
export interface SignInDeps {
  core: Core;
  client: SandboxdClient | null;
  /** sandboxd without a bot call's deadline, for the approval watcher that outlives the call. */
  watchClient?: SandboxdClient | null;
}
export interface SignInTenant {
  organizationId: string;
  userId: string;
}

export const SIGNIN_HOLD_MS = BROWSER_LIMITS.holdMinutes * 60_000;
const TOTAL_MS = BROWSER_SIGNIN_LIMITS.totalMinutes * 60_000;
const OP_TIMEOUT_MS = 15_000;

/** A waiting request is live until its expiry; after it, it reads `expired` even before the sweep writes it. */
export const live = (r: Pick<SignInRequest, "status" | "expiresAt">, nowMs = Date.now()) =>
  (r.status === "waiting" || r.status === "signing_in") && Date.parse(String(r.expiresAt)) > nowMs;

/** 15 minutes from now, and never more than an hour after the sign-in began. */
export const nextExpiry = (r: Pick<SignInRequest, "createdAt">, nowMs = Date.now()) =>
  Math.min(nowMs + SIGNIN_HOLD_MS, Date.parse(String(r.createdAt)) + TOTAL_MS);

export const hostOfOrigin = (origin: string): string | null =>
  URL.canParse(origin) ? new URL(origin).host || null : null;

/** The page is held for the sign-in (R9): `paused` for `signin` until `untilMs`. */
export async function holdForSignIn(tx: Tx, contextId: string, untilMs: number): Promise<void> {
  await tx
    .update(browserContexts)
    .set({ state: "paused", pausedFor: "signin", heldUntil: new Date(untilMs).toISOString() })
    .where(and(eq(browserContexts.id, contextId), isNull(browserContexts.closedAt)));
}

/** The sign-in hold ends (signed in, skipped, expired): the page is live again. Approval holds are not touched. */
export async function releaseSignInHold(tx: Tx, contextId: string): Promise<void> {
  await tx
    .update(browserContexts)
    .set({ state: "live", pausedFor: null, heldUntil: null })
    .where(
      and(
        eq(browserContexts.id, contextId),
        isNull(browserContexts.closedAt),
        eq(browserContexts.pausedFor, "signin"),
        isNull(browserContexts.privateGeneration),
      ),
    );
}

/** sandboxd releases (or keeps) the page's hold; best effort: the API's row is the record. */
export async function holdInSandboxd(
  core: Pick<Core, "log">,
  client: SandboxdClient | null,
  p: { orgId: string; agentId: string; contextId: string; hold: boolean; site?: string },
): Promise<void> {
  if (!client) return;
  await client
    .call(
      "contextHold",
      {
        target: { orgId: p.orgId, agentId: p.agentId },
        contextId: p.contextId,
        hold: p.hold,
        reason: p.hold ? "signin" : null,
        ...(p.site ? { site: p.site } : {}),
      },
      { timeoutMs: OP_TIMEOUT_MS },
    )
    .catch((err: unknown) =>
      core.log.warn(
        { contextId: p.contextId, error: (err as Error | undefined)?.name ?? "Error" },
        "sandboxd did not confirm the sign-in hold",
      ),
    );
}

type SignInOp = DistributiveOmit<SandboxdContextSignIn, "target" | "contextId">;
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/**
 * One question to the page of a sign-in. Null: no answer (an older browser image, a page that is still loading). What
 * sandboxd says no to is thrown: the page is gone, a person controls it, or the element is.
 */
export async function askPage(
  client: SandboxdClient | null,
  at: { orgId: string; agentId: string; contextId: string },
  op: SignInOp,
  timeoutMs = OP_TIMEOUT_MS,
): Promise<SandboxdSignInResult | null> {
  if (!client) return null;
  const { contextId, ...target } = at;
  try {
    return await client.call("contextSignIn", { target, contextId, ...op } as SandboxdContextSignIn, {
      timeoutMs,
    });
  } catch (err) {
    if (err instanceof SandboxdRefusedError && ["no_context", "paused", "element_gone"].includes(err.code))
      throw err;
    return null;
  }
}

/** Where the page is and whether it has a field to sign in with. `step`: it is one more step of this sign-in. */
export async function lookAt(
  client: SandboxdClient | null,
  at: { orgId: string; agentId: string; contextId: string },
  step = false,
): Promise<{ host: string; secure: boolean; asks: boolean } | null> {
  const out = await askPage(client, at, { action: "look", ...(step ? { step } : {}) });
  if (!out?.ok || !("asks" in out)) return null;
  const host = validHost(out.host);
  return host ? { host, secure: out.secure, asks: out.asks } : null;
}

/**
 * Before the first value reaches the page: a placeholder session makes it the requester's alone (the live view shows it
 * to nobody else, the bot is refused), and from here the page closes unless the sign-in succeeds. The caller commits and
 * announces it before it writes anything.
 */
export async function ensurePending(tx: Tx, core: Core, r: SignInRequest): Promise<SignInRequest> {
  if (r.filledAt) return r;
  const { organizationId } = tenantOf(tx);
  const page = await contextById(tx, r.contextId);
  if (!page || page.closedAt !== null)
    throw conflict("This page is no longer open. Ask again.", "signin_page_closed");
  const siteKey = siteOf(r.host);
  const secretId = await core.secrets.putSealed(tx, {
    name: "browser_session",
    kind: "browser_session",
    value: JSON.stringify({ cookies: [], origins: [] }),
    aad: browserSessionAad({ organizationId, userId: r.requesterUserId, agentId: r.agentId, siteKey }),
  });
  const [placeholder] = await tx
    .insert(browserSessions)
    .values({
      organizationId,
      userId: r.requesterUserId,
      agentId: r.agentId,
      siteKey,
      secretId,
      pending: true,
      // What the page's session already covered goes on being covered after signing in again.
      linkedHosts: page.sessionSite === siteKey ? page.linkedHosts : [],
      expiresAt: new Date(Date.parse(String(r.createdAt)) + 2 * TOTAL_MS).toISOString(),
    })
    .returning({ id: browserSessions.id });
  if (!placeholder) throw new Error("placeholder session insert returned no row");
  await tx
    .update(browserContexts)
    .set({ sessionId: placeholder.id })
    .where(and(eq(browserContexts.id, r.contextId), isNull(browserContexts.closedAt)));
  const [updated] = await tx
    .update(browserSigninRequests)
    .set({ sessionId: placeholder.id, filledAt: new Date().toISOString() })
    .where(eq(browserSigninRequests.id, r.id))
    .returning();
  if (!updated) throw new Error("sign-in request is gone");
  return updated;
}

/** `sealed`: signed in. `nothing`: the site kept no sign-in to save. `gone`: the request ended meanwhile. */
export type Completed = "sealed" | "nothing" | "gone";

/**
 * The person is in: the platform proved it, or nothing says otherwise and it is noted so (ADR-0188). The page's state for its site is exported, the page is locked to that site in place
 * (D-13) and one transaction AS the member seals the state, moves the page from the placeholder to the site's session,
 * keeps what they typed if they said so and tells the bot. A page that cannot be locked is ended: it holds the member's
 * cookies without a lock.
 *
 * `landingHost`: where the sign-in ended. It names the site, not the page the card was posted on: that may have been an
 * identity provider's. The exact hosts of other sites the person signed in on are linked to it, at most three.
 */
export async function completeSignIn(
  deps: SignInDeps,
  tenant: SignInTenant,
  request: SignInRequest,
  p: {
    landingHost: string;
    /** Hosts the person signed in on besides the ones the request recorded. */
    usedHosts: readonly string[];
    /** ADR-0188: the platform proved it. Otherwise it is only what the bot saw, and everyone reads so. */
    confirmed: boolean;
  },
): Promise<Completed> {
  const { core, client } = deps;
  if (!client) return "nothing";
  const { contextId, agentId } = request;
  const target = { orgId: tenant.organizationId, agentId };
  const site = siteOf(p.landingHost);
  const before = await core.db.withTenant(tenant, (tx) => contextById(tx, contextId));
  const linkedHosts = [
    ...new Set([...(before?.linkedHosts ?? []), ...request.typedHosts, ...p.usedHosts].reverse()),
  ]
    .filter((h) => !inSite(site, h))
    .slice(0, 3);
  const scope = { site, linkedHosts };
  const stateAt = Date.now();
  let raw: string | null = null;
  for (let attempt = 0; raw === null && attempt < 2; attempt += 1) {
    raw = await client
      .call(
        "contextExportState",
        { target, contextId, scope: exportScopeOf(scope) },
        { timeoutMs: OP_TIMEOUT_MS },
      )
      .then((out) => out.storageState)
      .catch((err: unknown) => {
        // The error's name only: never the state.
        core.log.warn({ contextId, error: (err as Error | undefined)?.name }, "sign-in export failed");
        return null;
      });
  }
  const kept = raw === null ? null : keepForScope(raw, scope);
  raw = null;
  // Without any state of the site, nobody signed in.
  if (!kept || kept.items === 0) return "nothing";
  let locked = true;
  try {
    await client.call(
      "contextLock",
      { target, contextId, memberId: tenant.userId, ...lockOf(scope) },
      { timeoutMs: OP_TIMEOUT_MS },
    );
  } catch (err) {
    // The page was already bound to another site and the person ended somewhere else: nothing there becomes theirs, and
    // the card goes on waiting.
    if (err instanceof SandboxdRefusedError && err.code === "invalid_request") return "nothing";
    locked = false;
    // 07.8-28 (#284): never silent. The close and the decision are audited with `lockFailed`, and the bot's next open
    // loads the session into a new page locked from its start.
    core.log.error({ contextId, error: (err as Error | undefined)?.name }, "sign-in lock failed");
  }
  const stale: string[] = [];
  const sealed = await core.db.withTenant(tenant, async (tx) => {
    const [r] = await tx
      .select()
      .from(browserSigninRequests)
      .where(eq(browserSigninRequests.id, request.id))
      .for("update");
    if (!r || !live(r)) return false;
    const page = await contextById(tx, contextId);
    if (!page || page.closedAt !== null) return false;
    const session = await sealSession(tx, core, {
      userId: tenant.userId,
      agentId,
      siteKey: site,
      linkedHosts,
      replacesHosts: [r.host, p.landingHost],
      kept,
      contextId,
      stateAt,
    });
    // A page of another chat still holds what the site gave before: its next save would put it over this one. The bot's
    // next open there loads the new session. One they control right now ends too: it would save the old state as well.
    const others = await tx
      .select({ id: browserContexts.id })
      .from(browserContexts)
      .where(
        and(
          eq(browserContexts.sessionId, session.sessionId),
          ne(browserContexts.id, contextId),
          isNull(browserContexts.closedAt),
        ),
      );
    for (const other of others) {
      const row = await closeContext(tx, other.id, "access_lost");
      if (!row) continue;
      await auditClosed(tx, core, row, "access_lost", { signedInAgain: true });
      stale.push(row.id);
    }
    const placeholder = r.filledAt ? r.sessionId : null;
    // The page moves to the real session before the placeholder goes: deleting it closes whatever still points at it.
    await tx
      .update(browserContexts)
      .set({ sessionId: session.sessionId, host: p.landingHost })
      .where(and(eq(browserContexts.id, contextId), isNull(browserContexts.closedAt)));
    // What they typed is kept before the request ends: its draft goes with it. Never at the cost of the sign-in.
    await withSavepoint(
      tx,
      (sp) => keepDraft(core, sp, client, r, p.confirmed),
      () => true,
    ).catch((err: unknown) =>
      core.log.warn({ contextId, error: (err as Error | undefined)?.name }, "sign-in was not saved"),
    );
    const [done] = await tx
      .update(browserSigninRequests)
      .set({
        status: "signed_in",
        endNote: p.confirmed ? null : "unconfirmed",
        host: p.landingHost,
        sessionId: session.sessionId,
        sessionExpiresAt: session.expiresAt,
        decidedAt: new Date().toISOString(),
      })
      .where(eq(browserSigninRequests.id, r.id))
      .returning();
    if (!done) throw new Error("sign-in request is gone");
    if (placeholder) {
      const [row] = await tx
        .select({ secretId: browserSessions.secretId })
        .from(browserSessions)
        .where(and(eq(browserSessions.id, placeholder), eq(browserSessions.pending, true)));
      if (row) await core.secrets.remove(tx, row.secretId);
    }
    if (locked) await releaseSignInHold(tx, contextId);
    else {
      const row = await closeContext(tx, contextId, "crashed");
      if (row) await auditClosed(tx, core, row, "crashed", { lockFailed: true });
    }
    // The bot said so in this very turn: it hears the answer there, not in a new one.
    await recordSignIn(tx, core, done, session, locked);
    return true;
  });
  if (!locked) {
    // Closed in sandboxd only once its row ended as `crashed` (lockFailed): sandboxd's own `closed` event then finds
    // the row closed and changes nothing. The page is still held for the sign-in until then, so the bot cannot use it.
    await client.call("contextClose", { target, contextId }, { timeoutMs: OP_TIMEOUT_MS }).catch(() => {});
  }
  if (!sealed) return "gone";
  for (const id of stale) {
    await client
      .call("contextClose", { target, contextId: id }, { timeoutMs: OP_TIMEOUT_MS })
      .catch(() => {});
    await announce(core.bus, tenant.organizationId, id);
  }
  await holdInSandboxd(core, client, { ...target, contextId, hold: false });
  await announce(core.bus, tenant.organizationId, contextId);
  return "sealed";
}

/** An explicit private return: the card and the audit, and a turn for the bot, which was not there. */
export async function announceSignIn(
  tx: Tx,
  core: Core,
  r: SignInRequest,
  session: { sessionId: string },
  locked: boolean,
) {
  await recordSignIn(tx, core, r, session, locked);
  if (r.cardMessageId) {
    await core.chatAgent.emitCardAction(
      tx,
      {
        messageId: r.cardMessageId,
        outcome: "approved",
        actorUserId: r.requesterUserId,
        turnUserId: r.requesterUserId,
        signIn: { status: "signed_in", host: r.host },
      },
      tenantOf(tx).afterCommit,
    );
  }
}

async function recordSignIn(
  tx: Tx,
  core: Core,
  r: SignInRequest,
  session: { sessionId: string },
  locked: boolean,
) {
  const p = { userId: r.requesterUserId, contextId: r.contextId };
  await syncCard(tx, core, r, "signed_in");
  await core.audit.record(tx, {
    action: "browser.signin_decided",
    actorKind: "user",
    actorId: p.userId,
    agentId: r.agentId,
    userId: p.userId,
    resourceType: "browser_context",
    resourceId: p.contextId,
    metadata: {
      requestId: r.id,
      contextId: p.contextId,
      host: r.host,
      outcome: "signed_in",
      sessionId: session.sessionId,
      // ADR-0152: nobody was asked, a saved sign-in did it.
      ...(r.cardMessageId ? {} : { auto: true }),
      ...(r.endNote ? { note: r.endNote } : {}),
      ...(locked ? {} : { lockFailed: true }),
    },
  });
}

/** The live sign-in the member may complete on this page, or null. */
export async function liveRequestOf(
  tx: Tx,
  contextId: string,
  userId: string,
): Promise<SignInRequest | null> {
  const rows = await tx
    .select()
    .from(browserSigninRequests)
    .where(
      and(
        eq(browserSigninRequests.contextId, contextId),
        eq(browserSigninRequests.requesterUserId, userId),
        inArray(browserSigninRequests.status, ["waiting", "signing_in"]),
      ),
    );
  return rows.find((r) => live(r)) ?? null;
}
