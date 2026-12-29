"use client";

import {
  type AgentChatEmojiKey,
  type AgentChatListResponse,
  type AgentChatSummary,
  type MessagePage,
  MessagePage as MessagePageSchema,
  Ok,
  type UpdateAgentChatRequest,
} from "@ocw/contracts";
import { type InfiniteData, type QueryClient, useQueryClient } from "@tanstack/react-query";
import {
  Archive,
  ArchiveRestore,
  Bot,
  CircleDot,
  FolderInput,
  type LucideIcon,
  MailOpen,
  NotebookPen,
  PanelRightClose,
  PanelRightOpen,
  Pencil,
  Pin,
  PinOff,
  Settings2,
  Shapes,
  UserPlus,
} from "lucide-react";
import { Fragment, type ReactElement, type RefObject, useEffect } from "react";
import { toast } from "sonner";
import { AiChatMenu, AiChatMenuItem, AiChatMenuSeparator } from "@/components/ai-chat/ai-chat-header";
import { agentKeys, flattenAgentChats, useUpdateAgentChat } from "@/lib/agent-queries";
import { api, errorMessage } from "@/lib/api";
import {
  badgeRowOf,
  chatKeys,
  markConversationRead,
  markConversationUnread,
  setReadHold,
} from "@/lib/chat-queries";
import { queryKeys } from "@/lib/queries";
import type { TransferMode } from "@/lib/transfer-queries";
import { agentChatPath, agentPath, chatTitle, newAgentChatPath } from "./model";

/**
 * The agent chat menu (07.23 D-05, UI-SPEC § 4.4, § 5.2): one ordered set of items, shared by the open chat's header
 * (`agent-chat-` test ids, with Agent settings) and the list row (plan 28, `agent-row-` test ids). Pin and archive are
 * optimistic through `useUpdateAgentChat` (the row rolls back when the API refuses) and toast the § Copywriting
 * sentences; archive offers Undo. The API re-checks the owner and the closed values (T-07.23-23-01).
 */

// ---------------------------------------------------------------- the items

export type AgentChatMenuItemId =
  | "export"
  | "pin"
  | "rename"
  | "emoji"
  | "group"
  | "invite"
  | "handoff"
  | "unread"
  | "pin-right"
  | "archive"
  | "memory"
  | "settings";

/** One row of the menu, as the header and the list row both render it. */
export interface AgentChatMenuItemDescriptor {
  id: AgentChatMenuItemId;
  label: string;
  icon: LucideIcon;
  onSelect: () => void;
  /** A separator goes before this row. */
  separatorBefore: boolean;
}

/** What each row does; `settings` only where the menu offers Agent settings (the header). */
export interface AgentChatMenuActions {
  togglePin: () => void;
  rename: () => void;
  emoji: () => void;
  /** Move to group (the list row, where the person has groups; ADR-0159). */
  group?: () => void;
  toggleUnread: () => void;
  transfer?: (mode: TransferMode) => void;
  toggleArchive: () => void;
  /**
   * What the agent remembers about the owner, as a row (the header below 1024 px, where the Memory button does not
   * show): the DM's Memory button stays reachable on a phone (UI-SPEC § 5.4).
   */
  memory?: () => void;
  settings?: () => void;
  /** Pin to the right as a row (the header below 768, plan 30); `pinned`: the chat is the dock's item. */
  pinRight?: { pinned: boolean; toggle: () => void };
}

/** The agent's first chat always stays: its notices and reminders land there (ADR-0156). */
export const canArchive = (chat: { archived: boolean; isFirstChat?: boolean }) =>
  chat.archived || !chat.isFirstChat;

