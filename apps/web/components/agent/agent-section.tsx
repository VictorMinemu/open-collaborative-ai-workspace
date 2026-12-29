"use client";

import { type AgentChatSummary, Id, type PersonalAgent } from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { Lock } from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { PrivateBotChatView } from "@/components/chat/private-bot-chat-view";
import { EmptyState } from "@/components/common/empty-state";
import { FilesPage } from "@/components/files/files-page";
import { SharedWithMe } from "@/components/files/shared-with-me";
import { OwnerConsents } from "@/components/messaging/owner-consent";
import { WhatsAppPage } from "@/components/messaging/personal/whatsapp-page";
import { ModuleOff, useModule } from "@/components/shell/module-gate";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { useIsDesktop } from "@/hooks/use-media-query";
import {
  agentKeys,
  markAgentChatRead,
  useAgentChat,
  useAgentChatRows,
  useAgentChatsLive,
  useForgetReportedReadOnHold,
  usePersonalAgents,
} from "@/lib/agent-queries";
import { isApiError } from "@/lib/api";
import { useOnboarding } from "@/lib/onboarding-queries";
import { openAskMyAgent, parseContextParam } from "@/lib/open-context";
import { AgentChatHeader } from "./agent-chat-header";
import { AgentChatList } from "./agent-chat-list";
import { AgentHome, AgentLoadError, AgentUnavailable, SectionSkeleton } from "./agent-empty-state";
import { ApprovalsPage } from "./approvals/approvals-page";
import { FollowUpsPage } from "./background/follow-ups-page";
import { MissionsPage } from "./background/missions-page";
import { ImportPage } from "./import/import-page";
import { agentLayout } from "./list-return";
import { MeetingsPage } from "./meetings/meetings-page";
import {
  type AgentRoute,
  agentChatPath,
  agentPath,
  newestChat,
  pickAgent,
  readLastAgent,
  resolveAgentRoute,
  welcomePath,
  writeLastAgent,
} from "./model";
import { NewAgentChat } from "./new-agent-chat";
import { NoticesPage } from "./notices/notices-page";
import { useInterviewGate } from "./onboarding/interview-gate";
import { OnboardingStage } from "./onboarding/stage/onboarding-stage";
import { PersonalUsagePage } from "./personal-usage";
import { QuickChat } from "./quick-chat";
import { ScheduledPage } from "./scheduled/scheduled-page";
import { type DeskHandle, Today } from "./today/today";

/**
 * The Agent section (07.23 D-01, D-02; UI-SPEC § Routes, § 1): a person's personal agents, each with its chats.
 * `/agent` opens the last-used agent (else the first by name); `/agent/<botId>` its newest chat on a wide screen and
 * its list on a phone; `/agent/<botId>/c/<id>` a chat; `/agent/<botId>/new` the New chat screen; `/agent/c/<id>` a chat
 * whose agent comes from the API (the window, ⌘K and notifications know only the chat id).
 *
 * 07.24 pages (D-01, D-05, UI-SPEC § Routes, R1): `/agent/approvals` and `/agent/notices` are viewer-wide, so each
 * shows beside the list of the agent `/agent` would open (the last used, else the first by name), never making that
 * agent the last used; with no personal agent, the Bots module off or the agents refused, the page shows full width with
 * no back link (U-8). `/agent/<botId>/scheduled` (D-20) is that agent's own page beside its list, and so is
 * `/agent/<botId>/files[/<root>[/<ref…>]]` (07.25 D-01); an id that is not one of the viewer's agents is the same "isn't
 * available" state as any other (T-0724-37-I).
 *
 * Layout (U-1): one 56 px band split over the list column and the chat column, so it reads as one top bar. Below 768 the
 * list and the chat are two screens. The web never decides access: a foreign or unknown id is the API's 404 (or simply
 * not one of the person's agents), shown as the same "isn't available" state (T-07.23-18-01).
 */
