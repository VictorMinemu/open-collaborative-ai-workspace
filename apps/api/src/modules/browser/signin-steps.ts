import {
  BROWSER_TIMEOUTS_MS,
  type BrowserSignInAnswer,
  BrowserSignInStep,
  type BrowserSignInStepKind,
  type BrowserSignInView,
  type CardActionSignInStatus,
  isAiChatKind,
  type StoredSignInStep,
} from "@ocw/contracts";
import { browserSigninRequests, conversations, signinProfiles, type Tx, tenantOf } from "@ocw/db";
import { eq } from "drizzle-orm";
import type { Core } from "../../core";
import { badRequest, conflict, forbidden, notFound } from "../../lib/errors";
import { coversSubdomains, siteOf } from "../../lib/site";
import { audienceOf } from "../ai-chat";
import { memberAccountAllowed, memberAccountFacts } from "../bot-capabilities";
import { SandboxdRefusedError } from "../sandbox";
import { contextById, takeoverActive } from "./contexts";
import { openProfile, type ProfileRow } from "./profile-seal";
import { ownSignInsFor } from "./profiles";
import { syncCard } from "./signin-card";
import {
  askPage,
  ensurePending,
  holdForSignIn,
  holdInSandboxd,
  hostOfOrigin,
  live,
  nextExpiry,
  type SignInDeps,
  type SignInRequest,
  type SignInTenant,
} from "./signin-complete";
import { draftSaved, draftTyped, draftUnsent, looksLikeCard, savedUnused, writeDraft } from "./signin-vault";
import { askedOf, stepAfter } from "./signin-words";
import { announce } from "./takeover";

/**
 * A sign-in one step at a time (ADR-0152, ADR-0188): the person's side. The bot looked at the page and described what it
 * asks (`signin-ask.ts`), and their card shows it. The person answers (`answerStep`), the platform writes the answer into
 * the very elements they saw and nowhere else, and the bot looks at the page again, in a turn of its own: it says whether
 * there is another step, whether the site said no, or whether they are in.
 *
 * What holds throughout, whatever the bot says:
 * - a value goes from the request body to sandboxd in one call. It is never in a column (but the sealed draft of a
 *   username and password), a log line, an audit row, an event, a card, a job or a turn;
 * - it is written only while the page's own document is at the https origin the card showed and its fields are the ones
 *   described; the agent checks both in the same step that writes (`signin-form.mjs`), so a redirect, a changed form or an
 *   iframe gets nothing;
 * - one answer at a time (`claimed_at`), for the step the person saw (`step_no`), by the person the bot asked, only
 *   where the member-account rule still allows their account, and never while someone controls the page;
 * - the page is the requester's alone from before the first value (`ensurePending`): the bot looks, and touches nothing.
 */

/** The agent waits some seconds for the page to settle after an answer. */
const FILL_TIMEOUT_MS = BROWSER_TIMEOUTS_MS.apiOp;
/** An answer whose API instance died no longer blocks the next one. */
const CLAIM_MS = 90_000;
/** Before this a bot that looks at the page is not asked to look again. */
const LOOK_AGAIN_MS = 15_000;

type Values = Partial<Record<string, string>>;

const closed = () => conflict("This page is no longer open. Ask again.", "signin_page_closed");
const decided = () => conflict("This sign-in is no longer waiting", "card_already_decided");
const moved = () => conflict("The page moved on. Look at the card again.", "signin_step_changed");
const busy = () => conflict("The last answer is still on its way.", "signin_busy");

/** D-11: a member's own account is used only in their private chat with the bot, or an AI chat nobody else reads now. */
export async function memberSignInAllowed(
  tx: Tx,
  p: { conversationId: string; agentId: string; userId: string },
): Promise<boolean> {
  const [conv] = await tx
    .select({ kind: conversations.kind })
    .from(conversations)
    .where(eq(conversations.id, p.conversationId));
  if (!conv) return false;
  const facts = await memberAccountFacts(
    tx,
    {
      conversationId: p.conversationId,
      conversationKind: conv.kind,
      agentId: p.agentId,
      humanUserId: p.userId,
    },
    isAiChatKind(conv.kind) ? await audienceOf(tx, p.conversationId) : null,
  );
  return memberAccountAllowed({ ...facts, hasShare: false });
}