/** Archive is first in both the row menu and the open chat's menu. */
export function agentChatMenuItems(
  chat: Pick<AgentChatSummary, "pinnedAt" | "unread" | "archived"> & { isFirstChat?: boolean },
  actions: AgentChatMenuActions,
): AgentChatMenuItemDescriptor[] {
  const pinned = chat.pinnedAt !== null;
  const archivable = canArchive(chat);
  const items: AgentChatMenuItemDescriptor[] = [
    ...(archivable
      ? [
          {
            id: "archive" as const,
            label: chat.archived ? "Restore" : "Archive",
            icon: chat.archived ? ArchiveRestore : Archive,
            onSelect: actions.toggleArchive,
            separatorBefore: false,
          },
        ]
      : []),
    {
      id: "pin",
      label: pinned ? "Unpin from top" : "Pin to top",
      icon: pinned ? PinOff : Pin,
      onSelect: actions.togglePin,
      separatorBefore: archivable,
    },
    { id: "rename", label: "Rename", icon: Pencil, onSelect: actions.rename, separatorBefore: false },
    { id: "emoji", label: "Change icon", icon: Shapes, onSelect: actions.emoji, separatorBefore: false },
    ...(actions.group
      ? [
          {
            id: "group" as const,
            label: "Move to group",
            icon: FolderInput,
            onSelect: actions.group,
            separatorBefore: false,
          },
        ]
      : []),
    {
      id: "unread",
      label: chat.unread ? "Mark as read" : "Mark as unread",
      icon: chat.unread ? MailOpen : CircleDot,
      onSelect: actions.toggleUnread,
      separatorBefore: false,
    },
  ];
  if (actions.pinRight) {
    const right = actions.pinRight;
    items.push({
      id: "pin-right",
      label: right.pinned ? "Unpin from the right" : "Pin to the right",
      icon: right.pinned ? PanelRightClose : PanelRightOpen,
      onSelect: right.toggle,
      separatorBefore: false,
    });
  }
  if (!chat.archived && actions.transfer) {
    const choose = actions.transfer;
    items.push(
      {
        id: "invite",
        label: "Invite a colleague",
        icon: UserPlus,
        onSelect: () => choose("invite"),
        separatorBefore: true,
      },
      {
        id: "handoff",
        label: "Hand off to a team bot",
        icon: Bot,
        onSelect: () => choose("handoff"),
        separatorBefore: false,
      },
    );
  }
  if (actions.memory) {
    items.push({
      id: "memory",
      label: "Memory",
      icon: NotebookPen,
      onSelect: actions.memory,
      separatorBefore: true,
    });
  }
  if (actions.settings) {
    items.push({
      id: "settings",
      label: "Agent settings",
      icon: Settings2,
      onSelect: actions.settings,
      separatorBefore: !actions.memory,
    });
  }
  return items;
}

/** Where the menu lives: the open chat's header or a list row. */
export type AgentChatMenuPrefix = "agent-chat" | "agent-row";

/** A row's test id: `agent-chat-pin`, `agent-row-pin`, …; the header's emoji row is `agent-chat-emoji-item` (the tile is `agent-chat-emoji`). */
export function agentChatMenuTestId(prefix: AgentChatMenuPrefix, id: AgentChatMenuItemId): string {
  return prefix === "agent-chat" && id === "emoji" ? "agent-chat-emoji-item" : `${prefix}-${id}`;
}

// ---------------------------------------------------------------- the actions

export interface AgentChatActionDeps {
  /** `PATCH /agent-chats/:id`, optimistic; rejects when the API refuses (the caches already rolled back). */
  update: (patch: UpdateAgentChatRequest) => Promise<unknown>;
  markUnread: () => Promise<void>;
  markRead: () => Promise<void>;
  /** The chat was archived (the open chat moves away). */
  onArchived?: (() => void) | undefined;
  /** Undo brought it back. */
  onRestored?: (() => void) | undefined;
}

const toastError = (sentence: string, err: unknown) =>
  toast.error(sentence, { description: errorMessage(err) });

const archiveToastId = "agent-chat-archived";

/** Tie the shortcut to the lifetime of the latest toast, even when its row has already unmounted. */
function ArchiveShortcut({ agentId, undo }: { agentId: string; undo: () => Promise<void> }) {
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.repeat ||
        event.key.toLowerCase() !== "z" ||
        event.ctrlKey === event.metaKey ||
        event.altKey ||
        event.shiftKey
      )
        return;
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        (target.isContentEditable ||
          target.closest("input,textarea,select,[role=textbox],[role=dialog],[role=menu]"))
      )
        return;
      if (document.querySelector<HTMLElement>("[data-chat-list-agent]")?.dataset.chatListAgent !== agentId)
        return;
      event.preventDefault();
      toast.dismiss(archiveToastId);
      void undo();
    };
    document.addEventListener("keydown", keydown);
    return () => document.removeEventListener("keydown", keydown);
  }, [agentId, undo]);
  return (
    <kbd className="font-sans text-xs max-lg:hidden">{/Mac/.test(navigator.platform) ? "⌘ Z" : "Ctrl Z"}</kbd>
  );
}

