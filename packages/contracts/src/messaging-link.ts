import { z } from "zod";
import { Id } from "./common";
import { DirectText } from "./messaging";

// This protocol is private to the controller and a single WhatsApp Web process.
// The broker can relay it without interpreting content or persisting an event.
export const MessagingLease = z.strictObject({
  organizationId: Id,
  linkId: Id,
  writer: Id,
  epoch: z.int32().positive(),
});
export type MessagingLease = z.infer<typeof MessagingLease>;
export const MessagingKey = z.strictObject({
  kind: z
    .string()
    .regex(/^[a-z0-9-]{1,48}$/)
    .refine((k) => k !== "address"),
  id: z.string().min(1).max(512),
});
export type MessagingKey = z.infer<typeof MessagingKey>;
const Value = z.string().max(524288).nullable();
export const MessagingKeyBatch = z.strictObject({
  operation: Id,
  revision: z.int32().positive(),
  changes: z
    .array(MessagingKey.extend({ value: Value }))
    .min(1)
    .max(1024),
});
export type MessagingKeyBatch = z.infer<typeof MessagingKeyBatch>;
export const MessagingJid = z.string().regex(/^(?:[1-9]\d{3,17}@s\.whatsapp\.net|[1-9]\d{0,19}@lid)$/);
/**
 * Phase 34 (D-01, D-02): a chat of a member's own linked WhatsApp. A personal or lid contact, or a group. Never a
 * status, broadcast or newsletter id. The org inbox keeps `MessagingJid` (no groups).
 */
export const PersonalJid = z.union([MessagingJid, z.string().regex(/^[1-9]\d{5,40}(?:-\d{1,12})?@g\.us$/)]);
export type PersonalJid = z.infer<typeof PersonalJid>;
/** What the worker forwards: every allowed chat (`all`), the stored allowlist (`chosen`) or nothing (`none`). */
export const PersonalScope = z.strictObject({
  mode: z.enum(["all", "chosen", "none"]),
  chats: z.array(PersonalJid).max(500),
  since: z.int().nonnegative().max(8640000000000000),
});
export type PersonalScope = z.infer<typeof PersonalScope>;
/** How long a pairing code stays usable on the member's phone (WhatsApp shows it for about three minutes). */
export const PAIR_CODE_WINDOW_MS = 170_000;
const PersonalBody = z
  .string()
  .max(4096)
  .refine((s) => !s.includes("\0") && s.isWellFormed());
/** What one personal message is. The last three carry no text (at most a caption). */
export const PersonalMessageKind = z.enum(["text", "photo", "video", "file", "audio", "sticker", "other"]);
export type PersonalMessageKind = z.infer<typeof PersonalMessageKind>;
/** ADR-0190: the kinds an API from before ADR-0190 accepts; a newer worker keeps to them when the start says so. */
export const PERSONAL_KINDS_V1: readonly PersonalMessageKind[] = ["text", "photo", "video", "file"];
/**
 * ADR-0190: the newest message of a chat, without its text. The phone sends older messages of a chat only when asked
 * from one of its messages, so the API keeps this (sealed) for chats the member allows later.
 */
