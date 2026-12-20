"use client";

import type { AgentChatSummary, PersonalAgent, PersonalAgentsResponse } from "@ocw/contracts";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { CheckCheck, Search } from "lucide-react";
import { useParams } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Tooltip } from "@/components/ui/tooltip";
import { agentKeys, useAgentChatRows, usePersonalAgents, useReadAllAgentChats } from "@/lib/agent-queries";
import { cn } from "@/lib/utils";
import {
  agentSearch,
  onSearchShortcut,
  registerAgentSearchToggle,
  useAgentSearch,
} from "./agent-chat-search";
import { AgentSwitcher } from "./agent-switcher";
import { resolveAgentRoute } from "./model";

/**
 * The list half of the Agent band (UI-SPEC § 1.1, § 4.1 row 1, U-1): the agent switcher, then (`ml-auto`) Search chats
 * and Mark all as read. While the agent loads, the band shows the switcher's skeleton. `/` with focus in the band opens
 * search, as it does from the list below it.
 */
export function AgentListHeader({ agent }: { agent: PersonalAgent | null }) {
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: `/` from the column's own controls (rows, buttons) opens search; the container itself does nothing
    <div
      data-testid="agent-list-header"
      className="flex min-h-14 shrink-0 items-center gap-2 border-b px-2 pt-[env(safe-area-inset-top)] max-lg:gap-1"
      onKeyDown={agent ? onSearchShortcut(agent.id) : undefined}
    >
      {agent ? (
        <BandControls agent={agent} />
      ) : (
        <>
          <Skeleton className="ml-2 size-6 rounded-full" />
          <Skeleton className="h-4 w-24" />
        </>
      )}
    </div>
  );
}

function BandControls({ agent }: { agent: PersonalAgent }) {
  const qc = useQueryClient();
  const agents = usePersonalAgents();
  const { query, pinned, chats } = useAgentChatRows(agent.id);
  const readAll = useReadAllAgentChats(agent.id);
  const search = useAgentSearch(agent.id);
  const params = useParams<{ slug?: string[] }>();

  const rows = [...pinned, ...chats];
  // The switcher's data when loaded (it refreshes live); the section's copy of this agent otherwise.
  const current = agents.data?.bots.find((b) => b.id === agent.id) ?? agent;
  const unread = hasUnreadChats({
    unreadChats: current.unreadChats,
    rows,
    complete: query.isSuccess && !query.hasNextPage,
  });

  // The open chat of this agent (from the URL): its unread state is being cleared by reading it.
  const route = resolveAgentRoute(params?.slug);
  const openChatId = route.kind === "chat" || route.kind === "chatById" ? route.chatId : null;
  const openChatUnread = !!openChatId && rows.some((c) => c.id === openChatId && c.unread);

  return (
    <>
      <AgentSwitcher
        agents={agents.data?.bots ?? [agent]}
        current={current}
        max={agents.data?.max ?? 0}
        canCreate={agents.data?.canCreate ?? false}
        openChatUnread={openChatUnread}
      />
      {current.status === "disabled" ? (
        <span className="shrink-0 text-[12px] text-muted-foreground max-sm:sr-only">Turned off</span>
      ) : null}
      <div className="ml-auto flex shrink-0 items-center gap-1">
        <Tooltip content="Search chats">
          <Button
            ref={registerAgentSearchToggle}
            variant="ghost"
            size="icon-sm"
            aria-label="Search chats"
            aria-expanded={search.open}
            data-testid="agent-search-toggle"
            onClick={() => (search.open ? agentSearch.close() : agentSearch.open(agent.id))}
            className="max-lg:size-11"
          >
            <Search />
          </Button>
        </Tooltip>
        <Tooltip content={markAllReadHint(unread)}>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Mark all chats as read"
            aria-disabled={unread ? undefined : true}
            data-testid="agent-mark-all-read"
            onClick={() => {
              if (unread) markAllRead(qc, agent.id, readAll.mutate);
            }}
            className={cn("max-lg:size-11", !unread && "cursor-default opacity-50 hover:bg-transparent")}
          >
            <CheckCheck />
          </Button>
        </Tooltip>
      </div>
    </>
  );
}

/**
 * Whether any chat of the agent is unread. A complete list is the truth (the server count lags an optimistic clear);
 * while pages are missing, the server's count of unread chats stands in for them.
 */
export function hasUnreadChats({
  unreadChats,
  rows,
  complete,
}: {
  unreadChats: number;
  rows: readonly Pick<AgentChatSummary, "unread">[];
  complete: boolean;
}): boolean {
  if (rows.some((c) => c.unread)) return true;
  return !complete && unreadChats > 0;
}

/** The button's pointer hint: what it does, or why it does nothing. */
export function markAllReadHint(unread: boolean): string {
  return unread ? "Mark all chats as read" : "Nothing unread";
}

/**
 * Mark all as read (D-05, R16): one POST. The rows' dots clear at once in `useReadAllAgentChats` (rolled back there on
 * failure); this also clears the agent's count in the switcher data, so the pill and the nav badge drop with them, and
 * a failure restores it and says so.
 */
export function markAllRead(
  qc: QueryClient,
  agentId: string,
  mutate: (vars: undefined, opts: { onError: () => void }) => void,
): void {
  const before = qc.getQueryData<PersonalAgentsResponse>(agentKeys.personal);
  if (before) {
    qc.setQueryData<PersonalAgentsResponse>(agentKeys.personal, {
      ...before,
      bots: before.bots.map((b) => (b.id === agentId ? { ...b, unreadChats: 0 } : b)),
    });
  }
  mutate(undefined, {
    onError: () => {
      if (before) qc.setQueryData(agentKeys.personal, before);
      toast.error("Couldn't mark your chats as read");
    },
  });
}
