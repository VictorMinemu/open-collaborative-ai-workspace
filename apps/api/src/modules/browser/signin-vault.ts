import { type BrowserSignInStep, canonicalJson } from "@ocw/contracts";
import { browserSigninRequests, signinProfiles, type Tx, tenantOf } from "@ocw/db";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Core } from "../../core";
import type { SandboxdClient } from "../sandbox";
import { openProfile, type ProfileRow } from "./profile-seal";
import { autoAgain, saveTypedSignIn, signInRefused, signInWorked } from "./profiles";

/**
 * What a running sign-in remembers of the person's answers (ADR-0152), so that a username typed on one page and a
 * password on the next are saved together once the site accepted them. Sealed as the person's own `signin_profile`
 * secret (restrictive owner policy), opened only here, and deleted with the request however it ends
 * (`end_signin_request`). One-time codes, answers to other questions and choices never enter it.
 */

type Request = typeof browserSigninRequests.$inferSelect;

const Draft = z.union([
  z.strictObject({
    profileId: z.uuid(),
    stepNo: z.number().int(),
    /** The bots that used it by themselves before this sign-in (`draftSaved`). */
    auto: z.array(z.uuid()).optional(),
  }),
  z.strictObject({
    username: z.string().optional(),
    /** The address the password was typed at: the only one it may ever be written to again. */
    origin: z.string().optional(),
    password: z.string().optional(),
    /** The step the username or the password was last typed at: only its refusal says anything about them. */
    stepNo: z.number().int().optional(),
    /** The request's rejected answers when the password was typed: unchanged since means the site took it. */
    attempts: z.number().int().optional(),
  }),
]);
type Draft = z.infer<typeof Draft>;

const aadOf = (r: Request) =>
  canonicalJson(["ocw.signin_draft.v1", r.organizationId, r.requesterUserId, r.id]);

export async function draftOf(core: Core, tx: Tx, r: Request): Promise<Draft | null> {
  if (!r.draftSecretId) return null;
  return Draft.parse(JSON.parse(await core.secrets.revealSealed(tx, r.draftSecretId, aadOf(r))));
}

/** Replaces the draft (null: forgets it), as the requester. Returns the request row as it is now. */
export async function writeDraft(core: Core, tx: Tx, r: Request, draft: Draft | null): Promise<Request> {
  if (tenantOf(tx).userId !== r.requesterUserId) throw new Error("a sign-in draft is its requester's only");
  let draftSecretId = r.draftSecretId;
  if (draft && draftSecretId)
    await core.secrets.replaceSealed(tx, draftSecretId, JSON.stringify(draft), aadOf(r));
  else if (draft)
    draftSecretId = await core.secrets.putSealed(tx, {
      kind: "signin_profile",
      name: `signin-draft:${r.id}`,
      value: JSON.stringify(draft),
      aad: aadOf(r),
    });
  else if (draftSecretId) {
    await core.secrets.remove(tx, draftSecretId);
    draftSecretId = null;
  }
  await tx.update(browserSigninRequests).set({ draftSecretId }).where(eq(browserSigninRequests.id, r.id));
  return { ...r, draftSecretId };
}

/** ADR-0172: the sign-in goes on in another request; what was typed so far is sealed again for that one. */
export async function moveDraft(core: Core, tx: Tx, from: Request, to: Request): Promise<Request> {
  const draft = await draftOf(core, tx, from);
  await writeDraft(core, tx, from, null);
  return draft ? writeDraft(core, tx, to, draft) : to;
}

/**
 * The site refused what was typed at step `stepNo`. A password it did not take is never saved, however the sign-in ends
 * later, and a saved one is not used by itself again. What was typed at an earlier step stands: the site took it.
 */
export async function refuseDraft(core: Core, tx: Tx, r: Request, stepNo: number): Promise<Request> {
  const draft = await draftOf(core, tx, r);
  if (!draft || draft.stepNo !== stepNo) return r;
  if (!("profileId" in draft))
    return writeDraft(
      core,
      tx,
      r,
      draft.password && draft.username ? { username: draft.username, stepNo } : null,
    );
  const [p] = await tx.select().from(signinProfiles).where(eq(signinProfiles.id, draft.profileId));
  if (!p) return writeDraft(core, tx, r, null);
  await signInRefused(tx, p.id);
  // Asked for the password alone, the person types only that: it belongs to this username.
  const { username } = await openProfile(core, tx, p);
  return writeDraft(core, tx, r, { username, stepNo });
}