export function AgentSection({ slug }: { slug: string[] | undefined }) {
  const search = useSearchParams();
  const route = resolveAgentRoute(slug, search.get("agent"));
  const isDesktop = useIsDesktop();
  const agents = usePersonalAgents();
  useAgentChatsLive();

  // The chat named by `/agent/c/<id>` (its agent comes from the API) or by `/agent/<botId>/c/<id>` (the header row).
  const chatId = route.kind === "chat" || route.kind === "chatById" ? route.chatId : null;
  const chat = useAgentChat(chatId);
  const botId =
    route.kind === "agent" ||
    route.kind === "chat" ||
    route.kind === "new" ||
    route.kind === "scheduled" ||
    route.kind === "whatsapp" ||
    route.kind === "welcome" ||
    route.kind === "follow-ups" ||
    route.kind === "missions" ||
    route.kind === "import" ||
    route.kind === "files"
      ? route.botId
      : route.kind === "chatById"
        ? (chat.data?.agentId ?? null)
        : null;
  const bots = useModule("bots");
  const mine = agents.data?.bots ?? [];
  const agent = botId ? (mine.find((b) => b.id === botId) ?? null) : null;

  // `/agent` opens the last-used enabled agent (else the first by name), the same pick the home branch renders.
  const enabled = mine.filter((bot) => bot.status !== "disabled");
  const homeAgent =
    route.kind === "home" && agents.isSuccess
      ? pickAgent(enabled.length ? enabled : mine, readLastAgent())
      : null;

  // Phase 35 (D-17): while this agent's interview runs, its routes land on the stage (`replace`, so Back never loops),
  // except the stage and the interview conversation. Viewer-wide pages and the rest of the product are never gated.
  const router = useRouter();
  const gateAgent = route.kind === "home" ? homeAgent : agent;
  const gate = useInterviewGate(bots === "on" ? (gateAgent?.id ?? null) : null);
  const decision = gate.decide(route);
  useEffect(() => {
    if (decision === "stage" && gateAgent) router.replace(welcomePath(gateAgent.id), { scroll: false });
  }, [decision, gateAgent, router]);

  // Opening an agent (or one of its chats) makes it the one `/agent` opens next time.
  useEffect(() => {
    if (agent) writeLastAgent(agent.id);
  }, [agent]);

  const body = (() => {
    if (slug?.[0] === "files" && slug[1] === "shared")
      return <SharedWithMe slug={slug} agentId={mine[0]?.id ?? null} />;
    if (route.kind === "quick") return <QuickChat />;
    if (route.kind === "unknown") return <AgentUnavailable kind="agent" />;
    if (
      route.kind === "approvals" ||
      route.kind === "notices" ||
      route.kind === "public-replies" ||
      route.kind === "meetings" ||
      route.kind === "usage"
    ) {
      if (bots === "off") return agentPageFor(route, null);
      if (agents.isPending || bots === "loading") return <SectionSkeleton wide={isDesktop} />;
      const listAgent = agents.isError ? null : pickAgent(mine, readLastAgent());
      if (!listAgent) return agentPageFor(route, null);
      return (
        <AgentWorkspace
          agent={listAgent}
          route={route}
          chat={chat}
          isDesktop={isDesktop}
          page={agentPageFor(route, isDesktop ? null : agentPath(listAgent.id))}
        />
      );
    }
    // Team requests remain human-to-human when the organization disables bots.
    if (bots === "off")
      return route.kind === "home" ? (
        <div className="min-w-0 flex-1 overflow-auto">
          <Today />
        </div>
      ) : (
        <ModuleOff module="bots" />
      );
    if (agents.isPending || bots === "loading" || (route.kind === "chatById" && chat.isPending)) {
      return <SectionSkeleton wide={isDesktop} />;
    }
    // Team missions are addressed by the reviewed item. The detail handler
    // still verifies the requesting member, conversation and agent.
    if (route.kind === "missions" && route.id && !agent)
      return <MissionsPage agentId={route.botId} id={route.id} backHref={isDesktop ? null : "/chat"} />;
    if (agents.isError) return <AgentLoadError onRetry={() => void agents.refetch()} />;
    if (route.kind === "home") {
      const selected = homeAgent;
      // A pending read, or the stage on its way, shows the skeleton: never a flash of the gated page.
      if (selected && decision !== "open") return <SectionSkeleton wide={isDesktop} />;
      if (selected)
        return <AgentWorkspace agent={selected} route={route} chat={chat} isDesktop={isDesktop} />;
      return <AgentHome max={agents.data.max} wide={isDesktop} />;
    }
    if (route.kind === "chatById" && (chat.isError || !agent)) return <AgentUnavailable kind="chat" />;
    if (!agent) {
      // A typed `/agent/<id>` with no agent at all reads as the empty state, never as someone else's agent.
      return mine.length === 0 ? (
        <AgentHome max={agents.data.max} wide={isDesktop} />
      ) : (
        <AgentUnavailable kind="agent" />
      );
    }
    // Phase 35 (D-01, UI-SPEC § 1.1): the onboarding stage replaces the list and chat panes for this agent only; an id
    // that is not one of the viewer's agents never gets here (the unavailable states above).
    if (route.kind === "welcome") return <OnboardingStage agent={agent} isDesktop={isDesktop} />;
    if (decision !== "open") return <SectionSkeleton wide={isDesktop} />;
    // `/agent/<botId>/scheduled` (D-20), `/agent/<botId>/files[/…]` (07.25 D-01) and `/agent/<botId>/import` (07.26
    // R1): that agent's own pages beside its list; anyone else's id is unavailable above.
    const page = agentOwnPage(route, agent, isDesktop);
    return <AgentWorkspace agent={agent} route={route} chat={chat} isDesktop={isDesktop} page={page} />;
  })();

  return (
    <div className="flex min-h-0 min-w-0 flex-1" data-testid="agent-section">
      {body}
    </div>
  );
}

