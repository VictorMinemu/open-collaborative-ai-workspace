import { randomUUID } from "node:crypto";
import {
  type AgentChannelBrowserSignIn,
  type AgentChannelBrowserSignInResponse,
  BROWSER_LIMITS,
  BROWSER_SIGNIN_LIMITS,
  type BrowserRefusal,
  type SandboxdSignInDescribed,
  type SandboxdSignInProof,
  type StoredSignInStep,
} from "@ocw/contracts";
import { agents, browserSigninRequests, type Tx, tenantOf } from "@ocw/db";
import { eq, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { inSite, siteOf } from "../../lib/site";
import { announceCardMessage } from "../chat";
import { SandboxdRefusedError } from "../sandbox";
import { contextById, type LoadedContext, validHost } from "./contexts";
import { ownSignInsFor } from "./profiles";
import { hasSession, sessionExpiredFor } from "./sessions";
import { endTypedPage, signInCard } from "./signin";
import { syncCard } from "./signin-card";
import {
  askPage,
  completeSignIn,
  ensurePending,
  holdForSignIn,
  holdInSandboxd,
  hostOfOrigin,
  live,
  lookAt,
  nextExpiry,
  releaseSignInHold,
  SIGNIN_HOLD_MS,
  type SignInDeps,
  type SignInRequest,
  type SignInTenant,
} from "./signin-complete";
import {
  auditStep,
  claimIn,
  claimLive,
  claimSaved,
  lockRequest,
  moveTo,
  savedFor,
  siteOfOrigin,
  targetOf,
  watchApproval,
  writeAnswer,
} from "./signin-steps";
import { draftOf, moveDraft, refuseDraft } from "./signin-vault";
import { askedOf, cardText, kindOf, sameCard, stepAfter } from "./signin-words";
import { announce } from "./takeover";

/**
 * `ocw_browser_signin` (ADR-0188): the bot's side of a sign-in. It looked at the page and says what comes next: what to
 * ask the person and where on the page it goes, that they are in, that the site refuses this browser. Nothing here knows
 * a site, a language or a type of page. What the bot says is a claim, and the platform settles each one:
 *
 * - the address on the card is the page's own, read when the fields were checked, never the bot's words;
 * - every field it points at is a visible field of that page, of a form that signs in (`describe`); one the page calls a
 *   password is one whatever the bot calls it;
 * - its words may not name another site (`cardText`), and stand next to the page's own;
 * - "they are in" is compared with what a stranger sees (`prove`); without a proof the sign-in ends saying so, and never
 *   over a session that works.
 *
 * The person's own saved sign-in for that exact address answers a step before anybody is asked, where only a sign-in can
 * be what it sends (`savedAnswer`).
 */

const PROVE_TIMEOUT_MS = 35_000;

export interface SignInTurn {
  eventId: string;
  agentId: string;
  userId: string;
  conversationId: string;
  messageId: string;
}

export type Ask = Pick<
  AgentChannelBrowserSignIn,
  "reason" | "next" | "fields" | "options" | "submit" | "remember" | "message" | "refused" | "number"
>;

type Status = AgentChannelBrowserSignInResponse["status"];
export type Begun =
  | { status: Status; host: string; requestId: string | null }
  | { refused: BrowserRefusal | "timeout" };

interface Call {
  organizationId: string;
  turn: SignInTurn;
  context: LoadedContext;
  ask: Ask;
}

const refused = (code: BrowserRefusal | "timeout"): Begun => ({ refused: code });
const gone = () => new SandboxdRefusedError("contextSignIn", 404, "no_context");
const inUse = (r: SignInRequest) => claimLive(r) || r.status === "signing_in";

/** Every request of the page, with its live one: read under the page's sign-in lock. */
async function requestsOf(tx: Tx, contextId: string) {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`ocw.browser.signin:${contextId}`}, 0))`,
  );
  const rows = await tx
    .select()
    .from(browserSigninRequests)
    .where(eq(browserSigninRequests.contextId, contextId));
  return { rows, waiting: rows.find((r) => live(r)) ?? null };
}

/** The turn that asked, or one that this very card gave the bot. */
const isOwn = (r: SignInRequest, turn: SignInTurn) =>
  r.eventId === turn.eventId || (r.cardMessageId !== null && r.cardMessageId === turn.messageId);

/** One live request per page. */
export async function beginSignIn(deps: SignInDeps, p: Call): Promise<Begun> {
  const { turn, context, ask } = p;
  const t: SignInTenant = { organizationId: p.organizationId, userId: turn.userId };
  const now = await deps.core.db.withTenant(t, async (tx) => (await requestsOf(tx, context.id)).waiting);
  // They are answering it right now, or signing in on the page: nothing moves under their hands.
  if (now && inUse(now))
    return isOwn(now, turn) && now.cardMessageId
      ? { status: "posted", host: now.host, requestId: now.id }
      : refused("signin_pending");
  if (ask.next === "in") return now ? finish(deps, t, p, now) : refused("signin_none");
  if (ask.next === "look") return look(deps, t, p, now);
  if (cardText(ask.reason, context.host) === null) return refused("signin_text");
  if (ask.next === "blocked") return blocked(deps, t, p);
  return askPerson(deps, t, p, now);
}

// ---------------------------------------------------------------- a card

/** What the bot described, checked on the page, as the step the card shows. */
async function stepOf(
  deps: SignInDeps,
  t: SignInTenant,
  p: Call,
  before: StoredSignInStep | null,
): Promise<StoredSignInStep | { no: BrowserRefusal }> {
  const { ask, context, turn } = p;
  const at = { ...targetOf(t, turn), contextId: context.id };
  const plan = randomUUID();
  const texts = [0, 0];
  const fields = ask.fields.map((f) => {
    if (f.kind !== "text") return { ...f, id: f.kind };
    texts[0] = (texts[0] ?? 0) + 1;
    return { ...f, id: texts[0] === 1 ? ("text" as const) : ("text2" as const) };
  });
  const options = ask.options.map((o, i) => ({ ...o, id: `o${i + 1}` }));
  let page: Pick<SandboxdSignInDescribed, "origin" | "secure" | "submit" | "remember"> = {
    origin: `https://${context.host}`,
    secure: context.secure,
    submit: null,
    remember: null,
  };
  let read: SandboxdSignInDescribed | null = null;
  let shape: string | null = null;
  if (fields.length + options.length > 0) {
    const out = await askPage(deps.client, at, {
      action: "describe",
      plan,
      fields: fields.map(({ id, kind, ref }) => ({ id, kind, ref })),
      options: options.map(({ id, ref }) => ({ id, ref })),
      ...(ask.submit ? { submit: ask.submit } : {}),
      ...(ask.remember ? { remember: ask.remember } : {}),
    });
    if (out && !out.ok) return { no: out.code === "not_signin" ? "signin_other_data" : "signin_field" };
    // Nothing checked them: the person does this step on the page.
    if (out && "fields" in out) {
      read = out;
      page = out;
    }
  } else {
    const seen = await lookAt(deps.client, at, true);
    if (seen) page = { ...page, origin: `https://${seen.host}`, secure: seen.secure };
  }
  if (ask.next === "approve") {
    const out = await askPage(deps.client, at, { action: "watch" });
    shape = out?.ok && "shape" in out ? out.shape : null;
  }
  const host = hostOfOrigin(page.origin) ?? context.host;
  const say = (text: string) => cardText(text, host);
  const words = [...fields, ...options].map((x) => say(x.label));
  const message = ask.message === undefined ? null : say(ask.message);
  if (words.includes(null) || say(ask.reason) === null || (ask.message !== undefined && message === null))
    return { no: "signin_text" };
  // A page in the clear, or one nothing could be checked on: no field of it is ever on the card.
  const usable = page.secure && (read !== null || ask.next !== "ask");
  const named = <T extends { id: string; label: string }>(
    asked: readonly { id: string; label: string }[],
    found: readonly T[],
  ) =>
    found.map((f) => {
      const { label: words, ...rest } = f;
      return { ...rest, page: words, label: say(asked.find((a) => a.id === f.id)?.label ?? "") ?? "" };
    });
  return stepAfter(before, {
    kind: !usable || ask.next === "page" ? "unknown" : ask.next === "approve" ? "approval" : kindOf(fields),
    origin: page.origin,
    secure: page.secure,
    message,
    refused: ask.refused && (!!before?.answered || !!before?.held || before?.byHand === true),
    ...(usable && read
      ? {
          fields: named(fields, read.fields),
          options: named(options, read.options),
          submit: read.submit,
          remember: read.remember,
          oneForm: read.oneForm,
          plan,
        }
      : {}),
    ...(usable && ask.next === "approve" ? { number: ask.number ?? null, shape } : {}),
  });
}

