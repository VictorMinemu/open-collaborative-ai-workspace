import { z } from "zod";
import { ConnectApiPreview } from "./api-connector-draft";
import { ActionHash } from "./approvals";
import { Id, IsoDateTime } from "./common";
import { ACCOUNT_LIST_LIMITS, AgentChannelUsableAccount } from "./connector-accounts";
import { ConnectorLoopback } from "./connectors";

/**
 * Phase 07.41 (ADR-0115 §2; D-01, D-03, D-05; CC-10, CC-12, CC-14): connect by talking. Two Agent Channel tools,
 * `ocw_connect` and `ocw_connections`, run a fixed server pipeline and post one platform-owned `connect` card that moves
 * through its widgets, including the advanced connection request. The model sends closed words only (a service
 * name, an account label, audience words, a language) and reads closed codes and labels back: never a URL, a host, a
 * key, a token or a credential. Only the has_api answer carries a request id. Every id is minted server-side and kept in `app.connect_requests`.
 *
 * Avoid importing agent-channel here. `agent-cards.ts` imports this file for the card's per-viewer view.
 */

/** The bounds of both tools and of the card (D-01, UI-SPEC W1). */
export const CONNECT_LIMITS = Object.freeze({
  /** `ocw_connect`: at most 3 calls in one turn and 30 a day per asker. */
  connectPerTurn: 3,
  connectPerDay: 30,
  /** `ocw_connections`: at most 5 calls in one turn and 60 a day per asker. */
  connectionsPerTurn: 5,
  connectionsPerDay: 60,
  /** A choice card shows at most 8 options at a time (UI-SPEC W1: "Showing 8 of 23"). */
  optionsMax: 8,
  /** The most options a request keeps server-side (`connect_requests.options`). */
  storedOptionsMax: 50,
  /** An account label ("info@", "soporte@"): 1–60, as 07.40's account labels. */
  labelMax: 60,
  /** A service name as the person said it: 2–80. */
  serviceMin: 2,
  serviceMax: 80,
  /** Audience words: at most 5 team names and 10 people names per call. */
  teamNamesMax: 5,
  peopleNamesMax: 10,
  /** An audience line names at most 3 targets, then "and n more". */
  lineNamesMax: 3,
  /** A list answer holds at most 20 accounts. */
  listAccountsMax: 20,
  /** The option search query of a multi-select card. */
  queryMax: 80,
  /**
   * An option's detail (07.41-15 review): a whole host (DNS allows 253 characters), a publisher's namespace (up to 198)
   * and the "not reviewed" words fit uncut, so the right end of a host (its registrable domain) always shows.
   */
  optionDetailMax: 480,
} as const);

/**
 * 07.41 review ME-02: how long a started sign-in waits for the vendor (the life of its flow record, 10 minutes). A
 * sign-in still pending after that was abandoned at the vendor: its card reads "You didn't finish signing in" with Try
 * again, and a tap starts it afresh.
 */
export const CONNECT_SIGN_IN_WAIT_MS = 10 * 60 * 1000;

/** The language of the stored card summary and the model's sentence; the web picks its own from the browser. */
export const ConnectLanguage = z.enum(["es", "en"]);
export type ConnectLanguage = z.infer<typeof ConnectLanguage>;

/** A C0/C1 control character or DEL (a newline included): never in a word the person or the model typed. */
const hasControl = (v: string) => {
  for (let i = 0; i < v.length; i++) {
    const c = v.charCodeAt(i);
    if (c <= 0x1f || (c >= 0x7f && c <= 0x9f)) return true;
  }
  return false;
};
const plainText = (min: number, max: number) =>
  z
    .string()
    .trim()
    .min(min)
    .max(max)
    .refine((v) => !hasControl(v), { message: "control character" });

