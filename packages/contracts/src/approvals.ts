import { z } from "zod";
import { AdaptiveReview } from "./adaptive-review";
import { AgentCardRoute } from "./agent-card-route";
import { ApprovalScope, ApprovalSubagent, ReusableScopes, ShadowPrediction } from "./approval-consent";
import { AutomationDraftView } from "./automations";
import { Id, IsoDateTime } from "./common";
import { DELEGATE_KIND, DelegationReview } from "./delegation";
import { MemoryProposalView } from "./memory";
import { PersonalSendView } from "./personal-whatsapp";
import { QuorumProgress } from "./quorum";
import { RuntimeId } from "./session-events";
import { ApprovalOrigin, ToolCallApprovalView } from "./tool-approvals";
import { WORK_ZONE_CHANGE_KIND, WorkZoneChangeText, WorkZoneProposalView } from "./work-zone-proposals";

/**
 * Approve-and-apply (Phase 07.2, D-05, D-08, ADR-0023): a generic approval a person decides and the server applies
 * (`server_apply`) or that grants exactly one action (`grant`, Phase 07.5). Every decision names the hash of the exact
 * action the approver was shown; the server recomputes it and refuses a mismatch (`approval_action_changed`).
 * Never imports `chat.ts` or `agent-cards.ts` (agent-cards imports this file); imports `automations.ts` (a leaf) and the 07.5 view files
 * (`tool-approvals.ts`, `work-zone-proposals.ts`), which never import it.
 */

/**
 * `expired` is derived: a pending request past `expiresAt` reads as expired. Named `ApprovalRequestStatus` (like the
 * `approval_requests` table) because `ApprovalStatus` is the Work Zone approval status in `work-session.ts`.
 */
export const ApprovalRequestStatus = z.enum([
  "pending",
  "approved",
  "denied",
  "applied",
  "failed",
  "expired",
]);
export type ApprovalRequestStatus = z.infer<typeof ApprovalRequestStatus>;

/** `server_apply`: the server applies the action in the decision transaction. `grant`: one later use (07.5). */
export const ApprovalMode = z.enum(["server_apply", "grant"]);
export type ApprovalMode = z.infer<typeof ApprovalMode>;

/** An open set of dotted kind ids (`memory.write`, `tool.call`, …); the API's registry decides which exist. */
export const ApprovalKindId = z.string().regex(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/);
export type ApprovalKindId = z.infer<typeof ApprovalKindId>;

/**
 * The kinds known so far. Append-only: later phases add theirs (07.5 tool calls, 07.6 automations) and never rename
 * one. A kind without a dedicated view uses the generic `fields` view. 07.26: `memory.profile` (D-06: the profile card,
 * the agent's owner decides alone; registered by the memory module) and `connector.add` (D-28: a member's connector
 * proposal, approvers hold `mcp.manage`; registered by the connectors module). 07.27 (D-11, D-45): `skill.save` (the
 * asker's Save of a skill an agent drafted; registered by the skills module) and `skill.publish` (a publish or promote
 * review; deciders hold `skill.publish` on the target). 07.42 (ADR-0117 §4): `work_connector.call` (one connector call of
 * a Work Zone prompt; the prompt's author or the people a tool rule names decide; registered by work-connectors).
 */
export const MINI_APP_APPROVAL_KINDS = [
  "mini_app.publish",
  "mini_app.migration",
  "mini_app.recovery",
  "mini_app.public",
] as const;

/** ADR-0161: applies the settings change a person's agent proposed. Its review shows every value before and after. */
export const SETTINGS_CHANGE_KIND = "settings.change";

/** ADR-0173: the owner's agent proposes to share a mini app; an administrator lets an owner share one with everybody. */
export const APP_SHARE_KIND = "app.share";
export const APP_COMPANY_KIND = "app.company";

/** ADR-0145, ADR-0189: one message from a member's own WhatsApp, decided by the member alone, on the card or in words. */
export const WHATSAPP_SEND_KIND = "whatsapp.send";

