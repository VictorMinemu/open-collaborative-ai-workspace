import { z } from "zod";
import { AgentCardRoute } from "./agent-card-route";
import { ApprovalScope } from "./approval-consent";
import {
  ActionHash,
  APPROVAL_NOTE_MAX,
  ApprovalKindId,
  ApprovalNote,
  ApprovalRequestStatus,
  WhatsAppSendCardView,
} from "./approvals";
import { AutomationDraftView } from "./automations";
import {
  AgentCardTaskLink,
  RESEARCH_END_REASONS,
  RESEARCH_PHASES,
  ResearchActor,
  SUBQUESTION_STATES,
  TASK_RESEARCH_DEPTHS,
} from "./bot-tasks";
import {
  BrowserEndReason,
  BrowserHost,
  BrowserSignInEndNote,
  BrowserSignInStatus,
  BrowserSignInStepKind,
} from "./browser";
import { ApprovalConsent } from "./chat-consent";
import { Id, IsoDateTime, PrincipalKind } from "./common";
import { ComputerCardView } from "./computers";
import { ConnectCardView } from "./connect";
import { ProfileSectionKey, ProfileSections } from "./memory";
import { PersonRequestCardView, PersonTrustCardView } from "./person-requests";
import { WorkProjectCardView, WorkProjectUpdateCardView } from "./project-tools";
import { QuestionView } from "./questions";
import { SkillDraftCardView, SkillPackId } from "./skill-store";
import { SKILL_FIND_LIMITS, STORE_SKILL_LIMITS } from "./skills";
import { ToolCallAccountFact } from "./tool-approvals";
import { WorkZoneStartBlock } from "./work-zone-proposals";

// The route primitives live in a leaf module (Phase 07.5: `tool-approvals.ts` needs `AgentCardRoute` and
// `approvals.ts` imports it); re-exported here so every existing import keeps working.
export { AGENT_CARD_ROUTE_PREFIXES, AgentCardRoute, isAgentCardRoute } from "./agent-card-route";
// Phase 07.8 (07.8-30): the browser and live-view contracts are published through this file so that
// `packages/contracts/src/index.ts` stays 07.8-01's alone while both contract plans run in the same wave.
export * from "./browser";

/**
 * Phase 6 Agent Cards (AGENT-04, D-07, P-11): a typed card an agent posts with a message and updates in place.
 * Imports `common`, `approvals`, `agent-card-route`, `work-zone-proposals`, `browser`, `bot-tasks`, `questions` and
 * `memory` (07.26: the profile sections; `memory` imports only `common` and `permissions`) only: `chat.ts` imports this
 * file for `Message.card`, so importing `chat.ts` here would be a cycle (`approvals` never imports `chat.ts` or this
 * file).
 * Actions are server-decided; an Open action can only point to an internal app route (`AgentCardRoute`).
 */

export const AGENT_CARD_TITLE_MAX = 200;
export const AGENT_CARD_FIELDS_MAX = 12;
export const AGENT_CARD_ACTIONS_MAX = 4;
export const AGENT_CARD_SUMMARY_MAX = 2_000;
/** Phase 07.6 (R1): a platform card's pill word ("Received", "No reply", "Not saved") and its notices. */
export const AGENT_CARD_STATUS_LABEL_MAX = 24;
export const AGENT_CARD_NOTICES_MAX = 3;
export const AGENT_CARD_NOTICE_MAX = 200;

export const AgentCardKind = z.enum([
  "work_zone",
  "approval",
  "report",
  "artifact",
  "automation",
  "deployment",
  "pr",
  "generic",
  // Phase 07.8 (UI-SPEC R1): the platform-owned "Sign in needed" card.
  "browser",
  // Phase 07.17.1.1.2 (D-05): the platform-owned task card (goal, status, turns, elapsed, progress, Stop).
  "task",
  // Phase 07.19 (D-39, ADR-0054): a platform card per pay-run route step (funding and payout rows); agents never post it.
  "hr",
  // Phase 07.24 (D-10): the platform-owned question card an agent asks through `ocw_ask`; agents never post it.
  "question",
  // ADR-0185: the platform-owned card where the person connects a computer or chooses a folder; agents never post it.
  "computer",
  // Phase 07.26 (D-34): the platform-owned profile card (`ocw_profile_propose`), the connector offer card (Propose / Add
  // to the organization / Add a key) and the Set up for this bot card (`ocw_connector_find`); agents never post them.
  "profile",
  "connector_offer",
  "connector_setup",
  // Phase 07.27 (D-11): the platform's card for a skill a bot drafted (`ocw_skill_draft`), posted only by the server and
  // decided through the `skill.save` approval; agents never post it.
  "skill_draft",
  "work_project",
  "work_project_update",
  "mini_app_draft",
  "mini_app",
  // Phase 07.41 (D-03, ADR-0115 §2): the platform-owned connect card (`ocw_connect` / `ocw_connections`), one kind for
  // its five widgets; agents never post it.
  "connect",
  // Phase 07.45 (D-25): the platform-owned skill suggestion card (`ocw_skill_find`): at most three catalog skills or
  // packs the asker may install or put aside; agents never post it.
  "skill_suggestion",
  // Phase 34 (D-03, D-05): the platform-owned personal WhatsApp card (offer, link and chat choice), posted only by the
  // API for the owner; agents never post it.
  "whatsapp",
  // ADR-0151: a colleague's request to the card's owner, decided there; agents never post it.
  "person_request",
  // ADR-0151: the receipt of a trust level the person set by chat, with its Undo.
  "person_trust",
]);
export type AgentCardKind = z.infer<typeof AgentCardKind>;

