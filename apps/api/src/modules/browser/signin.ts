import { createHash } from "node:crypto";
import { type AgentCardBrowserSignInLink, type BrowserSignInStep, canonicalJson } from "@ocw/contracts";
import { browserContexts, browserSigninRequests, orgMembers, type Tx, tenantOf } from "@ocw/db";
import { and, eq, inArray, lte } from "drizzle-orm";
import type { Core } from "../../core";
import type { PlatformCardInput, SignInCards } from "../../lib/chat-agent-bridge";
import { conflict, forbidden, notFound } from "../../lib/errors";
import { siteOf } from "../../lib/site";
import type { SandboxdClient } from "../sandbox";
import { auditClosed, contextById, validHost } from "./contexts";
import { deliverPrivateClose } from "./private-close";
import { exportScopeOf, type KeptState, keepForScope } from "./sessions";
import { syncCard } from "./signin-card";
import {
  completeSignIn,
  ensurePending,
  holdInSandboxd,
  hostOfOrigin,
  live,
  liveRequestOf,
  mayLandOn,
  readPage,
  releaseSignInHold,
  type SignInDeps,
  type SignInRequest,
} from "./signin-complete";
import { announce } from "./takeover";

/**
 * The platform-owned sign-in card (07.8-21; D-07, D-08, D-11 F-10, D-12 U-3 U-6, R1, R9, BRW-03). A bot that reaches a
 * page needing an account asks (`ocw_browser_signin`, reason only); the API composes the card from the context (the
 * page's host, never the bot's text), holds the page 15 minutes and waits for the turn's member. The card itself asks
 * for what the page asks, step by step (ADR-0152, `signin-steps.ts`). What is here is the card's life and the other way,
 * kept for captchas and pages the card cannot read: the member takes control in the live view, signs in by typing in
 * the page themselves and hands back. Then (`onHandBack`, called by the live view
 * while their takeover lease is still held, so the page stays private to them throughout):
 *
 *   1. sandboxd exports the context's storage state (outside any transaction; P-09's filter in the agent);
 *   2. sandboxd site-locks that open page in place (`contextLock`, D-13): from now on it behaves as a page opened with
 *      the sealed session (other hosts blocked and turned into the requester's approval);
 *   3. one transaction AS the member: the takeover lease ends (`browser.takeover_ended`), the API keeps only that
 *      host's state again (`keepForSite`), seals it
 *      (`sealSession`, AAD per organization × member × bot × site), links the session to the page (frames go to the
 *      member alone, signed-in acts ask the member, `member_data` for the next calls), turns the card "Signed in",
 *      audits `browser.signin_decided` and `browser_session.sealed` (ids and the host only) and delivers a card-action
 *      turn to the bot for the member (`cardAction.signIn`).
 *
 * The card's state lives in `browser_signin_requests` (the link every reader sees, composed by `linkOf`) and its status
 * pill on the card row. "Not now" (`skip`), the 15-minute expiry (`expireSignIns`) and a page that ended first
 * (`stopSignIns`: kill switch, module off, crash, idle) close it; only "Signed in" and "Not now" deliver a turn.
 * Nothing typed, no cookie and no username ever reaches a column but the sealed secret, a log line, the audit or a turn.
 */

export { announceSignIn, SIGNIN_HOLD_MS } from "./signin-complete";

const OP_TIMEOUT_MS = 15_000;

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

export type HandBack = "sealed" | "none" | "failed";

/**
 * 07.8-28 (WINDOWS #284): a sign-in is sealed only when the member hands back AND the site's state changed during their
 * control. A site that sets a cookie before any sign-in (consent, CSRF) used to be sealed as "signed in" when the member
 * only looked. At `take` (the member's control starts on a page with their waiting sign-in) the page's state for the
 * sign-in site is exported and fingerprinted; at the hand back the same fingerprint means nothing changed, so nothing
 * is sealed and the card waits again. The fingerprint is a SHA-256 over the site's cookies and origins in a fixed order,
 * held in this process's memory only (the take and the hand back happen on the same socket of the same instance), never
 * stored, logged or sent. Without a baseline (its export failed) the earlier rule holds: anything of the site is kept.
 */
const BASELINE_MAX = 10_000;
const baselines = new Map<string, string>();
const baselineKey = (contextId: string, userId: string) => `${contextId}:${userId}`;