/** The full action inbox is one fixed filter, shared by the page and its nav badge. */
export const ACTION_APPROVAL_KINDS = [
  "tool.call",
  "work_zone.start",
  DELEGATE_KIND,
  ...MINI_APP_APPROVAL_KINDS,
  "work_connector.call",
  WORK_ZONE_CHANGE_KIND,
  // Phase 34 (D-03): a send to the member's own WhatsApp, approved by that member.
  "whatsapp.send",
  SETTINGS_CHANGE_KIND,
  APP_SHARE_KIND,
  APP_COMPANY_KIND,
] as const;
export const KNOWN_APPROVAL_KINDS = [
  "memory.write",
  "tool.call",
  "work_zone.start",
  "memory.profile",
  "connector.add",
  "skill.save",
  "skill.publish",
  "work_project.create",
  "work_project.update",
  ...MINI_APP_APPROVAL_KINDS,
  DELEGATE_KIND,
  "work_connector.call",
  WORK_ZONE_CHANGE_KIND,
  "whatsapp.send",
  SETTINGS_CHANGE_KIND,
  APP_SHARE_KIND,
  APP_COMPANY_KIND,
] as const;
export type KnownApprovalKind = (typeof KNOWN_APPROVAL_KINDS)[number];

/** SHA-256 of the kind's fixed-order action tuple, lowercase hex. */
export const ActionHash = z.string().regex(/^[0-9a-f]{64}$/);
export type ActionHash = z.infer<typeof ActionHash>;

export const APPROVAL_NOTE_MAX = 280;

/** Plain text: line breaks and tabs are fine, other control characters are refused. */
const NO_CONTROL = /^[^\p{Cc}]*$/u;
const plainText = (s: string) => NO_CONTROL.test(s.replace(/[\n\t]/g, ""));

/** The approver's optional note, shown on the decision line and in the bot's card-action turn (UI-SPEC R4). */
export const ApprovalNote = z
  .string()
  .trim()
  .min(1)
  .max(APPROVAL_NOTE_MAX)
  .refine(plainText, { message: "must be plain text" });
export type ApprovalNote = z.infer<typeof ApprovalNote>;

/** `POST /api/v1/approvals/:id/decision`. */
export const ApprovalDecisionRequest = z
  .object({
    outcome: z.enum(["approved", "denied"]),
    /** The hash the approver was shown; a mismatch is 409 `approval_action_changed`. */
    actionHash: ActionHash,
    note: ApprovalNote.optional(),
    scope: ApprovalScope.optional(),
  })
  .refine((v) => v.outcome === "approved" || !v.scope || v.scope === "once", {
    message: "A denial cannot carry a grant",
  });
export type ApprovalDecisionRequest = z.infer<typeof ApprovalDecisionRequest>;

/** A short chip of an inbox row ("IBAN", "Used web content"): `warning` reads amber, `neutral` outlined. */
export const ApprovalTag = z.object({
  label: z.string().trim().min(1).max(40),
  tone: z.enum(["warning", "neutral"]),
});
export type ApprovalTag = z.infer<typeof ApprovalTag>;

/**
 * What an inbox row shows without opening the request (07.2-13, D-08): composed by the kind on the server from the
 * stored action, plain text only (never Markdown). Visible exactly to whoever may see the request itself.
 */
export const ApprovalHeadline = z.object({
  /** Only the owning review page offers a decision. Never expose a draft name or capability in a list. */
  miniAppReview: z
    .strictObject({ appId: Id, previewId: Id, canWithdraw: z.literal(true).optional() })
    .optional(),
  /** "Append to clients/acme.md". */
  title: z.string().trim().min(1).max(200),
  /** Where it applies ("Ventas · Team", "You & Scout · Private"); null when the target is gone. */
  context: z.string().max(120).nullable(),
  /** Who asked ("Scout for Sam Lee"). */
  requester: z.string().max(200),
  tags: z.array(ApprovalTag).max(8),
  /**
   * The page that shows and decides it, for a kind whose review has no decision of its own (HR's). Only for a viewer who
   * may open that page: absent, there is nothing to link.
   */
  open: z.strictObject({ label: z.string().trim().min(1).max(40), target: AgentCardRoute }).optional(),
  // Phase 07.5 (UI-SPEC Surface 2 rows): optional, so 07.2 headlines still parse.
  /** The bot that asked (row avatar). */
  agent: z
    .object({ id: Id, displayName: z.string().max(200) })
    .nullable()
    .optional(),
  /** Where it was asked ("# ops", "DM"). */
  origin: ApprovalOrigin.nullable().optional(),
  /** Row chips: the action's source, the Work Zone device with its state, outside content. */
  chips: z
    .array(
      z.object({
        kind: z.enum(["source", "device", "tainted"]),
        label: z.string().trim().min(1).max(80),
        icon: z.enum(["plug", "globe", "package"]).optional(),
        state: z.enum(["online", "offline"]).optional(),
      }),
    )
    .max(3)
    .optional(),
  /** An approved grant's use window end (`tool.call`). */
  useBy: IsoDateTime.nullable().optional(),
});
export type ApprovalHeadline = z.infer<typeof ApprovalHeadline>;

