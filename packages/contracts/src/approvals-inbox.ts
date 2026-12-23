import { z } from "zod";
import { AgentColor } from "./agent-colors";
import { ApprovalSummary } from "./approvals";
import { Id, IsoDateTime } from "./common";
import { QuestionView } from "./questions";

// Phase 07.24 (D-02, D-03, D-36): `GET /approvals-inbox`, every pending decision that is the viewer's, from any agent
// and any conversation. Aggregation only: each item is decided through the same route its in-chat card uses.

/** One list ordered by expiry, using the opening date for connection requests. */
export const INBOX_LIMIT = 100;

/** Where the item was raised, for the "in «…»" line. */
export const InboxWhereKind = z.enum(["agent_chat", "channel", "thread", "dm", "group", "ai_chat"]);
export type InboxWhereKind = z.infer<typeof InboxWhereKind>;

/** `name`: the chat title, the channel or the team bot (DM); null where the line names none (group DM, AI chat). */
export const InboxWhere = z.strictObject({
  kind: InboxWhereKind,
  name: z.string().trim().min(1).max(200).nullable(),
});
export type InboxWhere = z.infer<typeof InboxWhere>;

/**
 * "Go to message": present only when the viewer can read the conversation (D-36). `route` is an in-app path: it
 * starts with one "/" (never "//" or "/\", which a browser would read as another site).
 */
export const InboxPointer = z.strictObject({
  conversationId: Id,
  cardMessageId: Id,
  route: z
    .string()
    .max(300)
    .regex(/^\/(?![/\\])\S*$/, "must be an in-app path"),
  where: InboxWhere,
});
export type InboxPointer = z.infer<typeof InboxPointer>;

/** The agent that asked a question: `color` for personal agents only (team bots carry no dot). */
export const InboxAgent = z.strictObject({
  id: Id,
  name: z.string().trim().min(1).max(80),
  color: AgentColor.nullable(),
  personal: z.boolean(),
});
export type InboxAgent = z.infer<typeof InboxAgent>;

/**
 * An approval-module request the viewer may decide, or an unanswered question asked of the viewer; never both.
 * `decision: "open"`: the kind needs more than a yes/no, so the item only offers Open (D-03).
 */
export const InboxItem = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("connection_request"),
    request: z.strictObject({
      id: Id,
      waitingCount: z.number().int().positive(),
      openedAt: IsoDateTime,
      expiresAt: IsoDateTime,
    }),
    pointer: InboxPointer.nullable(),
  }),
  z.strictObject({
    type: z.literal("approval"),
    approval: ApprovalSummary,
    decision: z.enum(["inline", "open"]),
    pointer: InboxPointer.nullable(),
  }),
  z.strictObject({
    type: z.literal("question"),
    question: QuestionView,
    agent: InboxAgent,
    pointer: InboxPointer.nullable(),
  }),
]);
export type InboxItem = z.infer<typeof InboxItem>;

export function inboxItemId(item: InboxItem): string {
  switch (item.type) {
    case "approval":
      return item.approval.id;
    case "question":
      return item.question.id;
    case "connection_request":
      return item.request.id;
  }
}

/**
 * `GET /approvals-inbox`. `total` counts every pending item (the badge); `byConversation` counts the pending items per
 * readable conversation (the "Needs you" markers), never one the viewer cannot read (D-36).
 */
export const InboxList = z.strictObject({
  items: z.array(InboxItem).max(INBOX_LIMIT),
  total: z.number().int().min(0),
  byConversation: z.record(Id, z.number().int().min(0)),
});
export type InboxList = z.infer<typeof InboxList>;
