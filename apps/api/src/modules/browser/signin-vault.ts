import { type BrowserSignInStep, canonicalJson } from "@ocw/contracts";
import { browserSigninRequests, signinProfiles, type Tx, tenantOf } from "@ocw/db";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Core } from "../../core";
import type { SandboxdClient } from "../sandbox";
import { openProfile, type ProfileRow } from "./profile-seal";
import { saveTypedSignIn, signInWorked } from "./profiles";

/**
 * What a running sign-in remembers of the person's answers (ADR-0152), so that a username typed on one page and a
 * password on the next are saved together once the site accepted them. Sealed as the person's own `signin_profile`
 * secret (restrictive owner policy), opened only here, and deleted with the request however it ends
 * (`end_signin_request`). One-time codes, answers to other questions and choices never enter it.
 */

type Request = typeof browserSigninRequests.$inferSelect;

const Draft = z.union([
  z.strictObject({ profileId: z.uuid() }),
  z.strictObject({
    username: z.string().optional(),
    /** The address the password was typed at: the only one it may ever be written to again. */
    origin: z.string().optional(),
    password: z.string().optional(),
    /** The request's rejected answers when the password was typed: unchanged since means the site took it. */
    attempts: z.number().int().optional(),
  }),
]);
type Draft = z.infer<typeof Draft>;

const aadOf = (r: Request) =>
  canonicalJson(["ocw.signin_draft.v1", r.organizationId, r.requesterUserId, r.id]);

async function read(core: Core, tx: Tx, r: Request): Promise<Draft | null> {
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

/** The saved sign-in this request is using, or null. */
export async function draftProfile(core: Core, tx: Tx, r: Request): Promise<ProfileRow | null> {
  const draft = await read(core, tx, r);
  if (!draft || !("profileId" in draft)) return null;
  const [p] = await tx.select().from(signinProfiles).where(eq(signinProfiles.id, draft.profileId));
  return p ?? null;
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
  const before = await read(core, tx, r);
  let draft: Exclude<Draft, { profileId: string }> = {};
  if (before && "profileId" in before) {
    const [p] = await tx.select().from(signinProfiles).where(eq(signinProfiles.id, before.profileId));
    if (p) draft = { username: (await openProfile(core, tx, p)).username };
  } else if (before) draft = before;
  if (username) draft = { ...draft, username };
  const taken = draft.password !== undefined && draft.attempts === r.attempts && draft.origin === step.origin;
  if (password && !taken) draft = { ...draft, password, origin: step.origin, attempts: r.attempts };
  return writeDraft(core, tx, r, draft);
}

/** The site let the person in: what they typed becomes their saved sign-in, or the one used is good for a new term. */
export async function keepDraft(
  core: Core,
  tx: Tx,
  client: SandboxdClient | null,
  r: Request,
): Promise<void> {
  const draft = await read(core, tx, r);
  if (!draft) return;
  if ("profileId" in draft) return signInWorked(tx, draft.profileId, r.save);
  const { origin, username, password } = draft;
  if (r.save && origin && username && password)
    await saveTypedSignIn(core, tx, client, { origin, username, password });
}
