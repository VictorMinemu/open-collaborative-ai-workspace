import {
  BROWSER_LIMITS,
  BROWSER_SIGNIN_LIMITS,
  BROWSER_TIMEOUTS_MS,
  type BrowserSignInAnswer,
  type BrowserSignInStep,
  type BrowserSignInView,
  canonicalJson,
  isAiChatKind,
} from "@ocw/contracts";
import { agents, browserSigninRequests, conversations, signinProfiles, type Tx, tenantOf } from "@ocw/db";
import { eq, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { badRequest, conflict, forbidden, notFound } from "../../lib/errors";
import { coversSubdomains, inSite, siteOf } from "../../lib/site";
import { audienceOf } from "../ai-chat";
import { memberAccountAllowed, memberAccountFacts } from "../bot-capabilities";
import { announceCardMessage } from "../chat";
import { SandboxdRefusedError } from "../sandbox";
import { contextById, type LoadedContext, takeoverActive, validHost } from "./contexts";
import { openProfile, type ProfileRow } from "./profile-seal";
import { ownSignInsFor } from "./profiles";
import { sessionExpiredFor } from "./sessions";
import { signInCard } from "./signin";
import { syncCard } from "./signin-card";
import {
  completeSignIn,
  ensurePending,
  holdForSignIn,
  holdInSandboxd,
  hostOfOrigin,
  live,
  nextExpiry,
  readStep,
  SIGNIN_HOLD_MS,
  type SignInDeps,
  type SignInRequest,
  type SignInTenant,
} from "./signin-complete";
import { draftTyped, moveDraft, refuseDraft, writeDraft } from "./signin-vault";
import { announce } from "./takeover";

/**
 * A sign-in one step at a time (ADR-0152). The bot only says "this page needs an account" (`beginSignIn`). The platform
 * reads which step the page shows, tries the member's own saved sign-in for that exact address, and otherwise posts a card
 * with exactly what the page asks. The person answers it (`answerStep`), the platform writes the answer into that page
 * and nowhere else, reads what comes next (a code, a choice of methods, an approval on the phone, a refusal) and either
 * shows it on the same card or finishes (`completeSignIn`).
 *
 * What holds throughout:
 * - a value goes from the request body to sandboxd in one call. It is never in a column (but the sealed draft of a
 *   username and password), a log line, an audit row, an event, a card, a job or a turn;
 * - it is written only while the page's own document is at the https origin the card showed; the agent checks it in the
 *   same step that writes (`signin-form.mjs`), so a redirect or an iframe gets nothing;
 * - one answer at a time (`claimed_at`), for the step the person saw (`step_no`), by the person the bot asked, only
 *   where the member-account rule still allows their account, and never while someone controls the page;
 * - the page is the requester's alone from before the first value (`ensurePending`).
 */

/** The agent waits up to 20 s for the page to settle after an answer. */
const FILL_TIMEOUT_MS = BROWSER_TIMEOUTS_MS.apiOp;
/** An answer whose API instance died no longer blocks the next one. */
const CLAIM_MS = 90_000;
/** How long a bot's call keeps trying a saved sign-in before it leaves the rest to the card. */
const AUTO_MS = 35_000;
const AUTO_STEPS = 6;
const POLL_MS = 5_000;

type Step = BrowserSignInStep;
type Kind = Step["kind"];
type Values = Partial<Record<string, string>>;

const FAMILY: Partial<Record<Kind, "name" | "password" | "code">> = {
  identifier: "name",
  credentials: "password",
  password: "password",
  code: "code",
};
/** The kinds a person answers on the card; for the rest it opens the live view. */
const ANSWERABLE: ReadonlySet<Kind> = new Set([
  "credentials",
  "identifier",
  "password",
  "code",
  "choice",
  "approval",
]);

const unread = (host: string, secure: boolean): Step => ({
  kind: "unknown",
  origin: `https://${host}`,
  secure,
  fields: [],
  options: [],
  error: null,
  hint: null,
  number: null,
  captcha: false,
  confirm: false,
});

const closed = () => conflict("This page is no longer open. Ask again.", "signin_page_closed");
const decided = () => conflict("This sign-in is no longer waiting", "card_already_decided");
const moved = () => conflict("The page moved on. Look at the card again.", "signin_step_changed");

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

const targetOf = (t: SignInTenant, r: Pick<SignInRequest, "agentId">) => ({
  orgId: t.organizationId,
  agentId: r.agentId,
});

/** `browser.signin_step`: ids, the host, the kind of step and what happened. Never the site's words or an answer. */
async function auditStep(
  tx: Tx,
  core: Core,
  r: SignInRequest,
  p: { action: "auto" | BrowserSignInAnswer["action"]; kind: Kind; host: string; outcome: string },
) {
  await core.audit.record(tx, {
    action: "browser.signin_step",
    actorKind: p.action === "auto" ? "agent" : "user",
    actorId: p.action === "auto" ? r.agentId : r.requesterUserId,
    agentId: r.agentId,
    userId: r.requesterUserId,
    resourceType: "browser_context",
    resourceId: r.contextId,
    result: p.outcome === "rejected" ? "error" : "success",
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
const siteOfOrigin = (origin: string): { site?: string } => {
  const site = siteOf(hostOfOrigin(origin) ?? "");
  return site && coversSubdomains(site) ? { site } : {};
};

const claimLive = (r: SignInRequest, nowMs = Date.now()) =>
  r.claimedAt !== null && Date.parse(r.claimedAt) > nowMs - CLAIM_MS;

/** The request and its page, locked for one answer: everything that must hold right before a value is sent. */
async function claimIn(tx: Tx, r: SignInRequest | undefined, stepNo?: number) {
  if (!r) throw notFound("Card not found");
  if (!live(r)) throw decided();
  if (stepNo !== undefined && r.stepNo !== stepNo) throw moved();
  if (claimLive(r)) throw conflict("The last answer is still on its way.", "signin_busy");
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

const lockRequest = async (tx: Tx, id: string) =>
  (await tx.select().from(browserSigninRequests).where(eq(browserSigninRequests.id, id)).for("update"))[0];

// ---------------------------------------------------------------- after an answer

/**
 * The questions a sign-in ends with whose "yes" only makes it last: answered when the person chose to save it. The page's
 * heading must be that question and nothing else, at an address where they just typed. The reader's own check says it is
 * no permission screen (`confirm`), and this one looks again: an app can call itself "Stay signed in".
 */
const REMEMBER =
  /^[¿"“]?(do you want to |would you like to |quieres )?(stay signed in|keep (me|you) (signed|logged) in|remember (me|this (device|browser|computer))|trust this (device|browser|computer)|(mantener|dejar) (la |tu )?sesi[oó]n( iniciada| abierta)?|recordar este (dispositivo|navegador|equipo)|confiar en este (dispositivo|navegador|equipo))( on this (device|browser|computer))?[?”"]*(\.\s|\.?$)/i;
const IDENTITY =
  /(is|was) (it|this) (really )?you|did you|eres t[uú]|has sido t[uú]|new (sign|log).?in|unusual/i;
const PERMISSION =
  /\baccess\b|\ballow\b|permission|authori[sz]|\bgrant\b|wants to|would like to (access|use|see|read)|consent|\bacceso\b|\bacceder\b|permiso|permitir|autoriz/i;
const YES =
  /^(yes|s[ií]|stay signed in|keep me signed in|trust( this (device|browser|computer))?|remember( me| this (device|browser|computer))?|mantener( la)? sesi[oó]n( iniciada)?|recordar( este (dispositivo|navegador|equipo))?|confiar( en este (dispositivo|navegador|equipo))?)[.!]?$/i;
export function rememberOption(step: Step, typedHosts: readonly string[]): Step["options"][number] | null {
  if (step.kind !== "choice" || !step.confirm || !step.hint) return null;
  if (!typedHosts.includes(hostOfOrigin(step.origin) ?? "")) return null;
  if (!REMEMBER.test(step.hint) || IDENTITY.test(step.hint)) return null;
  if ([step.hint, ...step.options.map((o) => o.label)].some((s) => PERMISSION.test(s))) return null;
  const yes = step.options.filter((o) => YES.test(o.label.trim()));
  return yes.length === 1 ? (yes[0] ?? null) : null;
}

/**
 * The page asks again for what it was just given, or sends the person back to the start. Another question of the same kind
 * (a second password) is not that.
 */
export function rejectedBy(before: Step, after: Step): boolean {
  const family = FAMILY[before.kind];
  if (!family) return false;
  // A page of its own that says no, wherever it is: a saved password must not go in there again by itself.
  if (after.kind === "unknown" && after.error) return true;
  if (before.origin !== after.origin) return false;
  if (family !== "name" && after.kind === "identifier") return true;
  if (family === "code" && after.kind === "credentials") return true;
  if (FAMILY[after.kind] !== family) return false;
  if (after.error) return true;
  const labels = (s: Step) => s.fields.map((f) => `${f.kind}:${f.label}`).join("\n");
  return labels(before) === labels(after);
}

/** The sites this sign-in may end on: where the bot was sent, where the page was signed in, and where the person typed. */
async function mayLandOn(tx: Tx, r: SignInRequest, typedHosts: readonly string[], host: string) {
  const page = await contextById(tx, r.contextId);
  return [r.host, page?.askedHost ?? page?.openedHost, page?.sessionSite, ...typedHosts].some(
    (h) => !!h && inSite(siteOf(h), host),
  );
}

interface Settled {
  status: "signed_in" | "waiting" | "gone";
  step: Step;
  rejected: boolean;
  note: BrowserSignInView["note"];
}

type Written = { step: Step | null; note: BrowserSignInView["note"] };

/** Sends one answer to the page. Never throws for what the page did: the card shows whatever is there now. */
async function write(
  deps: SignInDeps,
  t: SignInTenant,
  r: SignInRequest,
  input:
    | { action: "fill"; origin: string; site?: string; values: Values; remember: boolean }
    | { action: "choose"; origin: string; optionId: string; label: string },
): Promise<Written> {
  const target = targetOf(t, r);
  let note: Written["note"] = "unavailable";
  if (deps.client) {
    try {
      const out = await deps.client.call(
        "contextSignIn",
        { target, contextId: r.contextId, ...input },
        { timeoutMs: FILL_TIMEOUT_MS },
      );
      if (out.ok) return { step: out.step, note: null };
      note = out.code === "insecure_form" ? "insecure_form" : "changed";
    } catch (err) {
      if (err instanceof SandboxdRefusedError && err.code === "no_context") throw closed();
      // The name only: an error could quote what was sent.
      deps.core.log.warn({ contextId: r.contextId, error: (err as Error)?.name }, "sign-in answer failed");
    }
  }
  return { step: await readStep(deps.client, { ...target, contextId: r.contextId }), note };
}

/**
 * What the page shows after an answer (or a second look): finished, or the next step on the card. The claim ends here
 * whatever happened.
 */
async function settle(
  deps: SignInDeps,
  t: SignInTenant,
  r: SignInRequest,
  before: Step,
  action: "auto" | BrowserSignInAnswer["action"],
  written: Written,
): Promise<Settled> {
  const { core, client } = deps;
  const answered = action !== "check" && written.note === null;
  const host = hostOfOrigin(before.origin) ?? r.host;
  const typedHosts =
    answered && !r.typedHosts.includes(host) ? [...r.typedHosts, host].slice(-6) : r.typedHosts;
  // A look that could not read the page changes nothing.
  let step = written.step ?? (action === "check" ? before : unread(host, before.secure));
  let note = written.note;
  for (let i = 0; r.save && i < 2; i += 1) {
    const yes = rememberOption(step, typedHosts);
    if (!yes) break;
    const next = await write(deps, t, r, {
      action: "choose",
      origin: step.origin,
      optionId: yes.id,
      label: yes.label,
    });
    if (!next.step) break;
    step = next.step;
  }
  // "Nothing to sign in to" next to an error is a locked account or a dead end, not a way in. Nor is it one when nobody
  // answered anything here, without https, or right after a name alone (a link sent by e-mail).
  const inside =
    step.kind === "none" && !step.error && step.secure && !!r.filledAt && before.kind !== "identifier";
  const landingHost = validHost(hostOfOrigin(step.origin)) ?? r.host;
  const expected = inside && (await core.db.withTenant(t, (tx) => mayLandOn(tx, r, typedHosts, landingHost)));
  // Somewhere nobody asked for: a sign-in page can be given any address to go on to. The page never becomes that site's
  // by itself; the person looks at it in the live view and hands it back, or not.
  if (inside && !expected) note = "elsewhere";
  if (expected) {
    const done = await completeSignIn(deps, t, { ...r, typedHosts }, { landingHost, needsState: false });
    if (done !== "nothing") {
      if (done === "sealed")
        await core.db.withTenant(t, (tx) =>
          auditStep(tx, core, r, { action, kind: before.kind, host, outcome: "signed_in" }),
        );
      return { status: done === "sealed" ? "signed_in" : "gone", step, rejected: false, note: null };
    }
  }
  if (step.kind === "none") step = { ...step, kind: "unknown" };
  const rejected = answered && rejectedBy(before, step);
  const out = await core.db.withTenant(t, async (tx) => {
    const now = await lockRequest(tx, r.id);
    if (!now || !live(now)) return null;
    // A refused code says nothing about the password before it.
    if (rejected && FAMILY[before.kind] !== "code") await refuseDraft(core, tx, now);
    const attempts = now.attempts + (rejected ? 1 : 0);
    // A site locks the account after a few tries: from here the person does it on the page itself.
    if (attempts >= BROWSER_SIGNIN_LIMITS.attempts)
      step = { ...step, kind: "unknown", fields: [], options: [] };
    const same = action === "check" && !!now.step && canonicalJson(now.step) === canonicalJson(step);
    const stepNo = same ? now.stepNo : now.stepNo + 1;
    const [updated] = await tx
      .update(browserSigninRequests)
      .set({
        step,
        stepNo,
        origin: step.secure ? step.origin : null,
        attempts,
        typedHosts,
        claimedAt: null,
      })
      .where(eq(browserSigninRequests.id, r.id))
      .returning();
    if (!updated) return null;
    if (!same) {
      await syncCard(tx, core, updated, updated.status);
      await auditStep(tx, core, updated, {
        action,
        kind: before.kind,
        host,
        outcome: rejected ? "rejected" : (note ?? "next"),
      });
    }
    return updated;
  });
  if (rejected && (!step.error || step.kind === "unknown")) note ??= "rejected";
  if (!out) return { status: "gone", step, rejected, note };
  if (step.kind === "approval") watchApproval(deps, t, r.id);
  if (answered) await holdInSandboxd(core, client, { ...targetOf(t, r), contextId: r.contextId, hold: true });
  return { status: "waiting", step, rejected, note };
}

// ---------------------------------------------------------------- a saved sign-in

/** The step's fields filled from a saved sign-in, or null when it asks for anything else. */
function valuesFrom(step: Step, saved: { username: string; password: string }): Values | null {
  if (!["credentials", "identifier", "password"].includes(step.kind) || step.fields.length === 0) return null;
  const values: Values = {};
  for (const f of step.fields) {
    if (f.kind === "username" && values[f.id] === undefined) values[f.id] = saved.username;
    else if (f.kind === "password" && !Object.values(values).includes(saved.password))
      values[f.id] = saved.password;
    else return null;
  }
  return values;
}

/**
 * Uses a saved sign-in for as many steps as it answers: the address must be exactly the one it was saved for, every
 * time. Stops at the first step it cannot answer, or that asks again for what it gave.
 */
async function useSaved(
  deps: SignInDeps,
  t: SignInTenant,
  start: { request: SignInRequest; step: Step; claimed: boolean },
  pick: (tx: Tx, origin: string) => Promise<ProfileRow | null>,
  action: "auto" | "saved",
  deadline: number,
): Promise<Settled> {
  const { core } = deps;
  let { step, claimed } = start;
  let out: Settled = { status: "waiting", step, rejected: false, note: null };
  const given = new Set<string>();
  for (let i = 0; i < AUTO_STEPS && Date.now() < deadline; i += 1) {
    const at = step;
    const ready = await core.db.withTenant(t, async (tx) => {
      const r = await lockRequest(tx, start.request.id);
      const profile = at.secure ? await pick(tx, at.origin) : null;
      const values =
        profile && profile.origin === at.origin ? valuesFrom(at, await openProfile(core, tx, profile)) : null;
      const family = FAMILY[at.kind] ?? "";
      if (!r || !live(r)) return null;
      if (!profile || !values || given.has(family)) {
        if (claimed)
          await tx
            .update(browserSigninRequests)
            .set({ claimedAt: null })
            .where(eq(browserSigninRequests.id, r.id));
        return null;
      }
      given.add(family);
      if (claimed) await assertUsable(tx, r);
      const mine = claimed ? r : await claimIn(tx, r);
      const pending = await ensurePending(tx, core, mine);
      return {
        values,
        request: await writeDraft(core, tx, pending, { profileId: profile.id, stepNo: pending.stepNo }),
      };
    });
    claimed = false;
    if (!ready) break;
    await announce(core.bus, t.organizationId, start.request.contextId);
    const written = await write(deps, t, ready.request, {
      action: "fill",
      origin: at.origin,
      ...siteOfOrigin(at.origin),
      values: ready.values,
      remember: ready.request.save,
    });
    out = await settle(deps, t, ready.request, at, action, written);
    step = out.step;
    if (out.status !== "waiting" || out.rejected || out.note) break;
  }
  return out;
}

// ---------------------------------------------------------------- the bot asks

export interface SignInTurn {
  eventId: string;
  agentId: string;
  userId: string;
  conversationId: string;
  messageId: string;
}

/** The request's card, as the bot, in the turn's conversation and thread; platform-owned, so no agent can rewrite it. */
async function postCard(tx: Tx, core: Core, turn: SignInTurn, requestId: string): Promise<boolean> {
  let r = await lockRequest(tx, requestId);
  if (!r || !live(r)) return false;
  if (r.cardMessageId) return true;
  // A page that only waits for their phone lets them in without another answer: it is theirs from now.
  if (r.step?.kind === "approval") r = await ensurePending(tx, core, r);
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

export type Begun =
  | { status: "signed_in" | "posted" | "no_form"; host: string; requestId: string | null }
  | { refused: "signin_pending" };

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
  await core.audit.record(tx, {
    action: "browser.signin_decided",
    actorKind: "system",
    agentId: r.agentId,
    userId: r.requesterUserId,
    resourceType: "browser_context",
    resourceId: r.contextId,
    metadata: { requestId: r.id, contextId: r.contextId, host: r.host, outcome },
  });
}

/**
 * `ocw_browser_signin`, after the decision and outside any transaction. One live request per page. The same turn asking
 * again after the person said no (or let it expire) is not a second card. A card that waits for another site, or was
 * posted in an earlier turn, gives way to a new one at the end of the chat (ADR-0172).
 */
export async function beginSignIn(
  deps: SignInDeps,
  p: { organizationId: string; turn: SignInTurn; context: LoadedContext; reason: string; manual: boolean },
): Promise<Begun> {
  const { core, client } = deps;
  const { turn, context } = p;
  const t: SignInTenant = { organizationId: p.organizationId, userId: turn.userId };
  const target = targetOf(t, turn);
  const started = Date.now();
  const read = await readStep(client, { ...target, contextId: context.id });
  const step = read ?? unread(context.host, context.secure);
  const host = validHost(hostOfOrigin(step.origin)) ?? context.host;
  const shown: Step = step.kind === "none" ? { ...step, kind: "unknown" } : step;
  const opened = await core.db.withTenant(t, async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`ocw.browser.signin:${context.id}`}, 0))`,
    );
    const rows = await tx
      .select()
      .from(browserSigninRequests)
      .where(eq(browserSigninRequests.contextId, context.id));
    const waiting = rows.find((r) => live(r));
    const typed = waiting?.filledAt ? waiting : null;
    if (step.kind === "none" && !p.manual && !typed) return { noForm: true as const };
    const sameSite = (r: SignInRequest) => siteOf(r.host) === siteOf(host);
    if (waiting) {
      const sameTurn = waiting.eventId === turn.eventId;
      // They are answering it right now, or signing in on the page: nothing moves under their hands.
      if (claimLive(waiting) || waiting.status === "signing_in")
        return sameTurn && waiting.cardMessageId
          ? { answered: waiting }
          : { refused: "signin_pending" as const };
      if (sameTurn && (typed || sameSite(waiting))) {
        // The call that opened it died before its card: this one posts it.
        if (!waiting.cardMessageId) return { request: waiting };
        if (typed || !read || canonicalJson(waiting.step) === canonicalJson(shown))
          return { answered: waiting };
        const [follows] = await tx
          .update(browserSigninRequests)
          .set({ step: shown, stepNo: waiting.stepNo + 1, origin: shown.secure ? shown.origin : null })
          .where(eq(browserSigninRequests.id, waiting.id))
          .returning();
        if (follows) await syncCard(tx, core, follows, follows.status);
        return { answered: follows ?? waiting };
      }
    }
    const said = rows.find(
      (r) => r.eventId === turn.eventId && ["skipped", "expired"].includes(r.status) && sameSite(r),
    );
    if (said) return { answered: said };
    const now = Date.now();
    // One past its time the sweep has not reached: it ends here, unless something was typed (the sweep closes its page).
    for (const r of rows) {
      if (r === waiting || (r.status !== "waiting" && r.status !== "signing_in")) continue;
      if (r.filledAt) return { refused: "signin_pending" as const };
      await retire(tx, core, r, "expired");
    }
    if (typed) {
      // The page is theirs already and half way: the new request goes on from there, within the same hour.
      const { id: _id, cardMessageId: _card, draftSecretId: _draft, ...state } = typed;
      const expiresAt = new Date(nextExpiry(typed, now)).toISOString();
      const [next] = await tx
        .insert(browserSigninRequests)
        .values({ ...state, eventId: turn.eventId, claimedAt: null, expiresAt })
        .returning();
      if (!next) throw new Error("sign-in request insert returned no row");
      await moveDraft(core, tx, typed, next);
      await retire(tx, core, typed, "moved");
      await holdForSignIn(tx, context.id, Date.parse(expiresAt));
      return { moved: next };
    }
    if (waiting) await retire(tx, core, waiting, "moved");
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
        reason: p.reason.trim().slice(0, BROWSER_LIMITS.reasonMaxChars),
        status: "waiting",
        step: shown,
        stepNo: 1,
        origin: shown.secure ? shown.origin : null,
        claimedAt: new Date(now).toISOString(),
        expiresAt: new Date(now + SIGNIN_HOLD_MS).toISOString(),
      })
      .returning();
    if (!request) throw new Error("sign-in request insert returned no row");
    await holdForSignIn(tx, context.id, now + SIGNIN_HOLD_MS);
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
        kind: shown.kind,
      },
    });
    return { request };
  });
  if ("noForm" in opened) return { status: "no_form", host, requestId: null };
  if ("refused" in opened && opened.refused) return { refused: opened.refused };
  if ("answered" in opened && opened.answered)
    return { status: "posted", host: opened.answered.host, requestId: opened.answered.id };
  if ("moved" in opened && opened.moved) {
    const { moved } = opened;
    const posted = await core.db.withTenant(t, (tx) => postCard(tx, core, turn, moved.id));
    if (!posted) throw new SandboxdRefusedError("contextSignIn", 404, "no_context");
    if (moved.step?.kind === "approval") watchApproval(deps, t, moved.id);
    return { status: "posted", host: moved.host, requestId: moved.id };
  }
  const request = (opened as { request: SignInRequest }).request;
  // R9: sandboxd keeps the page open while this runs and the card waits (best effort; the API's hold is the record).
  await holdInSandboxd(core, client, { ...target, contextId: context.id, hold: true });
  const out = await useSaved(
    deps,
    t,
    { request, step: shown, claimed: true },
    async (tx, origin) => (await ownSignInsFor(tx, origin, turn.agentId))[0] ?? null,
    "auto",
    started + AUTO_MS,
  ).catch((err: unknown): Settled => {
    core.log.warn({ contextId: context.id, error: (err as Error)?.name }, "saved sign-in failed");
    return { status: "waiting", step: shown, rejected: false, note: "unavailable" };
  });
  if (out.status === "signed_in")
    return {
      status: "signed_in",
      host: validHost(hostOfOrigin(out.step.origin)) ?? host,
      requestId: request.id,
    };
  const posted = await core.db.withTenant(t, (tx) => postCard(tx, core, turn, request.id));
  if (!posted) throw new SandboxdRefusedError("contextSignIn", 404, "no_context");
  await announce(core.bus, t.organizationId, context.id);
  if (out.step.kind === "approval") watchApproval(deps, t, request.id);
  return { status: "posted", host, requestId: request.id };
}

// ---------------------------------------------------------------- the person answers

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
  const step = waiting && r.step?.secure && ANSWERABLE.has(r.step.kind) ? r.step : null;
  const usesSaved = step && ["credentials", "identifier", "password"].includes(step.kind);
  return {
    status: over ? "expired" : r.status,
    stepNo: r.stepNo,
    step,
    expiresAt: new Date(String(r.expiresAt)).toISOString(),
    save: r.save,
    busy: waiting && claimLive(r),
    note,
    saved: usesSaved ? (await ownSignInsFor(tx, step.origin)).map((s) => ({ id: s.id, alias: s.alias })) : [],
  };
}

/**
 * The person's answer to the step they saw. Returns what the card shows next: the page may take some seconds to say, so
 * the answer travels with the request and the card also follows the realtime event on the person's other devices.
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
    let mine = r;
    const step = r.step ?? unread(r.host, false);
    if (answer.action === "check") return { request: r, step, input: null, profile: null };
    if (!step.secure || r.origin !== step.origin || !ANSWERABLE.has(step.kind)) throw moved();
    // Nothing to type while the phone decides; "Try another way" is still there.
    if (step.kind === "approval" && answer.action !== "choose") throw moved();
    let input: Parameters<typeof write>[3] | null = null;
    let profile: ProfileRow | null = null;
    if (answer.action === "submit") {
      const { values, save } = answer;
      const known = new Set(step.fields.map((f) => f.id));
      if (Object.keys(values).some((id) => !known.has(id))) throw moved();
      if (step.fields.some((f) => f.kind !== "text" && !values[f.id]))
        throw badRequest("Fill in what the page asks for.", "signin_missing_value");
      await tx.update(browserSigninRequests).set({ save }).where(eq(browserSigninRequests.id, r.id));
      mine = save
        ? await draftTyped(core, tx, { ...r, save }, step, values)
        : await writeDraft(core, tx, { ...r, save }, null);
      input = { action: "fill", origin: step.origin, ...siteOfOrigin(step.origin), values, remember: save };
    } else if (answer.action === "choose") {
      const option = step.options.find((o) => o.id === answer.optionId);
      if (!option) throw moved();
      input = { action: "choose", origin: step.origin, optionId: option.id, label: option.label };
    } else {
      const { save } = answer;
      await tx.update(browserSigninRequests).set({ save }).where(eq(browserSigninRequests.id, r.id));
      mine = { ...r, save };
      profile = (await ownSignInsFor(tx, step.origin)).find((s) => s.id === answer.profileId) ?? null;
      if (!profile) throw notFound("Sign-in not found");
      if (!valuesFrom(step, { username: "u", password: "p" })) throw moved();
    }
    return { request: await ensurePending(tx, core, mine), step, input, profile };
  });
  const { request, step, input, profile } = claimed;
  await announce(core.bus, t.organizationId, request.contextId);
  let note: BrowserSignInView["note"] = null;
  try {
    if (profile) {
      const chosen = profile.id;
      const pick = async (tx: Tx, origin: string) => {
        const [s] = await tx.select().from(signinProfiles).where(eq(signinProfiles.id, chosen));
        return s && s.origin === origin && s.revokedAt === null ? s : null;
      };
      const start = { request, step, claimed: true };
      ({ note } = await useSaved(deps, t, start, pick, "saved", Date.now() + AUTO_MS));
    } else {
      const target = targetOf(t, request);
      const look = step.kind === "approval" ? ("check" as const) : ("read" as const);
      const written: Written = input
        ? await write(deps, t, request, input)
        : {
            step: await readStep(deps.client, { ...target, contextId: request.contextId, action: look }),
            note: null,
          };
      ({ note } = await settle(deps, t, request, step, answer.action, written));
    }
  } finally {
    // Whatever failed, the card can be answered again.
    await core.db.withTenant(t, (tx) =>
      tx
        .update(browserSigninRequests)
        .set({ claimedAt: null })
        .where(eq(browserSigninRequests.id, request.id)),
    );
  }
  return core.db.withTenant(t, (tx) => viewOf(tx, mine, note));
}

// ---------------------------------------------------------------- an approval on the phone

/**
 * While a card says "approve it on your phone", this instance looks at the page every few seconds and moves on by itself.
 * In memory only: after a restart the open card's next look starts it again (`watchCard`).
 */
const watching = new WeakMap<Core, Map<string, NodeJS.Timeout>>();

/** The person's card shows a phone approval: somebody must be looking at the page. */
export async function watchCard(deps: SignInDeps, t: SignInTenant, messageId: string): Promise<void> {
  const r = await deps.core.db.withTenant(t, (tx) => requestOfCard(tx, messageId, t.userId));
  if (live(r) && r.filledAt) watchApproval(deps, t, r.id);
}

function watchApproval(from: SignInDeps, t: SignInTenant, requestId: string): void {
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
  const waits = (r: SignInRequest | undefined): r is SignInRequest & { step: Step } =>
    !!r && live(r) && r.step?.kind === "approval";
  const found = await core.db.withTenant(t, async (tx) => {
    const [r] = await tx.select().from(browserSigninRequests).where(eq(browserSigninRequests.id, requestId));
    if (!waits(r)) return null;
    const page = await contextById(tx, r.contextId);
    return page && page.closedAt === null ? { r, busy: takeoverActive(page) || claimLive(r) } : null;
  });
  if (!found) return false;
  if (found.busy) return true;
  const at = { ...targetOf(t, found.r), contextId: found.r.contextId };
  const step = await readStep(client, { ...at, action: "check" });
  if (!step || step.kind === "approval") return true;
  // It moved: read it properly, as an answer would, once this look owns the request.
  const claimed = await core.db.withTenant(t, async (tx) => {
    const r = await lockRequest(tx, requestId);
    return waits(r) ? { r: await claimIn(tx, r), step: r.step } : null;
  });
  if (!claimed) return false;
  const settled = await settle(deps, t, claimed.r, claimed.step, "check", {
    step: await readStep(client, at),
    note: null,
  });
  return settled.status === "waiting" && settled.step.kind === "approval";
}

export function stopApprovalWatch(core: Core): void {
  for (const timer of watching.get(core)?.values() ?? []) clearTimeout(timer);
  watching.delete(core);
}
