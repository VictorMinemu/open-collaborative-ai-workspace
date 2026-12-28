import { z } from "zod";
import { Id, IsoDateTime } from "./common";
import { MessagingChallenge, MessagingLinkState, MessagingQrRead, MessagingVersion } from "./messaging";

// Phase 34 (D-01, D-02, D-06): a member's own WhatsApp, linked for their personal agent only. Every DTO the member's
// `/me/whatsapp` routes and the admin switch exchange. The owner is always the signed-in member: no request carries a
// link id or a user id, and no response carries a phone number or a chat id (the pairing number crosses once, in the
// pair-code request body, and is never echoed).

const Revision = z.int32().positive();
const Days = z.int().min(1).max(30);
/** Default history and retention for a new link (D-02). */
export const PERSONAL_DEFAULT_DAYS = 14;

export const PersonalScopeMode = z.enum(["all", "chosen", "none"]);
export type PersonalScopeMode = z.infer<typeof PersonalScopeMode>;

/** Why a member may not use personal WhatsApp right now (closed vocabulary; the UI words each one). */
export const PersonalAccessReason = z.enum(["not_enabled", "not_allowed", "not_member"]);
export type PersonalAccessReason = z.infer<typeof PersonalAccessReason>;

/** Why a personal link needs attention. `already_linked` never says where the number is linked. */
export const PersonalAttention = z.enum([
  "logout",
  "replaced",
  "auth",
  "lost",
  "unavailable",
  "offline",
  "expired",
  "stopped",
  "sync",
  "different_account",
  "already_linked",
  "no_device_slot",
]);
export type PersonalAttention = z.infer<typeof PersonalAttention>;

export const PersonalHistoryState = z.enum(["idle", "pending", "done", "unavailable"]);

/** The member's own link as only they read it (UI-SPEC § 1.3, § 4.2). */
export const PersonalLinkView = z.strictObject({
  id: Id,
  status: MessagingLinkState,
  attention: PersonalAttention.nullable(),
  /** `•••• 274`: the last three digits only. */
  masked: z.string().max(32).nullable(),
  lastSyncAt: IsoDateTime.nullable(),
  scope: PersonalScopeMode,
  /** "Que Alter proponga los de trabajo" (stored as `chosen`). */
  suggest: z.boolean(),
  historyDays: Days,
  retentionDays: Days,
  allowSend: z.boolean(),
  chosenCount: z.int().nonnegative(),
  historyState: PersonalHistoryState,
  /** The link's revision: pairing, cancel and disconnect send it as `expectedRevision`. */
  revision: Revision,
  /** The scope and settings revision: scope and settings changes send it as `expectedRevision`. */
  settingsRevision: Revision,
});
export type PersonalLinkView = z.infer<typeof PersonalLinkView>;

/** `GET /me/whatsapp`: the switch, the member's right, the worker and the member's own link (or null). */
export const PersonalWhatsAppStatus = z.strictObject({
  enabled: z.boolean(),
  allowed: z.boolean(),
  available: z.boolean(),
  link: PersonalLinkView.nullable(),
});
export type PersonalWhatsAppStatus = z.infer<typeof PersonalWhatsAppStatus>;

/** `POST /me/whatsapp/link`: creates the member's one personal link, or reuses it. */
export const PersonalLinkRequest = z
  .strictObject({
    scope: PersonalScopeMode,
    suggest: z.boolean().optional(),
    riskAcknowledged: z.literal(true),
    historyDays: Days.optional(),
    retentionDays: Days.optional(),
    expectedRevision: Revision.optional(),
  })
  .refine((r) => !r.suggest || r.scope === "chosen", "A suggestion needs chosen chats.")
  .refine(
    (r) => (r.historyDays ?? 1) <= (r.retentionDays ?? PERSONAL_DEFAULT_DAYS),
    "History cannot be longer than retention.",
  );