/** A service name as said ("Notion", "Outlook", "Microsoft 365"). */
export const ConnectService = plainText(CONNECT_LIMITS.serviceMin, CONNECT_LIMITS.serviceMax);
/** An account label ("info@", "soporte@", "Ventas"): a name for the account, never a key. */
export const ConnectAccountLabel = plainText(1, CONNECT_LIMITS.labelMax);

/**
 * D-04: a templated remote's one variable (a tenant or workspace name) taken from the admin's sentence. One DNS label:
 * letters, digits and inner hyphens, 1–63, never a dot, a slash, a scheme or a template brace.
 */
export const ConnectWorkspace = z
  .string()
  .regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/, "one DNS label");
export type ConnectWorkspace = z.infer<typeof ConnectWorkspace>;

/**
 * Who it is for, in the person's words (D-02). Names are resolved server-side to stable ids among the units and members
 * the asker can read; absent means "me" (a member is never asked "for whom").
 */
export const ConnectAudienceWords = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("me") }),
  z.strictObject({ kind: z.literal("company") }),
  z.strictObject({
    kind: z.literal("teams"),
    names: z.array(plainText(1, 80)).min(1).max(CONNECT_LIMITS.teamNamesMax),
  }),
  z.strictObject({
    kind: z.literal("people"),
    names: z.array(plainText(1, 120)).min(1).max(CONNECT_LIMITS.peopleNamesMax),
  }),
  /**
   * 07.41-25 (gap A; ADR-0115 §1 "one bot", ADR-0062's stated exception): the bot's fixed account, used by that bot
   * whoever asks it. Resolved to a stable id among the bots the asker may read.
   */
  z.strictObject({ kind: z.literal("bot"), name: plainText(1, 80) }),
]);
export type ConnectAudienceWords = z.infer<typeof ConnectAudienceWords>;

/**
 * ADR-0182: `ocw_connect`'s words. Saying nothing means "just me" for everyone, admins included, so nobody is asked what
 * the sign-in card already states. `ask` is for a person who said it is for others without saying whom: an admin or a
 * lead then chooses on the card.
 */
export const ConnectWhoFor = z.discriminatedUnion("kind", [
  ...ConnectAudienceWords.options,
  z.strictObject({ kind: z.literal("ask") }),
]);
export type ConnectWhoFor = z.infer<typeof ConnectWhoFor>;

/**
 * ADR-0194: where the person wants the connection from, when they said so: the company's own connection built from the
 * service's API documentation, or the unreviewed servers of the public list. Absent = the usual order.
 */
export const ConnectWay = z.enum(["own_api", "public_list"]);
export type ConnectWay = z.infer<typeof ConnectWay>;

/** `POST /agent-channel/v1/connect` (`ocw_connect`): bound to the delivered turn, decided as its asker. */
export const AgentChannelConnect = z.strictObject({
  eventId: Id,
  agentId: Id,
  service: ConnectService,
  account: ConnectAccountLabel.optional(),
  for: ConnectWhoFor.optional(),
  language: ConnectLanguage.optional(),
  workspace: ConnectWorkspace.optional(),
  way: ConnectWay.optional(),
});
export type AgentChannelConnect = z.infer<typeof AgentChannelConnect>;

export const ConnectionsAction = z.enum(["list", "grant", "revoke", "disconnect"]);
export type ConnectionsAction = z.infer<typeof ConnectionsAction>;

/** `POST /agent-channel/v1/connections` (`ocw_connections`): who can use a service, and changes to that access. */
export const AgentChannelConnections = z.strictObject({
  eventId: Id,
  agentId: Id,
  action: ConnectionsAction,
  service: ConnectService,
  account: ConnectAccountLabel.optional(),
  for: ConnectAudienceWords.optional(),
  language: ConnectLanguage.optional(),
});
export type AgentChannelConnections = z.infer<typeof AgentChannelConnections>;