const researchCount = z.number().int().nonnegative();
const researchMeter = z.object({ used: researchCount, limit: researchCount.positive() });
/** A server projection, never part of AgentCardInput or a model-supplied card patch. */
export const AgentCardResearch = z.object({
  question: z.string().min(1).max(500),
  depth: z.enum(TASK_RESEARCH_DEPTHS),
  phase: z.enum(RESEARCH_PHASES),
  askedBy: ResearchActor,
  plan: z
    .array(
      z.object({
        id: Id,
        text: z.string().min(1).max(300),
        state: z.enum(SUBQUESTION_STATES),
        sources: researchCount,
      }),
    )
    .max(10),
  budgets: z.object({
    turns: researchMeter,
    searches: researchMeter,
    reads: researchMeter,
    minutes: researchMeter,
  }),
  endReason: z.enum(RESEARCH_END_REASONS).optional(),
  stoppedBy: ResearchActor.optional(),
  reportMessageId: Id.optional(),
  counts: z.object({ sources: researchCount, unresolved: researchCount }).optional(),
});
export type AgentCardResearch = z.infer<typeof AgentCardResearch>;

export const AgentCardStatus = z.enum(["info", "pending", "running", "succeeded", "failed", "cancelled"]);
export type AgentCardStatus = z.infer<typeof AgentCardStatus>;

export const AgentCardField = z.object({
  label: z.string().trim().min(1).max(60),
  value: z.string().trim().min(1).max(500),
});
export type AgentCardField = z.infer<typeof AgentCardField>;

const ActionLabel = z.string().trim().min(1).max(40);

/** Phase 07.6 (R1): a notice line under a platform card's title ("Outside content from …"). */
export const AgentCardNotice = z.object({
  tone: z.enum(["warning", "neutral"]),
  text: z.string().trim().min(1).max(AGENT_CARD_NOTICE_MAX),
});
export type AgentCardNotice = z.infer<typeof AgentCardNotice>;

const AgentCardStatusLabel = z.string().trim().min(1).max(AGENT_CARD_STATUS_LABEL_MAX);
const AgentCardNotices = z.array(AgentCardNotice).max(AGENT_CARD_NOTICES_MAX);

export const AgentCardAction = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("open"), label: ActionLabel, target: AgentCardRoute }),
  z.object({ kind: z.literal("follow"), label: ActionLabel }),
  z.object({
    kind: z.literal("approve"),
    label: ActionLabel,
    denyLabel: ActionLabel.optional(),
    /** When present, only these people may decide (each still needs `channel.read` + `agent_card.approve`). */
    approverIds: z.array(Id).max(20).optional(),
  }),
]);
export type AgentCardAction = z.infer<typeof AgentCardAction>;

const AgentCardActions = z
  .array(AgentCardAction)
  .max(AGENT_CARD_ACTIONS_MAX)
  .refine((actions) => new Set(actions.map((a) => a.kind)).size === actions.length, {
    message: "at most one action of each kind",
  });

export const AgentCardDecision = z.object({
  outcome: z.enum(["approved", "denied"]),
  by: z.object({ kind: PrincipalKind, id: Id.nullable(), displayName: z.string() }),
  at: IsoDateTime,
  /** The approver's note, shown on the decision line (Phase 07.2, UI-SPEC R4). */
  note: z.string().max(APPROVAL_NOTE_MAX).nullable().optional(),
});
export type AgentCardDecision = z.infer<typeof AgentCardDecision>;

/**
 * Phase 07.8 (UI-SPEC Surface 6, R8; T-07.8-20-03): the page a browser-action approval acts on, composed by the server
 * from the stored call: the action, the host (never a path or a query), its scheme (`secure`: the card says "Not
 * secure" for http) and whether a member's saved session is loaded. Never the element or a value: those reach only the
 * requester's exact card fields and the review. Every reader of the card may read it (the summary title names the
 * action and the host already).
 */
export const AgentCardBrowserAction = z.object({
  action: z.enum(["click", "type", "select", "press", "scroll", "open", "publish"]),
  host: BrowserHost,
  secure: z.boolean(),
  signedIn: z.boolean(),
});
export type AgentCardBrowserAction = z.infer<typeof AgentCardBrowserAction>;

