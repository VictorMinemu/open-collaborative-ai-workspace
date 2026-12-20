import { z } from "zod";
import { ModelRef } from "./ai-generation";
import { Id, IsoDateTime } from "./common";
import { detectSensitive } from "./sensitive-data";

export const MessagingAccessSchema = z.strictObject({
  manage: z.boolean(),
  assign: z.boolean(),
  read: z.boolean(),
  reply: z.boolean(),
});
export type MessagingAccess = z.infer<typeof MessagingAccessSchema>;

export const MessagingProvider = z.enum(["whatsapp", "telegram"]);
export const MessagingMode = z.enum(["public", "shared"]);
const Label = z.string().trim().min(1).max(80);
// An account alias is visible to dispatchers. It must never become a credential or address field.
const AccountLabel = Label.refine((text) => {
  const value = text.normalize("NFKC");
  return (
    !/[\p{C}]|@(?:lid|s\.whatsapp\.net)|\d{4,16}:[a-zA-Z0-9_-]{24,}/iu.test(value) &&
    !/(?:^|[^a-z0-9])\+?\d(?:[ ().-]?\d){8,15}(?:$|[^a-z0-9])/iu.test(value) &&
    !detectSensitive(value).findings.length
  );
}, "Use a short label without credentials, contact details or control characters.");
const handoffWords = new Set(["persona", "human", "person", "talk to a person", "hablar con una persona"]);
/** The provider, routing form and ingress transaction share an exact control vocabulary. */
export function messagingControl(text: string) {
  const word = text.normalize("NFKC").trim().toLowerCase();
  if (handoffWords.has(word)) return "persona";
  return word === "baja" || word === "alta" ? word : null;
}
const Revision = z.int32().positive();
export const MessagingVersion = z.strictObject({ expectedRevision: Revision });
export const MessagingAccountCreate = z.strictObject({
  label: AccountLabel,
  provider: MessagingProvider,
  mode: MessagingMode,
});
export const MessagingAclEntry = z
  .strictObject({ userId: Id, operator: z.boolean(), dispatcher: z.boolean(), inbox: z.boolean() })
  .refine((a) => a.operator || a.dispatcher || a.inbox);
export type MessagingAclEntry = z.infer<typeof MessagingAclEntry>;
const Acl = z
  .array(MessagingAclEntry)
  .min(1)
  .max(200)
  .refine(
    (rows) =>
      rows.some((a) => a.operator) && new Set(rows.map((a) => a.userId.toLowerCase())).size === rows.length,
  );
export const MessagingAccountEdit = MessagingVersion.extend({
  label: AccountLabel.optional(),
  acl: Acl.optional(),
  retentionDays: z.int().min(1).max(30).optional(),
  acknowledgeExpiry: z.literal(true).optional(),
}).refine((v) => !!(v.label || v.acl || v.retentionDays) && !!v.acknowledgeExpiry === !!v.retentionDays);
export type MessagingAccountEdit = z.infer<typeof MessagingAccountEdit>;
export const MessagingLinkState = z.enum([
  "setup",
  "pairing",
  "syncing",
  "connected",
  "paused",
  "attention",
  "disconnected",
]);
export const MessagingAccount = MessagingAccountCreate.extend({
  id: Id,
  revision: Revision,
  status: MessagingLinkState,
  enabled: z.boolean(),
  automatic: z.boolean(),
  masked: z.string().max(32).nullable(),
  verifiedAt: IsoDateTime.nullable(),
  reason: z.string().max(48).nullable(),
  retentionDays: z.int().min(1).max(30).nullable(),
  retentionAt: IsoDateTime.nullable(),
  retentionBy: Id.nullable(),
  operator: z.boolean(),
  canReconnect: z.boolean(),
  dispatcher: z.boolean(),
  acl: z.array(MessagingAclEntry),
});
export type MessagingAccount = z.infer<typeof MessagingAccount>;
export const MessagingAccounts = z.strictObject({
  accounts: z.array(MessagingAccount),
  available: z.strictObject({ whatsapp: z.boolean(), telegram: z.boolean() }),
  members: z.array(
    z.strictObject({
      id: Id,
      name: z.string(),
      manage: z.boolean(),
      assign: z.boolean(),
      read: z.boolean(),
      reply: z.boolean(),
    }),
  ),
});
export type MessagingAccounts = z.infer<typeof MessagingAccounts>;
export const MessagingStart = MessagingVersion.extend({ acknowledgeRisk: z.literal(true) });
export const MessagingChallenge = z.strictObject({
  challengeId: Id,
  expiresAt: IsoDateTime,
  epoch: Revision,
});
export type MessagingChallenge = z.infer<typeof MessagingChallenge>;
export const MessagingQrRead = MessagingVersion.extend({
  challengeId: Id,
  epoch: Revision,
  after: z.int32().nonnegative().default(0),
});
export const MessagingQrFrame = z.strictObject({
  frame: z.int32().positive(),
  value: z.string().min(1).max(4096),
  expiresAt: IsoDateTime,
});
export type MessagingQrFrame = z.infer<typeof MessagingQrFrame>;
export const TelegramConnect = MessagingVersion.extend({
  token: z.string().regex(/^\d{4,16}:[a-zA-Z0-9_-]{30,128}$/),
});
export const MessagingDisconnect = MessagingVersion.extend({ revoke: z.boolean() });
export const MessagingDisconnected = z.strictObject({
  account: MessagingAccount,
  remote: z.enum(["not_requested", "unconfirmed", "revoked"]),
});

