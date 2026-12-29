"use client";

import { useQueryClient } from "@tanstack/react-query";
import { AppWindow, ArrowUpRight, PanelRightClose, X } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { type ReactNode, type Ref, useCallback } from "react";
import { AgentColorDot } from "@/components/agent/agent-color-dot";
import { AgentChatGlyph } from "@/components/agent/agent-emoji-tile";
import { agentChatPath, agentColorVar, chatTitle, welcomePath } from "@/components/agent/model";
import { InterviewGateNotice, useInterviewGate } from "@/components/agent/onboarding/interview-gate";
import { TurnActivityLine } from "@/components/agent/turn-activity-line";
import { PrivateBotChatView } from "@/components/chat/private-bot-chat-view";
import { FileDock } from "@/components/files/file-dock";
import { SharedViewer } from "@/components/files/shared-with-me";
import { Button, buttonVariants } from "@/components/ui/button";
import { SheetTitle } from "@/components/ui/sheet";
import { Spinner } from "@/components/ui/spinner";
import {
  agentKeys,
  markAgentChatRead,
  useAgentChat,
  useForgetReportedReadOnHold,
  usePersonalAgents,
} from "@/lib/agent-queries";
import { isApiError } from "@/lib/api";
import { useOpenChatWindow } from "@/lib/chat-window";
import { sharedFilePath } from "@/lib/file-refs";
import type { DockItem, DockMode } from "@/lib/right-dock";
import { cn } from "@/lib/utils";
import { pinSharedFile } from "./shell-context";

/**
 * What the right dock shows for each kind of item (07.23 D-06, UI-SPEC § 7.1, § 7.3). The frame (`right-dock.tsx`) owns
 * the region, the separator, the strip and the sheet; each kind gives it a `DockView`: its title and colours, the
 * header for a given frame (`DockChrome`) and the body. The `switch` is exhaustive: a new `DockItem` kind fails the type
 * check here until it renders.
 */

/** What the frame lets the header and body do. */
export interface DockChrome {
  mode: DockMode;
  /** Collapse to the strip (push and overlay; absent in the sheet). */
  onCollapse?: () => void;
  /** Push and overlay: unpin. The sheet: close it and keep the pin. */
  onClose: () => void;
  /** Clear the item (the sheet's Unpin, the unavailable state's Close). */
  onUnpin: () => void;
  /** The sheet focuses its Close button when it opens. */
  closeRef?: Ref<HTMLButtonElement>;
}

export interface DockView {
  /**
   * What the frame calls the item in its labels ("Pinned {noun}: {title}", "Resize pinned {noun}", "Show pinned
   * {noun}", "Close pinned {noun}", "Open pinned {noun}"), so the chat's labels stay exactly the 07.23 ones.
   */
  noun: "chat" | "file";
  /** The item's title ("" while it loads): the region's and the strip's names. */
  title: string;
  /** The agent colour (CSS value) for the 2 px top border and the unread dot, or null. */
  accent: string | null;
  /** The tile's soft background (CSS value), or null. */
  soft: string | null;
  glyph: ReactNode;
  /** The collapsed strip shows this tile (on `bg-muted`) instead of the glyph: a file's type tile. */
  tile?: ReactNode;
  /** Something new arrived the person has not read (the collapsed strip's dot). */
  unread: boolean;
  header: (chrome: DockChrome) => ReactNode;
  body: (chrome: DockChrome) => ReactNode;
}