/** What the menu's rows (and the picker and the title field) do to one chat, with the contract's toasts. */
export function agentChatActions(
  chat: Pick<AgentChatSummary, "agentId" | "pinnedAt" | "unread" | "archived">,
  deps: AgentChatActionDeps,
) {
  const restore = async () => {
    try {
      await deps.update({ archived: false });
      deps.onRestored?.();
    } catch (err) {
      toastError("Couldn't restore the chat", err);
    }
  };
  return {
    async togglePin() {
      try {
        await deps.update({ pinned: chat.pinnedAt === null });
      } catch (err) {
        toastError("Couldn't pin the chat", err);
      }
    },
    /** The title field toasts its own refusal ("Couldn't rename the chat"), so this one rejects. */
    rename(title: string): Promise<unknown> {
      return deps.update({ title });
    },
    async setEmoji(emoji: AgentChatEmojiKey) {
      try {
        await deps.update({ emoji });
      } catch (err) {
        toastError("Couldn't change the icon", err);
      }
    },
    async toggleUnread() {
      try {
        await (chat.unread ? deps.markRead() : deps.markUnread());
      } catch (err) {
        toastError("Couldn't mark the chat", err);
      }
    },
    async toggleArchive() {
      if (chat.archived) {
        try {
          await deps.update({ archived: false });
          toast.success("Chat restored");
        } catch (err) {
          toastError("Couldn't restore the chat", err);
        }
        return;
      }
      try {
        await deps.update({ archived: true });
      } catch (err) {
        toastError("Couldn't archive the chat", err);
        return;
      }
      deps.onArchived?.();
      let restored = false;
      const undo = async () => {
        if (restored) return;
        restored = true;
        await restore();
      };
      toast("Chat archived", {
        id: archiveToastId,
        duration: 6000,
        description: <ArchiveShortcut agentId={chat.agentId} undo={undo} />,
        action: { label: "Undo", onClick: undo },
      });
    },
  };
}

// ---------------------------------------------------------------- archiving the open chat

/** The chat to open after archiving `chatId`: the newest other active chat, pinned or not; null when none is left. */
export function nextChatAfterArchive<T extends { id: string; lastActivityAt: string; archived: boolean }>(
  pinned: readonly T[],
  chats: readonly T[],
  chatId: string,
): T | null {
  let best: T | null = null;
  for (const c of [...pinned, ...chats]) {
    if (c.id === chatId || c.archived) continue;
    if (!best || c.lastActivityAt > best.lastActivityAt) best = c;
  }
  return best;
}

/** Where archiving the open chat goes (UI-SPEC § 4.4): ≥ 768 the next chat (else New chat), < 768 the list. */
export function archiveDestination({
  agentId,
  next,
  desktop,
}: {
  agentId: string;
  next: { id: string } | null;
  desktop: boolean;
}): string {
  if (!desktop) return agentPath(agentId);
  return next ? agentChatPath(agentId, next.id) : newAgentChatPath(agentId);
}

/** The cached active list of an agent (no fetch): what archiving the open chat chooses from. */
export function cachedActiveChats(qc: QueryClient, agentId: string) {
  return flattenAgentChats(
    qc.getQueryData<InfiniteData<AgentChatListResponse, string | null>>(agentKeys.list(agentId, false)),
  );
}

// ---------------------------------------------------------------- read state

/** The chat's newest page: the cached live tail, else the newest message from the API. */
async function newestPage(qc: QueryClient, chatId: string): Promise<MessagePage> {
  const cached = qc.getQueryData<MessagePage>(chatKeys.messages(chatId));
  if (cached && cached.messages.length > 0) return cached;
  return api.get(`/api/v1/conversations/${chatId}/messages?limit=1`, { schema: MessagePageSchema });
}

/** The list, the chat's row, the switcher and the nav badge show the new read state. */
function refreshReadState(qc: QueryClient, chat: Pick<AgentChatSummary, "id" | "agentId">) {
  void qc.invalidateQueries({ queryKey: agentKeys.chats(chat.agentId) }, { cancelRefetch: false });
  void qc.invalidateQueries({ queryKey: agentKeys.chat(chat.id) }, { cancelRefetch: false });
  void qc.invalidateQueries({ queryKey: agentKeys.personal }, { cancelRefetch: false });
  void qc.invalidateQueries({ queryKey: queryKeys.me }, { cancelRefetch: false });
}

/** Mark as unread: the newest message and everything after it (the existing `markConversationUnread`, CHAT-09). */
export async function markAgentChatUnread(
  qc: QueryClient,
  chat: Pick<AgentChatSummary, "id" | "agentId">,
): Promise<void> {
  const newest = (await newestPage(qc, chat.id)).messages.at(-1);
  if (!newest) return;
  await markConversationUnread(qc, chat.id, newest.id);
  refreshReadState(qc, chat);
}

/** Mark as read: the cursor moves to the end and any "marked unread" hold of this tab ends. */
export async function markAgentChatReadToEnd(
  qc: QueryClient,
  chat: Pick<AgentChatSummary, "id" | "agentId">,
): Promise<void> {
  const { lastSeq } = await newestPage(qc, chat.id);
  setReadHold(chat.id, null);
  if (lastSeq > 0) {
    // The agent's first chat (its DM) is a badge row of the DM cache; the other chats post the cursor themselves.
    if (badgeRowOf(qc, chat.id)) markConversationRead(qc, chat.id, lastSeq, { force: true });
    else await api.post(`/api/v1/conversations/${chat.id}/read`, { body: { seq: lastSeq }, schema: Ok });
  }
  refreshReadState(qc, chat);
}