export const targetOf = (t: SignInTenant, r: Pick<SignInRequest, "agentId">) => ({
  orgId: t.organizationId,
  agentId: r.agentId,
});

/** `browser.signin_step`: ids, the host, the kind of step and what happened. Never the site's words or an answer. */
export async function auditStep(
  tx: Tx,
  core: Core,
  r: SignInRequest,
  p: {
    action: "auto" | "bot" | BrowserSignInAnswer["action"];
    kind: BrowserSignInStepKind;
    host: string;
    outcome: string;
  },
) {
  const bot = p.action === "auto" || p.action === "bot";
  await core.audit.record(tx, {
    action: "browser.signin_step",
    actorKind: bot ? "agent" : "user",
    actorId: bot ? r.agentId : r.requesterUserId,
    agentId: r.agentId,
    userId: r.requesterUserId,
    resourceType: "browser_context",
    resourceId: r.contextId,
    result: p.outcome === "rejected" || p.outcome === "unavailable" ? "error" : "success",
    metadata: {
      requestId: r.id,
      contextId: r.contextId,
      host: p.host,
      kind: p.kind,
      action: p.action,
      outcome: p.outcome,
    },
  });
}

/** The domain a page's form may post to besides its own address: only one the suffix list says is a single site's. */
export const siteOfOrigin = (origin: string): { site?: string } => {
  const site = siteOf(hostOfOrigin(origin) ?? "");
  return site && coversSubdomains(site) ? { site } : {};
};

export const claimLive = (r: SignInRequest, nowMs = Date.now()) =>
  r.claimedAt !== null && Date.parse(r.claimedAt) > nowMs - CLAIM_MS;

/** The request and its page, locked for one answer: everything that must hold right before a value is sent. */
export async function claimIn(tx: Tx, r: SignInRequest | undefined, stepNo?: number) {
  if (!r) throw notFound("Card not found");
  if (!live(r)) throw decided();
  if (stepNo !== undefined && r.stepNo !== stepNo) throw moved();
  if (claimLive(r)) throw busy();
  await assertUsable(tx, r);
  const expiresAt = nextExpiry(r);
  await holdForSignIn(tx, r.contextId, expiresAt);
  const [claimed] = await tx
    .update(browserSigninRequests)
    .set({ claimedAt: new Date().toISOString(), expiresAt: new Date(expiresAt).toISOString() })
    .where(eq(browserSigninRequests.id, r.id))
    .returning();
  if (!claimed) throw decided();
  return claimed;
}

/** Decided again right before every value: the page is open, nobody controls it, and nobody else reads the chat. */
async function assertUsable(tx: Tx, r: SignInRequest) {
  const page = await contextById(tx, r.contextId);
  if (!page || page.closedAt !== null) throw closed();
  if (takeoverActive(page)) throw conflict("Someone is in control of this page.", "paused");
  if (
    !(await memberSignInAllowed(tx, {
      conversationId: r.conversationId,
      agentId: r.agentId,
      userId: r.requesterUserId,
    }))
  )
    throw forbidden("Your account is only used where nobody else reads.", "signin_not_allowed");
}

export const lockRequest = async (tx: Tx, id: string) =>
  (await tx.select().from(browserSigninRequests).where(eq(browserSigninRequests.id, id)).for("update"))[0];

// ---------------------------------------------------------------- the card moves on

