import { z } from "zod";
import { Id, IsoDateTime } from "./common";
import { privateAction } from "./private-action";
import { detectSensitive, hasBlockingFinding } from "./sensitive-data";

export const SIGN_IN_MAX_DAYS = 90;
const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
// Only literal host and port syntax is accepted. Validate the authority before WHATWG
// normalization, which would otherwise discard trailing whitespace, empty ports and dot paths.
export function canonicalSignInOrigin(raw: string): string | null {
  if (raw.length > 320 || /[\p{Cc}\p{Cf}\s%\\@?#*\u3002\uff0e\uff61]/u.test(raw)) return null;
  const match = /^https:\/\/([^/:]+)(?::([1-9][0-9]{0,4}))?\/?$/iu.exec(raw);
  if (!match || !URL.canParse(raw)) return null;
  const url = new URL(raw.normalize("NFC"));
  const labels = url.hostname.split(".");
  if (
    url.protocol !== "https:" ||
    url.hostname.length > 253 ||
    labels.length < 2 ||
    labels.some((s) => !label.test(s)) ||
    /^\d+$/.test(labels.at(-1) ?? "") ||
    url.username ||
    url.password ||
    url.pathname !== "/"
  )
    return null;
  return url.origin;
}
export const SignInOrigin = z
  .string()
  .max(320)
  .transform((value, ctx) => {
    const origin = canonicalSignInOrigin(value);
    if (origin) return origin;
    ctx.addIssue({ code: "custom", message: "Use one exact HTTPS origin, including its port when needed." });
    return z.NEVER;
  });

const alias = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .refine((v) => !/[\p{Cc}\p{Cf}]/u.test(v) && !hasBlockingFinding(detectSensitive(v).findings));
const revision = z.number().int().positive();
const recipients = z
  .array(Id)
  .max(100)
  .refine((ids) => new Set(ids).size === ids.length);
// Only a registration provisioned by the reviewed local service. No URI,
// third-party enrollment type, configurable algorithm, or backup code.
export const LocalFactor = z.strictObject({
  kind: z.literal("fixture_totp"),
  enrollment: z.string().regex(/^[a-f0-9]{40}$/),
});
const privateFields = {
  factor: LocalFactor.optional(),
  username: z
    .string()
    .min(1)
    .max(512)
    .refine((s) => s === s.trim() && !/[\p{Cc}\p{Cf}]/u.test(s)),
  password: z
    .string()
    .min(1)
    .max(4096)
    .refine((s) => !s.includes("\0")),
};
const create = { alias, origin: SignInOrigin, expiresAt: IsoDateTime, ...privateFields };
export const CreateSignInProfile = z.discriminatedUnion("kind", [
  z.strictObject({ ...create, kind: z.literal("personal") }),
  z.strictObject({
    ...create,
    kind: z.literal("shared"),
    recipientIds: recipients.refine((ids) => ids.length > 0),
  }),
]);
export type CreateSignInProfile = z.infer<typeof CreateSignInProfile>;
// Change the named audience, renew, and replace material independently. An empty shared
// audience suspends use by all recipients without turning the profile into a personal one.
export const ShareSignInProfile = z.strictObject({ expectedRevision: revision, recipientIds: recipients });
export type ShareSignInProfile = z.infer<typeof ShareSignInProfile>;
export const ReplaceSignInProfile = z.strictObject({
  removeFactor: z.literal(true).optional(),
  expectedRevision: revision,
  ...privateFields,
  expiresAt: IsoDateTime.optional(),
});
export type ReplaceSignInProfile = z.infer<typeof ReplaceSignInProfile>;
export const RemoveSignInProfile = z.strictObject({ expectedRevision: revision });
// Responses are encoded by Fastify. They must already be canonical, never transformed.
export const CanonicalSignInOrigin = z
  .string()
  .max(320)
  .refine((origin) => canonicalSignInOrigin(origin) === origin);
const summary = {
  id: Id,
  revision,
  alias,
  origin: CanonicalSignInOrigin,
  expiresAt: IsoDateTime,
  status: z.enum(["available", "manual", "expired"]),
};
export const SignInProfile = z.discriminatedUnion("access", [
  z.strictObject({ ...summary, access: z.literal("personal"), factorEnabled: z.boolean() }),
  z.strictObject({
    ...summary,
    access: z.literal("shared"),
    recipientIds: recipients,
    factorEnabled: z.boolean(),
  }),
  z.strictObject({ ...summary, access: z.literal("recipient") }),
]);
export type SignInProfile = z.infer<typeof SignInProfile>;
export const SignInProfiles = z.strictObject({
  factorOrigin: z.literal("https://signin.ocw.test").optional(),
  items: z.array(SignInProfile),
  maxDays: z.number().int().min(1).max(SIGN_IN_MAX_DAYS),
});
export type SignInProfiles = z.infer<typeof SignInProfiles>;
export const SignInProfileSaved = z.strictObject({ id: Id, revision });

export function signInCreateAction(input: CreateSignInProfile) {
  const p = CreateSignInProfile.parse(input);
  return privateAction("signin.create", null, 0, {
    alias: p.alias,
    origin: p.origin,
    expiresAt: p.expiresAt,
    kind: p.kind,
    factor: p.factor?.kind ?? null,
    recipientIds: p.kind === "shared" ? p.recipientIds.slice().sort() : [],
  });
}
export const signInReplaceAction = (id: string, p: ReplaceSignInProfile) =>
  privateAction("signin.replace", id, p.expectedRevision, {
    expiresAt: p.expiresAt ?? null,
    factor: p.factor?.kind ?? (p.removeFactor ? "remove" : null),
  });
export const signInShareAction = (id: string, p: ShareSignInProfile) =>
  privateAction("signin.share", id, p.expectedRevision, { recipientIds: p.recipientIds.slice().sort() });
export const signInRemoveAction = (id: string, revision: number) =>
  privateAction("signin.remove", id, revision, {});

/** A tab gets a fresh privateId only from its successfully negotiated takeover.
 * The card's message ID resolves to the server-owned request in that context. */
export const PrivateSignInLink = z.strictObject({ contextId: Id, messageId: Id, leaseId: Id });
export type PrivateSignInLink = z.infer<typeof PrivateSignInLink>;
export const PrivateSignInChoice = PrivateSignInLink.extend({ profileId: Id, expectedRevision: revision });
export type PrivateSignInChoice = z.infer<typeof PrivateSignInChoice>;
export const PrivateSignInCommand = PrivateSignInChoice.extend({ generation: Id });
export type PrivateSignInCommand = z.infer<typeof PrivateSignInCommand>;
// The answer is accepted only by the private factor step. Public choices
// (including the generation) are committed separately and never include it.
export const PrivateSignInFactor = z.strictObject({
  operation: PrivateSignInCommand,
  answer: z.string().regex(/^\d{8}$/),
});
export const PrivateMailboxChoice = z.strictObject({
  id: Id,
  alias: z.string().min(1).max(120),
  binding: z.string().regex(/^[a-f0-9]{64}$/),
});
export type PrivateMailboxChoice = z.infer<typeof PrivateMailboxChoice>;
export const PrivateMailboxChoices = z.strictObject({ items: z.array(PrivateMailboxChoice).max(50) });
export const PrivateMailIntent = z.strictObject({
  operation: PrivateSignInCommand,
  mailboxId: Id,
  binding: PrivateMailboxChoice.shape.binding,
});
export type PrivateMailIntent = z.infer<typeof PrivateMailIntent>;
export const PrivateSignInCancel = PrivateSignInLink.extend({ generation: Id });
export type PrivateSignInCancel = z.infer<typeof PrivateSignInCancel>;
export const PrivateSignInOptions = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("manual") }),
  z.strictObject({
    status: z.literal("available"),
    origin: CanonicalSignInOrigin,
    agentId: Id,
    serviceId: z.literal("ocw-signin-fixture"),
    serviceRevision: z.literal(1),
    profiles: z
      .array(
        z.strictObject({
          id: Id,
          revision,
          alias,
          access: z.enum(["personal", "shared", "recipient"]),
          expiresAt: IsoDateTime,
          factorEnabled: z.boolean(),
        }),
      )
      .max(100),
  }),
]);
export type PrivateSignInOptions = z.infer<typeof PrivateSignInOptions>;
export const PrivateSignInHeld = z.strictObject({
  status: z.literal("private"),
  generation: Id,
  expiresAt: IsoDateTime,
});
export type PrivateSignInHeld = z.infer<typeof PrivateSignInHeld>;
export const PrivateSignInOutcome = z.strictObject({
  status: z.enum(["ready", "factor", "mail", "waiting_mail", "complete", "manual", "cancelled"]),
});
export type PrivateSignInOutcome = z.infer<typeof PrivateSignInOutcome>;
export const privateSignInAction = (
  input: PrivateSignInCommand,
  intent: "use" | "factor" | "mail",
  mailboxId?: string,
  mailboxBinding?: string,
) =>
  privateAction(`signin.${intent}`, input.profileId, input.expectedRevision, {
    ...input,
    mailboxId: mailboxId ?? null,
    mailboxBinding: mailboxBinding ?? null,
  });