/** Where the main transaction leaves the request. */
type Placed =
  | { refused: BrowserRefusal }
  | { over: SignInRequest }
  | { request: SignInRequest; saved: Awaited<ReturnType<typeof claimSaved>> };

async function askPerson(
  deps: SignInDeps,
  t: SignInTenant,
  p: Call,
  seen: SignInRequest | null,
): Promise<Begun> {
  const { core, client } = deps;
  const { turn, context } = p;
  const step = await stepOf(deps, t, p, seen?.step ?? null);
  if ("no" in step) return refused(step.no);
  const host = validHost(hostOfOrigin(step.origin)) ?? context.host;
  const placed = await core.db.withTenant(t, async (tx): Promise<Placed> => {
    const at = await requestAt(tx, core, p, host);
    if (!("request" in at)) return at;
    const placed = await place(tx, core, p, at.request, step);
    const saved = await savedAnswer(core, tx, placed, turn.agentId);
    return { request: saved?.request ?? placed, saved };
  });
  if ("refused" in placed) return refused(placed.refused);
  if ("over" in placed)
    return {
      status: placed.over.endNote === "blocked" ? "blocked" : "posted",
      host: placed.over.host,
      requestId: placed.over.id,
    };
  const { request, saved } = placed;
  const done = (status: Status): Begun => ({ status, host, requestId: request.id });
  // R9: sandboxd keeps the page open while the card waits (best effort; the API's hold is the record).
  const waits = { ...targetOf(t, turn), contextId: context.id, hold: true, ...siteOfOrigin(step.origin) };
  await holdInSandboxd(core, client, waits);
  if (saved) {
    await announce(core.bus, t.organizationId, context.id);
    const written = await writeAnswer(deps, t, saved.request, { values: saved.values }, "auto").catch(
      (err: unknown) => {
        core.log.warn({ contextId: context.id, error: (err as Error)?.name }, "saved sign-in failed");
        if (err instanceof SandboxdRefusedError) throw err;
        return "changed" as const;
      },
    );
    if (written === "changed") return done("look");
    if (written === "ok" || written === "unavailable") return done("filled");
  }
  const posted = await core.db.withTenant(t, (tx) => postCard(tx, core, turn, request.id));
  if (!posted) throw gone();
  await announce(core.bus, t.organizationId, context.id);
  if (request.step?.kind === "approval") watchApproval(deps, t, request.id);
  return done("posted");
}