export const ApprovalSummary = z.object({
  quorum: QuorumProgress.optional(),
  id: Id,
  kind: ApprovalKindId,
  mode: ApprovalMode,
  status: ApprovalRequestStatus,
  actionHash: ActionHash,
  /** The agent and the human it acted for; either may be null for system requests. */
  requestedBy: z.object({ agentId: Id.nullable(), userId: Id.nullable(), displayName: z.string() }),
  createdAt: IsoDateTime,
  expiresAt: IsoDateTime,
  decidedAt: IsoDateTime.nullable(),
  decidedBy: z.object({ id: Id, displayName: z.string() }).nullable(),
  decisionNote: z.string().max(APPROVAL_NOTE_MAX).nullable(),
  /** Why an approved request failed to apply (a kind-defined code), null otherwise. */
  resultCode: z.string().max(64).nullable(),
  /** The resolver's live decision for the viewer. */
  viewerCan: z.array(z.enum(["decide"])),
  /** The kind's one-line description for lists; absent or null for kinds without one (07.2-13, 07.5-06). */
  headline: ApprovalHeadline.nullable().optional(),
  subagent: ApprovalSubagent.optional(),
  reusableScopes: ReusableScopes.optional(),
  shadow: ShadowPrediction.optional(),
  feedback: z.enum(["edited", "undone"]).optional(),
});
export type ApprovalSummary = z.infer<typeof ApprovalSummary>;

/** A label and value pair of the generic view (same bounds as an Agent Card field). */
export const ApprovalField = z.object({
  label: z.string().trim().min(1).max(60),
  value: z.string().trim().min(1).max(500),
});
export type ApprovalField = z.infer<typeof ApprovalField>;

/**
 * Phase 07.42 (`work_connector.call`): which fields of a generic view are what will be sent, set by the server alone. The
 * labels of those come from whoever asks for the action, so a label never tells them from the server's own lines.
 */
export const ApprovalSent = z.object({
  /** `fields` from this one on are sent; those before it are the server's. */
  from: z.int().min(0).max(12),
  /** A name or a value was shortened, or one was left out. `json` has all of it. */
  cut: z.boolean(),
  notices: z.object({ hiddenCharacters: z.boolean(), maskedSecret: z.boolean() }),
  /** Everything that is sent, as pretty JSON: masked, with hidden characters shown. */
  json: z.string().max(65_536),
});
export type ApprovalSent = z.infer<typeof ApprovalSent>;

/** Whether the fields show all that is sent, exactly as it is. False without the server's word for it. */
export const sentAsShown = (sent: ApprovalSent | undefined): boolean =>
  !!sent && !sent.cut && !sent.notices.hiddenCharacters && !sent.notices.maskedSecret;

/**
 * Phase 07.42-17 (`work_connector.call`): the call of a Work Zone prompt a review is about, by stable ids, for a viewer who
 * reads its session. The names of the service, the action and the account stay on that viewer's own route.
 */
export const ApprovalWorkCall = z.strictObject({
  sessionId: Id,
  promptId: Id,
  callId: Id,
  runtime: RuntimeId,
  /** Who wrote the prompt. */
  author: z.strictObject({ id: Id, name: z.string().max(200) }),
});
export type ApprovalWorkCall = z.infer<typeof ApprovalWorkCall>;

/**
 * Phase 34 (D-03, UI-SPEC § 6): the `whatsapp.send` body as its owner sees it on the card and on the review: the send
 * view plus the draft it edits (`PATCH /me/whatsapp/drafts/:id`). Composed by the API for the owner only; strict, so
 * never a chat id, a JID or a number.
 */
export const WhatsAppSendCardView = PersonalSendView.extend({ draftId: Id });
export type WhatsAppSendCardView = z.infer<typeof WhatsAppSendCardView>;

