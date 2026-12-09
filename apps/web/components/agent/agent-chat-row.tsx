"use client";

import { type AgentChatSummary, agentChatEmojiGlyph, type PersonalAgent } from "@ocw/contracts";
import Link from "next/link";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { agentChatPath, agentColorVar, chatTitle, rowAccessibleName, rowTime } from "./model";

/**
 * A list row's link box (UI-SPEC § 4.3): 36 px on a desktop, 44 px below 1024, 56 px on phones. Shared with the
 * fixed entries (§ 4.2, D-11), so a shortcut row has exactly a chat row's rhythm.
 */
export const AGENT_ROW_LINK_CLASS =
  "flex h-9 min-w-0 flex-1 items-center gap-2 rounded-md px-2.5 outline-none focus-visible:ring-[3px] focus-visible:ring-ring/40 max-lg:min-h-11 max-md:min-h-14";

/** A list row's surface: the active one is the section item's accent, the others take it at 60 % on hover. */
export function agentRowClass(active: boolean): string {
  return cn(
    "group/row flex items-center rounded-md transition-colors motion-reduce:transition-none",
    active ? "bg-sidebar-accent text-sidebar-accent-foreground" : "hover:bg-sidebar-accent/60",
  );
}

/**
 * The "Archived" pill (UI-SPEC § 4.5, the AI chat header's badge): an archived chat shown in search results or the
 * Archived group. The row's accessible name says "archived" too (N5).
 */
export function AgentArchivedPill() {
  return (
    <span className="shrink-0 rounded-[4px] bg-muted px-1.5 font-medium text-[11px] text-muted-foreground">
      Archived
    </span>
  );
}

/**
 * One chat in the list (UI-SPEC § 4.3, D-05): the emoji (untinted, U-7), the title (600 while unread), one dot (pulsing
 * in the agent's colour while a turn runs, else the unread dot) and the time. The link's name says all of it in words
 * (N5: "{title}{, working | , unread}{, pinned}, {full time}"), so no state is colour or weight alone. The title is a
 * text node, never markup (T-07.23-21-01). `menu` is the row's options button (plan 28), after the link.
 */
export function AgentChatRow({
  row,
  agent,
  active,
  now,
  menu,
}: {
  row: AgentChatSummary;
  agent: Pick<PersonalAgent, "color">;
  active: boolean;
  now: number;
  menu?: ReactNode;
}) {
  const time = rowTime(row.lastActivityAt, now);
  const dot = row.running ? "working" : row.unread ? "unread" : null;
  return (
    <div
      data-testid="agent-chat-row"
      data-chat-id={row.id}
      data-unread={row.unread ? "true" : "false"}
      data-pinned={row.pinnedAt ? "true" : "false"}
      data-running={row.running ? "true" : "false"}
      className={agentRowClass(active)}
    >
      <Link
        href={agentChatPath(row.agentId, row.id)}
        aria-current={active ? "page" : undefined}
        aria-label={rowAccessibleName(row, time.full)}
        className={AGENT_ROW_LINK_CLASS}
      >
        <span
          aria-hidden
          className="flex size-6 shrink-0 items-center justify-center rounded-md text-[15px] leading-none"
        >
          {agentChatEmojiGlyph(row.emoji)}
        </span>
        <span
          className={cn(
            "min-w-0 flex-1 truncate text-[14px] leading-5",
            row.unread ? "font-semibold text-foreground" : "text-foreground/90",
          )}
        >
          {chatTitle(row)}
        </span>
        {row.archived ? <AgentArchivedPill /> : null}
        {dot ? (
          <span
            aria-hidden
            data-dot={dot}
            className={cn(
              "size-2 shrink-0 rounded-full",
              dot === "working" && "animate-pulse motion-reduce:animate-none",
            )}
            style={{ backgroundColor: agentColorVar(agent.color) }}
          />
        ) : null}
        <time
          aria-hidden
          dateTime={row.lastActivityAt}
          title={time.full}
          className="shrink-0 text-[12px] text-muted-foreground tabular-nums"
        >
          {time.short}
        </time>
      </Link>
      {menu}
    </div>
  );
}
