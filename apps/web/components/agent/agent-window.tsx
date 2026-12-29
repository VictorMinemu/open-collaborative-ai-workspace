"use client";

import type { AgentChatSummary, AgentColor } from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { Ellipsis } from "lucide-react";
import { useRouter } from "next/navigation";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import { AiChatTitleInput } from "@/components/ai-chat/ai-chat-header";
import { LiveViewProvider } from "@/components/browser/live-view-provider";
import { PrivateBotChatView } from "@/components/chat/private-bot-chat-view";
import type { Typer } from "@/components/chat/typing";
import { FileViewerHost } from "@/components/files/file-viewer-host";
import { buttonVariants } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import {
  agentKeys,
  markAgentChatRead,
  useAgentChat,
  useAgentChatsLive,
  useForgetReportedReadOnHold,
  usePersonalAgents,
} from "@/lib/agent-queries";
import { isApiError } from "@/lib/api";
import { chatWindowPath } from "@/lib/chat-window";
import { cn } from "@/lib/utils";
import { AgentChatMenu, useAgentChatMenuItems } from "./agent-chat-menu";
import { AgentColorDot } from "./agent-color-dot";
import { AgentEmojiPicker } from "./agent-emoji-picker";
import { AgentEmojiTileButton } from "./agent-emoji-tile";
import { AgentUnavailable } from "./agent-empty-state";
import { agentChatPath, agentColorVar, chatTitle } from "./model";
import { InterviewGateNotice, useInterviewGate } from "./onboarding/interview-gate";
import { TurnActivityLine } from "./turn-activity-line";

/**
 * An agent chat in its own window (07.23 D-06, D-18; UI-SPEC § 7.7): what `/agent/c/<id>?window=1` renders instead of
 * the app shell. A bare `<main>` named by the chat's title, a 2 px agent-colour top border, an `h-12` header (the emoji
 * tile, the renamable title, the agent caption, the chat menu) and the shared private chat body in its window variant.
 *
 * Nothing that writes notifications, the title count or the desktop badge runs here (no OsNotifier, Pitfall 7): the main
 * window already does. The menu has no Pin to the right, Open in a window or Agent settings. Links inside open in the
 * window that opened this one, so the window never turns into a second copy of the app.
 */

/** The window's document title: "{emoji} {title} — {Agent}". */
export function agentWindowTitle(
  chat: Pick<AgentChatSummary, "emoji" | "title" | "titleSource">,
  agent: string,
) {
  return `${chatTitle(chat)} — ${agent}`;
}

export function AgentWindow({ conversationId }: { conversationId: string }) {
  const qc = useQueryClient();
  const chat = useAgentChat(conversationId);
  const agents = usePersonalAgents();
  useAgentChatsLive();
  useForgetReportedReadOnHold(conversationId);
  useLinksOpenInOpener();

  const row = chat.data ?? null;
  const agent = row ? (agents.data?.bots.find((b) => b.id === row.agentId) ?? null) : null;
  const clientError = (err: unknown) => isApiError(err) && err.status < 500;
  const unavailable =
    (chat.isError && clientError(chat.error)) ||
    (agents.isError && clientError(agents.error)) ||
    (row !== null && agents.isSuccess && !agent);

  const title = !unavailable && row && agent ? chatTitle(row) : "Agent chat";
  useEffect(() => {
    document.title = !unavailable && row && agent ? agentWindowTitle(row, agent.name) : "Agent chat";
  }, [row, agent, unavailable]);

  const markRead = useCallback(
    (seq: number) => markAgentChatRead(qc, conversationId, seq),
    [qc, conversationId],
  );
  const agentId = row?.agentId ?? null;
  // Phase 35 (D-17): while the agent's interview runs, the window shows the gate notice for any of its other chats.
  const router = useRouter();
  const interview = useInterviewGate(agent ? agentId : null);
  const gate = agentId ? interview.decide({ kind: "chat", botId: agentId, chatId: conversationId }) : "open";
  const interviewChat = interview.conversationId;
  const linkFor = useCallback(
    (m: { id: string }) =>
      agentId ? `${agentChatPath(agentId, conversationId)}?m=${encodeURIComponent(m.id)}` : "",
    [agentId, conversationId],
  );
  const onLost = useCallback(() => {
    if (agentId) void qc.invalidateQueries({ queryKey: agentKeys.chats(agentId) });
    void qc.invalidateQueries({ queryKey: agentKeys.chat(conversationId) });
  }, [qc, agentId, conversationId]);

  let body: ReactNode;
  if (unavailable) body = <AgentUnavailable kind="chat" />;
  else if (!row || !agent || gate === "pending") {
    body = (
      <div className="flex flex-1 items-center justify-center text-muted-foreground" aria-busy>
        <Spinner />
      </div>
    );
  } else if (gate === "stage") {
    // The action opens the interview conversation in this same window; with none named, the stage link (which the
    // window hands to the window that opened it).
    body = (
      <InterviewGateNotice
        agentName={agent.name}
        agentId={agent.id}
        {...(interviewChat ? { onContinue: () => router.replace(chatWindowPath(interviewChat)) } : {})}
      />
    );
  } else {
    body = (
      <PrivateBotChatView
        key={conversationId}
        conversationId={conversationId}
        bot={{ ...agent, scope: "personal" }}
        chat={row}
        header={(ctx) => <AgentWindowHeader agent={agent} chat={row} typers={ctx.typers} />}
        variant="window"
        linkFor={linkFor}
        markRead={markRead}
        onLost={onLost}
        unavailable={<AgentUnavailable kind="chat" />}
        autoFocus
        rootProps={{ "data-testid": "agent-chat", "data-chat-id": conversationId }}
      />
    );
  }

  return (
    // The live view of a bot's browser (Watch) works here too; it is not a notifier. `*:min-h-0`: the chat body (a
    // `flex-1` column child) is held to the window's height, so its message list scrolls and the composer stays in view.
    <LiveViewProvider>
      <main
        aria-label={title}
        data-testid="agent-window"
        style={!unavailable && agent ? { borderTopColor: agentColorVar(agent.color) } : undefined}
        className="flex h-dvh w-full min-w-0 flex-col overflow-hidden border-t-2 bg-background pt-[env(safe-area-inset-top)] *:min-h-0"
      >
        {body}
        {/* 07.25 D-42: chat files open in the shared viewer here too (no dock in a window). */}
        <FileViewerHost inWindow />
      </main>
    </LiveViewProvider>
  );
}