/** What the approver is shown: a kind-specific view, or the generic title-and-fields view any later kind can use. */
export const ApprovalView = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("adaptive"), review: AdaptiveReview }),
  z.strictObject({
    type: z.literal("delegation"),
    review: DelegationReview,
    // Fresh navigation permission for this viewer only. It is never stored in
    // the signed proposal or inferred from the right to review.
    canViewTarget: z.literal(true).optional(),
  }),
  z.object({ type: z.literal("memory_proposal"), proposal: MemoryProposalView }),
  z.object({
    type: z.literal("fields"),
    title: z.string().trim().min(1).max(200),
    fields: z.array(ApprovalField).max(12),
    /** Exact schedule text is shown only on the authenticated review, never truncated on the chat card. */
    automationText: z
      .strictObject({
        action: z.enum(["update", "pause", "resume", "run"]),
        current: z.string().max(4000),
        proposed: z.string().max(4000).optional(),
      })
      .optional(),
    /** ADR-0129 (`work_zone.change`): the whole text of a proposed change to a session, for its owner only. */
    sessionChange: WorkZoneChangeText.optional(),
    /** Phase 34 (`whatsapp.send`): the draft and its state, for its owner only. */
    whatsappSend: WhatsAppSendCardView.optional(),
    /** Only for a viewer who may decide it. Absent = this kind does not say which fields are sent. */
    sent: ApprovalSent.optional(),
    /** Only for a viewer who reads the session, before and after the decision. */
    call: ApprovalWorkCall.optional(),
  }),
  // Phase 07.5: exactly the call a bot asks to run once, and a Work Zone session a bot proposes.
  ToolCallApprovalView,
  WorkZoneProposalView,
  // Phase 07.6 (07.6-12): an automation a bot proposes from a conversation.
  AutomationDraftView,
]);
export type ApprovalView = z.infer<typeof ApprovalView>;

/** `GET /api/v1/approvals/:id`. */
export const ApprovalDetail = ApprovalSummary.extend({ view: ApprovalView });
export type ApprovalDetail = z.infer<typeof ApprovalDetail>;

/** `?kinds=tool.call,work_zone.start`: 1–4 kind ids, or the full action inbox as this or an older client knows it. */
export const ApprovalKindsParam = z
  .string()
  .max(600)
  .transform((v) => v.split(","))
  .pipe(z.array(ApprovalKindId).min(1).max(ACTION_APPROVAL_KINDS.length))
  // The list only grows at its end, and an installed app keeps asking with the list it was built with.
  .refine((kinds) => kinds.length <= 6 || kinds.every((kind, i) => kind === ACTION_APPROVAL_KINDS[i]));
export type ApprovalKindsParam = z.infer<typeof ApprovalKindsParam>;

/** `GET /api/v1/approvals`: what the caller may decide, or what the caller's agents asked for. */
export const ApprovalListQuery = z.object({
  role: z.enum(["decider", "requester"]),
  status: ApprovalRequestStatus.optional(),
  kind: ApprovalKindId.optional(),
  /** Phase 07.5 (UI-SPEC R1): only these kinds; combined with `kind` = the intersection; absent = all. */
  kinds: ApprovalKindsParam.optional(),
  cursor: z.string().max(200).optional(),
});
export type ApprovalListQuery = z.infer<typeof ApprovalListQuery>;

export const ApprovalList = z.object({
  items: z.array(ApprovalSummary),
  nextCursor: z.string().nullable(),
  /** Phase 07.5: pending requests matching the filters, capped at 100 (nav badges and the tab count). */
  total: z.number().int().min(0).max(100).optional(),
});
export type ApprovalList = z.infer<typeof ApprovalList>;

export const ApprovalErrorCode = z.enum([
  "approval_not_found",
  "approval_expired",
  "not_approver",
  "approval_action_changed",
  "approval_already_decided",
  "action_hash_required",
]);
export type ApprovalErrorCode = z.infer<typeof ApprovalErrorCode>;

/** `approval_request.updated`, on the deciders' and the requester's `user:<id>` streams only: ids and status. */
export const ApprovalRequestUpdatedEvent = z.object({ id: Id, status: ApprovalRequestStatus });
export type ApprovalRequestUpdatedEvent = z.infer<typeof ApprovalRequestUpdatedEvent>;