/** A platform-owned card's link to its approval request (Phase 07.2, D-05, UI-SPEC R6). */
export const AgentCardApprovalLink = z.object({
  /** A bound account is named only in the requester’s exact REST view, never in the card event. */
  account: ToolCallAccountFact.optional(),
  privateReview: z.literal(true).optional(),
  id: Id,
  actionHash: ActionHash,
  status: ApprovalRequestStatus,
  /** The human the agent acted for (a personal-scope proposal is theirs to decide). */
  requestedForUserId: Id.nullable(),
  /** Server-composed warnings, e.g. the taint line. */
  warnings: z.array(z.string().max(200)).max(3),
  /**
   * Why an approved request failed to apply (the kind's code, e.g. `stale_base`), null otherwise; the card says it in
   * words (07.2-17, UI-SPEC Copywriting › failed reasons). Optional: absent on snapshots from before it existed.
   */
  resultCode: z.string().max(64).nullable().optional(),
  // Phase 07.5 (UI-SPEC R6, R7, R9): all optional, composed by the server, so 07.2 links still parse.
  /** The approval's kind, so the card picks its labels (`tool.call`: Approved / Used / Not used). */
  kind: ApprovalKindId.optional(),
  /**
   * `exact`: the action's values are in the card (a DM whose single human is the requester, or a Work Zone card);
   * `summary`: title, tool and source only, no approve action; `review_only`: values were cut, decide on the review.
   */
  display: z.enum(["exact", "summary", "review_only"]).optional(),
  /** When a pending request expires (the card's timer). */
  expiresAt: IsoDateTime.optional(),
  /**
   * A grant's use window end (`decided_at + 15 min`); "Not used" is derived from `approved` and `useBy < now`. A Work
   * Zone start waiting for the device's owner (ADR-0154): until when they can allow it.
   */
  useBy: IsoDateTime.nullable().optional(),
  /** When the grant was consumed at dispatch ("Used"). */
  usedAt: IsoDateTime.nullable().optional(),
  /** The approver label ("Waiting for a lead of Sales"); the device's owner while a Work Zone start waits for them. */
  waitingFor: z.string().max(200).nullable().optional(),
  /** How many of the card's leading fields are the ACTION section (the rest are the values). */
  actionFields: z.number().int().min(0).max(3).optional(),
  /** Work Zone proposals: the device, so the card shows its live state (R9). */
  deviceId: Id.nullable().optional(),
  /** Where the result lives once applied (a started session: `/work-zone/<id>`). */
  resultRoute: AgentCardRoute.nullable().optional(),
  /** Why Start is not possible right now (Work Zone proposals). */
  blocked: WorkZoneStartBlock.nullable().optional(),
  /** Phase 07.8: a browser action's page (`ocw_browser_act` / D-13 `ocw_browser_open`); absent on every other card. */
  browser: AgentCardBrowserAction.nullable().optional(),
  /**
   * Phase 07.6 (R5): an automation proposal the person created from the editor with their own changes, so the card reads
   * "Created with changes" (`automation.create` only; absent on every other card).
   */
  edited: z.boolean().optional(),
  /** ADR-0150: the requester's own message that approved it in the chat; the card is then a quiet receipt. */
  consent: ApprovalConsent.optional(),
});
export type AgentCardApprovalLink = z.infer<typeof AgentCardApprovalLink>;

/**
 * A platform-owned sign-in card's link to its browser context (Phase 07.8, D-08, UI-SPEC R1, Surface 2). Composed by the
 * server from the context; the bot supplied only the reason. Updated in place as the sign-in moves on.
 */
export const AgentCardBrowserSignInLink = z.object({
  contextId: Id,
  host: BrowserHost,
  secure: z.boolean(),
  /** The member who may sign in (the turn's requester). */
  requesterId: Id,
  status: BrowserSignInStatus,
  /** When a waiting card expires (the context is held until then, R9). */
  expiresAt: IsoDateTime,
  /** Until when the sealed session lasts, once signed in. */
  sessionExpiresAt: IsoDateTime.nullable(),
  /** Why a `stopped` card stopped (the live view's ended reasons). */
  stopReason: BrowserEndReason.nullable(),
  /**
   * 07.8-26 (additive): the requester's display name, so every reader's card says "Only {person} can sign in here." and
   * "{person} signed in." (the same for every reader, no viewer field).
   */
  requesterName: z.string().max(200).optional(),
  /** 07.8-26 (additive): when the sign-in was decided (signed in, skipped, expired, stopped): "Signed in by … · {time}". */
  decidedAt: IsoDateTime.nullable().optional(),
  /**
   * ADR-0152 (additive): the step the page is at, so the requester's card fetches it (`BrowserSignInView`). Its kind only:
   * the site's words and the fields never travel in a card.
   */
  step: z
    .strictObject({ no: z.number().int().positive(), kind: BrowserSignInStepKind })
    .nullable()
    .optional(),
  /** ADR-0188 (additive): ended without a proof that they are in, or refused by the site. */
  note: BrowserSignInEndNote.nullable().optional(),
});
export type AgentCardBrowserSignInLink = z.infer<typeof AgentCardBrowserSignInLink>;