/** What happened, for the model (one closed code; the plugin words it from `CONNECT_COPY`). */
export const ConnectOutcome = z.enum([
  "card_posted",
  "already_connected",
  "not_found",
  "has_api_not_yet",
  "registry_off_ask_admin",
  "has_api",
  "advanced_not_yet",
  "not_available_here",
  "needs_workspace",
  "listed",
  "nothing_to_change",
  /** 07.41 review LO-01: the service did not answer (or something failed on the way): try again later. */
  "service_down",
]);
export type ConnectOutcome = z.infer<typeof ConnectOutcome>;

/** Why a call was refused (no row, no card is left behind). */
export const ConnectRefusal = z.enum([
  "not_in_turn",
  "tool_not_offered",
  "turn_stopped",
  "private_turn",
  "limit_reached",
  "not_allowed",
  "outside_content",
  /** 07.41-21: the service or account name looks like a key; it is refused, never stored or echoed. */
  "key_in_chat",
]);
export type ConnectRefusal = z.infer<typeof ConnectRefusal>;

/** One card changes widgets as the request progresses, e.g. waiting_admin → sign_in → receipt. */
export const ConnectWidget = z.enum([
  "choice",
  "sign_in",
  "secret",
  "confirm",
  "receipt",
  "waiting_admin",
  "turn_on",
]);
export type ConnectWidget = z.infer<typeof ConnectWidget>;

/** The UI-SPEC state vocabulary, shared by every widget. */
export const ConnectState = z.enum([
  "idle",
  "pending",
  "done",
  "failed",
  "expired",
  "superseded",
  "cancelled",
]);
export type ConnectState = z.infer<typeof ConnectState>;

/** How an audience line reads: the asker alone, the whole company, teams, named people, or one bot's own account. */
export const ConnectAudienceLineKind = z.enum(["me", "company", "teams", "people", "bot"]);
export type ConnectAudienceLineKind = z.infer<typeof ConnectAudienceLineKind>;

const displayName = z.string().min(1).max(200);

/**
 * An audience as a line ("For Soporte and Ventas · 9 people"): at most 3 names (as the viewer may read them; "Former
 * team" / "Former member" for gone targets), how many more, and how many people it reaches (null when not counted).
 * Names only, never ids.
 */
export const ConnectAudienceLine = z.strictObject({
  kind: ConnectAudienceLineKind,
  names: z.array(displayName).max(CONNECT_LIMITS.lineNamesMax),
  more: z.number().int().nonnegative(),
  people: z.number().int().nonnegative().nullable(),
});
export type ConnectAudienceLine = z.infer<typeof ConnectAudienceLine>;

/** One account in a list answer: its label and who uses it, by name. */
export const ConnectListedAccount = z.strictObject({
  label: z.string().min(1).max(CONNECT_LIMITS.labelMax),
  audience: ConnectAudienceLine.pick({ kind: true, names: true, more: true }).strict(),
  /** ADR-0191: the person sees it because they share or manage it, but may not use it themselves. */
  canUse: z.literal(false).optional(),
});
export type ConnectListedAccount = z.infer<typeof ConnectListedAccount>;

const answerService = z.string().min(1).max(CONNECT_LIMITS.serviceMax).optional();
const answerLabel = z.string().min(1).max(CONNECT_LIMITS.labelMax).optional();
const refusalAnswer = z.strictObject({
  ok: z.literal(false),
  code: ConnectRefusal,
  sentence: z.string().max(300),
});

/** ADR-0191: an account behind `already_connected`; `canUse` false = the person manages it and may not use it. */
export const ConnectUsableAccount = AgentChannelUsableAccount.extend({
  canUse: z.literal(false).optional(),
}).strict();
export type ConnectUsableAccount = z.infer<typeof ConnectUsableAccount>;

