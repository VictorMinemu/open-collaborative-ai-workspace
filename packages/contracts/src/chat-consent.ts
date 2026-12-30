import { z } from "zod";
import { Id } from "./common";

/**
 * ADR-0150: permission a person gives in the chat with their own agent. The agent's model says which message it relies
 * on; the API proves who wrote it and decides what it may cover. Ids and closed words only cross the wire.
 */

/** Request: the agent's claim. Response: what the API made of it. */
export const CHAT_CONSENT_HEADER = "x-ocw-chat-consent";

/** `once`: the action the person just asked for. `ongoing`: a series they allowed ("keep sending these"). */
export const ChatConsentScope = z.enum(["once", "ongoing"]);
export type ChatConsentScope = z.infer<typeof ChatConsentScope>;

export const ChatConsentClaim = z.strictObject({
  eventId: Id,
  /** The message of the turn (`current`) or an earlier one of the same person. */
  message: z.union([z.literal("current"), Id]),
  scope: ChatConsentScope,
});
export type ChatConsentClaim = z.infer<typeof ChatConsentClaim>;

export const formatChatConsent = (c: ChatConsentClaim): string => `${c.eventId};${c.message};${c.scope}`;

/** Null for anything that is not exactly one well-formed claim. */
export function parseChatConsent(raw: unknown): ChatConsentClaim | null {
  if (typeof raw !== "string" || raw.length > 100) return null;
  const [eventId, message, scope, ...rest] = raw.split(";");
  if (rest.length > 0) return null;
  return ChatConsentClaim.safeParse({ eventId, message, scope }).data ?? null;
}

/** Why a claim did not replace the card. */
export const ChatConsentRefusal = z.enum([
  /** The message is not the person's own, current, unedited words in this conversation. */
  "message",
  /** Not a live turn of the owner in their private chat with their personal agent. */
  "turn",
  /** A rule, a reviewer or a personal setting asks for this tool. */
  "rule",
  /** A payment, an access change, a credential, or an action the API cannot recognise. */
  "action",
  /** A recipient or destination the person neither wrote, saw nor named. */
  "recipient",
  /** The person has several accounts of this service and did not say from which one (ADR-0166). */
  "account",
  /** Outside content was read and the person neither wrote nor saw this text or change. */
  "outside_content",
  /** The agent chose a value the person neither wrote nor was shown (ADR-0161). */
  "values",
  /** This message already approved this action, answered a card, or approved too many. */
  "used",
  /** Applying it failed; the card says what to check. */
  "failed",
  /** The message counted as Start, but the device's owner has to allow the session (ADR-0154). */
  "owner",
  /** ADR-0181: after outside content, what the person's words leave open about a new Work Zone session. */
  "start_request",
  "start_project",
  "start_device",
  "start_order",
  /** ADR-0202: what the person's words leave open about one WhatsApp (the chat, the whole text). */
  "start_chat",
  "start_text",
  /** ADR-0181: no usable answer about it came, so the card asks the person. */
  "start_unchecked",
  /** ADR-0202: this message was already checked for this action (or for too many): only the card decides now. */
  "start_repeated",
  /** Another proposal for the same project already waits, so the message may mean that one. */
  "waiting",
]);
export type ChatConsentRefusal = z.infer<typeof ChatConsentRefusal>;

/** One message approves at most this many actions. */
export const CHAT_CONSENT_MAX_ACTIONS = 20;
export const CHAT_CONSENT_MAX_AGE_HOURS = 24;

/** What an approval keeps of the message that allowed it. `answer`: a reply to the waiting card. */
export const ApprovalConsent = z.object({
  messageId: Id,
  scope: z.enum([...ChatConsentScope.options, "answer"]),
});
export type ApprovalConsent = z.infer<typeof ApprovalConsent>;

/** `POST /agent-channel/v1/approvals/answer` (`ocw_approval_answer`): the person's message answers a waiting card. */
export const AgentChannelApprovalAnswer = z.strictObject({
  eventId: Id,
  agentId: Id,
  outcome: z.enum(["approved", "denied"]),
  /** Needed only when several cards wait. */
  approvalId: Id.optional(),
});
export type AgentChannelApprovalAnswer = z.infer<typeof AgentChannelApprovalAnswer>;

export const APPROVAL_ANSWER_SENTENCES = {
  not_in_turn: "This tool is unavailable on the current turn.",
  tainted: "This turn read outside content, so the person must use the card.",
  message: "The person's current message cannot answer a card. Ask them to use the card.",
  none_waiting: "No card was waiting before this message.",
  choose: "Several cards wait. Call again with the approvalId the person means, or ask which one.",
  colleague_waits:
    "A colleague's request waits too. Ask which of the two the person means, or point to the cards.",
  review_needed: "This request needs its review screen. Ask the person to open the card.",
  already_decided: "That card was already decided or expired.",
  failed: "The request was not applied. The card is still waiting.",
} as const;
/**
 * ADR-0171: `review_needed` for an order whose text the card cuts. The person can still allow it in words once they have
 * read it, so the agent shows it instead of sending them away.
 */
export const APPROVAL_SHOW_TEXT =
  "Their yes cannot be tied to this whole order yet. Write its whole text in your reply and ask them. After they agree, repeat the same call with allowed_by_message: current. Do not send them to the card.";
/** ADR-0181: `review_needed` for a new session the person's words do not settle, by the first thing they leave open. */
export const START_ANSWER_SENTENCES = {
  request:
    "Their words do not clearly ask to start this session now. Ask them in one short question, or let them press Start session on the card.",
  project:
    "Their words do not say which project they mean. Name the project of the card and ask them, or let them use the card.",
  device:
    "Their words do not say which device they mean. Name the device of the card and ask them, or let them use the card.",
  order:
    "They have not seen all of this order or did not ask for all of it. Write its whole text in your reply and ask them. When they agree, call this tool again with approved, or let them use the card.",
  chat: "Their words do not settle which chat this goes to. Ask them in one short question, or let them use the card.",
  text: "They did not ask for all of this text. Show them the whole text and ask, or let them use the card.",
  unchecked:
    "Their answer could not be checked now. Nothing started. Ask them to press Start session on the card.",
  repeated:
    "Their words were already checked for this, and asking again changes nothing. Nothing happened. Ask them to use the card.",
} as const;
export const ApprovalAnswerRefusal = z.enum(
  Object.keys(APPROVAL_ANSWER_SENTENCES) as [
    keyof typeof APPROVAL_ANSWER_SENTENCES,
    ...(keyof typeof APPROVAL_ANSWER_SENTENCES)[],
  ],
);
export type ApprovalAnswerRefusal = z.infer<typeof ApprovalAnswerRefusal>;

export const AgentChannelApprovalAnswerResponse = z.discriminatedUnion("ok", [
  z.strictObject({
    ok: z.literal(true),
    approvalId: Id,
    title: z.string().max(200),
    /**
     * `running`: approved, and a new message will carry the exact call. `applied`: done. `waiting_for_owner`: approved,
     * and the device's owner has to allow it.
     */
    status: z.enum(["running", "applied", "waiting_for_owner", "denied"]),
    resultRoute: z.string().max(300).nullable(),
  }),
  z.strictObject({
    ok: z.literal(false),
    code: ApprovalAnswerRefusal,
    sentence: z.string().max(300),
    waiting: z
      .array(z.strictObject({ approvalId: Id, title: z.string().max(200) }))
      .max(10)
      .optional(),
  }),
]);
export type AgentChannelApprovalAnswerResponse = z.infer<typeof AgentChannelApprovalAnswerResponse>;