/**
 * The request the step belongs to: this turn's own, one taken over from an earlier turn, or a new one. The same turn
 * asking again after the person said no (or let it expire) is not a second card. A card that waits for another site, or
 * that the chat has left behind, gives way to a new one at its end (ADR-0172).
 */
async function requestAt(
  tx: Tx,
  core: Core,
  p: Call,
  host: string,
): Promise<{ refused: BrowserRefusal } | { over: SignInRequest } | { request: SignInRequest }> {
  const { turn, context } = p;
  const { rows, waiting } = await requestsOf(tx, context.id);
  const sameSite = (r: SignInRequest) => siteOf(r.host) === siteOf(host);
  if (waiting && inUse(waiting)) return { refused: "signin_pending" };
  if (waiting && isOwn(waiting, turn) && (waiting.filledAt || sameSite(waiting))) return { request: waiting };
  const said = rows.find(
    (r) =>
      isOwn(r, turn) &&
      sameSite(r) &&
      (["skipped", "expired"].includes(r.status) || (r.status === "stopped" && r.endNote === "blocked")),
  );
  if (said && !waiting) return { over: said };
  const now = Date.now();
  // One past its time the sweep has not reached: it ends here, unless something was typed (the sweep closes its page).
  for (const r of rows) {
    if (r === waiting || (r.status !== "waiting" && r.status !== "signing_in")) continue;
    if (r.filledAt) return { refused: "signin_pending" };
    await retire(tx, core, r, "expired");
  }
  if (waiting?.filledAt) {
    // The page is theirs already and half way: the new request goes on from there, within the same hour.
    const { id: _id, cardMessageId: _card, draftSecretId: _draft, ...state } = waiting;
    const expiresAt = new Date(nextExpiry(waiting, now)).toISOString();
    const [next] = await tx
      .insert(browserSigninRequests)
      .values({ ...state, eventId: turn.eventId, claimedAt: null, expiresAt })
      .returning();
    if (!next) throw new Error("sign-in request insert returned no row");
    const moved = await moveDraft(core, tx, waiting, next);
    await retire(tx, core, waiting, "moved");
    return { request: moved };
  }
  if (waiting) await retire(tx, core, waiting, "moved");
  return { request: await insertRequest(tx, core, p, host) };
}