/** Phase 07.19 (D-39): a pay-run period, `YYYY-MM` (local to the card link so this file keeps its import list). */
const HrCardPeriod = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);

/** Phase 07.19: the most rows one `hr` card lists (one route step: its funding rows and its payouts). */
export const AGENT_CARD_HR_ROWS_MAX = 60;

/**
 * Phase 07.19 (D-39, PD-23): one row of a platform `hr` card, a funding leg or a payout. `waiting` rows wait for an
 * earlier step and have no mark request yet (`approvalId` and `actionHash` null); every other row names its
 * `hr.funding_mark` / `hr.payout_mark` request, so a row's button posts the existing approval decision with that hash.
 */
export const AgentCardHrRow = z.object({
  kind: z.enum(["funding_send", "funding_receive", "payout"]),
  id: Id,
  label: z.string().trim().min(1).max(160),
  /** Server-formatted ("1,540.00 EUR"); never parsed by a client. */
  amountText: z.string().trim().min(1).max(80),
  status: z.enum(["waiting", "pending", "done", "problem", "void"]),
  approvalId: Id.nullable(),
  actionHash: ActionHash.nullable(),
});
export type AgentCardHrRow = z.infer<typeof AgentCardHrRow>;

/**
 * Phase 07.19 (D-39, PD-23): the pay-run step an `hr` card mirrors, composed by the server from the HR tables for every
 * reader, never by an agent. `canMark` is filled per viewer by chat (false on realtime events); the decision route
 * re-checks it. `panelRoute` is the card's Open in panel target (`/hr/month?period=...`).
 */
export const AgentCardHrLink = z.object({
  monthId: Id,
  period: HrCardPeriod,
  routeName: z.string().trim().min(1).max(80),
  rows: z.array(AgentCardHrRow).max(AGENT_CARD_HR_ROWS_MAX),
  done: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  canMark: z.boolean(),
  panelRoute: AgentCardRoute,
});
export type AgentCardHrLink = z.infer<typeof AgentCardHrLink>;

// ---------------------------------------------------------------- 07.26 per-viewer views (D-06, D-25, D-26, D-33)

/** 07.26 (D-06, UI-SPEC § 2): a profile card's state. */
export const PROFILE_CARD_STATES = ["pending", "saved", "not_saved", "expired", "stale", "blocked"] as const;
export const ProfileCardState = z.enum(PROFILE_CARD_STATES);
export type ProfileCardState = z.infer<typeof ProfileCardState>;

/**
 * 07.26 (D-06, D-07, UI-SPEC § 2): why a profile cannot be saved as it is: a secret in one section (which section and
 * which lines) or the size (bytes). Strict, and never the text itself.
 */
export const AgentCardProfileRefusal = z.union([
  z.strictObject({
    kind: z.literal("secret"),
    section: ProfileSectionKey,
    lines: z.array(z.number().int().min(1)).min(1).max(50),
  }),
  z.strictObject({ kind: z.literal("size"), bytes: z.number().int().nonnegative() }),
]);
export type AgentCardProfileRefusal = z.infer<typeof AgentCardProfileRefusal>;

/**
 * 07.26 (D-06, D-07): the profile card as its reader sees it, composed by the API from the `memory.profile` approval:
 * the proposed sections, the name the agent asked for, the state, whether the proposing turn read outside content, the
 * refusal, the `PROFILE.md` version it was written against (null = none yet), when it expires and who decided.
 */
export const AgentCardProfileView = z
  .strictObject({
    /** Set only on the owner's projection of an authorized, single-section review. */
    origin: z.literal("memory_review").optional(),
    sections: ProfileSections,
    agentName: z.string().min(1).max(40).nullable(),
    state: ProfileCardState,
    tainted: z.boolean(),
    refusal: AgentCardProfileRefusal.optional(),
    baseVersion: z.number().int().min(1).nullable(),
    expiresAt: IsoDateTime,
    decided: z
      .strictObject({ by: z.string().min(1).max(200), at: IsoDateTime, edited: z.boolean() })
      .optional(),
  })
  .refine(
    (v) =>
      !v.origin ||
      (!v.tainted &&
        v.agentName === null &&
        Boolean(v.sections.howToTalkToYou) &&
        Object.keys(v.sections).length === 1),
  );
export type AgentCardProfileView = z.infer<typeof AgentCardProfileView>;