/** Only the has_api outcome carries the server-minted request for ocw_api_draft. */
export const AgentChannelConnectResponse = z.union([
  z.strictObject({
    ok: z.literal(true),
    outcome: z.literal("has_api"),
    requestId: Id,
    sentence: z.string().min(1).max(300),
    service: z.never().optional(),
    label: z.never().optional(),
    card: z.never().optional(),
  }),
  z.strictObject({
    ok: z.literal(true),
    outcome: ConnectOutcome.exclude(["has_api"]),
    service: answerService,
    label: answerLabel,
    card: ConnectWidget.optional(),
    /** ADR-0191: with `already_connected`, the accounts to use instead of connecting another one. */
    accounts: z
      .array(ConnectUsableAccount)
      .max(ACCOUNT_LIST_LIMITS.accounts + ACCOUNT_LIST_LIMITS.more)
      .optional(),
    accountsNotShown: z.number().int().positive().optional(),
  }),
  refusalAnswer,
]);
export type AgentChannelConnectResponse = z.infer<typeof AgentChannelConnectResponse>;

/** `ocw_connections`' answer: as `ocw_connect`'s, plus the accounts of a `list` (labels and audience names only). */
export const AgentChannelConnectionsResponse = z.discriminatedUnion("ok", [
  z.strictObject({
    ok: z.literal(true),
    outcome: ConnectOutcome.refine((outcome) => outcome !== "has_api"),
    service: answerService,
    label: answerLabel,
    card: ConnectWidget.optional(),
    accounts: z.array(ConnectListedAccount).max(CONNECT_LIMITS.listAccountsMax).optional(),
    /** ADR-0191: how many accounts the person sees that the list has no room for. */
    accountsNotShown: z.number().int().positive().optional(),
    /** Other people read this conversation: the list names only accounts all of them may use, whether or not there are more. */
    onlyShared: z.literal(true).optional(),
  }),
  refusalAnswer,
]);
export type AgentChannelConnectionsResponse = z.infer<typeof AgentChannelConnectionsResponse>;

// ---------------------------------------------------------------- the card's per-viewer view (D-03)

/** An opaque option id minted by the server (16 random bytes, base64url); its value never leaves the server. */
export const ConnectOptionId = z.string().regex(/^[A-Za-z0-9_-]{16,64}$/, "an option id");
export type ConnectOptionId = z.infer<typeof ConnectOptionId>;

/** One option as a viewer sees it. The server-held `value` (a candidate, unit, person or variable) is never here. */
export const ConnectOption = z.strictObject({
  id: ConnectOptionId,
  label: z.string().min(1).max(120),
  detail: z.string().min(1).max(CONNECT_LIMITS.optionDetailMax).nullable(),
});
export type ConnectOption = z.infer<typeof ConnectOption>;

/** The question a choice card asks (a copy key the client words). */
export const ConnectChoiceQuestion = z.enum([
  "who_for",
  "which_team",
  "which_people",
  "which_mailbox",
  "which_account",
  "which_service",
  "which_workspace",
  "over_reach",
  "nothing_selectable",
  /** 07.41-15 (R-02): the organization turned public-list installs off; the only option is "Ask an admin". */
  "registry_off_ask_admin",
  /**
   * 07.41-25 (gap B): a lead would open their own install only to teams they are not in, and so lose it themselves.
   * The card says so and that an admin can share it; the only option is "Just for me".
   */
  "keeps_own_use",
  /** 07.41-25 (gap A): more than one bot the asker may read answers to the name. */
  "which_bot",
  /** ADR-0182: the company's service is off in this assistant; the only option turns it on in this chat. */
  "use_service",
  /** ADR-0182: the company keeps the service out of personal assistants; an admin's one tap allows it there. */
  "allow_service",
]);
export type ConnectChoiceQuestion = z.infer<typeof ConnectChoiceQuestion>;

/** A retryable or final failure the card words from the copy table (offline is the browser's own). */
export const ConnectErrorCode = z.enum([
  "account_label_taken",
  /** ADR-0191: the person holds as many accounts of the service as they can; one has to go first. */
  "connector_account_cap",
  "vendor_cancel",
  "service_down",
  "key_rejected",
  "company_app_missing",
  "edit_conflict",
  "not_allowed",
  "insecure_install",
  /**
   * 07.41 review ME-03: a choice that resumed into a stop that is not about the person's rights says which one (none of
   * them can be tried again from the same card): the service can't be connected by chat here, it needs advanced
   * connections, or it needs the company's workspace name.
   */
  "not_available_here",
  "advanced_not_yet",
  "needs_workspace",
]);
export type ConnectErrorCode = z.infer<typeof ConnectErrorCode>;