async function insertRequest(tx: Tx, core: Core, p: Call, host: string): Promise<SignInRequest> {
  const { turn, context } = p;
  const until = Date.now() + SIGNIN_HOLD_MS;
  const [request] = await tx
    .insert(browserSigninRequests)
    .values({
      organizationId: tenantOf(tx).organizationId,
      agentId: turn.agentId,
      contextId: context.id,
      requesterUserId: turn.userId,
      conversationId: turn.conversationId,
      eventId: turn.eventId,
      host,
      reason: (cardText(p.ask.reason, host) ?? `Sign in to ${host}`).slice(0, BROWSER_LIMITS.reasonMaxChars),
      status: "waiting",
      step: stepAfter(null, {
        kind: "none",
        origin: `https://${host}`,
        secure: true,
        ...(context.sessionId && !context.signInPending && context.sessionSite
          ? { renews: context.sessionSite }
          : {}),
      }),
      stepNo: 1,
      expiresAt: new Date(until).toISOString(),
    })
    .returning();
  if (!request) throw new Error("sign-in request insert returned no row");
  await holdForSignIn(tx, context.id, until);
  await core.audit.record(tx, {
    action: "browser.signin_requested",
    actorKind: "agent",
    actorId: turn.agentId,
    agentId: turn.agentId,
    userId: turn.userId,
    resourceType: "browser_context",
    resourceId: context.id,
    metadata: {
      requestId: request.id,
      contextId: context.id,
      eventId: turn.eventId,
      host,
      kind: p.ask.next,
    },
  });
  return request;
}