export function DockContent({ item, children }: { item: DockItem; children: (view: DockView) => ReactNode }) {
  switch (item.kind) {
    case "agent_chat":
      return <AgentChatDock item={item}>{children}</AgentChatDock>;
    case "shared":
      return children({
        noun: "file",
        title: "Shared file",
        accent: null,
        soft: null,
        glyph: "F",
        unread: false,
        header: (chrome) => (
          <div className="flex min-h-12 items-center gap-2 border-b px-3">
            {chrome.mode === "sheet" ? (
              <SheetTitle className="flex-1 text-sm">Shared file</SheetTitle>
            ) : (
              <span className="flex-1 font-medium text-sm">Shared file</span>
            )}
            <Link
              className={iconButton}
              href={sharedFilePath(item.target)}
              aria-label="Open in Docs"
              prefetch={false}
              onClick={chrome.mode === "sheet" ? chrome.onClose : undefined}
            >
              <ArrowUpRight />
            </Link>
            {chrome.onCollapse ? (
              <button
                type="button"
                aria-label="Collapse pinned file"
                className={iconButton}
                onClick={chrome.onCollapse}
              >
                <PanelRightClose />
              </button>
            ) : null}
            {chrome.mode === "sheet" ? (
              <Button variant="ghost" onClick={chrome.onUnpin}>
                Unpin
              </Button>
            ) : null}
            <button
              type="button"
              aria-label="Close pinned file"
              ref={chrome.closeRef}
              className={iconButton}
              onClick={chrome.onClose}
            >
              <X />
            </button>
          </div>
        ),
        body: () => <SharedViewer target={item.target} host="dock" openCurrent={pinSharedFile} />,
      });
    case "file":
      return <FileDock item={item}>{children}</FileDock>;
    default: {
      // `work_session` (group K) is reserved; a new kind must render before it type-checks.
      const unhandled: never = item;
      return unhandled;
    }
  }
}

const iconButton = cn(
  buttonVariants({ variant: "ghost", size: "icon-sm" }),
  "shrink-0 text-muted-foreground max-lg:size-11",
);

const clientError = (err: unknown) => isApiError(err) && err.status < 500;