export const ConnectError = z.strictObject({ code: ConnectErrorCode, retryable: z.boolean() });
export type ConnectError = z.infer<typeof ConnectError>;

/** The change a confirmation card asks about (R-03: also API definition updates). */
export const ConnectChange = z.enum(["grant", "revoke", "disconnect", "update"]);
export type ConnectChange = z.infer<typeof ConnectChange>;

/** What a receipt says happened. `asked_admin` is the "I asked your admins" info receipt (no Undo). */
export const ConnectReceiptOutcome = z.enum([
  "connected",
  "updated",
  "granted",
  "revoked",
  "disconnected",
  "undone",
  "asked_admin",
]);
export type ConnectReceiptOutcome = z.infer<typeof ConnectReceiptOutcome>;

const labelOrNull = z.string().min(1).max(CONNECT_LIMITS.labelMax).nullable();

/** Fields every asker view has: the request it acts on, its state, the service, its language and when it expires. */
const askerBase = {
  viewerIsAsker: z.literal(true),
  requestId: Id,
  state: ConnectState,
  service: z.string().min(1).max(CONNECT_LIMITS.serviceMax),
  language: ConnectLanguage,
  /** Null for a card that does not expire (a receipt). */
  expiresAt: IsoDateTime.nullable(),
  /** The hash the next decision must carry (bound to service, label and audience where it changes access). */
  actionHash: ActionHash,
  error: ConnectError.nullable().optional(),
  /** The newer card's message id when this one was superseded ("Go to the newer one"). */
  supersededBy: Id.nullable().optional(),
};

/** W1: choice buttons, single (≤ 6 chips) or multi-select (teams or people, searchable). */
export const ConnectChoiceView = z.strictObject({
  ...askerBase,
  widget: z.literal("choice"),
  question: ConnectChoiceQuestion,
  options: z.array(ConnectOption).max(CONNECT_LIMITS.optionsMax),
  selectedIds: z.array(ConnectOptionId).max(CONNECT_LIMITS.storedOptionsMax),
  multi: z.boolean(),
  searchable: z.enum(["teams", "people"]).nullable(),
  /** How many options matched in all (more than `options.length` shows "Showing 8 of 23"). */
  total: z.number().int().nonnegative(),
  /** A multi-select's commit: the sign-in itself (R-03, one tap) or "Continue with n"; null for single choice. */
  commit: z.enum(["sign_in", "continue"]).nullable(),
  /** The name a sign-in commit says (`ConnectSignInView.signInService`); absent or null = `service`. */
  signInService: z.string().min(1).max(CONNECT_LIMITS.serviceMax).nullable().optional(),
  /**
   * 07.41-23 follow-up (UI-SPEC flow B +1): the one name every option of a single "Which team?" shares ("Soporte" for
   * Operaciones' and Ventas'), so the card asks "Which Soporte?". Plain text; absent or null otherwise.
   */
  named: plainText(1, 120).nullable().optional(),
});

/**
 * 07.41-15 review: what the sign-in and key cards of a public-list (unreviewed) install show before the person acts:
 * the WHOLE host the server answers at (a template's filled host) and the namespace the public list verified, read
 * with "not reviewed" (`registry_option_detail`). Server-composed from the installed address; never a URL or a path.
 */
export const ConnectUnreviewed = z.strictObject({
  host: z.string().min(1).max(253),
  publisher: z.string().min(1).max(200),
});
export type ConnectUnreviewed = z.infer<typeof ConnectUnreviewed>;