export const PersonalAnchor = z.strictObject({
  chat: PersonalJid,
  id: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[\x21-\x7e]+$/),
  fromMe: z.boolean(),
  at: z.int().min(1).max(8640000000000000),
});
export type PersonalAnchor = z.infer<typeof PersonalAnchor>;
/** One personal message. `edit` replaces the stored text, `revoke` deletes it (a sender's delete for everyone). */
export const PersonalText = z
  .strictObject({
    op: z.enum(["add", "edit", "revoke"]),
    id: z
      .string()
      .min(1)
      .max(128)
      .regex(/^[\x21-\x7e]+$/),
    chat: PersonalJid,
    fromMe: z.boolean(),
    senderName: z
      .string()
      .min(1)
      .max(80)
      .refine((s) => !s.includes("\0") && s.isWellFormed())
      .optional(),
    /** ADR-0190: a voice note, sticker or other item without text is kept by its kind, so nobody reads "no messages". */
    kind: PersonalMessageKind,
    text: PersonalBody,
    at: z.int().min(1).max(8640000000000000),
    source: z.enum(["live", "offline", "history"]),
    /**
     * Who wrote someone else's group message (the envelope's participant; for an edit or a delete, the participant of
     * that event, never of the embedded target key). The API keeps only its HMAC and requires it to match on edit and
     * delete. Absent for the member's own messages and for one-to-one chats.
     */
    participant: MessagingJid.optional(),
    /**
     * The same sender's other id when the worker knows the pn/lid mapping (a phone id for a lid, or a lid for a
     * phone id). The API then keys the author by the lid, and reconciles rows it stored under the phone id.
     */
    participantAlias: MessagingJid.optional(),
  })
  .refine((m) => m.participant === undefined || (!m.fromMe && m.chat.endsWith("@g.us")))
  .refine(
    (m) =>
      m.participantAlias === undefined ||
      (m.participant !== undefined && m.participant.endsWith("@lid") !== m.participantAlias.endsWith("@lid")),
  );
export type PersonalText = z.infer<typeof PersonalText>;
/** A chat name for the picker: never message text. */
/**
 * Where a personal chat's name came from (34 security review, finding 1): `contact`, the member's own name for the
 * contact (the only source that is the member's own); `subject`, a group's subject, which any member of the group can
 * set; or `push`, the name the other person chose for themselves (a push name, a username). A push name never replaces
 * a name the API already holds; a send card warns about every source but `contact`.
 */
export const PersonalNameSource = z.enum(["contact", "subject", "push"]);
export type PersonalNameSource = z.infer<typeof PersonalNameSource>;
export const PersonalChat = z.strictObject({
  jid: PersonalJid,
  group: z.boolean(),
  name: z
    .string()
    .min(1)
    .max(100)
    .refine((s) => !s.includes("\0") && s.isWellFormed())
    .nullable(),
  /** Absent from an older worker: the API then treats the name like a push name. */
  nameSource: PersonalNameSource.nullable().optional(),
  lastAt: z.int().min(1).max(8640000000000000).nullable(),
});
export type PersonalChat = z.infer<typeof PersonalChat>;
export const MessagingPermit = z.strictObject({
  outboxId: Id,
  attemptId: Id,
  linkId: Id,
  epoch: z.int32().positive(),
  expiresAt: z.int().positive(),
  digest: z.string().regex(/^[0-9a-f]{64}$/),
  peer: MessagingJid,
  providerId: z.string().regex(/^[0-9A-F]{32}$/),
  text: z
    .string()
    .min(1)
    .max(4096)
    .refine((s) => s.isWellFormed() && !s.includes("\0")),
});
export type MessagingPermit = z.infer<typeof MessagingPermit>;
/** A personal send: the same permit, addressed to a personal chat (groups included). */
export const PersonalPermit = MessagingPermit.extend({ peer: PersonalJid });
export type PersonalPermit = z.infer<typeof PersonalPermit>;
/**
 * What a personal worker saw while it waited for the phone's history (ADR-0180): fixed words with a count, never a
 * chat, a name, a number or a text. The release it runs logs nothing, so without them a missing history has no cause.
 */