/** The order-independent fingerprint of a kept state (SHA-256 hex); the empty state when nothing was kept. */
export function stateFingerprint(kept: KeptState | null): string {
  let cookies: string[] = [];
  let origins: string[] = [];
  if (kept && kept.items > 0) {
    try {
      const v = JSON.parse(kept.state) as { cookies?: unknown[]; origins?: unknown[] };
      cookies = (v.cookies ?? []).map((c) => {
        const o = (c ?? {}) as Record<string, unknown>;
        return JSON.stringify([o.name, o.domain, o.path, o.value]);
      });
      origins = (v.origins ?? []).map((x) => {
        const o = (x ?? {}) as { origin?: unknown; localStorage?: unknown };
        const items = Array.isArray(o.localStorage)
          ? (o.localStorage as Array<{ name?: unknown; value?: unknown }>)
              .map((i) => JSON.stringify([i?.name, i?.value]))
              .sort()
          : [];
        return JSON.stringify([o.origin, items]);
      });
    } catch {
      cookies = [kept.state];
    }
  }
  return createHash("sha256")
    .update(JSON.stringify([cookies.sort(), origins.sort()]))
    .digest("hex");
}

/**
 * The member's control starts on a page with their waiting sign-in: the site's state before they type, fingerprinted
 * (see above). Best effort: a failed export leaves no baseline. Nothing when there is no live sign-in on the page.
 */
export async function captureSignInBaseline(
  deps: { core: Core; client: SandboxdClient | null },
  p: { organizationId: string; contextId: string; userId: string },
): Promise<void> {
  const { core, client } = deps;
  const key = baselineKey(p.contextId, p.userId);
  baselines.delete(key);
  if (!client) return;
  const found = await core.db.withTenant(
    { organizationId: p.organizationId, userId: p.userId },
    async (tx) => {
      const r = await liveRequestOf(tx, p.contextId, p.userId);
      return r ? { host: r.host, agentId: r.agentId } : null;
    },
  );
  if (!found) return;
  const kept = await exportSite(
    deps,
    { orgId: p.organizationId, agentId: found.agentId, contextId: p.contextId },
    found.host,
  );
  if (!kept) return;
  if (baselines.size >= BASELINE_MAX) {
    const oldest = baselines.keys().next().value;
    if (oldest !== undefined) baselines.delete(oldest);
  }
  baselines.set(key, stateFingerprint(kept));
}

/**
 * The member handed control back (the live view's `release`): when their sign-in waits on this page, the page's state
 * is exported, the page site-locked and the state sealed for them (see the file comment). Nothing to do otherwise.
 * A failed export leaves the card waiting (the member may try again); nothing is sealed.
 *
 * Proof pipeline 55 (F-5, U-2): `endLease` ends the member's takeover lease INSIDE the transaction that decides what
 * the hand back did (the seal, the card waiting again, or nothing), never before it. The lease is still held in the
 * row while sandboxd exports and locks the page, so the context row goes from "a person controls it" straight to "the member's
 * session is loaded" (or to public when nothing was signed in) in one commit: no instance, poll or refresh can read the
 * page as public in between while it holds what the member just typed. Every path that returns calls it once; a throw
 * leaves the caller to end the lease itself.
 */