/**
 * ADR-0182: where the service comes from, said before the person signs in or pastes a key. Server-decided from the bound
 * server, never from its name: `official` = the vendor's own address in the reviewed directory; `composio` = a third
 * party that keeps the account; `company` = an admin added it; `public_list` = nobody reviewed it.
 */
export const ConnectSource = z.enum(["official", "composio", "company", "public_list"]);
export type ConnectSource = z.infer<typeof ConnectSource>;

/**
 * ADR-0194: the company's own connection, whose address a model proposed: the person says that the address and who it is
 * for are right before the key or the sign-in goes there. The route refuses without it (`confirm_first`).
 */
const ownApiConfirm = z.literal(true).optional();

/** W2: the sign-in button; the tap is the consent to exactly this audience (R-03). */
export const ConnectSignInView = z.strictObject({
  ...askerBase,
  widget: z.literal("sign_in"),
  api: ConnectApiPreview.optional(),
  confirm: ownApiConfirm,
  advancedOn: z.literal(true).optional(),
  label: labelOrNull,
  /** How the account hint reads: "Use the {label} mailbox." or "Use the {label} account." */
  labelKind: z.enum(["mailbox", "account"]),
  audience: ConnectAudienceLine,
  /** The label of the asker's other account of this service connected in the last 10 minutes (same-service hint). */
  previousLabel: labelOrNull,
  /**
   * 07.41-23 follow-up: what the sign-in button says when the person named the service by a known alias of the reviewed
   * directory entry it signs in to ("Outlook (Microsoft 365)"); every other line says `service`. Absent or null =
   * `service`.
   */
  signInService: z.string().min(1).max(CONNECT_LIMITS.serviceMax).nullable().optional(),
  /** ADR-0182: where the service comes from; absent when the server has nothing certain to say. */
  source: ConnectSource.optional(),
  /** A public-list install's host and namespace (`ConnectUnreviewed`); absent or null for reviewed and catalog. */
  unreviewed: ConnectUnreviewed.nullable().optional(),
  /**
   * 07.41-18 review: the tap also opens the service itself to the whole company (named people the service was not
   * open to, decided by an admin), stated before the tap ("This opens {service} to the whole company."); bound into
   * the action hash. Absent or null otherwise.
   */
  opensServer: z.literal("company").nullable().optional(),
  /**
   * ADR-0166: this sign-in takes work or school accounts only, said before the tap. `other_way`: a personal account of
   * the same service can be connected another way here; `only`: it cannot. Absent = any account.
   */
  workAccountsOnly: z.enum(["other_way", "only"]).optional(),
});

/** W3: the sealed secret field. Its value goes to the secret store only; never in a view. */
export const ConnectSecretView = z.strictObject({
  ...askerBase,
  widget: z.literal("secret"),
  api: ConnectApiPreview.optional(),
  confirm: ownApiConfirm,
  label: labelOrNull,
  /** The field's label key ("{Service} key"); 07.43 adds its own. */
  fieldLabel: z.enum(["service_key"]),
  /** Where to find the key, server-composed from the reviewed directory ("Holded → Settings → Developers"). */
  hint: z.string().min(1).max(200).nullable(),
  audience: ConnectAudienceLine,
  /** ADR-0182: where the service comes from; absent when the server has nothing certain to say. */
  source: ConnectSource.optional(),
  /** A public-list install's host and namespace (`ConnectUnreviewed`); absent or null for reviewed and catalog. */
  unreviewed: ConnectUnreviewed.nullable().optional(),
  /**
   * 07.41-21 review: as on the sign-in card, saving the key also opens the service itself to the whole company (named
   * people the service was not open to, decided by an admin), stated before the save; bound into the action hash.
   */
  opensServer: z.literal("company").nullable().optional(),
});