/**
 * 07.26 (D-25, D-26): one connector the offer card shows: from the organization catalog, the curated OCW directory, the
 * official MCP registry or a REST API with a key. `description` and `repository` are the publisher's text, shown to the
 * person as plain text and never given to the model; `checked` = reviewed by OCW (a directory entry).
 */
export const ConnectorOfferCandidate = z.strictObject({
  source: z.enum(["catalog", "directory", "registry", "key"]),
  name: z.string().min(1).max(120),
  description: z.string().max(500).nullable(),
  host: z.string().min(1).max(253),
  auth: z.enum(["oauth", "key", "none", "unknown"]),
  docsUrl: z
    .url({ protocol: /^https$/u })
    .max(2048)
    .optional(),
  repository: z.string().max(500).optional(),
  checked: z.boolean(),
});
export type ConnectorOfferCandidate = z.infer<typeof ConnectorOfferCandidate>;

/** 07.26 (D-25, D-27, UI-SPEC § 6): a connector offer card's state. */
export const CONNECTOR_OFFER_STATES = [
  "ready",
  "proposed",
  "approved",
  "not_approved",
  "expired",
  "added",
  "key_added",
  "read_only",
] as const;
export const ConnectorOfferState = z.enum(CONNECTOR_OFFER_STATES);
export type ConnectorOfferState = z.infer<typeof ConnectorOfferState>;

/**
 * 07.26 (D-25, D-27, UI-SPEC § 6): the connector offer card as its reader sees it: Propose to the admin (`propose`),
 * Add to the organization (`add`, for an admin) or Add a key (`key`), the candidates and the selected one, the proposal
 * once sent, and the asker's display name for the read-only line "Only {asker} can propose this from here.".
 */
export const AgentCardConnectorOffer = z
  .strictObject({
    serviceName: z.string().min(1).max(80),
    variant: z.enum(["propose", "add", "key"]),
    candidates: z.array(ConnectorOfferCandidate).max(20),
    selectedIndex: z.number().int().nonnegative().nullable(),
    state: ConnectorOfferState,
    reason: z.string().max(280).optional(),
    key: z.strictObject({ label: z.string().min(1).max(80), botAllowed: z.boolean() }).optional(),
    proposalId: Id.optional(),
    askerName: z.string().min(1).max(120).nullable(),
  })
  .superRefine((value, ctx) => {
    if (value.selectedIndex !== null && value.selectedIndex >= value.candidates.length) {
      ctx.addIssue({ code: "custom", path: ["selectedIndex"], message: "out of range" });
    }
  });
export type AgentCardConnectorOffer = z.infer<typeof AgentCardConnectorOffer>;

/**
 * 07.26 (D-33): the Set up ‹service› for ‹bot› card as its reader sees it: the catalog server, how it signs in, how many
 * tools it has, whether the bot uses no account yet (`not_set_up`), a fixed account (`fixed`) or each member's own
 * (`member`), and whether this reader may set it up.
 */
export const AgentCardConnectorSetup = z.strictObject({
  agentId: Id,
  serverId: Id,
  serverName: z.string().min(1).max(120),
  host: z.string().min(1).max(253),
  authLabel: z.string().min(1).max(80),
  toolCount: z.number().int().nonnegative(),
  state: z.enum(["not_set_up", "fixed", "member"]),
  canSetUp: z.boolean(),
});
export type AgentCardConnectorSetup = z.infer<typeof AgentCardConnectorSetup>;

/** 07.45 (D-25): one suggestion's live state for its reader. */
export const SKILL_SUGGESTION_STATES = ["installable", "installed", "dismissed", "gone"] as const;
export type SkillSuggestionState = (typeof SKILL_SUGGESTION_STATES)[number];