export type PersonalLinkRequest = z.infer<typeof PersonalLinkRequest>;

/** `POST /me/whatsapp/pair` (QR), `/pair/cancel` and `/disconnect`. */
export const PersonalPairRequest = MessagingVersion;

/**
 * The pairing number: digits only once spaces, dots, dashes and one leading `+` are removed; 7 to 15 digits, no
 * leading zero (E.164). Used for exactly one pairing request and never stored. Issues never quote the input.
 */
export const PersonalPhone = z
  .string()
  .max(32)
  .transform((s) => s.replace(/[\s.-]/g, "").replace(/^\+/, ""))
  .pipe(z.string().regex(/^[1-9]\d{6,14}$/, "Enter the number with its country code."));
export const PersonalPairCodeRequest = MessagingVersion.extend({ phone: PersonalPhone });
export type PersonalPairCodeRequest = z.infer<typeof PersonalPairCodeRequest>;

export const PersonalPairMethod = z.enum(["qr", "code"]);
export const PersonalPairChallenge = MessagingChallenge.extend({ method: PersonalPairMethod });
export type PersonalPairChallenge = z.infer<typeof PersonalPairChallenge>;
/** `POST /me/whatsapp/qr`: the same read as the org inbox. */
export const PersonalQrRead = MessagingQrRead;
/** `POST /me/whatsapp/code`. */
export const PersonalCodeRead = MessagingVersion.extend({ challengeId: Id, epoch: Revision });
/** The 8-character pairing code (shown `ABCD-EFGH`) and when it stops working. */
export const PersonalCodeFrame = z.strictObject({
  code: z.string().regex(/^[0-9A-HJKMNP-TV-Z]{8}$/),
  expiresAt: IsoDateTime,
});
export type PersonalCodeFrame = z.infer<typeof PersonalCodeFrame>;

/** Disconnect always asks the phone to drop the device: `revoked` when it confirmed, else `unconfirmed`. */
export const PersonalDisconnected = z.strictObject({
  status: PersonalWhatsAppStatus,
  remote: z.enum(["revoked", "unconfirmed"]),
});
export type PersonalDisconnected = z.infer<typeof PersonalDisconnected>;

/** `PUT /me/whatsapp/scope`: chat refs are the owner's chat row ids, never chat ids. */
export const PersonalScopeRequest = MessagingVersion.extend({
  mode: PersonalScopeMode,
  chats: z
    .array(Id)
    .max(500)
    .refine((ids) => new Set(ids.map((id) => id.toLowerCase())).size === ids.length),
  suggest: z.boolean().optional(),
  dryRun: z.boolean().optional(),
});
export type PersonalScopeRequest = z.infer<typeof PersonalScopeRequest>;
/**
 * The scope answer: how many chats no longer allowed hold stored messages (a dry run answers only that and changes
 * nothing); a save adds the member's status after the change.
 */
export const PersonalScopeAnswer = z.strictObject({
  removedWithMessages: z.int().nonnegative(),
  status: PersonalWhatsAppStatus.optional(),
});
export type PersonalScopeAnswer = z.infer<typeof PersonalScopeAnswer>;

/** `GET /me/whatsapp/chats?q=&filter=&cursor=`. */
export const PersonalChatsQuery = z.strictObject({
  q: z.string().trim().min(1).max(100).optional(),
  filter: z.enum(["all", "groups", "people", "chosen"]).default("all"),
  cursor: z.string().min(1).max(200).optional(),
});
export const PersonalChatRow = z.strictObject({
  id: Id,
  name: z.string().max(100).nullable(),
  group: z.boolean(),
  lastAt: IsoDateTime.nullable(),
  allowed: z.boolean(),
  suggested: z.boolean(),
  hasMessages: z.boolean(),
});
export const PersonalChatsPage = z.strictObject({
  chats: z.array(PersonalChatRow).max(50),
  nextCursor: z.string().max(200).nullable(),
  total: z.int().nonnegative(),
});
export type PersonalChatsPage = z.infer<typeof PersonalChatsPage>;