export async function onHandBack(
  deps: SignInDeps,
  p: { organizationId: string; contextId: string; userId: string },
  endLease: (tx: Tx) => Promise<unknown> = async () => {},
): Promise<HandBack> {
  const { core, client } = deps;
  const tenant = { organizationId: p.organizationId, userId: p.userId };
  const request = await core.db.withTenant(tenant, async (tx) => {
    const r = await liveRequestOf(tx, p.contextId, p.userId);
    const page = r ? await contextById(tx, p.contextId) : null;
    if (r && page?.closedAt === null) return r;
    // No sign-in of this member waits on the page (a plain takeover): the lease simply ends here.
    await endLease(tx);
    return null;
  });
  if (!request) return "none";
  const at = { orgId: p.organizationId, agentId: request.agentId, contextId: p.contextId };
  const key = baselineKey(p.contextId, p.userId);
  const baseline = baselines.get(key);
  baselines.delete(key);
  const page = await readPage(client, at).catch(() => null);
  const step = page?.step ?? null;
  // ADR-0152: the page still asks for something (they typed their password and it wants a code): the card goes on from
  // there. "Unknown" is a page the reader cannot tell, so the state below decides, as it did before the reader existed.
  const asks = !!step && step.kind !== "none" && step.kind !== "unknown";
  if (!asks) {
    const kept = await exportSite(deps, at, request.host);
    // 07.8-28 (#284): the site's state is what it was when the member took control: they did not sign in. Unless the
    // card had already typed for them and all that was missing was a CAPTCHA the page has let go of.
    const unchanged = baseline !== undefined && baseline === stateFingerprint(kept);
    const through = request.filledAt !== null && step?.kind === "none" && !step.error;
    if (kept && (through || (kept.items > 0 && !unchanged))) {
      const landingHost = validHost(step ? hostOfOrigin(step.origin) : null) ?? request.host;
      // ADR-0172: a page that already holds their session of one site moves on only to a site this sign-in is for.
      const elsewhere = await core.db.withTenant(tenant, async (tx) => {
        const bound = !request.filledAt && !!(await contextById(tx, p.contextId))?.sessionSite;
        return bound && !(await mayLandOn(tx, request, [], landingHost));
      });
      const done = elsewhere
        ? "nothing"
        : await completeSignIn(deps, tenant, request, {
            landingHost,
            usedHosts: [request.host, ...(page?.visited ?? [])],
            needsState: true,
            endLease,
          });
      if (done === "sealed") return "sealed";
      if (done === "gone") return "none";
    }
  }
  // Handed back without being in: nothing is sealed and the card waits again.
  await core.db.withTenant(tenant, async (tx) => {
    const typed = (await contextById(tx, p.contextId))?.leaseInput === true;
    await endLease(tx);
    await handBackOpen(tx, core, request.id, asks ? step : null, typed);
    await backToWaiting(tx, core, p);
  });
  await announce(core.bus, p.organizationId, p.contextId);
  return "failed";
}

/** The page's state for `host`'s site, or null when it cannot be read. */
async function exportSite(
  deps: SignInDeps,
  at: { orgId: string; agentId: string; contextId: string },
  host: string,
): Promise<KeptState | null> {
  const scope = { site: siteOf(host), linkedHosts: [] };
  try {
    const out = await deps.client?.call(
      "contextExportState",
      {
        target: { orgId: at.orgId, agentId: at.agentId },
        contextId: at.contextId,
        scope: exportScopeOf(scope),
      },
      { timeoutMs: OP_TIMEOUT_MS },
    );
    return out ? keepForScope(out.storageState, scope) : null;
  } catch (err) {
    // The error's name only: never the state.
    deps.core.log.warn(
      { contextId: at.contextId, error: (err as Error | undefined)?.name },
      "sign-in export failed",
    );
    return null;
  }
}

/**
 * The member handed the page back without being in. If they typed on it, it stays theirs alone whatever it shows now,
 * exactly as when the card types for them. When it stands at another step of the sign-in, the card shows that one.
 */
async function handBackOpen(
  tx: Tx,
  core: Core,
  requestId: string,
  step: BrowserSignInStep | null,
  typed: boolean,
) {
  let [r] = await tx
    .select()
    .from(browserSigninRequests)
    .where(eq(browserSigninRequests.id, requestId))
    .for("update");
  if (!r || !live(r)) return;
  if (typed && (await contextById(tx, r.contextId))?.closedAt === null) r = await ensurePending(tx, core, r);
  if (!step || (r.step && canonicalJson(r.step) === canonicalJson(step))) return;
  const [updated] = await tx
    .update(browserSigninRequests)
    .set({ step, stepNo: r.stepNo + 1, origin: step.secure ? step.origin : null, claimedAt: null })
    .where(eq(browserSigninRequests.id, r.id))
    .returning();
  if (updated && updated.status !== "signing_in") await syncCard(tx, core, updated, updated.status);
}

/**
 * ADR-0152: a sign-in that ended without success closed the page something was typed in (`end_signin_request`, in this
 * transaction). Its close is audited here and sandboxd closes the page itself.
 */
async function endTypedPage(tx: Tx, core: Core, client: SandboxdClient | null, r: SignInRequest) {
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
