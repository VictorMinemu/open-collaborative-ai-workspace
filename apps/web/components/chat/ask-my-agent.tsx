"use client";

import { useQueryClient } from "@tanstack/react-query";
import { MessageCircleQuestionMark } from "lucide-react";
import { useRouter } from "next/navigation";
import { createContext, type ReactNode, useContext, useEffect, useState } from "react";
import { toast } from "sonner";
import { newestChat, pickAgent, readLastAgent } from "@/components/agent/model";
import { useModule } from "@/components/shell/module-gate";
import { useRightDock } from "@/components/shell/right-dock";
import { DropdownMenuItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu";
import { useAgentChatRows, usePersonalAgents } from "@/lib/agent-queries";
import { errorMessage } from "@/lib/api";
import { createDockContext, DockContextDraft, requestAskContext } from "@/lib/ask-context-store";
import { onChannelMembership } from "@/lib/channel-membership";
import { createDm } from "@/lib/chat-queries";
import { type AskContext, contextChipLabel, openAskMyAgent } from "@/lib/open-context";
import { useTopic } from "@/lib/realtime";
import { DOCK_OVERLAY_FROM } from "@/lib/right-dock";

const AskContextAction = createContext<((item: AskContext) => void) | null>(null);
export const useAskMyAgent = () => useContext(AskContextAction);

/** One observer for the whole shell, even with hundreds of Work Zone rows. */
export function AskMyAgentProvider({ children, viewerId }: { children: ReactNode; viewerId: string }) {
  const dock = useRightDock();
  const [draft] = useState(createDockContext);
  const pinned = dock?.item?.kind === "agent_chat" ? dock.item.conversationId : null;
  useEffect(() => draft.getState().retain(pinned), [draft, pinned]);
  const router = useRouter();
  const qc = useQueryClient();
  useTopic(`user:${viewerId}`, (frame) => onChannelMembership(qc, draft, viewerId, frame));
  const on = useModule("bots") === "on";
  const personal = usePersonalAgents({ enabled: on });
  const agent = pickAgent(
    (personal.data?.bots ?? []).filter((b) => b.status !== "disabled"),
    readLastAgent(),
  );
  const wide = !!dock && dock.viewport >= DOCK_OVERLAY_FROM;
  const rows = useAgentChatRows(agent?.id ?? null, { enabled: wide && on && !!agent });
  const ask = async ({ ref, label }: AskContext) => {
    if (!dock || !agent || !on) return;
    const item = { ref, label: contextChipLabel(ref, label) };
    try {
      let chatId = newestChat(rows.pinned, rows.chats)?.id ?? agent.dmId;
      if (wide && !chatId) chatId = (await createDm(qc, [{ kind: "agent", id: agent.id }])).id;
      const result = openAskMyAgent({ agentId: agent.id, chatId, ref, viewport: dock.viewport });
      if (result.kind === "navigate") {
        requestAskContext(result.href, item);
        router.push(result.href);
      } else {
        requestAskContext(result.item.conversationId, item);
        dock.pin(result.item);
      }
    } catch (error) {
      toast.error(errorMessage(error));
    }
  };
  const ready = on && !!agent && !!dock && !personal.isError && (!wide || !rows.query.isPending);
  return (
    <DockContextDraft.Provider value={draft}>
      <AskContextAction.Provider value={ready ? ask : null}>{children}</AskContextAction.Provider>
    </DockContextDraft.Provider>
  );
}

export function AskMyAgentItem({ item, onSelect }: { item: AskContext; onSelect?: () => void }) {
  const ask = useAskMyAgent();
  if (!ask) return null;
  if (item.ref.kind === "thread")
    return (
      <button
        type="button"
        data-testid="ask-my-agent-thread"
        aria-label="Ask my agent about this thread"
        title="Ask my agent about this thread"
        onClick={() => {
          onSelect?.();
          ask(item);
        }}
        className="inline-flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring max-lg:size-11"
      >
        <MessageCircleQuestionMark aria-hidden className="size-4" />
      </button>
    );
  return (
    <>
      <DropdownMenuItem className="max-lg:min-h-11" data-testid="ask-my-agent" onClick={() => ask(item)}>
        <MessageCircleQuestionMark aria-hidden />
        Ask my agent about this
      </DropdownMenuItem>
      <DropdownMenuSeparator />
    </>
  );
}