const iconButton = cn(
  buttonVariants({ variant: "ghost", size: "icon-sm" }),
  "shrink-0 text-muted-foreground data-popup-open:bg-accent max-lg:size-11",
);

/**
 * The window's header (§ 7.7): emoji tile, renamable title, agent caption, chat menu. While the agent works the caption
 * reads "● {Agent} · Working… · Stop" (the window's one Stop; its chat body offers none).
 */
function AgentWindowHeader({
  agent,
  chat,
  typers,
}: {
  agent: { id: string; name: string; color: AgentColor };
  chat: AgentChatSummary;
  typers: readonly Typer[];
}) {
  const [editing, setEditing] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const pending = chat.titleSource === "pending";
  // The window's menu: no Pin to the right, no Open in a window, no Agent settings (§ 7.7).
  const { items, actions } = useAgentChatMenuItems(chat, {
    onRename: () => setEditing(true),
    onEmoji: () => requestAnimationFrame(() => setPickerOpen(true)),
  });

  return (
    <header
      data-testid="agent-window-header"
      className="flex h-12 shrink-0 items-center gap-1 border-b px-2 max-lg:h-auto max-lg:min-h-12 max-lg:py-1"
    >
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
      <div className="flex min-w-0 flex-1 flex-col justify-center">
        {editing ? (
          <AiChatTitleInput
            chat={{ id: chat.id, title: pending ? "" : chat.title }}
            onDone={() => setEditing(false)}
            onSave={(title) => actions.rename(title)}
            testId="agent-chat-title-input"
            className="mx-1 max-lg:h-11"
          />
        ) : (
          <h1 className="flex min-w-0 items-center">
            <button
              type="button"
              title="Rename"
              data-testid="agent-chat-title"
              onClick={() => setEditing(true)}
              className={cn(
                "min-w-0 truncate rounded-md px-1 text-left font-semibold text-sm leading-5 outline-none transition-colors hover:bg-accent/60 focus-visible:ring-[3px] focus-visible:ring-ring/30 max-lg:min-h-11",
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
        )}
        <p className="flex min-w-0 items-center gap-1.5 px-1 text-muted-foreground text-xs leading-4">
          <AgentColorDot color={agent.color} />
          <span className="truncate">{agent.name}</span>
          <TurnActivityLine conversationId={chat.id} agent={agent} typers={typers} canStop variant="inline" />
        </p>
      </div>
      <AgentChatMenu
        chat={chat}
        items={items}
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
    </header>
  );
}

/**
 * A same-origin link clicked in the window opens in the window that opened it (the web popup's opener), else in a new
 * tab (the desktop app hands it to the system browser), so this window never becomes a second copy of the app with its
 * own notifier. Downloads, new-tab clicks and other origins are left to the browser.
 */
function useLinksOpenInOpener() {
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const a = e.target instanceof Element ? e.target.closest("a[href]") : null;
      if (!(a instanceof HTMLAnchorElement) || a.hasAttribute("download")) return;
      if (a.target && a.target !== "_self") return;
      const url = new URL(a.href, window.location.href);
      if (url.origin !== window.location.origin) return;
      if (url.pathname === window.location.pathname && url.search === window.location.search) return;
      e.preventDefault();
      e.stopPropagation();
      const opener = window.opener as Window | null;
      if (opener && !opener.closed) {
        try {
          opener.location.assign(url.href);
          opener.focus();
          return;
        } catch {
          // Not reachable (another origin took the opener): a new tab instead.
        }
      }
      window.open(url.href, "_blank", "noopener");
    };
    document.addEventListener("click", onClick, true);
    return () => document.removeEventListener("click", onClick, true);
  }, []);
}