/** `PATCH /me/whatsapp/settings`. */
export const PersonalSettingsPatch = MessagingVersion.extend({
  historyDays: Days.optional(),
  retentionDays: Days.optional(),
  allowSend: z.boolean().optional(),
})
  .refine((p) => p.historyDays !== undefined || p.retentionDays !== undefined || p.allowSend !== undefined)
  .refine(
    (p) => p.historyDays === undefined || p.retentionDays === undefined || p.historyDays <= p.retentionDays,
    "History cannot be longer than retention.",
  );
export type PersonalSettingsPatch = z.infer<typeof PersonalSettingsPatch>;

/**
 * 34-16: characters a person cannot see (or that reorder what they see) in a message they approve: C0/C1 controls
 * other than line feed and tab, DEL, the bidi controls, zero-width and invisible operators, BOM, soft hyphen, the tag
 * block, lone surrogates and every other format (Cf) character. Variation selectors (FE0E/FE0F) are not Cf and stay.
 */
/** Controls (Cc = C0, DEL and C1) are checked apart: line feed and tab stay allowed. */
const CONTROL = /\p{Cc}/u;
const HIDDEN_ALWAYS =
  /[\u00AD\u061C\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF\u{E0000}-\u{E007F}\p{Cs}]/u;
const FORMAT = /\p{Cf}/u;
const SPACE = /\s/u;
const ZWJ = "\u200D";

/**
 * True when `text` carries a hidden character (above). ZWJ is allowed only between two visible, non-space characters
 * (emoji sequences such as 👩‍💻). The text is never stripped: a caller refuses it, so a digest covers exactly what a
 * person reads.
 */
export function hasHiddenCharacters(text: string): boolean {
  const chars = [...text];
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i] ?? "";
    if ((CONTROL.test(ch) && ch !== "\n" && ch !== "\t") || HIDDEN_ALWAYS.test(ch)) return true;
    if (ch === ZWJ) {
      const prev = chars[i - 1];
      const next = chars[i + 1];
      if (!prev || !next || SPACE.test(prev) || SPACE.test(next) || FORMAT.test(prev) || FORMAT.test(next))
        return true;
      continue;
    }
    if (FORMAT.test(ch)) return true;
  }
  return false;
}

const DraftBody = z
  .string()
  .min(1)
  .max(4096)
  .refine((s) => s.trim().length > 0 && !s.includes("\0") && s.isWellFormed());
const Digest = z.string().regex(/^[0-9a-f]{64}$/);

/** The `whatsapp.send` card body, owner only (UI-SPEC § 6). */
export const PersonalSendView = z.strictObject({
  chatName: z.string().max(100).nullable(),
  group: z.boolean(),
  /** Null once the draft was discarded, expired or refused (its text is erased). */
  body: z.string().max(4096).nullable(),
  digest: Digest,
  tainted: z.boolean(),
  edited: z.boolean(),
  state: z.enum(["pending", "sending", "sent", "unconfirmed", "refused", "discarded", "expired", "blocked"]),
  reason: z.string().max(48).nullable(),
});
export type PersonalSendView = z.infer<typeof PersonalSendView>;
/** `PATCH /me/whatsapp/drafts/:id`. */
export const PersonalDraftEdit = z.strictObject({ body: DraftBody, expectedDigest: Digest });

/** `GET /messaging/personal-settings` (admins with `messaging.manage`): the switch and a count, nothing per member. */
export const PersonalOrgSettings = z.strictObject({
  enabled: z.boolean(),
  revision: Revision,
  available: z.boolean(),
  linkedCount: z.int().nonnegative(),
});
export type PersonalOrgSettings = z.infer<typeof PersonalOrgSettings>;
export const PersonalOrgSettingsUpdate = MessagingVersion.extend({ enabled: z.boolean() });
