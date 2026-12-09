import type { AiChatSummary } from "@ocw/contracts";

/** The date groups of /chat/ai (05-10) and of the Agent section's list (07.23 R4), in the member's local time. */
export type AiChatGroupKey = "today" | "week" | "older";

export interface AiChatGroup<T extends { lastActivityAt: string } = AiChatSummary> {
  key: AiChatGroupKey;
  label: string;
  chats: T[];
}

const LABELS: Record<AiChatGroupKey, string> = {
  today: "Today",
  week: "Previous 7 days",
  older: "Older",
};

/**
 * Groups chats (already newest first) by their last activity: since local midnight → Today; the seven days before
 * it → Previous 7 days; anything earlier → Older. Empty groups are left out; the order inside a group is kept. Any row
 * with a last activity groups the same way (AI chats, agent chats) and keeps its own type.
 */
export function groupAiChats<T extends { lastActivityAt: string }>(
  chats: readonly T[],
  now: number,
): AiChatGroup<T>[] {
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const week = new Date(today);
  week.setDate(week.getDate() - 7);
  const out: Record<AiChatGroupKey, T[]> = { today: [], week: [], older: [] };
  for (const c of chats) {
    const at = Date.parse(c.lastActivityAt);
    out[at >= today.getTime() ? "today" : at >= week.getTime() ? "week" : "older"].push(c);
  }
  return (Object.keys(LABELS) as AiChatGroupKey[])
    .filter((k) => out[k].length > 0)
    .map((k) => ({ key: k, label: LABELS[k], chats: out[k] }));
}
