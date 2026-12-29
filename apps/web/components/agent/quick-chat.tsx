"use client";

import type { AgentChatSummary } from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Composer, type ComposerApi } from "@/components/chat/composer";
import { DirectChatBody, InactiveLine } from "@/components/chat/private-bot-chat-view";
import { useModule } from "@/components/shell/module-gate";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  markAgentChatRead,
  useAgentChat,
  useAgentChatsLive,
  useCreateAgentChat,
  usePersonalAgents,
} from "@/lib/agent-queries";
import { errorMessage, isApiError } from "@/lib/api";
import { signedInMe, useMe } from "@/lib/queries";
import {
  lastQuickAgent,
  pickQuickAgent,
  quickEscape,
  rememberQuickAgent,
  useQuickBridge,
} from "@/lib/quick-chat";
import { cn } from "@/lib/utils";
import { chatTitle, welcomePath } from "./model";
import { InterviewGateNotice, useInterviewGate } from "./onboarding/interview-gate";
import { QuickChatHeader, QuickChatStateView } from "./quick-chat-parts";

interface FirstMessage {
  body: string;
  clientMessageId: string;
}

function QuickLoading() {
  return (
    <div className="flex h-full flex-col gap-3 p-3">
      <Skeleton className="h-6 w-32" />
      <Composer
        candidates={[]}
        mentions={false}
        attachments={false}
        placeholder="Loading…"
        disabled
        onSend={() => {}}
      />
    </div>
  );
}

/** A hidden quick window stays mounted, so the session survives blur and only New or a change of agent clears it. */
export function QuickChat({ bare = false }: { bare?: boolean }) {
  const bridge = useQuickBridge();
  const [expanded, setExpanded] = useState(false);
  const me = useMe();
  const member = signedInMe(me);
  const signedOut = isApiError(me.error, 401);
  const composer = useRef<ComposerApi | null>(null);
  const large = !!member && expanded;
  useEffect(() => {
    if (!bridge) return;
    void bridge.setSize(large ? "expanded" : "compact");
    const focus = () => composer.current?.focus();
    const handleEscape = (event: KeyboardEvent) => {
      if (
        quickEscape(
          event.key,
          event.defaultPrevented,
          !!document.querySelector('[data-slot="popover-content"],[role="dialog"],[role="menu"]'),
        )
      )
        void bridge.hide();
    };
    window.addEventListener("focus", focus);
    window.addEventListener("keydown", handleEscape);
    return () => {
      window.removeEventListener("focus", focus);
      window.removeEventListener("keydown", handleEscape);
    };
  }, [bridge, large]);
  return (
    <div
      className={cn("flex min-h-0 min-w-0 flex-1 items-center justify-center", bare ? "h-dvh" : "p-2 sm:p-5")}
    >
      <section
        aria-label="Quick chat"
        data-testid="quick-chat"
        data-size={large ? "expanded" : "compact"}
        className={cn(
          "flex min-h-0 w-full min-w-0 flex-col overflow-hidden rounded-xl border bg-background",
          bare ? "h-full" : "max-h-full max-w-[640px] shadow-sm",
          !bare && (large ? "h-[520px]" : "h-[168px]"),
        )}
      >
        {!member ? (
          signedOut ? (
            <QuickChatStateView state="signed-out" />
          ) : me.isError ? (
            <QuickChatStateView state="error" retry={() => void me.refetch()} />
          ) : (
            <QuickLoading />
          )
        ) : (
          <QuickSession
            key={`${member.organization.id}:${member.user.id}`}
            composer={composer}
            setExpanded={setExpanded}
            bridge={bridge}
          />
        )}
      </section>
    </div>
  );
}