/** W4: the confirmation of a grant, revoke or disconnect; the card itself is the confirmation. */
export const ConnectConfirmView = z
  .strictObject({
    ...askerBase,
    widget: z.literal("confirm"),
    api: ConnectApiPreview.optional(),
    change: ConnectChange,
    label: z.string().min(1).max(CONNECT_LIMITS.labelMax),
    /** Who is added or removed (grant, revoke), or everyone who uses it (disconnect). */
    target: ConnectAudienceLine,
    before: ConnectAudienceLine,
    /** Null for a disconnect (nobody uses it after). */
    after: ConnectAudienceLine.nullable(),
  })
  .refine((v) => v.change !== "update" || !!v.api?.changes);

/** W5: the receipt, with Undo (connect, grant, revoke) or Connect again (disconnect, R-04). */
export const ConnectReceiptView = z.strictObject({
  ...askerBase,
  widget: z.literal("receipt"),
  outcome: ConnectReceiptOutcome,
  /** Only the asker sees a failed tool discovery. The saved account can still be undone. */
  toolsUnavailable: z.literal(true).optional(),
  label: labelOrNull,
  audience: ConnectAudienceLine.nullable(),
  /** The provider's account name, only when it differs from the requested label (Pitfall 8). */
  providerLabel: z.string().min(1).max(200).nullable(),
  /** While the 24 h window is open: until when, and the one-use hash the Undo tap carries. */
  undo: z.strictObject({ until: IsoDateTime, undoHash: ActionHash }).nullable(),
  connectAgain: z.boolean(),
});

/** Advanced requests remain on the member's original card until sign-in. */
export const ConnectWaitingAdminView = z.strictObject({
  ...askerBase,
  widget: z.literal("waiting_admin"),
  state: z.enum(["idle", "cancelled", "expired"]),
  waiterId: Id,
  admins: z
    .strictObject({ names: z.array(displayName).min(1).max(2), more: z.number().int().nonnegative() })
    .nullable(),
});
export const ConnectTurnOnView = z.strictObject({
  ...askerBase,
  widget: z.literal("turn_on"),
  state: z.enum(["idle", "pending", "done", "expired"]),
  requesters: z.strictObject({ first: displayName, more: z.number().int().nonnegative() }),
  services: z.array(displayName).min(1).max(3),
  moreServices: z.boolean(),
  waitingCount: z.number().int().nonnegative(),
  turnedOnBy: displayName.nullable(),
  savedByViewer: z.boolean(),
});

/** The asker's view: the widget's full state. */
export const ConnectAskerView = z.discriminatedUnion("widget", [
  ConnectChoiceView,
  ConnectSignInView,
  ConnectSecretView,
  ConnectConfirmView,
  ConnectReceiptView,
  ConnectWaitingAdminView,
  ConnectTurnOnView,
]);
export type ConnectAskerView = z.infer<typeof ConnectAskerView>;

/**
 * Every other reader (a shared thread, a shared Work Zone session, an admin through the inbox): who is connecting what
 * and where it stands. Never a request id, a hash, an audience, a label or options.
 */
export const ConnectReaderView = z.strictObject({
  viewerIsAsker: z.literal(false),
  widget: ConnectWidget,
  state: ConnectState,
  askerName: displayName,
  service: z.string().min(1).max(CONNECT_LIMITS.serviceMax),
  /**
   * 07.41 review ME-06: coarse words only (never a label, an audience or an id): how a finished card ended, and what
   * kind of change a confirmation (or its receipt) is, so a reader never reads "Connected" on a disconnect.
   */
  outcome: ConnectReceiptOutcome.optional(),
  change: ConnectChange.optional(),
});
export type ConnectReaderView = z.infer<typeof ConnectReaderView>;

/** The `connect` card's per-viewer view (`AgentCard.connect`), composed by the API for REST snapshots only. */
export const ConnectCardView = z.discriminatedUnion("viewerIsAsker", [ConnectReaderView, ConnectAskerView]);
export type ConnectCardView = z.infer<typeof ConnectCardView>;

// ---------------------------------------------------------------- decision routes (`/api/v1/connect/:requestId/…`)

