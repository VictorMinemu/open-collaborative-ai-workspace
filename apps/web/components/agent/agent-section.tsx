"use client";

import type { AgentChatSummary, PersonalAgent } from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { BotMessageSquare, Lock } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { type ReactNode, useCallback, useEffect } from "react";
import { PrivateBotChatView } from "@/components/chat/private-bot-chat-view";
import { EmptyState } from "@/components/common/empty-state";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { useIsDesktop } from "@/hooks/use-media-query";
import {
  agentKeys,
  markAgentChatRead,
  useAgentChat,
  useAgentChatRows,
  useAgentChatsLive,
  usePersonalAgents,
} from "@/lib/agent-queries";
import { isApiError } from "@/lib/api";
import { AgentChatHeader } from "./agent-chat-header";
import { AgentChatList } from "./agent-chat-list";
import { AgentListHeader } from "./agent-list-header";
import {
  type AgentRoute,
  agentChatPath,
  agentPath,
  newestChat,
  pickAgent,
  readLastAgent,
  resolveAgentRoute,
  writeLastAgent,
} from "./model";
import { NewAgentChat } from "./new-agent-chat";

/**
 * The Agent section (07.23 D-01, D-02; UI-SPEC § Routes, § 1): a person's personal agents, each with its chats.
 * `/agent` opens the last-used agent (else the first by name); `/agent/<botId>` its newest chat on a wide screen and
 * its list on a phone; `/agent/<botId>/c/<id>` a chat; `/agent/<botId>/new` the New chat screen; `/agent/c/<id>` a chat
 * whose agent comes from the API (the window, ⌘K and notifications know only the chat id).
 *
 * Layout (U-1): one 56 px band split over the list column and the chat column, so it reads as one top bar. Below 768 the
 * list and the chat are two screens. The web never decides access: a foreign or unknown id is the API's 404 (or simply
 * not one of the person's agents), shown as the same "isn't available" state (T-07.23-18-01).
 */
export function AgentSection({ slug }: { slug: string[] | undefined }) {
  const route = resolveAgentRoute(slug);
  const isDesktop = useIsDesktop();
  const router = useRouter();
  const agents = usePersonalAgents();
  useAgentChatsLive();

  // The chat named by `/agent/c/<id>` (its agent comes from the API) or by `/agent/<botId>/c/<id>` (the header row).
  const chatId = route.kind === "chat" || route.kind === "chatById" ? route.chatId : null;
  const chat = useAgentChat(chatId);
  const botId =
    route.kind === "agent" || route.kind === "chat" || route.kind === "new"
      ? route.botId
      : route.kind === "chatById"
        ? (chat.data?.agentId ?? null)
        : null;
  const bots = agents.data?.bots ?? [];
  const agent = botId ? (bots.find((b) => b.id === botId) ?? null) : null;

  // Opening an agent (or one of its chats) makes it the one `/agent` opens next time.
  useEffect(() => {
    if (agent) writeLastAgent(agent.id);
  }, [agent]);

  // `/agent` → the remembered agent, else the first by name.
  const home = route.kind === "home" && agents.data ? pickAgent(agents.data.bots, readLastAgent()) : null;
  useEffect(() => {
    if (home) router.replace(agentPath(home.id));
  }, [home, router]);

  const body = (() => {
    if (route.kind === "unknown") return <AgentUnavailable />;
    if (agents.isPending || (route.kind === "chatById" && chat.isPending)) return <SectionLoading />;
    if (agents.isError) {
      return (
        <EmptyState icon={BotMessageSquare} title="Couldn't load your agent." description="">
          <Button variant="outline" className="max-lg:h-11" onClick={() => void agents.refetch()}>
            Try again
          </Button>
        </EmptyState>
      );
    }
    if (route.kind === "home") return bots.length === 0 ? <NoAgentYet /> : <SectionLoading />;
    if (route.kind === "chatById" && (chat.isError || !agent)) return <ChatUnavailable />;
    if (!agent) return <AgentUnavailable />;
    return <AgentWorkspace agent={agent} route={route} chat={chat} isDesktop={isDesktop} />;
  })();

  return (
    <div className="flex min-w-0 flex-1" data-testid="agent-section">
      {body}
    </div>
  );
}