/** 07.45 (D-25): an item's stable key on its card: `s:<skill id>` or `p:<pack id>`. */
export const SkillSuggestionItemKey = z.union([
  z.string().regex(/^s:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
  z.string().regex(/^p:[a-z0-9][a-z0-9-]{0,63}$/),
]);
export type SkillSuggestionItemKey = z.infer<typeof SkillSuggestionItemKey>;

const SkillSuggestionItemBase = {
  title: z.string().min(1).max(STORE_SKILL_LIMITS.titleMax),
  description: z.string().max(STORE_SKILL_LIMITS.descriptionMax),
  /** The agent's one line (D-32), shown as plain text. */
  reason: z.string().max(SKILL_FIND_LIMITS.reasonChars),
  state: z.enum(SKILL_SUGGESTION_STATES),
};

/**
 * 07.45 (D-25): the `skill_suggestion` card as its reader sees it, composed per viewer by the API (the 07.26 card view
 * registry), never by an agent: each item's live state for this reader (installed when in her effective set, dismissed
 * when she put it aside, gone when archived or unreadable, else installable) and whether she is the asker, the only
 * person who may act on it.
 */
export const AgentCardSkillSuggestion = z.strictObject({
  askerId: Id,
  items: z
    .array(
      z.discriminatedUnion("kind", [
        z.strictObject({
          itemKey: z.string().regex(/^s:/).pipe(SkillSuggestionItemKey),
          kind: z.literal("skill"),
          ...SkillSuggestionItemBase,
          skillId: Id,
        }),
        z.strictObject({
          itemKey: z.string().regex(/^p:/).pipe(SkillSuggestionItemKey),
          kind: z.literal("pack"),
          ...SkillSuggestionItemBase,
          packId: SkillPackId,
          skillCount: z.number().int().nonnegative(),
        }),
      ]),
    )
    .max(SKILL_FIND_LIMITS.cardItems),
  viewerIsAsker: z.boolean(),
});
export type AgentCardSkillSuggestion = z.infer<typeof AgentCardSkillSuggestion>;

/** 07.45 (D-25): `POST /api/v1/cards/:messageId/skill-suggestion`'s body: the item and the act, nothing else. */
export const SkillSuggestionActionRequest = z.strictObject({
  itemKey: SkillSuggestionItemKey,
  action: z.enum(["install", "dismiss"]),
});
export type SkillSuggestionActionRequest = z.infer<typeof SkillSuggestionActionRequest>;

/** The decision's answer: the item's state now and, for an install, the skill ids it installed. */
export const SkillSuggestionActionResponse = z.strictObject({
  itemKey: SkillSuggestionItemKey,
  state: z.enum(SKILL_SUGGESTION_STATES),
  installedSkillIds: z.array(Id).max(STORE_SKILL_LIMITS.installs),
});
export type SkillSuggestionActionResponse = z.infer<typeof SkillSuggestionActionResponse>;

/** Phase 34 (D-05): the live states of the `whatsapp` card, in the order the member meets them. */
export const WHATSAPP_CARD_STATES = [
  "offer",
  "linking",
  "choosing",
  "syncing",
  "done",
  "declined",
  "failed",
  "off",
] as const;
export type WhatsAppCardState = (typeof WHATSAPP_CARD_STATES)[number];

/**
 * Phase 34 (D-03, D-05): the `whatsapp` card as its owner sees it, composed by the API (the 07.26 card view registry),
 * never by an agent: the state, the chats the agent suggested (opaque refs, at most 500 = `WHATSAPP_LIMITS.scopeChatsMax`)
 * and the history summary in counts. Strict: never a QR, a JID, a phone number or message text.
 */
export const WhatsAppCardView = z.strictObject({
  state: z.enum(WHATSAPP_CARD_STATES),
  suggested: z.array(z.uuid()).max(500).optional(),
  history: z
    .strictObject({
      chats: z.number().int().nonnegative(),
      messages: z.number().int().nonnegative(),
      days: z.number().int().min(0).max(30),
    })
    .optional(),
});
export type WhatsAppCardView = z.infer<typeof WhatsAppCardView>;

/** These references only come from GET /cards/:id. A changed release requires
 * a deliberate inspection before the viewer can open its replacement. */
export const MiniAppDraftCardView = z.strictObject({ appId: Id, versionId: Id });
export type MiniAppDraftCardView = z.infer<typeof MiniAppDraftCardView>;
export const MiniAppCardView = z.discriminatedUnion("state", [
  z.strictObject({ appId: Id, releaseId: Id, state: z.literal("current"), form: z.boolean() }),
  z.strictObject({ appId: Id, releaseId: Id, state: z.literal("changed") }),
]);
export type MiniAppCardView = z.infer<typeof MiniAppCardView>;

/** Neutral marker alongside the ordinary message in a shared stream event. */
export const WorkCardInvalidation = z.strictObject({ messageId: Id });
export type WorkCardInvalidation = z.infer<typeof WorkCardInvalidation>;

const WorkCardIdentity = {
  initiatorId: Id,
  sessionId: Id,
  generation: Id,
};

/** Only for a current viewer of a platform notice and the referenced resource.
 * The underlying row is a system message. No agent owns or updates this card. */
export const WorkCardProjection = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("launch"), ...WorkCardIdentity }),
  z.strictObject({
    kind: z.literal("result"),
    ...WorkCardIdentity,
    artifactId: Id,
    artifactVersion: z.number().int().positive(),
  }),
]);
export type WorkCardProjection = z.infer<typeof WorkCardProjection>;

