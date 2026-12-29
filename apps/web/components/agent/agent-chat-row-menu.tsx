"use client";

import type { AgentChatSummary } from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { Ellipsis } from "lucide-react";
import { useRouter } from "next/navigation";
import { type RefObject, useRef, useState } from "react";
import { TransferDialog } from "@/components/sharing/transfer-dialog";
import { useSidebarGroupsApi } from "@/components/shell/sidebar-groups";
import { buttonVariants } from "@/components/ui/button";
import { useIsDesktop } from "@/hooks/use-media-query";
import type { TransferMode } from "@/lib/transfer-queries";
import { cn } from "@/lib/utils";
import {
  AgentArchiveButton,
  AgentChatMenu,
  archiveDestination,
  cachedActiveChats,
  nextChatAfterArchive,
  useAgentChatMenuItems,
} from "./agent-chat-menu";
import { AgentEmojiPicker } from "./agent-emoji-picker";
import { agentChatPath, chatTitle } from "./model";

/**
 * A row's options button (UI-SPEC § 4.3): 28 px on a desktop, where it shows only while the row is hovered or holds
 * focus or its menu is open (the AI chats row rule); always visible and 44 × 44 below 1024, where nothing hovers.
 */
export const AGENT_ROW_MENU_BUTTON_CLASS = cn(
  buttonVariants({ variant: "ghost", size: "icon-xs" }),
  "mr-1 shrink-0 text-muted-foreground data-popup-open:bg-accent max-lg:size-11",
  "lg:opacity-0 lg:group-focus-within/row:opacity-100 lg:group-hover/row:opacity-100 lg:data-popup-open:opacity-100 pointer-coarse:opacity-100 motion-reduce:transition-none",
);

/** On a desktop it floats over the end of the title while the row is hovered, so titles keep their width. */
const ARCHIVE_BUTTON_CLASS = cn(
  AGENT_ROW_MENU_BUTTON_CLASS,
  "mr-0 lg:absolute lg:top-1/2 lg:right-9 lg:-translate-y-1/2 lg:bg-sidebar-accent",
  "pointer-coarse:static pointer-coarse:translate-y-0 pointer-coarse:bg-transparent",
);

/**
 * The row menu (07.23 D-05, UI-SPEC § 4.4): the chat menu's own item set (`useAgentChatMenuItems`) with the `agent-row-`
 * test ids and no Agent settings, a dropdown from 640 px and a sheet titled with the chat below. The row owns `open`, so
 * its long press opens this same menu. Pin, read state and archive are optimistic and roll back with the § Copywriting
 * toasts (T-07.23-28-01); archiving the open chat moves to the newest other chat (≥ 768, New chat when none is left) or
 * to the list (< 768), and Undo returns to it only while the person is still where archiving took them. A row that is
 * not open only leaves the list.
 *
 * Change icon opens the picker under the row's emoji (a sheet on phones, § 6, D-04), and closing it returns focus to
 * this button. Rename hands over to the row, which swaps its link for the title field.
 */
export function AgentChatRowMenu({
  chat,
  active,
  open,
  onOpenChange,
  onRename,
  emojiAnchor,
  hidden = false,
}: {
  chat: AgentChatSummary;
  /** The row is the open chat (archiving it moves the person away). */
  active: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onRename: () => void;
  /** The row's emoji: the picker opens under it. */
  emojiAnchor: RefObject<Element | null>;
  /** While the row renames in place, the button steps aside. */
  hidden?: boolean;
}) {
  const qc = useQueryClient();
  const router = useRouter();
  const desktop = useIsDesktop();
  const [transfer, setTransfer] = useState<TransferMode | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  // Where archiving the open chat took the person (Undo returns only from there).
  const archivedTo = useRef<string | null>(null);

  const groups = useSidebarGroupsApi();
  const { items, actions } = useAgentChatMenuItems(chat, {
    onTransfer: chat.canTransfer ? (mode) => requestAnimationFrame(() => setTransfer(mode)) : undefined,
    onRename,
    // After the menu closed and returned focus to this button, so the picker keeps focus.
    onEmoji: () => requestAnimationFrame(() => setPickerOpen(true)),
    onGroup:
      groups && !chat.archived
        ? () => requestAnimationFrame(() => groups.pick({ id: chat.id, title: chatTitle(chat) }))
        : undefined,
    onArchived: () => {
      if (!active) return;
      const { pinned, chats } = cachedActiveChats(qc, chat.agentId);
      const to = archiveDestination({
        agentId: chat.agentId,
        next: nextChatAfterArchive(pinned, chats, chat.id),
        desktop,
      });
      archivedTo.current = to;
      router.replace(to);
    },
    onRestored: () => {
      if (archivedTo.current !== null && window.location.pathname === archivedTo.current) {
        router.replace(agentChatPath(chat.agentId, chat.id));
      }
    },
  });

  return (
    <>
      {transfer && chat.canTransfer ? (
        <TransferDialog
          key={chat.id}
          mode={transfer}
          source={{ kind: "conversation", conversationId: chat.id }}
          onClose={() => setTransfer(null)}
        />
      ) : null}
      <AgentArchiveButton
        chat={chat}
        onToggle={() => void actions.toggleArchive()}
        testId="agent-row-archive-button"
        className={cn(ARCHIVE_BUTTON_CLASS, hidden && "hidden")}
      />
      <AgentChatMenu
        chat={chat}
        items={items}
        open={open}
        onOpenChange={onOpenChange}
        prefix="agent-row"
        testId="agent-chat-row-menu"
        sheetReturnFocus={buttonRef}
        trigger={
          <button
            ref={buttonRef}
            type="button"
            aria-label={`Options for ${chatTitle(chat)}`}
            data-testid="agent-chat-row-menu-button"
            className={cn(AGENT_ROW_MENU_BUTTON_CLASS, hidden && "hidden")}
          >
            <Ellipsis />
          </button>
        }
      />
      <AgentEmojiPicker
        value={chat.emoji}
        open={pickerOpen}
        onOpenChange={setPickerOpen}
        onPick={(key) => void actions.setEmoji(key)}
        anchor={emojiAnchor}
        finalFocus={buttonRef}
      />
    </>
  );
}
