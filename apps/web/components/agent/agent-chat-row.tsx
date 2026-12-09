"use client";

import { type AgentChatSummary, agentChatEmojiGlyph, type PersonalAgent } from "@ocw/contracts";
import Link from "next/link";
import { useState } from "react";
import { useSheetSurface } from "@/components/work-zone/control-surface";
import { useLongPress } from "@/hooks/use-long-press";
import { cn } from "@/lib/utils";
import { AgentChatRowMenu } from "./agent-chat-row-menu";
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
 * One chat in the list (UI-SPEC § 4.3, D-05): the emoji (untinted, U-7), the title (600 while unread), one dot (pulsing
 * in the agent's colour while a turn runs, else the unread dot), the time, then the row's options button (§ 4.4). The
 * link's name says all of it in words (N5: "{title}{, working | , unread}{, pinned}, {full time}"), so no state is
 * colour or weight alone. The title is a text node, never markup (T-07.23-21-01). On a phone a 500 ms press on the row
 * opens the same menu as a sheet, and the click that follows the press does not open the chat.
 */
export function AgentChatRow({
  row,
  agent,
  active,
  now,
}: {
  row: AgentChatSummary;
  agent: Pick<PersonalAgent, "color">;
  active: boolean;
  now: number;
}) {
  const sheet = useSheetSurface();
  const [menuOpen, setMenuOpen] = useState(false);
  const press = useLongPress(sheet, () => setMenuOpen(true));
  const time = rowTime(row.lastActivityAt, now);
  const dot = row.running ? "working" : row.unread ? "unread" : null;
  return (
    <div
      data-testid="agent-chat-row"
      data-chat-id={row.id}
      data-unread={row.unread ? "true" : "false"}
      data-pinned={row.pinnedAt ? "true" : "false"}
      data-running={row.running ? "true" : "false"}
      className={cn(agentRowClass(active), !active && "has-[[data-popup-open]]:bg-sidebar-accent/60")}
    >
      <Link
        href={agentChatPath(row.agentId, row.id)}
        aria-current={active ? "page" : undefined}
        aria-label={rowAccessibleName(row, time.full)}
        className={cn(AGENT_ROW_LINK_CLASS, "max-sm:select-none max-sm:[-webkit-touch-callout:none]")}
        {...press}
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
      <AgentChatRowMenu
        chat={row}
        active={active}
        open={menuOpen}
        onOpenChange={setMenuOpen}
        onRename={() => {}}
        onEmoji={() => {}}
      />
    </div>
  );
}