// ---------------------------------------------------------------- the hook and the menu

export interface AgentChatMenuHandlers {
  onTransfer?: ((mode: TransferMode) => void) | undefined;
  onRename: () => void;
  onEmoji: () => void;
  /** Offers Move to group (the list row). */
  onGroup?: (() => void) | undefined;
  /** Offers Memory as a row (the header below 1024 px, where its button does not show). */
  onMemory?: (() => void) | undefined;
  /** Offers Agent settings (the header). */
  onSettings?: (() => void) | undefined;
  /** Offers Pin to the right as a row (the header below 768; never the row menu or the window). */
  pinRight?: { pinned: boolean; toggle: () => void } | undefined;
  onArchived?: (() => void) | undefined;
  onRestored?: (() => void) | undefined;
}

/**
 * The shared item set for one chat, wired to the API: the header renders it with the `agent-chat` prefix, the list row
 * (plan 28) with `agent-row`. `actions` also serves the emoji picker (`setEmoji`) and the title field (`rename`).
 */
export function useAgentChatMenuItems(chat: AgentChatSummary, handlers: AgentChatMenuHandlers) {
  const qc = useQueryClient();
  const { mutateAsync } = useUpdateAgentChat();
  const actions = agentChatActions(chat, {
    update: (patch) => mutateAsync({ chatId: chat.id, agentId: chat.agentId, patch }),
    markUnread: () => markAgentChatUnread(qc, chat),
    markRead: () => markAgentChatReadToEnd(qc, chat),
    onArchived: handlers.onArchived,
    onRestored: handlers.onRestored,
  });
  const items = agentChatMenuItems(chat, {
    togglePin: () => void actions.togglePin(),
    rename: handlers.onRename,
    emoji: handlers.onEmoji,
    toggleUnread: () => void actions.toggleUnread(),
    toggleArchive: () => void actions.toggleArchive(),
    ...(handlers.onGroup ? { group: handlers.onGroup } : {}),
    ...(handlers.onTransfer ? { transfer: handlers.onTransfer } : {}),
    ...(handlers.onMemory ? { memory: handlers.onMemory } : {}),
    ...(handlers.onSettings ? { settings: handlers.onSettings } : {}),
    ...(handlers.pinRight ? { pinRight: handlers.pinRight } : {}),
  });
  return { items, actions };
}

/** Archive or Restore in one tap, beside the menu, on a row and in the open chat (ADR-0156). */
export function AgentArchiveButton({
  chat,
  onToggle,
  testId,
  className,
}: {
  chat: Pick<AgentChatSummary, "title" | "titleSource" | "archived" | "isFirstChat">;
  onToggle: () => void;
  testId: string;
  className?: string;
}) {
  if (!canArchive(chat)) return null;
  const label = chat.archived ? "Restore" : "Archive";
  return (
    <button
      type="button"
      title={label}
      aria-label={`${label} ${chatTitle(chat)}`}
      data-testid={testId}
      className={className}
      onClick={onToggle}
    >
      {chat.archived ? <ArchiveRestore /> : <Archive />}
    </button>
  );
}

/** The menu: a dropdown from 640 px, a bottom sheet titled with the chat below (`AiChatMenu`). */
export function AgentChatMenu({
  chat,
  items,
  open,
  onOpenChange,
  trigger,
  sheetReturnFocus,
  prefix = "agent-chat",
  testId = "agent-chat-menu",
}: {
  chat: Pick<AgentChatSummary, "title" | "titleSource">;
  items: readonly AgentChatMenuItemDescriptor[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  trigger: ReactElement;
  sheetReturnFocus?: RefObject<HTMLElement | null>;
  prefix?: AgentChatMenuPrefix;
  testId?: string;
}) {
  return (
    <AiChatMenu
      trigger={trigger}
      sheetReturnFocus={sheetReturnFocus}
      title={chatTitle(chat)}
      open={open}
      onOpenChange={onOpenChange}
      testId={testId}
    >
      {items.map((item) => (
        <Fragment key={item.id}>
          {item.separatorBefore ? <AiChatMenuSeparator /> : null}
          <AiChatMenuItem
            icon={<item.icon />}
            testId={agentChatMenuTestId(prefix, item.id)}
            onSelect={item.onSelect}
          >
            {item.label}
          </AiChatMenuItem>
        </Fragment>
      ))}
    </AiChatMenu>
  );
}
