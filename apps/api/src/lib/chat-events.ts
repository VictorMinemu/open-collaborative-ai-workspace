import type { Message, MessageMention } from "@ocw/contracts";
import type { Tx } from "@ocw/db";

/**
 * Seam between the chat module and the observers of its messages (the notification module, CHAT-08), so chat never
 * imports them (no module cycle). Chat calls `messagePosted` / `messageEdited` inside the message transaction and
 * `conversationRead` inside a read; observers register with `onMessagePosted` / `onMessageEdited` /
 * `onConversationRead` and write in that same transaction, so a rolled-back message never notifies anyone, and an
 * observer error rolls the message back (like the agent bridge).
 */

export interface MessagePostedInput {
  /**
   * `ai_chat` (06-08): a human message of a shared AI chat. Only its mentioned humans who can read the chat are
   * notified; the channel/DM rules (`@channel`, DM and group kinds, thread replies) never apply to it.
   */
  conv: { id: string; kind: "channel" | "dm" | "group" | "ai_chat"; organizationId: string };
  message: Message;
  author: { kind: "user" | "agent"; id: string };
  /** Server-resolved mentions of the message: users, agents and (channel posts only, 07.17 PD-13) units. */
  mentions: MessageMention[];
  /** `@channel` / `@here` of a channel message, decided and rate-limited by chat (null otherwise). */
  mentionAll: "channel" | "here" | null;
  /** The thread root when the message is a reply. */
  threadRootId: string | null;
  /** `PostAgentMessageInput.reachesOut`. */
  reachesOut?: boolean;
}

export interface MessageEditedInput {
  conv: MessagePostedInput["conv"];
  message: Message;
  editorId: string;
  /** The mentions before the edit; only people mentioned now and not before are notified (Pitfall 8). */
  previousMentions: MessageMention[];
}

/**
 * A member's read cursor moved forward (CHAT-09): messages up to `lastReadSeq` were read. Without `threadRootId` it
 * covers the conversation's top-level messages; with it, the replies of that one thread (its read mark).
 */
export interface ConversationReadInput {
  userId: string;
  conversationId: string;
  lastReadSeq: number;
  threadRootId?: string | null;
}

/**
 * Phase 07.23 (D-04): the owner posted in one of their chats with their personal agent (the DM included) whose title is
 * still `pending`. Ids only; the titler (ai-chat) reads what it needs in its own transactions.
 */
export interface AgentChatTitlePendingInput {
  organizationId: string;
  conversationId: string;
  agentId: string;
  ownerUserId: string;
}

export type MessagePostedHandler = (tx: Tx, input: MessagePostedInput) => Promise<void>;
export type MessageEditedHandler = (tx: Tx, input: MessageEditedInput) => Promise<void>;
export type ConversationReadHandler = (tx: Tx, input: ConversationReadInput) => Promise<void>;
export type AgentChatTitlePendingHandler = (tx: Tx, input: AgentChatTitlePendingInput) => Promise<void>;

export interface ChatEvents {
  /** Called by chat inside the message transaction, for every created message (people and bots). */
  messagePosted(tx: Tx, input: MessagePostedInput): Promise<void>;
  /** Called by chat inside the edit transaction. */
  messageEdited(tx: Tx, input: MessageEditedInput): Promise<void>;
  /** Called by chat inside the read transaction (read routes and thread reads; never on mark-unread). */
  conversationRead(tx: Tx, input: ConversationReadInput): Promise<void>;
  /**
   * Called by chat inside the owner's post transaction when one of their agent chats (the DM included) still waits for
   * its title (`pending`, 07.23 D-04). Observers schedule work after the commit, never a model call in here.
   */
  agentChatTitlePending(tx: Tx, input: AgentChatTitlePendingInput): Promise<void>;
  onMessagePosted(h: MessagePostedHandler): void;
  onMessageEdited(h: MessageEditedHandler): void;
  onConversationRead(h: ConversationReadHandler): void;
  onAgentChatTitlePending(h: AgentChatTitlePendingHandler): void;
}

export function createChatEvents(): ChatEvents {
  const posted: MessagePostedHandler[] = [];
  const edited: MessageEditedHandler[] = [];
  const read: ConversationReadHandler[] = [];
  const titlePending: AgentChatTitlePendingHandler[] = [];
  return {
    async messagePosted(tx, input) {
      for (const h of posted) await h(tx, input);
    },
    async messageEdited(tx, input) {
      for (const h of edited) await h(tx, input);
    },
    async conversationRead(tx, input) {
      for (const h of read) await h(tx, input);
    },
    async agentChatTitlePending(tx, input) {
      for (const h of titlePending) await h(tx, input);
    },
    onMessagePosted(h) {
      posted.push(h);
    },
    onMessageEdited(h) {
      edited.push(h);
    },
    onConversationRead(h) {
      read.push(h);
    },
    onAgentChatTitlePending(h) {
      titlePending.push(h);
    },
  };
}
