"use client";

import type { AgentChatSummary, PersonalAgent } from "@ocw/contracts";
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
import { AgentChatGlyph } from "./agent-emoji-tile";
import { agentChatPath, agentColorVar, awaitsTitle, chatTitle, rowAccessibleName, rowTime } from "./model";

/** Reserve space for two lines without pushing the row menu outside the column. */
export const AGENT_ROW_LINK_CLASS =
  "flex min-h-12 min-w-0 flex-1 scroll-my-1 items-center gap-2 rounded-lg px-2.5 py-1.5 outline-none focus-visible:ring-2 focus-visible:ring-ring max-lg:min-h-11 max-md:min-h-14";

/** A list row's surface: the active one is the section item's accent, the others take it at 60 % on hover. */
export function agentRowClass(active: boolean): string {
  return cn(
    "group/row flex min-w-0 items-center rounded-md transition-colors motion-reduce:transition-none",
    active ? "bg-sidebar-accent text-sidebar-accent-foreground" : "hover:bg-sidebar-accent/60",
  );
}

/** The row's emoji, untinted (U-7); the emoji picker opens under it. */
function RowEmoji({ emoji, ref }: { emoji: string; ref: Ref<HTMLSpanElement> }) {
  return (
    <span
      ref={ref}
      aria-hidden
      className="flex size-6 shrink-0 items-center justify-center self-start text-[16px] text-muted-foreground leading-none group-has-[[aria-current=page]]/row:text-primary"
    >
      <AgentChatGlyph emoji={emoji} />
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

/** The title has its own line. Time and pending decisions stay together below it, including in search. */
export function AgentChatRow({
  row,
  agent,
  active,
  inWaitingGroup = false,
  now,
}: {
  row: AgentChatSummary;
  agent: Pick<PersonalAgent, "color">;
  active: boolean;
  inWaitingGroup?: boolean;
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
        "rounded-lg",
        active && "bg-primary/[0.075] ring-1 ring-primary/10 ring-inset dark:bg-primary/15",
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
          title={chatTitle(row)}
          aria-label={needsYouName(rowAccessibleName(row, time.full), chatTitle(row), needsYou)}
          className={cn(AGENT_ROW_LINK_CLASS, "max-sm:select-none max-sm:[-webkit-touch-callout:none]")}
          {...press}
        >
          <RowEmoji emoji={row.emoji} ref={emojiRef} />
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span
              className={cn(
                "line-clamp-2 text-sm leading-[19px] tracking-[-0.01em] wrap-anywhere",
                row.unread ? "font-semibold text-foreground" : "text-foreground/90",
                active && !row.unread && "font-medium",
              )}
            >
              {chatTitle(row)}
            </span>
            <span className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
              {dot ? (
                <span
                  aria-hidden
                  data-dot={dot}
                  className={cn(
                    "size-2 shrink-0 rounded-full ring-2 ring-sidebar",
                    dot === "working" &&
                      "animate-pulse outline outline-1 outline-offset-2 outline-current motion-reduce:animate-none",
                  )}
                  style={{ backgroundColor: agentColorVar(agent.color) }}
                />
              ) : null}
              <time
                aria-hidden
                dateTime={row.lastActivityAt}
                title={time.full}
                className="text-[11px] text-muted-foreground tabular-nums leading-4"
              >
                {time.short}
              </time>
              {needsYou && !inWaitingGroup ? <NeedsYouMarker variant="label" /> : null}
              {row.archived ? <AgentArchivedPill /> : null}
            </span>
          </span>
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
    <div className="flex min-h-12 min-w-0 flex-1 items-center gap-2 px-2.5 max-lg:min-h-11 max-md:min-h-14">
      <RowEmoji emoji={row.emoji} ref={emojiRef} />
      <AiChatTitleInput
        chat={{ id: row.id, title: awaitsTitle(row) ? "" : row.title }}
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