/** The card shows `step` from now on, for another 15 minutes. Returns the request as it is. */
export async function moveTo(
  tx: Tx,
  core: Core,
  r: SignInRequest,
  step: StoredSignInStep,
  more: Partial<Pick<SignInRequest, "attempts" | "typedHosts" | "eventId">> = {},
): Promise<SignInRequest> {
  const until = nextExpiry(r);
  const [updated] = await tx
    .update(browserSigninRequests)
    .set({
      ...more,
      status: "waiting",
      step,
      stepNo: r.stepNo + 1,
      origin: step.secure && step.fields.length + step.options.length > 0 ? step.origin : null,
      claimedAt: null,
      expiresAt: new Date(until).toISOString(),
    })
    .where(eq(browserSigninRequests.id, r.id))
    .returning();
  if (!updated) throw decided();
  await holdForSignIn(tx, r.contextId, until);
  await syncCard(tx, core, updated, updated.status);
  return updated;
}

/** The bot looks at the page: `none` on the card until it says what comes next. `wake` gives it a turn to do so. */
export async function lookNext(
  tx: Tx,
  core: Core,
  r: SignInRequest,
  wake: CardActionSignInStatus | null,
  over: Partial<StoredSignInStep> = {},
  more: Parameters<typeof moveTo>[4] = {},
): Promise<SignInRequest> {
  const at = r.step ?? { origin: `https://${r.host}`, secure: true };
  const now = await moveTo(
    tx,
    core,
    r,
    stepAfter(r.step, { ...over, kind: "none", origin: at.origin, secure: at.secure }),
    more,
  );
  if (wake && r.cardMessageId)
    await core.chatAgent.emitCardAction(
      tx,
      {
        messageId: r.cardMessageId,
        outcome: "approved",
        actorUserId: r.requesterUserId,
        turnUserId: r.requesterUserId,
        signIn: { status: wake, host: hostOfOrigin(at.origin) ?? r.host },
      },
      tenantOf(tx).afterCommit,
    );
  return now;
}

export type Written = "ok" | "changed" | "insecure_form" | "not_sent" | "unavailable";

/**
 * One answer into the page, and the bot's look after it. The claim ends here whatever happened. `unavailable`: nobody
 * knows whether it was written, so the bot looks. A form that would send it in the clear or away keeps its card, for the
 * person to see why. `not_sent`: it is on the page and only the person may press what is there now, so the step is theirs
 * in the live view.
 */
export async function writeAnswer(
  deps: SignInDeps,
  t: SignInTenant,
  r: SignInRequest,
  answer: { values: Values } | { optionId: string },
  action: "auto" | BrowserSignInAnswer["action"],
): Promise<Written> {
  const { core, client } = deps;
  const { step } = r;
  if (!step?.plan) throw moved();
  const { plan, origin, fields } = step;
  const values: Values = "values" in answer ? answer.values : {};
  const at = { ...targetOf(t, r), contextId: r.contextId };
  const ids = (is: (f: (typeof fields)[number]) => boolean) => fields.filter(is).map((f) => f.id);
  const out = await askPage(
    client,
    at,
    "values" in answer
      ? {
          action: "fill",
          plan,
          origin,
          ...siteOfOrigin(origin),
          values,
          // By itself it fills and sends, and nothing else: a box the bot pointed at is ticked only by a person's answer.
          remember: r.save && action !== "auto",
          // The bot may read back who they are, never another answer, nor a card's number written as a name.
          open: ids((f) => f.kind === "username" && !f.secret && !looksLikeCard(values[f.id] ?? "")),
          once: ids((f) => f.kind === "code"),
        }
      : { action: "choose", plan, origin, ...siteOfOrigin(origin), optionId: answer.optionId },
    FILL_TIMEOUT_MS,
  ).catch((err: unknown) => {
    if (err instanceof SandboxdRefusedError && err.code === "no_context") throw closed();
    return null;
  });
  const written: Written = !out
    ? "unavailable"
    : out.ok
      ? "ok"
      : out.code === "insecure_form" || out.code === "not_sent"
        ? out.code
        : "changed";
  if (written === "unavailable") core.log.warn({ contextId: r.contextId }, "sign-in answer not confirmed");
  const host = hostOfOrigin(origin) ?? r.host;
  await core.db.withTenant(t, async (tx) => {
    const now = await lockRequest(tx, r.id);
    if (!now || !live(now)) return;
    await auditStep(tx, core, now, {
      action,
      kind: step.kind,
      host,
      outcome: written === "ok" ? "next" : written,
    });
    const saved = action === "auto" || action === "saved";
    if (saved && (written === "changed" || written === "insecure_form") && !step.given?.includes("password"))
      await savedUnused(core, tx, now);
    if (written === "insecure_form") {
      await tx
        .update(browserSigninRequests)
        .set({ claimedAt: null })
        .where(eq(browserSigninRequests.id, now.id));
      return;
    }
    const answered = { stepNo: now.stepNo, kind: step.kind, asked: askedOf(step) };
    const given = [
      ...new Set([...(step.given ?? []), ...("values" in answer ? fields.map((f) => f.kind) : [])]),
    ];
    const typedHosts = [...new Set([...now.typedHosts, host])].slice(-6);
    if (written === "not_sent") {
      const { secure } = step;
      // The site has not got it: the same question again is no refusal, unless the bot reads that it is one (`place`).
      const theirs = { kind: "unknown", origin, secure, given, unsent: true, held: answered } as const;
      await draftUnsent(core, tx, now);
      await moveTo(tx, core, now, stepAfter(step, theirs), { typedHosts });
      return;
    }
    await lookNext(
      tx,
      core,
      now,
      action === "auto" ? null : written === "ok" ? "answered" : "changed",
      written === "changed" ? {} : { answered, given, held: undefined },
      written === "changed" ? {} : { typedHosts },
    );
  });
  if (written === "ok" || written === "not_sent") await holdInSandboxd(core, client, { ...at, hold: true });
  return written;
}