/** Puts the described step on the request, with what it says about the answer before it. */
async function place(
  tx: Tx,
  core: Core,
  p: Call,
  request: SignInRequest,
  described: StoredSignInStep,
): Promise<SignInRequest> {
  const { turn, ask } = p;
  const before = request.step;
  // What the sign-in keeps is the row's as it is now, not what it was when the page was read.
  let step = stepAfter(before, withoutState(described));
  // One that was not sent counts only when the bot says that the site refused it: the person may have sent it since. The
  // same question again says nothing then, and a code, a choice or an approval refused after it is no word about it.
  const { held } = before ?? {};
  const later = ["code", "choice", "approval"].includes(step.kind) && step.kind !== held?.kind;
  const sentSince = ask.refused && !later;
  const answered = before?.answered ?? (sentSince ? held : undefined);
  if (
    before &&
    before.kind !== "none" &&
    request.cardMessageId &&
    isOwn(request, turn) &&
    sameCard(before, step)
  ) {
    // The same card described again: what they are typing stays where it is, under the words they have read.
    const { at, refused, message, fields, options, unsent } = before;
    const [same] = await tx
      .update(browserSigninRequests)
      .set({ step: { ...step, at, refused, message, fields, options, ...(unsent ? { unsent } : {}) } })
      .where(eq(browserSigninRequests.id, request.id))
      .returning();
    if (!same) throw gone();
    return same;
  }
  // The site says no, or asks the very same thing again right after an answer: it did not take it.
  const again = !!answered && (ask.refused || answered.asked === askedOf(step));
  if (held && (again || step.fields.length + step.options.length > 0)) {
    const { held: _over, ...rest } = step;
    step = rest;
  }
  let r = request;
  if (again) {
    // A refused code says nothing about the password before it.
    if (answered.kind !== "code") r = await refuseDraft(core, tx, r, answered.stepNo);
    await auditStep(tx, core, r, {
      action: "bot",
      kind: answered.kind,
      host: hostOfOrigin(step.origin) ?? r.host,
      outcome: "rejected",
    });
  }
  const attempts = r.attempts + (again ? 1 : 0);
  // A site locks the account after a few tries: from here the person does it on the page itself.
  if (attempts >= BROWSER_SIGNIN_LIMITS.attempts)
    step = {
      ...stepAfter(step, { kind: "unknown", origin: step.origin, secure: step.secure }),
      message: step.message,
      refused: step.refused,
    };
  if (
    !again &&
    (answered?.kind === "password" || answered?.kind === "credentials") &&
    ["code", "choice", "approval"].includes(step.kind)
  )
    step = { ...step, taken: true };
  // A page that only waits for their phone lets them in without another answer: it is theirs from now.
  if (step.kind === "approval") r = await ensurePending(tx, core, r);
  return moveTo(tx, core, r, step, { attempts, eventId: turn.eventId });
}

const withoutState = (s: StoredSignInStep) => {
  const { given: _g, byHand: _b, seen: _s, renews: _r, taken: _t, wakes: _w, held: _h, ...rest } = s;
  return rest;
};

/**
 * The person's own saved sign-in for exactly this address, once for each thing it can answer. Nobody sees this one go, so
 * it goes only where a sign-in is all it can be: the page asks who they are (here, or before in this same sign-in), and
 * the form has one button that sends it, so nobody had to choose between two. A password asked alone may confirm something
 * else ("type it to delete the account"): the card asks them, with the saved one a tap away.
 */
async function savedAnswer(core: Core, tx: Tx, r: SignInRequest, agentId: string) {
  const { step } = r;
  if (!step?.secure || !step.plan || step.byHand || !step.oneForm) return null;
  if (!step.fields.some((f) => f.kind === "username") && !step.given?.includes("username")) return null;
  if (step.fields.some((f) => step.given?.includes(f.kind))) return null;
  const draft = await draftOf(core, tx, r);
  // They typed it themselves this time: what they typed counts, not what they saved once.
  if (draft ? !("profileId" in draft) : (step.given?.length ?? 0) > 0) return null;
  const profile =
    draft && "profileId" in draft
      ? await savedFor(tx, draft.profileId, step.origin)
      : (await ownSignInsFor(tx, step.origin, agentId))[0];
  return claimSaved(core, tx, r, profile ?? null);
}

/** The request's card, as the bot, in the turn's conversation and thread; platform-owned, so no agent can rewrite it. */
async function postCard(tx: Tx, core: Core, turn: SignInTurn, requestId: string): Promise<boolean> {
  const r = await lockRequest(tx, requestId);
  if (!r || !live(r)) return false;
  if (r.cardMessageId) return true;
  const [bot] = await tx.select({ name: agents.name }).from(agents).where(eq(agents.id, r.agentId)).limit(1);
  const again = await sessionExpiredFor(tx, { userId: r.requesterUserId, agentId: r.agentId, host: r.host });
  const card = signInCard({ host: r.host, botName: bot?.name ?? "The bot", reason: r.reason, again });
  // Through chat's agent path (membership and the confused-deputy check for the member).
  const posted = await core.chatAgent.postAgentMessageIn(tx, {
    agentId: r.agentId,
    conversationId: r.conversationId,
    threadRootId: turn.messageId,
    body: card.summary,
    idempotencyKey: `signin:${r.id}`,
    inReplyToMessageId: turn.messageId,
    onBehalfOfUserId: r.requesterUserId,
    card,
    cardPlatformOwned: true,
  });
  await tx
    .update(browserSigninRequests)
    .set({ cardMessageId: posted.messageId, claimedAt: null })
    .where(eq(browserSigninRequests.id, r.id));
  await holdForSignIn(tx, r.contextId, Date.parse(String(r.expiresAt)));
  // The card was announced before its link existed: once more, now with the sign-in link (07.2-13 precedent).
  await announceCardMessage(tx, core, posted.messageId);
  return true;
}