// Negotiated transports are the only producers. No public ingress route accepts this DTO.
export const DirectText = z.strictObject({
  id: z.string().min(1).max(128),
  peer: z.string().min(1).max(80),
  alias: z.string().min(1).max(80).optional(),
  text: z
    .string()
    .min(1)
    .max(4096)
    .refine((s) => !s.includes("\0") && s.isWellFormed()),
  source: z.enum(["live", "offline", "recovered"]),
  at: z.int().min(1).max(8640000000000000),
});
export type DirectText = z.infer<typeof DirectText>;
export const ExternalModel = ModelRef.strict().refine(
  (m) => m.backend === "mock" || (m.backend === "org_key" && m.provider === "openai-compatible"),
);
export const MessagingWindow = z
  .strictObject({
    day: z.int().min(0).max(6),
    start: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
    end: z.string().regex(/^(?:(?:[01]\d|2[0-3]):[0-5]\d|24:00)$/),
  })
  .refine((w) => w.start !== w.end);
export type MessagingWindow = z.infer<typeof MessagingWindow>;
const DailyCount = z.int().min(1).max(100000);
const DailyEuro = z.int().min(1).max(1_000_000_000_000);
export function safeMessagingText(s: string) {
  return !/[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(s.replaceAll("\t", "").replaceAll("\n", ""));
}
const Plain = z.string().trim().min(1).refine(safeMessagingText);
export const MessagingScope = z
  .strictObject({
    name: Plain.max(80),
    purpose: Plain.max(180).refine((s) => !s.includes("\n")),
    instructions: Plain.max(1200),
    languages: z
      .array(z.string().regex(/^[a-z]{2,3}(-[A-Z]{2})?$/))
      .min(1)
      .max(8),
    topics: z.array(Plain.max(48)).min(1).max(16),
    model: ExternalModel,
    zone: z
      .string()
      .min(1)
      .max(64)
      .refine((zone) => {
        try {
          return (
            /^(?:UTC|[A-Za-z_+-]+\/[A-Za-z0-9_+/-]+)$/.test(zone) &&
            !!new Intl.DateTimeFormat("en", { timeZone: zone })
          );
        } catch {
          return false;
        }
      }),
    windows: z.array(MessagingWindow).max(28),
    contactLimit: DailyCount,
    accountLimit: DailyCount,
    contactMicroEur: DailyEuro,
    accountMicroEur: DailyEuro,
  })
  .refine((s) => s.contactLimit <= s.accountLimit && s.contactMicroEur <= s.accountMicroEur);
export type MessagingScope = z.infer<typeof MessagingScope>;
export function messagingDisclosure(purpose: string) {
  return `I’m an AI assistant for ${purpose}. Send PERSONA for a person or BAJA to stop.`;
}
export const MessagingPublish = MessagingVersion.extend({ agentId: Id, scope: MessagingScope });
export const MessagingProfile = z.strictObject({
  id: Id,
  revision: Revision,
  agentId: Id,
  consent: z.enum(["pending", "approved", "declined", "withdrawn"]),
  scope: MessagingScope,
  disclosure: z.string(),
  personal: z.boolean(),
});
export type MessagingProfile = z.infer<typeof MessagingProfile>;
export const MessagingProfiles = z.strictObject({
  revision: Revision,
  profiles: z.array(MessagingProfile),
  bots: z.array(z.strictObject({ id: Id, name: Label, personal: z.boolean() })),
  models: z.array(ExternalModel),
});
export type MessagingProfiles = z.infer<typeof MessagingProfiles>;
export const MessagingConsent = MessagingVersion.extend({
  decision: z.enum(["approved", "declined", "withdrawn"]),
});
export const MessagingConsents = z.array(
  MessagingProfile.extend({ account: Label, provider: MessagingProvider }),
);
export type MessagingConsents = z.infer<typeof MessagingConsents>;
export const MessagingAutomation = MessagingVersion.extend({ automatic: z.boolean() });
export const MessagingAllowance = z.discriminatedUnion("available", [
  z.strictObject({ available: z.literal(false), canEnable: z.literal(false) }),
  z.strictObject({
    available: z.literal(true),
    canEnable: z.boolean(),
    tariffRevision: Revision,
    providerRevision: z.string(),
    day: z.iso.date(),
    zone: z.string(),
    open: z.boolean(),
    next: IsoDateTime.nullable(),
    spent: z.int().nonnegative(),
    held: z.int().nonnegative(),
    remaining: z.int().nonnegative(),
    admitted: z.int().nonnegative(),
    remainingCount: z.int().nonnegative(),
  }),
]);
export type MessagingAllowance = z.infer<typeof MessagingAllowance>;
export const MessagingRule = z
  .strictObject({
    id: Id,
    kind: z.enum(["pin", "owner", "menu", "keyword", "default"]),
    match: z.string().max(64),
    priority: z.int().min(0).max(9999),
    profileId: Id,
    userId: Id.nullable(),
  })
  .refine((r) => (r.kind === "owner") === (r.userId !== null));
export type MessagingRule = z.infer<typeof MessagingRule>;
export const MessagingRules = MessagingVersion.extend({ rules: z.array(MessagingRule).max(100) });
export const MessagingRouting = z.strictObject({
  revision: Revision,
  rules: z.array(MessagingRule),
  contacts: z.array(z.strictObject({ id: Id, label: Label })),
  eligible: z.array(Id),
  owners: z.array(z.strictObject({ id: Id, name: Label, profileId: Id })),
});
export type MessagingRouting = z.infer<typeof MessagingRouting>;
export const MessagingPreview = MessagingRules.extend({
  text: z.string().max(4096),
  threadId: Id.nullable(),
});
export const MessagingPreviewResult = z.strictObject({
  profileId: Id.nullable(),
  kind: z.enum(["pin", "owner", "menu", "keyword", "default", "public", "unassigned"]),
});

export const MessagingDelivery = z.enum([
  "queued",
  "attempting",
  "submitted",
  "delivered",
  "failed",
  "unknown",
  "cancelled",
]);
export type MessagingDelivery = z.infer<typeof MessagingDelivery>;
const Option = z.strictObject({ id: Id, name: z.string().max(200) });
export const MessagingThread = z.strictObject({
  id: Id,
  linkId: Id,
  account: Label,
  provider: MessagingProvider,
  contact: Label,
  revision: Revision,
  updatedAt: IsoDateTime,
  route: z
    .enum(["pin", "owner", "keyword", "menu", "default", "public", "unassigned", "transfer"])
    .nullable(),
  reason: z.string().max(48).nullable(),
  waiting: z.boolean(),
  person: z.boolean(),
  suppressed: z.boolean(),
  disputed: z.boolean(),
  fresh: z.boolean(),
  assignee: Option.nullable(),
  profileId: Id.nullable(),
  canAssign: z.boolean(),
  canClaim: z.boolean(),
  canReadThread: z.boolean(),
  canReply: z.boolean(),
  canAcknowledge: z.boolean(),
  canRelease: z.boolean(),
  canTakeOver: z.boolean(),
  targets: z.array(Option),
  profiles: z.array(Option),
});
export type MessagingThread = z.infer<typeof MessagingThread>;
export const MessagingPage = z.strictObject({
  cursor: z.string().min(1).max(512).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(30),
});
export const MessagingListQuery = MessagingPage.extend({ linkId: Id.optional() });
export const MessagingInbox = z.strictObject({
  items: z.array(MessagingThread),
  nextCursor: z.string().nullable(),
});
export type MessagingInbox = z.infer<typeof MessagingInbox>;
export const MessagingMessage = z.strictObject({
  id: Id,
  direction: z.enum(["in", "automatic", "human"]),
  text: z.string().min(1).max(4096),
  createdAt: IsoDateTime,
  delivery: MessagingDelivery.nullable(),
  deliveryId: Id.nullable(),
  acknowledged: z.boolean(),
  expiresAt: IsoDateTime,
});
export type MessagingMessage = z.infer<typeof MessagingMessage>;
export const MessagingDetail = z.strictObject({
  thread: MessagingThread,
  messages: z.array(MessagingMessage),
  retentionRevision: z.int32().nonnegative(),
  unknownDeliveryId: Id.nullable(),
  nextCursor: z.string().nullable(),
});
export type MessagingDetail = z.infer<typeof MessagingDetail>;
const RevisionCommand = MessagingVersion.extend({ commandId: Id });
export const MessagingTransfer = z.discriminatedUnion("action", [
  RevisionCommand.extend({ action: z.enum(["claim", "takeover"]) }),
  RevisionCommand.extend({ action: z.enum(["assign", "transfer"]), userId: Id }),
  RevisionCommand.extend({ action: z.literal("release"), profileId: Id.optional() }),
]);
export type MessagingTransfer = z.infer<typeof MessagingTransfer>;
export const MessagingCommandResult = z.strictObject({ id: Id, revision: Revision });
export type MessagingCommandResult = z.infer<typeof MessagingCommandResult>;
export const MessagingReply = RevisionCommand.extend({
  text: z
    .string()
    .trim()
    .min(1)
    .max(4096)
    .refine((s) => !s.includes("\0") && s.isWellFormed()),
});
export type MessagingReply = z.infer<typeof MessagingReply>;
export const MessagingStaged = MessagingCommandResult.extend({ state: MessagingDelivery });
export type MessagingStaged = z.infer<typeof MessagingStaged>;
export const MessagingAcknowledge = MessagingVersion.extend({ deliveryId: Id });