/** The fields filled from a saved sign-in, claimed and the page made theirs, or null when it does not answer them. */
export async function claimSaved(
  core: Core,
  tx: Tx,
  r: SignInRequest,
  profile: ProfileRow | null,
): Promise<{ request: SignInRequest; values: Values } | null> {
  const { step } = r;
  // The address must be exactly the one it was saved for, every time.
  if (!step?.secure || !profile || profile.origin !== step.origin) return null;
  const values = valuesFrom(step, await openProfile(core, tx, profile));
  if (!values) return null;
  const pending = await ensurePending(tx, core, await claimIn(tx, r));
  return {
    values,
    request: await draftSaved(core, tx, pending, profile),
  };
}

/** The step's fields filled from a saved sign-in, or null when it asks for anything else. */
export function valuesFrom(
  step: StoredSignInStep,
  saved: { username: string; password: string },
): Values | null {
  if (step.fields.length === 0) return null;
  const values: Values = {};
  for (const f of step.fields) {
    if (f.kind === "username" && values[f.id] === undefined) values[f.id] = saved.username;
    else if (f.kind === "password" && !Object.values(values).includes(saved.password))
      values[f.id] = saved.password;
    else return null;
  }
  return values;
}

// ---------------------------------------------------------------- the person's card

/** The request of a card, for the person it asks only. Anyone else's card does not exist here. */
async function requestOfCard(tx: Tx, messageId: string, userId: string, lock = false) {
  const query = tx
    .select()
    .from(browserSigninRequests)
    .where(eq(browserSigninRequests.cardMessageId, messageId));
  const [r] = lock ? await query.for("update") : await query;
  if (r?.requesterUserId !== userId) throw notFound("Card not found");
  return r;
}