/**
 * `POST …/sign-in`: the asker's tap; answers where to sign in. A tap from the installed app sends its loopback and also
 * gets `flowId`, which it redeems with `POST /connectors/oauth/complete` (ADR-0169).
 */
export const ConnectSignInBody = z.strictObject({
  actionHash: ActionHash,
  loopback: ConnectorLoopback.optional(),
  /** The person ticked the address and who it is for (`confirm` on the view). */
  confirmed: z.literal(true).optional(),
});
export type ConnectSignInBody = z.infer<typeof ConnectSignInBody>;
export const ConnectSignInAnswer = z.strictObject({
  authorizeUrl: z.string().min(1).max(16384),
  flowId: Id.optional(),
});
export type ConnectSignInAnswer = z.infer<typeof ConnectSignInAnswer>;

/** `POST …/choose`: one tap (single) or the multi-select's commit; ids are the card's own opaque option ids. */
export const ConnectChooseBody = z.strictObject({
  actionHash: ActionHash,
  optionIds: z
    .array(ConnectOptionId)
    .min(1)
    .max(CONNECT_LIMITS.storedOptionsMax)
    .refine((ids) => new Set(ids).size === ids.length, { message: "Duplicate option" }),
});
export type ConnectChooseBody = z.infer<typeof ConnectChooseBody>;
/** The card moved to its next widget, or the commit was the sign-in itself. */
export const ConnectChooseAnswer = z.union([
  z.strictObject({ next: z.literal("card") }),
  ConnectSignInAnswer,
]);
export type ConnectChooseAnswer = z.infer<typeof ConnectChooseAnswer>;

/** `GET …/options?q=`: the multi-select's search. */
export const ConnectOptionsQuery = z.strictObject({
  q: z.string().trim().max(CONNECT_LIMITS.queryMax).default(""),
});
export type ConnectOptionsQuery = z.infer<typeof ConnectOptionsQuery>;
export const ConnectOptionsAnswer = z.strictObject({
  options: z.array(ConnectOption).max(CONNECT_LIMITS.optionsMax),
  total: z.number().int().nonnegative(),
});
export type ConnectOptionsAnswer = z.infer<typeof ConnectOptionsAnswer>;

/**
 * `POST …/secret`: the sealed field's value, straight to the secret store (never echoed, logged or audited). At most
 * 4,096 characters (07.41-21): a longer value is refused before anything reaches the service.
 */
export const ConnectSecretBody = z.strictObject({
  actionHash: ActionHash,
  value: z.string().min(1).max(4096),
  /** The person ticked the address and who it is for (`confirm` on the view). */
  confirmed: z.literal(true).optional(),
});
export type ConnectSecretBody = z.infer<typeof ConnectSecretBody>;

/** `POST …/confirm` and `…/cancel`: the confirmation card's two buttons. */
export const ConnectConfirmBody = z.strictObject({ actionHash: ActionHash });
export type ConnectConfirmBody = z.infer<typeof ConnectConfirmBody>;
export const ConnectCancelBody = z.strictObject({ actionHash: ActionHash });
export type ConnectCancelBody = z.infer<typeof ConnectCancelBody>;

/** `POST …/undo`: reverses the person's own fresh change; the hash is one-use. */
export const ConnectUndoBody = z.strictObject({ undoHash: ActionHash });
export type ConnectUndoBody = z.infer<typeof ConnectUndoBody>;

/** `POST …/connect-again`: a disconnect receipt turns back into the sign-in widget with the old label and audience. */
export const ConnectAgainBody = z.strictObject({ actionHash: ActionHash });
export type ConnectAgainBody = z.infer<typeof ConnectAgainBody>;

/** The answer of secret, confirm, cancel, undo and connect-again: the card itself carries the new state. */
export const ConnectDecisionAnswer = z.strictObject({ ok: z.literal(true) });
export type ConnectDecisionAnswer = z.infer<typeof ConnectDecisionAnswer>;