/**
 * ADR-0172: a request that another one takes over from. Its card says so, and no turn hears of it. What it held (the
 * placeholder session, the draft) has left the row already, so ending it neither closes the page nor deletes anything.
 */
async function retire(tx: Tx, core: Core, r: SignInRequest, outcome: "moved" | "expired") {
  await tx
    .update(browserSigninRequests)
    .set({
      status: outcome === "moved" ? "stopped" : "expired",
      filledAt: null,
      sessionId: null,
      decidedAt: new Date().toISOString(),
    })
    .where(eq(browserSigninRequests.id, r.id));
  await syncCard(tx, core, r, outcome === "moved" ? "stopped" : "expired");
  await auditDecided(tx, core, r, outcome, "system");
}

const auditDecided = (tx: Tx, core: Core, r: SignInRequest, outcome: string, actorKind: "system" | "agent") =>
  core.audit.record(tx, {
    action: "browser.signin_decided",
    actorKind,
    ...(actorKind === "agent" ? { actorId: r.agentId } : {}),
    agentId: r.agentId,
    userId: r.requesterUserId,
    resourceType: "browser_context",
    resourceId: r.contextId,
    metadata: { requestId: r.id, contextId: r.contextId, host: r.host, outcome },
  });

// ---------------------------------------------------------------- a page closed to the bot

/** The bot may see a sign-in page of another site than the one it is locked to, for this sign-in only. */
async function look(deps: SignInDeps, t: SignInTenant, p: Call, now: SignInRequest | null): Promise<Begun> {
  const { core, client } = deps;
  const { turn, context } = p;
  const seen = await lookAt(client, { ...targetOf(t, turn), contextId: context.id });
  const host = seen?.host ?? context.host;
  if (now) return { status: "look", host, requestId: now.id };
  if (!seen?.asks) return refused("signin_none");
  const at = await core.db.withTenant(t, (tx) => requestAt(tx, core, p, host));
  if ("refused" in at) return refused(at.refused);
  // They said no to this very sign-in a moment ago.
  if ("over" in at) return { status: "posted", host, requestId: at.over.id };
  const waits = {
    ...targetOf(t, turn),
    contextId: context.id,
    hold: true,
    ...siteOfOrigin(`https://${host}`),
  };
  await holdInSandboxd(core, client, waits);
  return { status: "look", host, requestId: at.request.id };
}

// ---------------------------------------------------------------- the end

/** The site does not let this browser in: the card says so and nobody tries again. */
async function blocked(deps: SignInDeps, t: SignInTenant, p: Call): Promise<Begun> {
  const { core, client } = deps;
  const { turn, context } = p;
  const { host } = context;
  const out = await core.db.withTenant(t, async (tx) => {
    const at = await requestAt(tx, core, p, host);
    if (!("request" in at)) return at;
    if (!(await postCard(tx, core, turn, at.request.id))) throw gone();
    const [ended] = await tx
      .update(browserSigninRequests)
      .set({ status: "stopped", endNote: "blocked", decidedAt: new Date().toISOString() })
      .where(eq(browserSigninRequests.id, at.request.id))
      .returning();
    if (!ended) throw gone();
    await releaseSignInHold(tx, context.id);
    await endTypedPage(tx, core, client, ended);
    await syncCard(tx, core, ended, "stopped");
    await auditDecided(tx, core, ended, "blocked", "agent");
    return { ended };
  });
  if ("refused" in out) return refused(out.refused);
  const r = "over" in out ? out.over : out.ended;
  await holdInSandboxd(core, client, { ...targetOf(t, turn), contextId: context.id, hold: false });
  await announce(core.bus, t.organizationId, context.id);
  return { status: "blocked", host: r.host, requestId: r.id };
}