export async function viewOf(
  tx: Tx,
  p: { messageId: string; userId: string },
  note: BrowserSignInView["note"] = null,
): Promise<BrowserSignInView> {
  const r = await requestOfCard(tx, p.messageId, p.userId);
  const waiting = live(r);
  const over = !waiting && (r.status === "waiting" || r.status === "signing_in");
  // A card from before this version reads as none: the page itself is the way on.
  const step = waiting ? (BrowserSignInStep.strip().safeParse(r.step).data ?? null) : null;
  const usesSaved = !!step && !!r.step && !!valuesFrom(r.step, { username: "u", password: "p" });
  return {
    status: over ? "expired" : r.status,
    stepNo: r.stepNo,
    step,
    since: step && r.step ? new Date(r.step.at).toISOString() : null,
    expiresAt: new Date(String(r.expiresAt)).toISOString(),
    save: r.save,
    busy: waiting && claimLive(r),
    note: note ?? (!waiting ? null : r.step?.elsewhere ? "elsewhere" : r.step?.unsent ? "not_sent" : null),
    saved: usesSaved ? (await ownSignInsFor(tx, step.origin)).map((s) => ({ id: s.id, alias: s.alias })) : [],
  };
}

/**
 * The person's answer to the step they saw. The view that returns says the bot is looking; the card follows by itself when
 * it knows what comes next.
 */
export async function answerStep(
  deps: SignInDeps,
  t: SignInTenant,
  p: { messageId: string; answer: BrowserSignInAnswer },
): Promise<BrowserSignInView> {
  const { core } = deps;
  const { answer } = p;
  const mine = { messageId: p.messageId, userId: t.userId };
  const claimed = await core.db.withTenant(t, async (tx) => {
    const r = await claimIn(tx, await requestOfCard(tx, p.messageId, t.userId, true), answer.stepNo);
    const { step } = r;
    if (answer.action === "check") {
      if (step?.kind === "none" && Date.now() - step.at < LOOK_AGAIN_MS) throw busy();
      await lookNext(tx, core, r, "look", step?.answered ? { answered: step.answered } : {});
      return null;
    }
    if (!step?.secure || !step.plan || r.origin !== step.origin) throw moved();
    const { save } = answer.action === "choose" ? r : answer;
    await tx.update(browserSigninRequests).set({ save }).where(eq(browserSigninRequests.id, r.id));
    const now = { ...r, save };
    if (answer.action === "submit") {
      const { values } = answer;
      const known = new Set(step.fields.map((f) => f.id));
      if (Object.keys(values).some((id) => !known.has(id as never))) throw moved();
      if (step.fields.some((f) => !values[f.id]))
        throw badRequest("Fill in what the page asks for.", "signin_missing_value");
      const drafted = save
        ? await draftTyped(core, tx, now, step, values)
        : await writeDraft(core, tx, now, null);
      return { request: await ensurePending(tx, core, drafted), answer: { values } };
    }
    if (answer.action === "choose") {
      if (!step.options.some((o) => o.id === answer.optionId)) throw moved();
      return { request: await ensurePending(tx, core, now), answer: { optionId: answer.optionId } };
    }
    const [profile] = (await ownSignInsFor(tx, step.origin)).filter((s) => s.id === answer.profileId);
    if (!profile) throw notFound("Sign-in not found");
    const values = valuesFrom(step, await openProfile(core, tx, profile));
    if (!values) throw moved();
    const pending = await ensurePending(tx, core, now);
    return {
      request: await draftSaved(core, tx, pending, profile),
      answer: { values },
    };
  });
  if (!claimed) return core.db.withTenant(t, (tx) => viewOf(tx, mine));
  const { request } = claimed;
  await announce(core.bus, t.organizationId, request.contextId);
  let written: Written = "unavailable";
  try {
    written = await writeAnswer(deps, t, request, claimed.answer, answer.action);
  } finally {
    // Whatever failed, the card can be answered again.
    await core.db.withTenant(t, (tx) =>
      tx
        .update(browserSigninRequests)
        .set({ claimedAt: null })
        .where(eq(browserSigninRequests.id, request.id)),
    );
  }
  return core.db.withTenant(t, (tx) => viewOf(tx, mine, written === "ok" ? null : written));
}

/** The person's own saved sign-in `id`, while it is good for exactly this address. */
export async function savedFor(tx: Tx, id: string, origin: string): Promise<ProfileRow | null> {
  const [s] = await tx.select().from(signinProfiles).where(eq(signinProfiles.id, id));
  return s && s.origin === origin && s.revokedAt === null ? s : null;
}