export const PersonalTrace = z.enum([
  "notice_bootstrap",
  "notice_recent",
  "notice_full",
  "notice_on_demand",
  "notice_other",
  "refused_type",
  "refused_size",
  "refused_path",
  "history_set",
  "failed_http",
  "failed_network",
  "failed_refused",
  "failed_content",
  "no_notice",
  "messages",
  "undecrypted",
  "contacts",
  "groups",
  "contacts_failed",
  "groups_failed",
  // ADR-0190: why a decrypted message was not kept, and which messages could not be decrypted, by kind only.
  "out_of_scope",
  "before_window",
  "own",
  "no_text",
  "kept",
  "undecrypted_phone",
  "undecrypted_group",
  "undecrypted_direct",
  "undecrypted_session",
  "anchors",
  "held",
  "released",
  // Frames 3 (ADR-0201): a live message held in memory until a never-chosen link's first choice of chats; one deleted
  // instead (its chat was not chosen, or it was deleted before it arrived); and a direct-chat message out of scope
  // whose other id (phone number or lid) is unknown, so the scope may name that chat under the id it did not carry.
  "held_live",
  "discarded_live",
  "unpaired",
  // Frames 3 (ADR-0193): a message of the member's own phone that could not be decrypted was asked again, and came
  // readable.
  "phone_retry_sent",
  "phone_retry_answered",
]);
export type PersonalTrace = z.infer<typeof PersonalTrace>;
const FRAMES_3_TRACE: readonly PersonalTrace[] = [
  "held_live",
  "discarded_live",
  "unpaired",
  "phone_retry_sent",
  "phone_retry_answered",
];
/** The trace words an API that announced `frames: 2` accepts (ADR-0190): all but the frames-3 ones. */
export const PERSONAL_TRACE_V2: readonly PersonalTrace[] = PersonalTrace.options.filter(
  (w) => !FRAMES_3_TRACE.includes(w),
);
/** ADR-0190: the trace words of ADR-0180, all an API from before ADR-0190 accepts. */
export const PERSONAL_TRACE_V1: readonly PersonalTrace[] = [
  "notice_bootstrap",
  "notice_recent",
  "notice_full",
  "notice_on_demand",
  "notice_other",
  "refused_type",
  "refused_size",
  "refused_path",
  "history_set",
  "failed_http",
  "failed_network",
  "failed_refused",
  "failed_content",
  "no_notice",
  "messages",
  "undecrypted",
  "contacts",
  "groups",
  "contacts_failed",
  "groups_failed",
];
export const MessagingCloseReason = z.enum([
  "logout",
  "replaced",
  "auth",
  "lost",
  "unavailable",
  "offline",
  "expired",
  "stopped",
  "sync",
]);
export type MessagingCloseReason = z.infer<typeof MessagingCloseReason>;
export const MessagingFrameSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("ready"), available: z.boolean() }),
  z
    .strictObject({
      kind: z.literal("start"),
      revision: z.int32().nonnegative(),
      pairing: z.boolean(),
      // Phase 34: a member's own number. The org inbox omits all three.
      mode: z.literal("personal").optional(),
      scope: PersonalScope.optional(),
      /** ADR-0180: this link knows no contact or group name yet, so the worker asks WhatsApp for them. */
      names: z.literal(true).optional(),
      /**
       * ADR-0190: this API takes `anchors` frames, the kinds audio, sticker and other, and the ADR-0190 trace words.
       * An older API never sends it, so a newer worker started by it during a deploy keeps to what that API reads.
       * `3` also takes the trace words `held_live`, `discarded_live`, `unpaired`, `phone_retry_sent` and
       * `phone_retry_answered`.
       */
      frames: z.union([z.literal(2), z.literal(3)]).optional(),
      /**
       * ADR-0201: this link's chats were never chosen, so the worker holds live messages of every chat in memory until
       * the first scope frame, then releases the chosen chats' and deletes the rest.
       */
      holdLive: z.literal(true).optional(),
      /**
       * ADR-0193: the operator turned on asking the phone again for its own messages that could not be decrypted. Sent
       * only with `frames: 3`.
       */
      phoneRetry: z.literal(true).optional(),
      phone: z
        .string()
        .regex(/^\d{7,15}$/)
        .optional(),
    })
    .refine(
      (f) =>
        (f.phone === undefined &&
          f.scope === undefined &&
          f.names === undefined &&
          f.frames === undefined &&
          f.holdLive === undefined &&
          f.phoneRetry === undefined) ||
        f.mode === "personal",
    ),
  z.strictObject({ kind: z.literal("scope"), scope: PersonalScope }),
  z.strictObject({
    kind: z.literal("fetch_history"),
    chat: PersonalJid,
    count: z.int().min(1).max(50),
    before: z
      .strictObject({
        id: z
          .string()
          .min(1)
          .max(128)
          .regex(/^[\x21-\x7e]+$/),
        fromMe: z.boolean(),
        at: z.int().min(1).max(8640000000000000),
      })
      .optional(),
  }),
  z.strictObject({
    kind: z.literal("chats"),
    items: z.array(PersonalChat).min(1).max(100),
    more: z.literal(true).optional(),
  }),
  z.strictObject({
    kind: z.literal("personal"),
    items: z.array(PersonalText).min(1).max(100),
    more: z.literal(true).optional(),
  }),
  z.strictObject({
    kind: z.literal("anchors"),
    items: z.array(PersonalAnchor).min(1).max(100),
  }),
  z.strictObject({
    kind: z.literal("history_done"),
    chats: z.int().nonnegative().max(100000),
    messages: z.int().nonnegative().max(10000000),
    unavailable: z.literal(true).optional(),
  }),
  z.strictObject({
    kind: z.literal("trace"),
    counts: z.partialRecord(PersonalTrace, z.int().positive().max(1000000)),
  }),
  z.strictObject({ kind: z.literal("code"), value: z.string().regex(/^[0-9A-HJKMNP-TV-Z]{8}$/) }),
  z.strictObject({ kind: z.literal("personal_send"), ticket: Id, permit: PersonalPermit }),
  z.strictObject({ kind: z.literal("read"), keys: z.array(MessagingKey).min(1).max(1024) }),
  z.strictObject({ kind: z.literal("values"), values: z.array(Value).max(1024) }),
  z.strictObject({ kind: z.literal("write"), batch: MessagingKeyBatch }),
  z.strictObject({ kind: z.literal("committed"), revision: z.int32().positive() }),
  z.strictObject({ kind: z.literal("qr"), value: z.string().min(1).max(4096) }),
  z.strictObject({ kind: z.literal("identity"), identity: z.string().regex(/^[1-9]\d{3,17}$/) }),
  z.strictObject({ kind: z.literal("drained") }),
  z.strictObject({ kind: z.literal("syncing") }),
  z.strictObject({
    kind: z.literal("mapping"),
    lid: MessagingJid.refine((value) => value.endsWith("@lid")),
    pn: MessagingJid.refine((value) => value.endsWith("@s.whatsapp.net")),
  }),
  z.strictObject({
    kind: z.literal("direct"),
    items: z.array(DirectText).min(1).max(100),
    more: z.literal(true).optional(),
  }),
  z.strictObject({
    kind: z.literal("receipt"),
    peer: MessagingJid,
    providerId: z.string().regex(/^[0-9A-F]{32}$/),
  }),
  z.strictObject({ kind: z.literal("prepare"), outboxId: Id }),
  z.strictObject({ kind: z.literal("prepared"), ticket: Id.nullable() }),
  z.strictObject({ kind: z.literal("send"), ticket: Id, permit: MessagingPermit }),
  z.strictObject({ kind: z.literal("result"), outcome: z.enum(["refused", "submitted", "unknown"]) }),
  z.strictObject({ kind: z.literal("renew"), until: z.int().positive() }),
  z.strictObject({ kind: z.literal("close"), reason: MessagingCloseReason }),
  z.strictObject({ kind: z.literal("stop"), revoke: z.boolean() }),
  z.strictObject({ kind: z.literal("stopped"), revoked: z.boolean() }),
  z.strictObject({ kind: z.literal("ack") }),
]);
export type MessagingFrame = z.infer<typeof MessagingFrameSchema>;
