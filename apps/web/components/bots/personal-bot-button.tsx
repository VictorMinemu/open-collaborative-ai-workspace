"use client";

import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { Plus, Sparkles } from "lucide-react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { agentChatPath } from "@/components/agent/model";
import { sectionItemClass } from "@/components/shell/section-sidebar";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip } from "@/components/ui/tooltip";
import { agentKeys } from "@/lib/agent-queries";
import { errorMessage } from "@/lib/api";
import { useCreatePersonalBot } from "@/lib/bots-queries";
import { useCan } from "@/lib/permissions";
import { queryKeys } from "@/lib/queries";
import { cn } from "@/lib/utils";

/**
 * After the create call: refresh the personal agents (the Agent section resolves the new agent from that list) and
 * `/me` (the nav entry and the cap), then open the agent's first chat at `/agent/<botId>/c/<dmId>` (07.23, D-01), so
 * the section never flashes a missing agent.
 */
export async function openCreatedPersonalAgent(
  qc: QueryClient,
  navigate: (href: string) => void,
  res: { agent: { id: string }; dmId: string },
): Promise<void> {
  await Promise.all([
    qc.refetchQueries({ queryKey: agentKeys.personal }),
    qc.invalidateQueries({ queryKey: queryKeys.me }),
  ]);
  navigate(agentChatPath(res.agent.id, res.dmId));
}

/**
 * One click → a personal bot and its private chat (BOT-01/02), then opens that chat in the Agent section. Rendered only when the
 * resolver grants `bot.create_personal` (every role by default; admins can deny it with a rule).
 *   variant "row": a sidebar row ("Create your personal bot"); variant "icon": the section's "+" action.
 */
export function PersonalBotButton({
  variant = "row",
  className,
}: {
  variant?: "row" | "icon";
  className?: string;
}) {
  const router = useRouter();
  const qc = useQueryClient();
  const allowed = useCan("bot.create_personal");
  const create = useCreatePersonalBot();
  if (!allowed) return null;

  const run = () =>
    create.mutate(
      {},
      {
        onSuccess: async (res) => {
          await openCreatedPersonalAgent(qc, (href) => router.push(href), res);
          toast.success(`${res.agent.name} is ready to chat`);
        },
        onError: (err) => toast.error(errorMessage(err)),
      },
    );

  if (variant === "icon") {
    return (
      <Tooltip content="New personal bot">
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label="New personal bot"
          data-testid="new-personal-bot"
          disabled={create.isPending}
          onClick={run}
          className={className}
        >
          {create.isPending ? <Spinner /> : <Plus />}
        </Button>
      </Tooltip>
    );
  }

  return (
    <button
      type="button"
      data-testid="create-personal-bot"
      disabled={create.isPending}
      onClick={run}
      className={cn(
        sectionItemClass(false),
        "h-auto min-h-8 py-1.5 text-muted-foreground disabled:opacity-70",
        className,
      )}
    >
      <span className="flex size-5 shrink-0 items-center justify-center rounded-[30%] bg-brand-soft text-brand-soft-foreground">
        {create.isPending ? <Spinner className="size-3" /> : <Sparkles className="size-3" />}
      </span>
      <span className="truncate">{create.isPending ? "Creating your bot…" : "Create your personal bot"}</span>
    </button>
  );
}