const CardShape = z.object({
  kind: AgentCardKind,
  title: z.string().trim().min(1).max(AGENT_CARD_TITLE_MAX),
  fields: z.array(AgentCardField).max(AGENT_CARD_FIELDS_MAX),
  status: AgentCardStatus,
  actions: AgentCardActions,
  /** Optimistic concurrency: only the posting agent updates a card, naming the version it saw. */
  version: z.number().int().positive(),
  decision: AgentCardDecision.nullable(),
  updatedAt: IsoDateTime,
  /** Viewer-specific (REST snapshots only, never on realtime events). */
  following: z.boolean().optional(),
  /**
   * Viewer-specific: what the viewer may do on this card. `sign_in` (Phase 07.8): the viewer is the requester of a
   * `browser` card and may open the live view to sign in. `stop` (Phase 07.17.1.1.2, PD-12): the viewer may stop this
   * `task` card's task (the person it runs for, a moderator of the channel or a manager of the bot).
   */
  viewerCanReview: z.literal(true).optional(),
  viewerCan: z.array(z.enum(["follow", "decide", "sign_in", "stop", "transfer"])).optional(),
  /**
   * Phase 07.2 (D-08): composed by the server, never by an agent (an agent PATCH is refused), so a model cannot
   * rewrite findings or reader counts. Absent on older cards.
   */
  platformOwned: z.boolean().optional(),
  workCard: WorkCardProjection.optional(),
  /** The approval this card mirrors; deciding the card decides the approval (D-05). */
  approval: AgentCardApprovalLink.nullable().optional(),
  /** Phase 07.8: the sign-in this `browser` card mirrors. Absent on every other card. */
  browserSignIn: AgentCardBrowserSignInLink.nullable().optional(),
  /**
   * Phase 07.17.1.1.2 (D-05, PD-11): the task this `task` card mirrors, composed by the server from the task row for
   * every reader, never by the bot. Absent on every other card.
   */
  task: AgentCardTaskLink.nullable().optional(),
  research: AgentCardResearch.optional(),
  /** Phase 07.19 (D-39, PD-23): the pay-run step this `hr` card mirrors. Absent on every other card. */
  hr: AgentCardHrLink.nullable().optional(),
  /**
   * Phase 07.24 (D-10, D-11): the question this `question` card mirrors, as the reader sees it (`canAnswer` only for the
   * asked person while it is pending; false on realtime events). Absent on every other card.
   */
  question: QuestionView.nullable().optional(),
  /**
   * Phase 07.26 (D-06): the `profile` card's view, composed per viewer by the API (plan 07's card view registry), never
   * by an agent; absent on every other card.
   */
  profile: AgentCardProfileView.nullable().optional(),
  /**
   * Phase 07.26 (D-25): the `connector_offer` card's view, composed per viewer by the API (plan 07's card view
   * registry), never by an agent; absent on every other card.
   */
  connectorOffer: AgentCardConnectorOffer.nullable().optional(),
  /**
   * Phase 07.26 (D-33): the `connector_setup` card's view, composed per viewer by the API (plan 07's card view
   * registry), never by an agent; absent on every other card.
   */
  connectorSetup: AgentCardConnectorSetup.nullable().optional(),
  /**
   * Phase 07.27 (D-11): the `skill_draft` card's view, composed per viewer by the API (the 07.26 card view registry)
   * for the person the draft was made for, never by an agent; null for every other reader, absent on every other card.
   */
  skillDraft: SkillDraftCardView.nullable().optional(),
  miniAppDraft: MiniAppDraftCardView.optional(),
  miniApp: MiniAppCardView.optional(),
  workProject: WorkProjectCardView.optional(),
  workProjectUpdate: WorkProjectUpdateCardView.optional(),
  /** Owner projection for an authorized review proposal. Never accepted from the agent. */
  automationReview: AutomationDraftView.nullable().optional(),
  /**
   * Phase 07.41 (D-03): the `connect` card's view, composed per viewer by the API (the 07.26 card view registry), never
   * by an agent: the asker gets the widget's full state, every other reader the reader view. Absent on every other card.
   */
  connect: ConnectCardView.nullable().optional(),
  /**
   * Phase 07.45 (D-25): the `skill_suggestion` card's view, composed per viewer by the API (the 07.26 card view
   * registry), never by an agent; absent on every other card.
   */
  skillSuggestion: AgentCardSkillSuggestion.nullable().optional(),
  /** ADR-0185: the `computer` card's view for its owner, composed by the API; null for anyone else. */
  computer: ComputerCardView.nullable().optional(),
  /** ADR-0151: the `person_request` card's view for its recipient, composed by the API; null for anyone else. */
  personRequest: PersonRequestCardView.nullable().optional(),
  /** ADR-0151: the `person_trust` receipt's view for its owner, composed by the API; null for anyone else. */
  personTrust: PersonTrustCardView.nullable().optional(),
  /**
   * Phase 34 (D-03, D-05): the `whatsapp` card's view, composed for its owner by the API (the 07.26 card view
   * registry), never by an agent; absent on every other card.
   */
  whatsapp: WhatsAppCardView.nullable().optional(),
  /**
   * Phase 34 (D-03, UI-SPEC § 6): the `whatsapp.send` card's draft, composed for its owner by the API (the card view
   * registry), never by an agent; absent on every other card and for every other reader.
   */
  whatsappSend: WhatsAppSendCardView.nullable().optional(),
  /**
   * Phase 07.6 (R1, P-12): the pill's word instead of the generic status label, and up to three notices. Honoured by the
   * API only for platform-owned cards (set through `updatePlatformCard`); absent on older cards, which render as before.
   */
  statusLabel: AgentCardStatusLabel.optional(),
  notices: AgentCardNotices.optional(),
});
export const AgentCard = CardShape.refine(
  (card) =>
    !card.workCard ||
    (card.platformOwned === true &&
      card.kind === (card.workCard.kind === "launch" ? "work_zone" : "artifact") &&
      card.decision === null &&
      card.actions.every(
        (action) => action.kind === "open" || (card.workCard?.kind === "launch" && action.kind === "follow"),
      ) &&
      !card.approval &&
      !card.viewerCanReview &&
      (card.viewerCan ?? []).every((grant) => grant === "follow" && card.workCard?.kind === "launch")),
);
export type AgentCard = z.infer<typeof AgentCard>;

