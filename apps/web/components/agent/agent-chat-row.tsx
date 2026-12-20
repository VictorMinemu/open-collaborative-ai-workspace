"use client";

import { type AgentChatSummary, agentChatEmojiGlyph, type PersonalAgent } from "@ocw/contracts";
import Link from "next/link";
import { type Ref, type RefObject, useEffect, useRef, useState } from "react";
import { AiChatTitleInput } from "@/components/ai-chat/ai-chat-header";
import { NeedsYouMarker } from "@/components/shell/needs-you-marker";
import { useSheetSurface } from "@/components/work-zone/control-surface";
import { useLongPress } from "@/hooks/use-long-press";
import { useUpdateAgentChat } from "@/lib/agent-queries";
import { useInboxByConversation } from "@/lib/inbox-queries";
import { cn } from "@/lib/utils";
import { AgentChatRowMenu } from "./agent-chat-row-menu";
import { agentChatPath, agentColorVar, chatTitle, rowAccessibleName, rowTime } from "./model";

/**
 * A list row's link box (UI-SPEC § 4.3): 36 px on a desktop, 44 px below 1024, 56 px on phones. Shared with the
 * fixed entries (§ 4.2, D-11), so a shortcut row has exactly a chat row's rhythm.
 * Leave space for the focus ring when the browser rounds a restored scroll position.
 */
export const AGENT_ROW_LINK_CLASS =
  "flex h-9 min-w-0 flex-1 scroll-my-1 items-center gap-2 rounded-md px-2.5 outline-none focus-visible:ring-[3px] focus-visible:ring-ring/40 max-lg:h-auto max-lg:min-h-11 max-md:min-h-14";

/** A list row's surface: the active one is the section item's accent, the others take it at 60 % on hover. */
export function agentRowClass(active: boolean): string {
  return cn(
    "group/row flex items-center rounded-md transition-colors motion-reduce:transition-none",
    active ? "bg-sidebar-accent text-sidebar-accent-foreground" : "hover:bg-sidebar-accent/60",
  );
}

