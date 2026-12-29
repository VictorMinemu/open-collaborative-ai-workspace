"use client";

import type { AgentChatSummary } from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import {
  AppWindow,
  ChevronLeft,
  Download,
  Ellipsis,
  NotebookPen,
  PanelRightClose,
  PanelRightOpen,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { AiChatTitleInput } from "@/components/ai-chat/ai-chat-header";
import { BotSettingsSheet } from "@/components/bots/bot-settings-sheet";
import { MemoryPanel } from "@/components/bots/memory-panel";
import { ExportDialog } from "@/components/chat/export-dialog";
import type { Typer } from "@/components/chat/typing";
import { TransferDialog } from "@/components/sharing/transfer-dialog";
import { useRightDock } from "@/components/shell/right-dock";
import { Button, buttonVariants } from "@/components/ui/button";
import { useIsDesktop, useMediaQuery } from "@/hooks/use-media-query";
import { useToastClearance } from "@/hooks/use-toast-clearance";
import { useBotCapabilities, useBotMemories } from "@/lib/capability-queries";
import { useOpenChatWindow } from "@/lib/chat-window";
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
import { AgentEmojiTile, AgentEmojiTileButton } from "./agent-emoji-tile";
import { agentChatPath, awaitsTitle, chatTitle } from "./model";
import { TurnActivityLine } from "./turn-activity-line";

/**
 * The chat half of the Agent band (UI-SPEC § 5.1, U-1): one `h-14 border-b` row beside the list header, so the two read
 * as one top bar. The back link on phones, the emoji tile (a button: Change icon, § 6), the `<h1>` title (a button:
 * Rename in place, the owner's title wins for good, D-04), the Archived badge, the Memory button from 1024 px and the
 * chat menu (§ 5.2). From 768 px Pin to the right (a toggle: the chat is the right dock's item, plan 30) and Open in a
 * window; below, Pin to the right is a menu row. Below 1024 px Memory is a menu row too.
 *
 * While the agent works in this chat (an `agent.typing` naming its turn) the activity line shows "Working… · Stop"
 * (§ 5.3, D-09): under the title from 1024 px, as a 44 px strip under the header below (on a touch screen the title's
 * 44 px target leaves no room for a second line in the 56 px band). The owner may always stop their agent.
 *
 * `chat: null` is the New chat screen (§ 5.8): the 💬 tile and "New chat", not renamable.
 */
export function AgentChatHeader({
  agent,
  chat,
  backHref,
  onBack,
  typers = [],
  home = false,
}: {
  home?: boolean;
  agent: { id: string; name: string; color: string };
  chat: AgentChatSummary | null;
  /** Below 768 the chat is its own screen: the back link to the list comes first (44 × 44). */
  backHref: string | null;
  onBack?: () => void;
  /** Who is typing in the chat (the chat body's typing state): the agent's running turn drives the activity line. */
  typers?: readonly Typer[];
}) {
  const wide = useMediaQuery("(min-width: 1024px)", true);
  const header = useRef<HTMLElement>(null);
  useToastClearance(header, "top");
  return (
    <header ref={header} data-testid="agent-chat-header" className="shrink-0">
      <div className="@container/agent-header flex min-h-14 shrink-0 items-center gap-1.5 border-b border-border/70 px-2 pt-[env(safe-area-inset-top)] sm:px-4">
        {backHref ? (
          <Link
            href={backHref}
            onClick={(event) => {
              if (onBack) {
                event.preventDefault();
                onBack();
              }
            }}
            aria-label={onBack ? "Back" : "All chats"}
            data-testid="agent-back"
            className="-ml-1 inline-flex size-11 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/40"
          >
            <ChevronLeft className="size-5" />
          </Link>
        ) : null}
        {chat ? (
          <OpenChatHeader agent={agent} chat={chat} activity={wide ? typers : null} />
        ) : (
          <>
            <AgentEmojiTile emoji="chat" size="header" color={agent.color} tinted />
            <div className="flex min-w-0 flex-1 flex-col justify-center">
              <h1 className="flex min-w-0 items-center">
                <span
                  data-testid="agent-chat-title"
                  className="min-w-0 truncate px-1 py-0.5 font-semibold text-[15px] text-muted-foreground tracking-tight"
                >
                  {home ? agent.name : "New chat"}
                </span>
              </h1>
            </div>
          </>
        )}
      </div>
      {/* The phone's activity strip also needs clearance above a queue notification. */}
      {chat && !wide ? (
        <TurnActivityLine conversationId={chat.id} agent={agent} typers={typers} canStop variant="strip" />
      ) : null}
    </header>
  );
}

const iconButton = cn(
  buttonVariants({ variant: "ghost", size: "icon-sm" }),
  "shrink-0 text-muted-foreground data-popup-open:bg-accent max-lg:size-11",
);

/** The open chat's tile, title, Memory and menu: everything the owner changes from the header. */
function OpenChatHeader({
  agent,
  chat,
  activity,
}: {
  agent: { id: string; name: string; color: string };
  chat: AgentChatSummary;
  /** The typers for the activity line under the title; null = it shows as a strip under the header instead. */
  activity: readonly Typer[] | null;
}) {
  const qc = useQueryClient();
  const router = useRouter();
  const desktop = useIsDesktop();
  const wide = useMediaQuery("(min-width: 1024px)", true);
  const [editing, setEditing] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [transfer, setTransfer] = useState<TransferMode | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsMounted, setSettingsMounted] = useState(false);
  const [memoryOpen, setMemoryOpen] = useState(false);
  // Where archiving took the person (Undo returns only from there).
  const archivedTo = useRef<string | null>(null);

  // What the agent remembers about its owner (D-10), as the DM header shows it: while memory is on or a note exists.
  const capabilities = useBotCapabilities(agent.id);
  const memories = useBotMemories(agent.id);
  const memoryOn = capabilities.data ? capabilities.data.effective.memory.effective : undefined;
  const showMemory = memoryOn === true || (memories.data?.items.length ?? 0) > 0;

  // Pin to the right (§ 5.1, D-06): only inside the shell, where the dock lives (never in the `?window=1` window).
  const dock = useRightDock();
  const openWindow = useOpenChatWindow();
  const pinnedRight = dock?.isPinned(chat.id) ?? false;
  const toggleRight = () => {
    if (!dock) return;
    if (pinnedRight) dock.unpin();
    else dock.pin({ kind: "agent_chat", conversationId: chat.id, agentId: chat.agentId });
  };

  const pending = awaitsTitle(chat);
  const { items, actions } = useAgentChatMenuItems(chat, {
    onTransfer: chat.canTransfer ? (mode) => requestAnimationFrame(() => setTransfer(mode)) : undefined,
    // Below 768 the header has no room for the button: Pin to the right is a menu row.
    pinRight: dock && !desktop ? { pinned: pinnedRight, toggle: toggleRight } : undefined,
    onRename: () => setEditing(true),
    // After the menu closed and returned focus to its trigger, so the picker keeps focus.
    onEmoji: () => requestAnimationFrame(() => setPickerOpen(true)),
    // Below 1024 the Memory button does not show: Memory is a menu row, so a phone still reaches the panel (§ 5.4).
    onMemory: showMemory && !wide ? () => setMemoryOpen(true) : undefined,
    onSettings: () => {
      setSettingsMounted(true);
      setSettingsOpen(true);
    },
    onArchived: () => {
      const { pinned, chats } = cachedActiveChats(qc, agent.id);
      const to = archiveDestination({
        agentId: agent.id,
        next: nextChatAfterArchive(pinned, chats, chat.id),
        desktop,
      });
      archivedTo.current = to;
      router.replace(to);
    },
    onRestored: () => {
      // Undo returns to the chat only while the person is still where archiving took them.
      if (archivedTo.current !== null && window.location.pathname === archivedTo.current) {
        router.replace(agentChatPath(agent.id, chat.id));
      }
    },
  });

  return (
    <>
      <AgentEmojiPicker
        value={chat.emoji}
        open={pickerOpen}
        onOpenChange={setPickerOpen}
        onPick={(key) => void actions.setEmoji(key)}
        trigger={
          <AgentEmojiTileButton
            emoji={chat.emoji}
            color={agent.color}
            aria-label="Change icon"
            title="Change icon"
            data-testid="agent-chat-emoji"
          />
        }
      />
      {editing ? (
        <AiChatTitleInput
          chat={{ id: chat.id, title: pending ? "" : chat.title }}
          onDone={() => setEditing(false)}
          onSave={(title) => actions.rename(title)}
          testId="agent-chat-title-input"
          className="mx-1 max-lg:h-11"
        />
      ) : (
        <div className="flex min-w-0 flex-1 flex-col justify-center">
          <h1 className="flex min-w-0 items-center">
            <button
              type="button"
              title="Rename"
              data-testid="agent-chat-title"
              onClick={() => setEditing(true)}
              className={cn(
                "min-w-0 truncate rounded-md px-1 py-0.5 text-left font-semibold text-base tracking-[-0.025em] outline-none transition-colors hover:bg-accent/60 focus-visible:ring-[3px] focus-visible:ring-ring/30 max-lg:min-h-11",
                pending && "text-muted-foreground",
              )}
            >
              {chatTitle(chat)}
            </button>
            {chat.archived ? (
              <span
                data-testid="agent-chat-archived-badge"
                className="ml-1.5 shrink-0 rounded-[4px] bg-muted px-1.5 py-px font-medium text-[11px] text-muted-foreground"
              >
                Archived
              </span>
            ) : null}
          </h1>
          {activity ? (
            <TurnActivityLine
              conversationId={chat.id}
              agent={agent}
              typers={activity}
              canStop
              variant="line"
            />
          ) : null}
        </div>
      )}
      {showMemory ? (
        <Button
          variant="ghost"
          size="sm"
          aria-label={`What ${agent.name} remembers about you`}
          title={`What ${agent.name} remembers about you`}
          data-testid="bot-memory"
          onClick={() => setMemoryOpen(true)}
          className="hidden shrink-0 lg:inline-flex"
        >
          <NotebookPen />
          <span className="hidden @[24rem]/agent-header:inline">Memory</span>
        </Button>
      ) : null}
      {dock && desktop ? (
        <button
          type="button"
          aria-pressed={pinnedRight}
          aria-label={pinnedRight ? "Unpin from the right" : "Pin to the right"}
          title={pinnedRight ? "Unpin from the right" : "Pin to the right"}
          data-testid="agent-pin-right"
          className={cn(iconButton, pinnedRight && "bg-accent text-foreground")}
          onClick={toggleRight}
        >
          {pinnedRight ? <PanelRightClose /> : <PanelRightOpen />}
        </button>
      ) : null}
      {/* § 7.6: hidden below 768, where a popup is only another tab. */}
      {desktop ? (
        <button
          type="button"
          aria-label="Open in a window"
          title="Open in a window"
          data-testid="agent-open-window"
          className={iconButton}
          onClick={() => openWindow(chat.id)}
        >
          <AppWindow />
        </button>
      ) : null}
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
        testId="agent-chat-archive-button"
        className={iconButton}
      />
      <AgentChatMenu
        chat={chat}
        items={[
          ...items,
          {
            id: "export",
            label: "Export conversation",
            icon: Download,
            onSelect: () => requestAnimationFrame(() => setExportOpen(true)),
            separatorBefore: true,
          },
        ]}
        open={menuOpen}
        onOpenChange={setMenuOpen}
        trigger={
          <button
            type="button"
            aria-label="Chat options"
            title="Chat options"
            data-testid="agent-chat-menu-button"
            className={iconButton}
          >
            <Ellipsis />
          </button>
        }
      />
      <ExportDialog conversationId={chat.id} open={exportOpen} onOpenChange={setExportOpen} />
      {settingsMounted ? (
        <BotSettingsSheet agentId={agent.id} open={settingsOpen} onOpenChange={setSettingsOpen} />
      ) : null}
      {showMemory || memoryOpen ? (
        <MemoryPanel
          agentId={agent.id}
          botName={agent.name}
          open={memoryOpen}
          onOpenChange={setMemoryOpen}
          memoryOn={memoryOn ?? true}
        />
      ) : null}
    </>
  );
}