/**
 * What an agent posts; `summary` becomes the plain-text message body (search and notifications keep working). A
 * `browser` (sign-in) card is platform-owned (Phase 07.8, UI-SPEC R1), and so are a `task` card (Phase 07.17.1.1.2,
 * D-05), an `hr` card (Phase 07.19, D-39), a `question` card (Phase 07.24, D-10), the `profile`, `connector_offer`
 * and `connector_setup` cards (Phase 07.26, D-34, D-55) and the `skill_draft` card (Phase 07.27, D-11, D-47): never an
 * agent's, so none is a postable kind. The per-viewer
 * views (`profile`, `connectorOffer`, `connectorSetup`, …) are not input fields: this non-strict object strips them.
 */
/** Every platform-owned card kind (07.26 D-55): never an agent's own, refused at the contract and again on insert. */
export const PLATFORM_OWNED_CARD_KINDS = [
  "browser",
  "task",
  "hr",
  "question",
  "computer",
  "profile",
  "connector_offer",
  "connector_setup",
  // 07.27 (D-11, D-47): a drafted skill's card.
  "skill_draft",
  "work_project",
  "work_project_update",
  "mini_app_draft",
  "mini_app",
  // 07.41 (D-03): the connect card.
  "connect",
  // 07.45 (D-25): the skill suggestion card.
  "skill_suggestion",
  // Phase 34 (D-03, D-05): the personal WhatsApp card.
  "whatsapp",
  // ADR-0151: a colleague's request.
  "person_request",
  "person_trust",
] as const satisfies readonly AgentCardKind[];

export const AgentCardInput = CardShape.pick({
  kind: true,
  title: true,
  fields: true,
  status: true,
  actions: true,
}).extend({
  // 07.26 D-55: every platform-owned kind (07.26 added "profile", "connector_offer", "connector_setup"; 07.27 added
  // "skill_draft").
  kind: AgentCardKind.exclude(PLATFORM_OWNED_CARD_KINDS),
  summary: z.string().trim().min(1).max(AGENT_CARD_SUMMARY_MAX),
  /** Phase 07.6 (R1, P-12): stored only with `cardPlatformOwned: true`; an agent's values are not honoured. */
  statusLabel: AgentCardStatusLabel.optional(),
  notices: AgentCardNotices.optional(),
});
export type AgentCardInput = z.infer<typeof AgentCardInput>;

/**
 * Phase 07.24 (D-10, D-11): the stored payload of a `question` card, the question's stable id only. The question, its
 * options and its answer live in the question record; the per-viewer view of a card is composed by the API.
 */
export const QuestionCardPayload = z.strictObject({ questionId: Id });
export type QuestionCardPayload = z.infer<typeof QuestionCardPayload>;

export const AgentCardPatch = z
  .object({
    expectedVersion: z.number().int().positive(),
    status: AgentCardStatus.optional(),
    title: AgentCard.shape.title.optional(),
    fields: AgentCard.shape.fields.optional(),
    summary: AgentCardInput.shape.summary.optional(),
  })
  .refine(
    (p) =>
      p.status !== undefined || p.title !== undefined || p.fields !== undefined || p.summary !== undefined,
    { message: "nothing to update" },
  );
export type AgentCardPatch = z.infer<typeof AgentCardPatch>;

export const AgentCardDecisionRequest = z
  .object({
    outcome: z.enum(["approved", "denied"]),
    /** Required by the server when the card mirrors an approval: the hash the decider was shown (Phase 07.2). */
    actionHash: ActionHash.optional(),
    note: ApprovalNote.optional(),
    scope: ApprovalScope.optional(),
  })
  .refine((v) => !v.scope || v.scope === "once" || (v.outcome === "approved" && !!v.actionHash), {
    message: "Reusable consent needs an approved action hash",
  });
export type AgentCardDecisionRequest = z.infer<typeof AgentCardDecisionRequest>;

export const AgentCardParams = z.object({ messageId: Id });
export type AgentCardParams = z.infer<typeof AgentCardParams>;