// ---------------------------------------------------------------- an approval on the phone

/** How often an open card's page is looked at, and how often its changes may give the bot a turn. */
const POLL_MS = 5_000;
const WAKES = 5;

/**
 * While a card says "approve it on your phone", this instance looks at the page every few seconds, and gives the bot a turn
 * when it changed. In memory only: after a restart the open card's next look starts it again (`watchCard`).
 */
const watching = new WeakMap<Core, Map<string, NodeJS.Timeout>>();

/** The person's card shows a phone approval: somebody must be looking at the page. */
export async function watchCard(deps: SignInDeps, t: SignInTenant, messageId: string): Promise<void> {
  const r = await deps.core.db.withTenant(t, (tx) => requestOfCard(tx, messageId, t.userId));
  if (waitsForPhone(r)) watchApproval(deps, t, r.id);
}

const waitsForPhone = (r: SignInRequest | undefined): r is SignInRequest & { step: StoredSignInStep } =>
  !!r && live(r) && r.step?.kind === "approval" && (r.step.wakes ?? 0) < WAKES;

export function watchApproval(from: SignInDeps, t: SignInTenant, requestId: string): void {
  const deps: SignInDeps = { core: from.core, client: from.watchClient ?? from.client };
  const timers = watching.get(deps.core) ?? new Map<string, NodeJS.Timeout>();
  watching.set(deps.core, timers);
  if (timers.has(requestId)) return;
  const again = () => {
    const timer = setTimeout(() => void tick(), POLL_MS);
    timer.unref();
    timers.set(requestId, timer);
  };
  const tick = async () => {
    const goOn = await lookAgain(deps, t, requestId).catch((err: unknown) => {
      deps.core.log.warn({ requestId, error: (err as Error)?.name }, "sign-in approval check failed");
      return true;
    });
    if (!timers.has(requestId)) return;
    if (goOn) again();
    else timers.delete(requestId);
  };
  again();
}

/** One look at a page that waits for its person's phone. False: nothing left to wait for. */
async function lookAgain(deps: SignInDeps, t: SignInTenant, requestId: string): Promise<boolean> {
  const { core, client } = deps;
  const found = await core.db.withTenant(t, async (tx) => {
    const [r] = await tx.select().from(browserSigninRequests).where(eq(browserSigninRequests.id, requestId));
    if (!waitsForPhone(r)) return null;
    const page = await contextById(tx, r.contextId);
    return page && page.closedAt === null ? { r, busy: takeoverActive(page) || claimLive(r) } : null;
  });
  if (!found) return false;
  if (found.busy) return true;
  const out = await askPage(
    client,
    { ...targetOf(t, found.r), contextId: found.r.contextId },
    { action: "watch" },
  );
  const shape = out?.ok && "shape" in out ? out.shape : null;
  if (shape === null || shape === found.r.step.shape) return true;
  return core.db.withTenant(t, async (tx) => {
    const r = await lockRequest(tx, requestId);
    if (!waitsForPhone(r)) return false;
    if (r.stepNo !== found.r.stepNo) return true;
    if (found.r.step.shape === null) {
      // It could not be read when the wait began: this is what it is compared with.
      await tx
        .update(browserSigninRequests)
        .set({ step: { ...r.step, shape } })
        .where(eq(browserSigninRequests.id, r.id));
      return true;
    }
    await lookNext(tx, core, await claimIn(tx, r), "look", {
      wakes: (r.step.wakes ?? 0) + 1,
      // Still waiting is no refusal: nothing reads as the same question asked again.
      answered: { stepNo: r.stepNo, kind: "approval", asked: "" },
    });
    return false;
  });
}

export function stopApprovalWatch(core: Core): void {
  for (const timer of watching.get(core)?.values() ?? []) clearTimeout(timer);
  watching.delete(core);
}