/**
 * An agent's own page beside its chat list, or undefined for its list and chats: Scheduled (07.24 D-20) and Import
 * (07.26 R1, UI-SPEC § 4.1; the page draws its own `AgentPagePane page="import"`) with the phone back link to the list,
 * and Files (07.25 D-01), whose levels carry their own back links. `agent` is one of the viewer's own agents: a foreign
 * or unknown id never gets here (the section's unavailable state).
 */
export function agentOwnPage(route: AgentRoute, agent: PersonalAgent, isDesktop: boolean): ReactNode {
  const backHref = isDesktop ? null : agentPath(agent.id);
  if (route.kind === "missions")
    return <MissionsPage agent={agent} agentId={agent.id} id={route.id} backHref={backHref} />;
  if (route.kind === "follow-ups") return <FollowUpsPage agent={agent} id={route.id} backHref={backHref} />;
  if (route.kind === "scheduled") return <ScheduledPage agent={agent} backHref={backHref} />;
  if (route.kind === "whatsapp") return <WhatsAppPage agent={agent} backHref={backHref} />;
  if (route.kind === "import") return <ImportPage agent={agent} backHref={backHref} />;
  if (route.kind === "files") return <FilesPage agent={agent} route={route} />;
  return undefined;
}

/**
 * The page a viewer-wide page route shows (07.24: Approvals and Notices; Scheduled is per agent, see `AgentSection`),
 * with its phone back link (`backHref`, null on a wide screen or without a list), or null for any other route.
 */
export function agentPageFor(route: AgentRoute, backHref: string | null): ReactNode {
  if (route.kind === "approvals") return <ApprovalsPage backHref={backHref} />;
  if (route.kind === "public-replies") return <OwnerConsents backHref={backHref} />;
  if (route.kind === "meetings")
    return <MeetingsPage backHref={backHref} occurrenceId={route.occurrenceId} />;
  if (route.kind === "usage") return <PersonalUsagePage backHref={backHref} />;
  if (route.kind === "notices") return <NoticesPage backHref={backHref} />;
  return null;
}

/**
 * The resolved agent's list and open chat (or New chat), laid out for the width. With `page` (a 07.24 page route) the
 * page takes the chat column's place: beside the list from 768 px, its own screen below.
 */
