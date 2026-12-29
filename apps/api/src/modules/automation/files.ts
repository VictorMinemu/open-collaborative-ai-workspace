import { type CardFile, type CardListEntry, type ScheduledItem, watchWords } from "@ocw/contracts";
import { automations } from "@ocw/db";
import { and, eq } from "drizzle-orm";
import {
  type CardFileProvider,
  type CardReader,
  cardFact,
  cardMarkdown,
  cardTitle,
} from "../../lib/file-card";
import { type ConversationAccess, scheduleChat } from "../chat";
import { scheduleWords } from "./approval-kind";
import type { AutomationScheduled } from "./scheduled";
import { nextFire } from "./watch-clock";

function runs(row: ScheduledItem) {
  if (!row.nextRunAt || row.status !== "active" || row.endedAt) return [];
  const next = [row.nextRunAt];
  let at = new Date(row.nextRunAt);
  for (let i = 1; i < 3 && row.actionKind !== "reminder"; i++) {
    const later = nextFire(row.schedule, row.watch ?? null, at);
    if (!later) break;
    next.push(later.toISOString());
    at = later;
  }
  return next;
}
export function automationFiles(
  scheduled: AutomationScheduled,
  access: ConversationAccess,
): CardFileProvider {
  async function listed({ tx, req, userId, agentId }: CardReader) {
    const actor = { userId, req };
    const upcoming = await scheduled.list(tx, actor, agentId, "upcoming");
    const done = await scheduled.list(tx, actor, agentId, "done");
    return [...upcoming.items, ...done.items];
  }
  async function describeForFiles(reader: CardReader): Promise<CardListEntry[]> {
    return (await listed(reader)).map((row) => ({
      id: row.id,
      title: cardTitle(row.name),
      kind: "automation",
      ref: { root: "automation", agentId: reader.agentId, id: row.id },
      trailing: {
        kind: "schedule",
        value: row.endedAt
          ? "Ended"
          : row.status !== "active"
            ? "Paused"
            : (row.nextRunAt ?? "Not scheduled"),
      },
    }));
  }
  async function cardOf(reader: CardReader, id: string): Promise<CardFile | null> {
    const item = (await listed(reader)).find((row) => row.id === id);
    if (!item) return null;
    const { tx, agentId, userId } = reader;
    const [row] = await tx
      .select({ delivery: automations.dmDelivery, fanOut: automations.fanOutEnabled })
      .from(automations)
      .where(
        and(eq(automations.id, id), eq(automations.agentId, agentId), eq(automations.runAsUserId, userId)),
      );
    if (!row) return null;
    const reminder = item.actionKind === "reminder";
    const chat = await scheduleChat(tx, access, {
      agentId,
      ownerUserId: userId,
      automationId: row.delivery === "new_chat" ? id : null,
    });
    return {
      kind: "automation",
      id,
      title: cardTitle(item.name),
      enabled: !item.endedAt && item.status === "active",
      ended: !!item.endedAt,
      schedule: cardFact(
        [scheduleWords(item.schedule).when, ...(item.watch ? [watchWords(item.watch)] : [])].join(" · "),
      ),
      next: runs(item),
      model: item.model ? cardFact(item.model.modelId) : null,
      notify: reminder,
      ...(reminder ? { reminder: cardFact(item.reminderNote ?? "") } : {}),
      permissions: reminder
        ? ["Send a reminder"]
        : row.fanOut
          ? ["Run on schedule", "Open a conversation for each new item"]
          : item.watch
            ? ["Read your connected services on schedule", "Tell you what matters"]
            : item.appReview
              ? ["Read the app on schedule", "Investigate in the project without changing it"]
              : ["Run on schedule"],
      lastRun: item.lastRun
        ? {
            status: {
              answered: "Done",
              queued: "Queued",
              delivered: "Delivered",
              skipped: "Skipped",
              failed: "Failed",
              no_reply: "No reply",
            }[item.lastRun.status],
            at: item.lastRun.at,
          }
        : null,
      conversationId: chat?.conversationId ?? null,
      ...(chat ? { chat: cardTitle(chat.title) } : {}),
    };
  }
  return {
    describeForFiles,
    cardOf,
    async textOf(reader, id) {
      const card = await cardOf(reader, id);
      return card ? cardMarkdown(card) : null;
    },
  };
}