function QuickSession({
  composer,
  setExpanded,
  bridge,
}: {
  composer: React.RefObject<ComposerApi | null>;
  setExpanded: (expanded: boolean) => void;
  bridge: ReturnType<typeof useQuickBridge>;
}) {
  const qc = useQueryClient();
  const module = useModule("bots");
  const agents = usePersonalAgents({ enabled: module === "on" });
  useAgentChatsLive({ enabled: module === "on" });
  const [chosen, setChosen] = useState(lastQuickAgent);
  const [created, setCreated] = useState<AgentChatSummary | null>(null);
  const [draft, setDraft] = useState<FirstMessage | null>(null);
  const bots = agents.data?.bots ?? [];
  const agent = created || draft ? bots.find((b) => b.id === chosen) : pickQuickAgent(bots, chosen);
  const chat = useAgentChat(module === "on" ? (created?.id ?? null) : null);
  const current = chat.data ?? created;
  const create = useCreateAgentChat(agent?.id ?? "");
  // Phase 35 (D-17): while the chosen agent's interview runs, quick chat points back to it instead of a new chat.
  const router = useRouter();
  const interview = useInterviewGate(module === "on" ? (agent?.id ?? null) : null);
  const expanded = !!(created || draft) && module === "on" && !!agent && !agents.isError;
  useEffect(() => setExpanded(expanded), [expanded, setExpanded]);
  if (module === "off") return <QuickChatStateView state="off" />;
  if (agents.isError)
    return isApiError(agents.error, 401) ? (
      <QuickChatStateView state="signed-out" />
    ) : (
      <QuickChatStateView state="error" retry={() => void agents.refetch()} />
    );
  if (agents.isPending || module === "loading") return <QuickLoading />;
  if (!agent) return <QuickChatStateView state="empty" />;
  const start = (id: string) => {
    setChosen(id);
    rememberQuickAgent(id);
    setDraft(null);
    setCreated(null);
    create.reset();
    requestAnimationFrame(() => composer.current?.focus());
  };
  const send = (first: FirstMessage) => {
    setDraft(first);
    setChosen(agent.id);
    rememberQuickAgent(agent.id);
    create.mutate(
      { ...first, mentions: [] },
      {
        onSuccess: ({ chat }) => {
          setDraft(null);
          setCreated(chat);
        },
        onError: (error) => toast.error(errorMessage(error)),
      },
    );
  };
  const header = (
    <QuickChatHeader
      agent={agent}
      agents={bots}
      chat={current ? { id: current.id, title: chatTitle(current) } : null}
      onPick={start}
      onNew={() => start(agent.id)}
      {...(bridge
        ? {
            onHide: () => void bridge.hide(),
            onOpen: () => {
              if (current) void bridge.openInApp(current.id);
            },
          }
        : {})}
    />
  );
  const gate = interview.decide(
    current ? { kind: "chat", botId: agent.id, chatId: current.id } : { kind: "new", botId: agent.id },
  );
  if (gate === "pending") return <QuickLoading />;
  if (gate === "stage") {
    const interviewChat = interview.conversationId;
    return (
      <>
        {header}
        <InterviewGateNotice
          compact
          agentName={agent.name}
          agentId={agent.id}
          onContinue={() => {
            if (bridge && interviewChat) void bridge.openInApp(interviewChat);
            else router.push(welcomePath(agent.id));
          }}
        />
      </>
    );
  }
  const off = agent.status === "disabled";
  const inactive = <InactiveLine kind="agent">{agent.name} is turned off.</InactiveLine>;
  if (current)
    return (
      <DirectChatBody
        key={current.id}
        conversationId={current.id}
        variant="quick"
        agentId={agent.id}
        intro={null}
        header={header}
        pinsName={agent.name}
        placeholder="Write a message"
        composerApiRef={composer}
        canAttach={false}
        readOnly={off}
        inactiveLine={off ? inactive : null}
        dropLabel=""
        autoFocus
        markRead={(seq) => markAgentChatRead(qc, current.id, seq)}
        quickDesktop={!!bridge}
        unavailable={<QuickChatStateView state="error" retry={() => start(agent.id)} />}
      />
    );
  return (
    <>
      {header}
      {draft ? (
        <div
          role="log"
          aria-label="Answer"
          data-testid="quick-chat-answer"
          className="flex min-h-0 flex-1 flex-col items-end justify-end overflow-y-auto px-4 py-3"
        >
          <p className="max-w-[85%] whitespace-pre-wrap rounded-xl bg-muted px-3 py-2 text-[13px] [overflow-wrap:anywhere]">
            {draft.body}
          </p>
          {create.isError ? (
            <Button variant="ghost" size="sm" onClick={() => send(draft)}>
              Retry
            </Button>
          ) : (
            <span role="status" className="mt-1 text-muted-foreground text-xs">
              Sending…
            </span>
          )}
        </div>
      ) : (
        <div className="flex-1" />
      )}
      <div className="shrink-0 px-3 pb-2">
        {off ? (
          inactive
        ) : (
          <Composer
            key={agent.id}
            candidates={[]}
            mentions={false}
            attachments={false}
            autoFocus
            apiRef={composer}
            placeholder="Write a message"
            disabled={create.isPending}
            mode="send"
            quick={bridge ? "desktop" : "browser"}
            onSend={(body) => send({ body, clientMessageId: crypto.randomUUID() })}
          />
        )}
      </div>
    </>
  );
}