const proofOf = (out: Awaited<ReturnType<typeof askPage>>): SandboxdSignInProof | null =>
  out?.ok && "visited" in out ? out : null;

/** "They are in", says the bot. */
async function finish(deps: SignInDeps, t: SignInTenant, p: Call, now: SignInRequest): Promise<Begun> {
  const { core, client } = deps;
  const { context, turn } = p;
  const at = { ...targetOf(t, turn), contextId: context.id };
  const site = siteOfOrigin(`https://${context.host}`);
  const proof = proofOf(await askPage(client, at, { action: "prove", ...site }, PROVE_TIMEOUT_MS));
  if (!proof) return refused("timeout");
  const landing = validHost(hostOfOrigin(proof.origin));
  // A page in the clear: only the person signs in there, by hand. The card never writes on one.
  if (!landing || (!proof.secure && !proof.byHand) || proof.state === "asks" || proof.state === "unreadable")
    return refused("signin_not_in");
  const confirmed = proof.state === "proved";
  const step = now.step;
  // Nobody gave the page anything, so it is nobody's sign-in, proved or not: a link can bring the bot into somebody
  // else's account, and that would be kept as the person's. Having had the page and given it back counts with a proof.
  const theirs = now.typedHosts.length > 0 || step?.byHand || proof.byHand || (confirmed && !!step?.seen);
  if (!theirs) return refused("signin_not_in");
  type Verdict = { no: BrowserRefusal } | { request: SignInRequest } | "elsewhere";
  const verdict = await core.db.withTenant(t, async (tx): Promise<Verdict> => {
    const { waiting } = await requestsOf(tx, context.id);
    if (waiting?.id !== now.id) return { no: "signin_none" };
    if (inUse(waiting)) return { no: "signin_pending" };
    // Somewhere nobody asked for: a sign-in page can be given any address to go on to. The page never becomes that site's
    // by itself; the person looks at it in the live view and hands it back, or not.
    const page = await contextById(tx, context.id);
    const expected = [
      now.host,
      page?.askedHost ?? page?.openedHost,
      step?.renews,
      step?.seen,
      ...now.typedHosts,
    ].some((h) => !!h && inSite(siteOf(h), landing));
    if (!expected) {
      await moveTo(
        tx,
        core,
        waiting,
        stepAfter(waiting.step, {
          kind: "unknown",
          origin: proof.origin,
          secure: true,
          elsewhere: true,
        }),
        { eventId: turn.eventId },
      );
      return "elsewhere";
    }
    // What nobody could prove never replaces a session that works.
    if (
      !confirmed &&
      step?.renews !== siteOf(landing) &&
      (await hasSession(tx, core, { userId: t.userId, agentId: turn.agentId, host: landing }))
    )
      return { no: "signin_kept" };
    return { request: await claimIn(tx, waiting) };
  });
  if (verdict === "elsewhere") {
    const posted = await core.db.withTenant(t, (tx) => postCard(tx, core, turn, now.id));
    if (!posted) throw gone();
    await announce(core.bus, t.organizationId, context.id);
    return { status: "posted", host: landing, requestId: now.id };
  }
  if ("no" in verdict) return refused(verdict.no);
  const done = await completeSignIn(deps, t, verdict.request, {
    landingHost: landing,
    usedHosts: proof.visited,
    confirmed,
  });
  if (done === "gone") throw gone();
  if (done === "nothing") {
    await core.db.withTenant(t, (tx) =>
      tx.update(browserSigninRequests).set({ claimedAt: null }).where(eq(browserSigninRequests.id, now.id)),
    );
    return refused("signin_not_in");
  }
  return { status: confirmed ? "signed_in" : "unconfirmed", host: landing, requestId: now.id };
}