/** A personal agent's chat in the dock: its header (§ 7.3) and the shared private chat body, compact. */
function AgentChatDock({
  item,
  children,
}: {
  item: Extract<DockItem, { kind: "agent_chat" }>;
  children: (view: DockView) => ReactNode;
}) {
  const { conversationId: chatId, agentId } = item;
  const qc = useQueryClient();
  const chat = useAgentChat(chatId);
  const agents = usePersonalAgents();
  const openWindow = useOpenChatWindow();
  const router = useRouter();
  useForgetReportedReadOnHold(chatId);
  // Phase 35 (D-17): while the agent's interview runs, the dock shows the gate notice for any of its other chats.
  const gate = useInterviewGate(agentId).decide({ kind: "chat", botId: agentId, chatId });

  const agent = agents.data?.bots.find((b) => b.id === agentId) ?? null;
  const row = chat.data && chat.data.agentId === agentId ? chat.data : null;
  // A foreign, deleted or archived-by-the-system chat, another agent's chat, an agent that is gone: one state.
  const unavailable =
    (chat.isError && clientError(chat.error)) ||
    (chat.isSuccess && !row) ||
    (agents.isSuccess && !agent) ||
    (agents.isError && clientError(agents.error));
  const failed = !unavailable && (chat.isError || agents.isError);

  const markRead = useCallback((seq: number) => markAgentChatRead(qc, chatId, seq), [qc, chatId]);
  const linkFor = useCallback(
    (m: { id: string }) => `${agentChatPath(agentId, chatId)}?m=${encodeURIComponent(m.id)}`,
    [agentId, chatId],
  );
  const onLost = useCallback(() => {
    void qc.invalidateQueries({ queryKey: agentKeys.chats(agentId) });
    void qc.invalidateQueries({ queryKey: agentKeys.chat(chatId) });
  }, [qc, agentId, chatId]);

  const title = row && !unavailable ? chatTitle(row) : "";
  const accent = agent ? agentColorVar(agent.color) : null;
  const soft = agent ? agentColorVar(agent.color, "soft") : null;
  const glyph = <AgentChatGlyph emoji={row?.emoji ?? "chat"} />;

  const header = (chrome: DockChrome) => {
    const sheet = chrome.mode === "sheet";
    const titleClass = "truncate font-semibold text-sm leading-5";
    return (
      <div className="flex h-12 shrink-0 items-center gap-1 px-2" data-testid="dock-header">
        <span
          aria-hidden
          className="flex size-7 shrink-0 items-center justify-center rounded-md text-[16px] leading-none"
          style={soft ? { backgroundColor: soft } : undefined}
        >
          {glyph}
        </span>
        <div className="flex min-w-0 flex-1 flex-col justify-center px-1">
          {sheet ? (
            <SheetTitle className={titleClass}>{title || "Pinned chat"}</SheetTitle>
          ) : (
            <p className={titleClass}>{title}</p>
          )}
          {agent ? (
            <p className="flex min-w-0 items-center gap-1.5 text-muted-foreground text-xs leading-4">
              <AgentColorDot color={agent.color} />
              <span className="truncate">{agent.name}</span>
            </p>
          ) : null}
        </div>
        {unavailable ? null : (
          <Link
            href={agentChatPath(agentId, chatId)}
            aria-label="Open in My Alter"
            title="Open in My Alter"
            data-testid="dock-open-agent"
            className={iconButton}
            onClick={sheet ? chrome.onClose : undefined}
          >
            <ArrowUpRight />
          </Link>
        )}
        {/* § 7.3: not in the phone sheet (a popup there is only another tab). */}
        {sheet || unavailable ? null : (
          <button
            type="button"
            aria-label="Open in a window"
            title="Open in a window"
            data-testid="dock-open-window"
            className={iconButton}
            onClick={() => openWindow(chatId)}
          >
            <AppWindow />
          </button>
        )}
        {chrome.onCollapse ? (
          <button
            type="button"
            aria-label="Collapse"
            title="Collapse"
            aria-expanded="true"
            data-testid="dock-collapse"
            className={iconButton}
            onClick={chrome.onCollapse}
          >
            <PanelRightClose />
          </button>
        ) : null}
        {sheet ? (
          <Button
            variant="ghost"
            size="sm"
            data-testid="dock-unpin"
            className="shrink-0 max-lg:h-11"
            onClick={chrome.onUnpin}
          >
            Unpin
          </Button>
        ) : null}
        <button
          ref={chrome.closeRef}
          type="button"
          aria-label="Close pinned chat"
          title="Close pinned chat"
          data-testid="dock-close"
          className={iconButton}
          onClick={chrome.onClose}
        >
          <X />
        </button>
      </div>
    );
  };

  const body = (chrome: DockChrome) => {
    if (unavailable) return <DockUnavailable onClose={chrome.onUnpin} />;
    if (failed) {
      return (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
          <p className="text-[13px] text-muted-foreground">Couldn't load this chat.</p>
          <Button
            variant="outline"
            size="sm"
            className="max-lg:h-11"
            onClick={() => {
              void chat.refetch();
              void agents.refetch();
            }}
          >
            Try again
          </Button>
        </div>
      );
    }
    if (!row || !agent || gate === "pending") {
      return (
        <div className="flex flex-1 items-center justify-center text-muted-foreground" aria-busy>
          <Spinner />
        </div>
      );
    }
    if (gate === "stage") {
      // The action opens the stage in the main view; the phone sheet closes first so the stage is not under it.
      const sheet = chrome.mode === "sheet";
      return (
        <InterviewGateNotice
          agentName={agent.name}
          agentId={agentId}
          {...(sheet
            ? {
                onContinue: () => {
                  chrome.onClose();
                  router.push(welcomePath(agentId));
                },
              }
            : {})}
        />
      );
    }
    return (
      <PrivateBotChatView
        key={chatId}
        conversationId={chatId}
        bot={{ ...agent, scope: "personal" }}
        chat={row}
        // § 7.3: the activity strip sits right under the dock's header, at the top of the body, where the chat's
        // typing state lives (one Stop for the dock: the body's typing line offers none).
        header={(ctx) => (
          <TurnActivityLine
            conversationId={chatId}
            agent={agent}
            typers={ctx.typers}
            canStop
            variant="strip"
            className="h-9 px-3 max-lg:h-11"
          />
        )}
        variant="dock"
        linkFor={linkFor}
        markRead={markRead}
        onLost={onLost}
        unavailable={<DockUnavailable onClose={chrome.onUnpin} />}
        // The dock is a region, never a dialog: it does not take focus when it appears (§ Interaction, Dock).
        autoFocus={false}
        rootProps={{ "data-testid": "dock-chat", "data-chat-id": chatId }}
      />
    );
  };

  return children({ noun: "chat", title, accent, soft, glyph, unread: row?.unread === true, header, body });
}

/** The dock's chat is gone or no longer the person's (§ 7.3): one sentence and Close, which clears the item. */
function DockUnavailable({ onClose }: { onClose: () => void }) {
  return (
    <div
      className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center"
      data-testid="dock-unavailable"
    >
      <p className="text-[13px] text-muted-foreground">This chat isn't available anymore.</p>
      <Button
        variant="outline"
        size="sm"
        className="max-lg:h-11"
        data-testid="dock-unavailable-close"
        onClick={onClose}
      >
        Close
      </Button>
    </div>
  );
}
