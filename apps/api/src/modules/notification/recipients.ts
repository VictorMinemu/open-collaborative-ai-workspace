import { NOTIFICATION_KIND_RANK, type NotificationKind } from "@ocw/contracts";

/** Everything `computeRecipients` needs about one new message (all ids are users; bots are never recipients). */
export interface RecipientsInput {
  /** The human author, or null when a bot wrote the message. */
  authorUserId: string | null;
  /**
   * The kind the rules see (chat's `messageKindOf`): a DM and, 07.23 D-02, an agent chat (`isPrivateBotChat`) are both
   * `dm`, so an agent chat offers `dm` to its human members (its owner alone, the database keeps it so) like the DM.
   */
  convKind: "channel" | "dm" | "group";
  /** Human members of the conversation (agents are not listed). */
  humanMemberIds: string[];
  /** Users the message @mentions (resolved server-side; reserved handles never resolve). */
  mentionedUserIds: string[];
  /** `@channel` / `@here` in a channel message (null elsewhere). */
  mentionAll: "channel" | "here" | null;
  /** Users online in the organization right now (only read for `@here`). */
  onlineUserIds: Set<string>;
  /** Root author and earlier repliers of the thread (users only; duplicates allowed). */
  threadParticipantIds: string[];
  isThreadReply: boolean;
  /**
   * 07.17 (D-07, D-13, PD-14): the people each mentioned team or department reaches (`teamMentionAudience`, at most
   * 200 in total, author already excluded). Offered as `team_mention` on channel posts only; a direct mention is
   * stronger, `@channel` / `@here` / a thread reply are weaker (NOTIFICATION_KIND_RANK).
   */
  teamMentions?: ReadonlyArray<{ unitId: string; userIds: readonly string[] }>;
}

/**
 * Who a new message notifies and why (CHAT-08), pure. One kind per user: the strongest by NOTIFICATION_KIND_RANK.
 * The author never notifies himself. Readability is NOT decided here: the service keeps only recipients the
 * resolver lets read the conversation (P-03), so a mentioned outsider of a private channel is computed and then
 * dropped there.
 */
export function computeRecipients(i: RecipientsInput): Map<string, NotificationKind> {
  const out = new Map<string, NotificationKind>();
  const offer = (userId: string, kind: NotificationKind) => {
    if (userId === i.authorUserId) return;
    const prev = out.get(userId);
    if (!prev || NOTIFICATION_KIND_RANK[kind] > NOTIFICATION_KIND_RANK[prev]) out.set(userId, kind);
  };

  if (i.convKind === "dm") for (const u of i.humanMemberIds) offer(u, "dm");
  if (i.convKind === "group") for (const u of i.humanMemberIds) offer(u, "group_dm");
  if (i.convKind === "channel" && i.mentionAll === "channel") {
    for (const u of i.humanMemberIds) offer(u, "channel");
  }
  if (i.convKind === "channel" && i.mentionAll === "here") {
    for (const u of i.humanMemberIds) if (i.onlineUserIds.has(u)) offer(u, "here");
  }
  if (i.isThreadReply) for (const u of i.threadParticipantIds) offer(u, "thread_reply");
  if (i.convKind === "channel") {
    for (const t of i.teamMentions ?? []) for (const u of t.userIds) offer(u, "team_mention");
  }
  for (const u of i.mentionedUserIds) offer(u, "mention");
  return out;
}
