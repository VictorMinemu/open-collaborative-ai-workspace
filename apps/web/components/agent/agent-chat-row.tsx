"use client";

import {
  type AgentChatSummary,
  APP_COMPANY_KIND,
  APP_SHARE_KIND,
  type InboxItem,
  type PersonalAgent,
  SETTINGS_CHANGE_KIND,
} from "@ocw/contracts";
import Link from "next/link";
import { type Ref, type RefObject, useEffect, useRef, useState } from "react";
import { AiChatTitleInput } from "@/components/ai-chat/ai-chat-header";
import { useSheetSurface } from "@/components/work-zone/control-surface";
import { useLongPress } from "@/hooks/use-long-press";
import { useUpdateAgentChat } from "@/lib/agent-queries";
import { emailAction } from "@/lib/email-revision";
import { useInbox } from "@/lib/inbox-queries";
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

/** The title has its own line. When a decision is pending, show the next action in place of the timestamp. */
export function AgentChatRow({
  row,
  agent,
  active,
  dayHeading = false,
  now,
}: {
  row: AgentChatSummary;
  agent: Pick<PersonalAgent, "color">;
  active: boolean;
  dayHeading?: boolean;
  now: number;
}) {
  const sheet = useSheetSurface();
  const [menuOpen, setMenuOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const emojiRef = useRef<HTMLSpanElement>(null);
  const linkRef = useRef<HTMLAnchorElement>(null);
  const press = useLongPress(sheet, () => setMenuOpen(true));
  useFocusAfterRename(editing, linkRef);
  const time = rowTime(row.lastActivityAt, now, dayHeading);
  const dot = row.running ? "working" : row.unread ? "unread" : null;
  const { data: inbox } = useInbox();
  const count = inbox?.byConversation[row.id] ?? 0;
  const item = count ? inbox?.items.find((request) => request.pointer?.conversationId === row.id) : undefined;
  const action = count ? pendingAction(item, count) : null;
  const href = agentChatPath(row.agentId, row.id);
  const target = item?.pointer?.cardMessageId;
  return (
    <div
      data-testid="agent-chat-row"
      data-chat-id={row.id}
      data-unread={row.unread ? "true" : "false"}
      data-pinned={row.pinnedAt ? "true" : "false"}
      data-running={row.running ? "true" : "false"}
      data-needs-you={action ? "true" : undefined}
      className={cn(
        agentRowClass(active),
        "relative rounded-lg",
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
          href={target ? `${href}?m=${encodeURIComponent(target)}` : href}
          aria-current={active ? "page" : undefined}
          title={chatTitle(row)}
          aria-label={pendingName(rowAccessibleName(row, time.full), chatTitle(row), action)}
          className={cn(AGENT_ROW_LINK_CLASS, "max-sm:select-none max-sm:[-webkit-touch-callout:none]")}
          {...press}
          onContextMenu={(event) => {
            event.preventDefault();
            setMenuOpen(true);
          }}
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
              {action ? (
                <span
                  data-testid="needs-you-marker"
                  data-variant="label"
                  title={time.full}
                  aria-hidden
                  className="inline-flex min-w-0 items-center gap-1.5 font-medium text-xs text-primary leading-4"
                >
                  {!dot ? <span className="size-1.5 shrink-0 rounded-full bg-current" /> : null}
                  {action}
                </span>
              ) : (
                <time
                  aria-hidden
                  dateTime={row.lastActivityAt}
                  title={time.full}
                  className="text-[11px] text-muted-foreground tabular-nums leading-4"
                >
                  {time.short}
                </time>
              )}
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

/** Keep server-provided tool names, arguments and questions out of compact list labels. */
export function pendingAction(item: InboxItem | undefined, count: number) {
  if (count > 1) return `${count} pending`;
  if (item?.type === "question") return "Answer question";
  if (item?.type === "connection_request") return "Review connection";
  if (item?.type !== "approval") return "Review request";
  switch (item.approval.kind) {
    case "skill.save":
    case "skill.publish":
      return "Review skill";
    case "memory.write":
      return "Review memory";
    case "memory.profile":
      return "Review profile";
    case "automation.create":
      return "Review job";
    case "connector.add":
      return "Review connection";
    case "work_zone.start":
    case "work_zone.change":
      return "Review session";
    case APP_SHARE_KIND:
    case APP_COMPANY_KIND:
      return "Review sharing";
    case SETTINGS_CHANGE_KIND:
      return "Review settings";
    case "work_project.create":
    case "work_project.update":
      return "Review project";
    // Phase 34 (D-03): a WhatsApp draft waiting for its owner's Send.
    case "whatsapp.send":
      return "Review message";
    case "tool.call":
    case "work_connector.call": {
      // The inbox summary carries a display title, not the underlying arguments. Only use the
      // recognized "Run <tool> on <source>" format for the hint. Routing always uses the pointer.
      const tool = item.approval.headline?.title.match(/^Run (\S+) on /)?.[1];
      return tool && emailAction(tool) ? "Review email" : "Review action";
    }
    default:
      return "Review request";
  }
}

function pendingName(name: string, title: string, action: string | null): string {
  return action ? `${title}, ${action}${name.slice(title.length)}` : name;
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