/** The resolved agent's list and open chat (or New chat), laid out for the width. */
function AgentWorkspace({
  agent,
  route,
  chat,
  isDesktop,
}: {
  agent: PersonalAgent;
  route: AgentRoute;
  chat: ReturnType<typeof useAgentChat>;
  isDesktop: boolean;
}) {
  const router = useRouter();
  const list = useAgentChatRows(agent.id);
  const openChatId = route.kind === "chat" || route.kind === "chatById" ? route.chatId : null;

  // `/agent/<botId>` on a wide screen opens the newest chat; with none, the New chat screen shows in place.
  const newest =
    route.kind === "agent" && isDesktop && list.query.isSuccess ? newestChat(list.pinned, list.chats) : null;
  useEffect(() => {
    if (newest) router.replace(agentChatPath(agent.id, newest.id));
  }, [newest, router, agent.id]);

  const listColumn = (
    <div
      className={
        isDesktop
          ? "flex w-64 shrink-0 flex-col border-r bg-sidebar/50 xl:w-72 dark:bg-sidebar/40"
          : "flex min-w-0 flex-1 flex-col"
      }
    >
      <AgentListHeader agent={agent} />
      <AgentChatList agent={agent} activeChatId={openChatId} />
    </div>
  );

  const back = isDesktop ? null : agentPath(agent.id);
  let chatColumn: ReactNode;
  if (openChatId) {
    chatColumn = (
      <AgentChatColumn agent={agent} chatId={openChatId} chat={chat} backHref={back} isDesktop={isDesktop} />
    );
  } else if (route.kind === "new" || (route.kind === "agent" && list.query.isSuccess && !newest)) {
    chatColumn = (
      <NewAgentChat
        key={agent.id}
        agent={agent}
        autoFocus={isDesktop}
        header={<AgentChatHeader agent={agent} chat={null} backHref={back} />}
      />
    );
  } else {
    chatColumn = <ChatLoading />;
  }

  // Below 768: `/agent/<botId>` is the list screen; a chat or New chat is the other screen.
  if (!isDesktop) return route.kind === "agent" ? listColumn : chatColumn;
  return (
    <>
      {listColumn}
      <div className="flex min-w-0 flex-1 flex-col">{chatColumn}</div>
    </>
  );
}

/** One open chat: its row from the API (owner only), then the shared private chat body under the agent header. */
function AgentChatColumn({
  agent,
  chatId,
  chat,
  backHref,
  isDesktop,
}: {
  agent: PersonalAgent;
  chatId: string;
  chat: ReturnType<typeof useAgentChat>;
  backHref: string | null;
  isDesktop: boolean;
}) {
  const qc = useQueryClient();
  const markRead = useCallback((seq: number) => markAgentChatRead(qc, chatId, seq), [qc, chatId]);
  const linkFor = useCallback(
    (m: { id: string }) => `${agentChatPath(agent.id, chatId)}?m=${encodeURIComponent(m.id)}`,
    [agent.id, chatId],
  );
  const onLost = useCallback(() => {
    void qc.invalidateQueries({ queryKey: agentKeys.chats(agent.id) });
    void qc.invalidateQueries({ queryKey: agentKeys.chat(chatId) });
  }, [qc, agent.id, chatId]);

  if (chat.isPending) return <ChatLoading />;
  // Unknown, foreign or another agent's chat: one identical state (T-07.23-18-01).
  if (chat.isError || !chat.data || chat.data.agentId !== agent.id) {
    return isApiError(chat.error) && chat.error.status >= 500 ? (
      <EmptyState icon={Lock} title="Couldn't load this chat" description="">
        <Button variant="outline" className="max-lg:h-11" onClick={() => void chat.refetch()}>
          Try again
        </Button>
      </EmptyState>
    ) : (
      <ChatUnavailable />
    );
  }
  const row: AgentChatSummary = chat.data;
  return (
    <PrivateBotChatView
      key={chatId}
      conversationId={chatId}
      bot={{ ...agent, scope: "personal" }}
      chat={row}
      header={<AgentChatHeader agent={agent} chat={row} backHref={backHref} />}
      variant="page"
      linkFor={linkFor}
      markRead={markRead}
      onLost={onLost}
      unavailable={<ChatUnavailable />}
      autoFocus={isDesktop}
      rootProps={{ "data-testid": "agent-chat", "data-chat-id": chatId }}
    />
  );
}

function SectionLoading() {
  return (
    <div className="flex flex-1 items-center justify-center text-muted-foreground">
      <Spinner />
    </div>
  );
}

function ChatLoading() {
  return (
    <div className="flex flex-1 items-center justify-center text-muted-foreground" aria-busy>
      <Spinner />
    </div>
  );
}

function NoAgentYet() {
  return (
    <EmptyState
      icon={BotMessageSquare}
      title="No agent yet"
      description="Create your personal agent to start chatting with it here."
    />
  );
}

function AgentUnavailable() {
  return (
    <EmptyState
      icon={Lock}
      title="This agent isn't available"
      description="It may have been deleted, or the link belongs to someone else."
    >
      <Button variant="outline" className="max-lg:h-11" render={<Link href="/agent" />}>
        Back to Agent
      </Button>
    </EmptyState>
  );
}

function ChatUnavailable() {
  return (
    <EmptyState
      icon={Lock}
      title="This chat isn't available"
      description="It may have been archived by a system change, or the link belongs to someone else's agent."
    >
      <Button variant="outline" className="max-lg:h-11" render={<Link href="/agent" />}>
        Back to Agent
      </Button>
    </EmptyState>
  );
}