/** The row's emoji, untinted (U-7); the emoji picker opens under it. */
function RowEmoji({ emoji, ref }: { emoji: string; ref: Ref<HTMLSpanElement> }) {
  return (
    <span
      ref={ref}
      aria-hidden
      className="flex size-6 shrink-0 items-center justify-center rounded-md text-[15px] leading-none"
    >
      {agentChatEmojiGlyph(emoji)}
    </span>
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
 * in the agent's colour while a turn runs, else the unread dot), the time, then the row's options button (§ 4.4). The
 * link's name says all of it in words (N5: "{title}{, working | , unread}{, pinned}, {full time}"), so no state is
 * colour or weight alone. While something in the chat waits for the viewer (07.24 D-04, UI-SPEC § 4.2: the inbox counts
 * an item there), "Needs you" takes the time's place and the name says ", needs you" after the title; the time stays
 * in the name and the `title`. The title is a text node, never markup (T-07.23-21-01). On a phone a 500 ms press on the row
 * opens the same menu as a sheet, and the click that follows the press does not open the chat. Rename swaps the link
 * for the title field in place (D-04); when it closes with focus nowhere (Enter, Escape), the link takes focus back.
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
  const [editing, setEditing] = useState(false);
  const emojiRef = useRef<HTMLSpanElement>(null);
  const linkRef = useRef<HTMLAnchorElement>(null);
  const press = useLongPress(sheet, () => setMenuOpen(true));
  useFocusAfterRename(editing, linkRef);
  const time = rowTime(row.lastActivityAt, now);
  const dot = row.running ? "working" : row.unread ? "unread" : null;
  const needsYou = (useInboxByConversation()[row.id] ?? 0) > 0;
  return (
    <div
      data-testid="agent-chat-row"
      data-chat-id={row.id}
      data-unread={row.unread ? "true" : "false"}
      data-pinned={row.pinnedAt ? "true" : "false"}
      data-running={row.running ? "true" : "false"}
      data-needs-you={needsYou ? "true" : undefined}
      className={cn(
        agentRowClass(active),
        !active && "has-[[data-popup-open]]:bg-sidebar-accent/60",
        !active && editing && "bg-sidebar-accent/60",
      )}
    >
      {editing ? (
        <AgentChatRowRename row={row} onDone={() => setEditing(false)} emojiRef={emojiRef} />
      ) : (
        <Link
          ref={linkRef}
          href={agentChatPath(row.agentId, row.id)}
          aria-current={active ? "page" : undefined}
          aria-label={needsYouName(rowAccessibleName(row, time.full), chatTitle(row), needsYou)}
          className={cn(AGENT_ROW_LINK_CLASS, "max-sm:select-none max-sm:[-webkit-touch-callout:none]")}
          {...press}
        >
          <RowEmoji emoji={row.emoji} ref={emojiRef} />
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
          {needsYou ? (
            <span aria-hidden title={time.full} className="flex shrink-0">
              <NeedsYouMarker variant="label" />
            </span>
          ) : (
            <time
              aria-hidden
              dateTime={row.lastActivityAt}
              title={time.full}
              className="shrink-0 text-[12px] text-muted-foreground tabular-nums"
            >
              {time.short}
            </time>
          )}
        </Link>
      )}
      <AgentChatRowMenu
        chat={row}
        active={active}
        open={menuOpen}
        onOpenChange={setMenuOpen}
        onRename={() => setEditing(true)}
        emojiAnchor={emojiRef}
        hidden={editing}
      />
    </div>
  );
}

/**
 * The row's name with ", needs you" right after its title (UI-SPEC § 4.2: "{title}, needs you{, unread}{, working}{,
 * pinned}, {full time}"); `rowAccessibleName` always starts with the title it shows.
 */
function needsYouName(name: string, title: string, needsYou: boolean): string {
  return needsYou ? `${title}, needs you${name.slice(title.length)}` : name;
}

/**
 * The row renaming in place (UI-SPEC § 4.3, D-04): the emoji stays, the title becomes `AiChatTitleInput`
 * (focused and selected, 80 characters). Enter or blur saves the owner's title, which wins
 * for good (`titleSource` user) and shows at once; a refusal restores it and toasts "Couldn't rename the chat"; Escape
 * cancels. A pending title edits from an empty field, never from the "New chat" placeholder.
 */
export function AgentChatRowRename({
  row,
  onDone,
  emojiRef,
}: {
  row: AgentChatSummary;
  onDone: () => void;
  emojiRef: Ref<HTMLSpanElement>;
}) {
  const { mutateAsync } = useUpdateAgentChat();
  return (
    <div className="flex h-9 min-w-0 flex-1 items-center gap-2 px-2.5 max-lg:min-h-11 max-md:min-h-14">
      <RowEmoji emoji={row.emoji} ref={emojiRef} />
      <AiChatTitleInput
        chat={{ id: row.id, title: row.titleSource === "pending" ? "" : row.title }}
        onDone={onDone}
        onSave={(title) => mutateAsync({ chatId: row.id, agentId: row.agentId, patch: { title } })}
        testId="agent-chat-row-title-input"
        className="-ml-1.5 h-7 min-w-0 px-1.5 lg:text-[14px] max-lg:h-11 max-lg:text-base"
      />
    </div>
  );
}

/** After a rename that left focus nowhere (Enter or Escape unmounted the field), the row's link takes it back. */
function useFocusAfterRename(editing: boolean, linkRef: RefObject<HTMLAnchorElement | null>) {
  const wasEditing = useRef(false);
  useEffect(() => {
    if (wasEditing.current && !editing) {
      const focused = document.activeElement;
      if (!focused || focused === document.body) linkRef.current?.focus({ preventScroll: true });
    }
    wasEditing.current = editing;
  }, [editing, linkRef]);
}