/**
 * The saved sign-in `p` goes into the page. Until the sign-in works nobody uses it by itself: a site that refuses it does
 * not always say so in a way anyone reads, the request may end in any other way, and a second try alone may lock the
 * account. `keepDraft` gives it back.
 */
export async function draftSaved(core: Core, tx: Tx, r: Request, p: ProfileRow): Promise<Request> {
  const before = await draftOf(core, tx, r);
  const again = before && "profileId" in before && before.profileId === p.id ? before.auto : undefined;
  const auto = again ?? p.autoAgentIds;
  await signInRefused(tx, p.id);
  return writeDraft(core, tx, r, { profileId: p.id, stepNo: r.stepNo, auto });
}

/** What was typed waits on the page, not sent: nobody knows that the site took it, so the next password replaces it. */
export async function draftUnsent(core: Core, tx: Tx, r: Request): Promise<void> {
  const draft = await draftOf(core, tx, r);
  if (!draft || "profileId" in draft || draft.stepNo !== r.stepNo) return;
  const { attempts: _taken, ...rest } = draft;
  await writeDraft(core, tx, r, rest);
}

/** Nothing of the saved sign-in reached the page: it is used by itself as it was before (`draftSaved`). */
export async function savedUnused(core: Core, tx: Tx, r: Request): Promise<void> {
  const draft = await draftOf(core, tx, r);
  if (draft && "profileId" in draft && draft.auto) await autoAgain(tx, draft.profileId, draft.auto);
}

/**
 * A card's number by its own arithmetic (13 to 19 digits that add up, ISO/IEC 7812), however it is spaced: never kept as
 * somebody's name, nor shown to the bot. A phone number written with its `+` is none.
 */
export function looksLikeCard(value: string): boolean {
  const digits = value.replace(/[\s.-]/gu, "");
  if (!/^\d{13,19}$/.test(digits)) return false;
  const sum = [...digits].reverse().reduce((total, d, i) => {
    const n = Number(d) * (i % 2 ? 2 : 1);
    return total + (n > 9 ? n - 9 : n);
  }, 0);
  return sum % 10 === 0;
}

/**
 * The person answered `step` with `values`: the username and the password among them join the draft. A second password
 * the site asks for after it took the first one (a memorable word) does not replace it.
 */
export async function draftTyped(
  core: Core,
  tx: Tx,
  r: Request,
  step: BrowserSignInStep,
  values: Partial<Record<string, string>>,
): Promise<Request> {
  const of = (kind: string) => step.fields.filter((f) => f.kind === kind).map((f) => values[f.id]);
  const [username] = of("username");
  const passwords = of("password");
  const password = passwords.length === 1 ? passwords[0] : undefined;
  if (!username && !password) return r;
  if (username && looksLikeCard(username)) return writeDraft(core, tx, r, null);
  const before = await draftOf(core, tx, r);
  let draft: Exclude<Draft, { profileId: string }> = {};
  if (before && "profileId" in before) {
    const [p] = await tx.select().from(signinProfiles).where(eq(signinProfiles.id, before.profileId));
    if (p) draft = { stepNo: before.stepNo, username: (await openProfile(core, tx, p)).username };
  } else if (before) draft = before;
  // Another username starts over: the password before it was somebody else's.
  if (username) draft = { ...(draft.username === username ? draft : {}), username, stepNo: r.stepNo };
  const taken = draft.password !== undefined && draft.attempts === r.attempts && draft.origin === step.origin;
  if (password && !taken)
    draft = { ...draft, password, origin: step.origin, attempts: r.attempts, stepNo: r.stepNo };
  return writeDraft(core, tx, r, draft);
}

/**
 * The sign-in ended: what they typed becomes their saved sign-in, or the one used is good for a new term. A bot uses it by
 * itself only when the platform proved that it worked (ADR-0188), and not when they finished on the page, where they may
 * have typed another password than the card's, unless the site had taken the card's before that. Otherwise it is kept for
 * them to pick.
 */
export async function keepDraft(
  core: Core,
  tx: Tx,
  client: SandboxdClient | null,
  r: Request,
  confirmed: boolean,
): Promise<void> {
  const draft = await draftOf(core, tx, r);
  if (!draft) return;
  const sure = confirmed && (r.step?.byHand !== true || r.step.taken === true);
  const agentId = r.save && sure ? r.agentId : null;
  // Not proved, or not by it: it stays theirs to pick.
  if ("profileId" in draft)
    return confirmed ? signInWorked(tx, draft.profileId, agentId, sure ? (draft.auto ?? []) : []) : undefined;
  const { origin, username, password } = draft;
  if (r.save && origin && username && password)
    await saveTypedSignIn(core, tx, client, { origin, username, password }, agentId);
}