function AgentWorkspace({
  agent,
  route,
  chat,
  isDesktop,
  page,
}: {
  agent: PersonalAgent;
  route: AgentRoute;
  chat: ReturnType<typeof useAgentChat>;
  isDesktop: boolean;
  page?: ReactNode;
}) {
  const router = useRouter();
  const list = useAgentChatRows(agent.id);
  const params = useSearchParams();
  const context = route.kind === "new" ? parseContextParam(params.get("ctx")) : null;
  const handoff = context
    ? openAskMyAgent({ agentId: agent.id, chatId: null, ref: context, viewport: 0 })
    : null;
  const askHref = handoff?.kind === "navigate" ? handoff.href : null;
  const openChatId = route.kind === "chat" || route.kind === "chatById" ? route.chatId : null;

  // `/agent/<botId>` on a wide screen opens the newest chat; with none, the New chat screen shows in place.
  const newest =
    route.kind === "agent" && isDesktop && list.query.isSuccess ? newestChat(list.pinned, list.chats) : null;
  useEffect(() => {
    if (newest) router.replace(agentChatPath(agent.id, newest.id), { scroll: false });
  }, [newest, router, agent.id]);

  const listColumn = (
    <div
      key={agent.id}
      data-agent-list-column=""
      className={
        isDesktop
          ? "flex w-64 max-w-[328px] shrink-0 flex-col border-r border-sidebar-border bg-sidebar xl:w-72"
          : "flex min-w-0 flex-1 flex-col"
      }
    >
      <AgentChatList agent={agent} activeChatId={openChatId} />
    </div>
  );

  const back = isDesktop ? null : agentPath(agent.id);
  let chatColumn: ReactNode;
  if (page) {
    chatColumn = page;
  } else if (openChatId) {
    chatColumn = (
      <AgentChatColumn agent={agent} chatId={openChatId} chat={chat} backHref={back} isDesktop={isDesktop} />
    );
  } else if (
    route.kind === "home" ||
    route.kind === "new" ||
    (route.kind === "agent" && list.query.isSuccess && !newest)
  ) {
    chatColumn = (
      <NewAgentChat
        key={askHref ?? agent.id}
        agent={agent}
        home={route.kind === "home"}
        askHref={askHref}
        autoFocus={isDesktop || !!askHref}
        header={
          <AgentChatHeader
            agent={agent}
            home={route.kind === "home"}
            chat={null}
            backHref={back}
            {...(askHref ? { onBack: () => router.back() } : {})}
          />
        }
      />
    );
  } else {
    chatColumn = <ChatLoading />;
  }

  // Keep the same content subtree across the breakpoint. An open card editor owns its unsaved draft.
  const panes = agentLayout(isDesktop, route.kind !== "agent" || Boolean(page));
  return (
    <>
      {panes.list ? listColumn : null}
      {!panes.detail ? null : <div className="flex min-w-0 flex-1 flex-col">{chatColumn}</div>}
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
  const desk = useRef<DeskHandle | null>(null);
  const [working, setWorking] = useState(false);
  const request = Id.safeParse(useSearchParams().get("request"));
  const markRead = useCallback((seq: number) => markAgentChatRead(qc, chatId, seq), [qc, chatId]);
  useForgetReportedReadOnHold(chatId);
  const linkFor = useCallback(
    (m: { id: string }) => `${agentChatPath(agent.id, chatId)}?m=${encodeURIComponent(m.id)}`,
    [agent.id, chatId],
  );
  const onLost = useCallback(() => {
    void qc.invalidateQueries({ queryKey: agentKeys.chats(agent.id) });
    void qc.invalidateQueries({ queryKey: agentKeys.chat(chatId) });
  }, [qc, agent.id, chatId]);

  // The interview's strip decides which body the chat gets. Wait for its first answer: a body that changes just after it
  // showed mounts the composer again, and a file picked meanwhile is lost. A failed or slow retry never holds the chat.
  const interview = useOnboarding(agent.id, { enabled: agent.status !== "disabled" });
  if (chat.isPending || (interview.isLoading && interview.failureCount === 0)) return <ChatLoading />;
  // Unknown, foreign or another agent's chat: one identical state (T-07.23-18-01).
  if (chat.isError || !chat.data || chat.data.agentId !== agent.id) {
    // A server or network failure can be retried; every 4xx is the one "isn't available" state.
    const retryable = chat.isError && !(isApiError(chat.error) && chat.error.status < 500);
    return retryable ? (
      <div className="flex min-w-0 flex-1 flex-col" data-testid="agent-chat-error">
        <EmptyState icon={Lock} title="Couldn't load this chat">
          <Button variant="outline" className="max-lg:h-11" onClick={() => void chat.refetch()}>
            Try again
          </Button>
        </EmptyState>
      </div>
    ) : (
      <AgentUnavailable kind="chat" />
    );
  }
  const row: AgentChatSummary = chat.data;
  return (
    <PrivateBotChatView
      key={chatId}
      conversationId={chatId}
      workDialogue={{
        content: (tail, renderChat, editMessage) => (
          <Today
            embedded
            tail={tail}
            renderChat={renderChat}
            editMessage={editMessage}
            conversationId={chatId}
            agent={agent}
            handle={desk}
            onBusy={setWorking}
          />
        ),
        busy: working,
        send: (body) => desk.current?.send(body) ?? false,
      }}
      bot={{ ...agent, scope: "personal" }}
      chat={row}
      header={(ctx) => (
        <>
          <AgentChatHeader agent={agent} chat={row} backHref={backHref} typers={ctx.typers} />
          {request.success && (
            <Link
              href={`/agent?request=${request.data}`}
              className="flex min-h-11 items-center border-b px-4 text-sm font-medium text-primary hover:underline"
            >
              ← Return to team request
            </Link>
          )}
        </>
      )}
      variant="page"
      linkFor={linkFor}
      markRead={markRead}
      onLost={onLost}
      unavailable={<AgentUnavailable kind="chat" />}
      autoFocus={isDesktop}
      rootProps={{ "data-testid": "agent-chat", "data-chat-id": chatId }}
    />
  );
}

/** The chat column while the open chat's row loads (UI-SPEC § 1.3: a centred spinner). */
function ChatLoading() {
  return (
    <div className="flex flex-1 items-center justify-center text-muted-foreground" aria-busy>
      <Spinner />
    </div>
  );
}
