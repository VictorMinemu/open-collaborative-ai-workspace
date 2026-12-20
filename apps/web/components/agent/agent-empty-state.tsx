"use client";

import { useQueryClient } from "@tanstack/react-query";
import { BotMessageSquare, Lock, Plus } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { EmptyState } from "@/components/common/empty-state";
import { Button, buttonVariants } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { agentKeys } from "@/lib/agent-queries";
import { useCreatePersonalBot } from "@/lib/bots-queries";
import { usePermissions } from "@/lib/permissions";
import { queryKeys } from "@/lib/queries";
import { cn } from "@/lib/utils";
import { AgentListHeader } from "./agent-list-header";
import { ViewerShortcuts } from "./fixed-entries";
import {
  type AgentEmptyCase,
  agentChatPath,
  agentEmptyCase,
  agentPath,
  type CreateRefusal,
  createRefusal,
} from "./model";

const COPY: Record<AgentEmptyCase, { title: string; body: string }> = {
  create: {
    title: "Create your agent",
    body: "Your own AI agent. It keeps a separate chat for each piece of work, remembers what you tell it and can work for you on a schedule. Only you can read your chats.",
  },
  cap: {
    title: "No agent yet",
    body: "Your organization has reached its limit of personal agents. Ask an admin to raise it.",
  },
  denied: {
    title: "No agent yet",
    body: "Personal agents are turned off for you. Ask an admin if you need one.",
  },
  off: {
    title: "Personal agents are off",
    body: "Your organization doesn't use personal agents.",
  },
};

/**
 * The section with no personal agent (UI-SPEC § 2.1, D-01): Create your agent (the existing `createPersonalBot`, cap
 * and permission enforced by the API), or the sentence that says why there is none. The case comes from the
 * organization's cap, the resolver's `bot.create_personal` and the create call's answer; the API decides again.
 */
export function AgentHome({ max, selected, wide }: { max: number; selected: string | null; wide: boolean }) {
  const qc = useQueryClient();
  const router = useRouter();
  const perms = usePermissions();
  const create = useCreatePersonalBot();
  const [refused, setRefused] = useState<CreateRefusal | null>(null);
  const [failed, setFailed] = useState(false);

  // A newly created agent appears in the list before its first DM opens. Keep
  // the mutation mounted through that refetch and let it own the navigation.
  const redirect = selected && !create.isPending && !create.isSuccess ? agentPath(selected) : null;
  useEffect(() => {
    if (redirect) router.replace(redirect);
  }, [redirect, router]);
  if (selected || perms.isPending) return <SectionSkeleton wide={wide} />;
  // A failed permissions fetch counts as allowed (P-08): the create call is decided by the API anyway.
  const permitted = perms.isError || (perms.data?.permissions.includes("bot.create_personal") ?? false);
  const which = agentEmptyCase({ max, permitted, refused });
  const copy = COPY[which];

  const run = () => {
    setFailed(false);
    create.mutate(
      {},
      {
        onSuccess: async (res) => {
          // The section resolves the new agent from the list: refresh it before opening its first chat.
          await Promise.all([
            qc.refetchQueries({ queryKey: agentKeys.personal }),
            qc.invalidateQueries({ queryKey: queryKeys.me }),
          ]);
          toast.success(`${res.agent.name} is ready`);
          router.push(agentChatPath(res.agent.id, res.dmId));
        },
        onError: (err) => {
          const why = createRefusal(err);
          if (why) setRefused(why);
          else setFailed(true);
        },
      },
    );
  };

  return (
    <div data-testid="agent-empty" data-case={which} className="flex min-w-0 flex-1 flex-col">
      <ViewerShortcuts />
      <EmptyState icon={BotMessageSquare} title={copy.title} description={copy.body}>
        {which === "create" ? (
          <div className="grid justify-items-center gap-2">
            <Button
              data-testid="agent-create"
              className="max-lg:h-11"
              disabled={create.isPending}
              onClick={run}
            >
              {create.isPending ? <Spinner /> : <Plus />}
              {create.isPending ? "Creating your agent…" : "Create your agent"}
            </Button>
            {failed ? (
              <p role="alert" className="text-[13px] text-destructive">
                Couldn't create your agent. Try again.
              </p>
            ) : null}
          </div>
        ) : which === "off" ? (
          <Link href="/chat" className={cn(buttonVariants({ variant: "outline" }), "max-lg:h-11")}>
            Back to Chat
          </Link>
        ) : null}
      </EmptyState>
    </div>
  );
}

/**
 * An agent or chat id that is unknown or someone else's (UI-SPEC § 1.3, § 5.4): one identical state for both, never
 * confirming that it exists or whose it is (T-07.23-18-01).
 */
export function AgentUnavailable({ kind }: { kind: "agent" | "chat" }) {
  return (
    <div data-testid="agent-unavailable" data-kind={kind} className="flex min-w-0 flex-1 flex-col">
      <EmptyState
        icon={Lock}
        title={kind === "agent" ? "This agent isn't available" : "This chat isn't available"}
        description={
          kind === "agent"
            ? "It may have been deleted, or the link belongs to someone else."
            : "It may have been archived by a system change, or the link belongs to someone else's agent."
        }
      >
        <Link href="/agent" className={cn(buttonVariants({ variant: "outline" }), "max-lg:h-11")}>
          Back to Agent
        </Link>
      </EmptyState>
    </div>
  );
}

/** The person's agents could not be loaded (UI-SPEC § 1.3). */
export function AgentLoadError({ onRetry }: { onRetry: () => void }) {
  return (
    <div data-testid="agent-load-error" className="flex min-w-0 flex-1 flex-col">
      <EmptyState icon={BotMessageSquare} title="Couldn't load your agent.">
        <Button variant="outline" className="max-lg:h-11" onClick={onRetry}>
          Try again
        </Button>
      </EmptyState>
    </div>
  );
}

/**
 * While the person's agents load (UI-SPEC § 1.3): the band's avatar and name, six list rows and the chat column's
 * spinner on a wide screen; the list alone on a phone (its first screen).
 */
export function SectionSkeleton({ wide = true }: { wide?: boolean }) {
  return (
    <div data-testid="agent-loading" aria-busy className="flex min-w-0 flex-1">
      <div
        className={cn(
          "flex flex-col",
          wide ? "w-64 shrink-0 border-r bg-sidebar/50 xl:w-72 dark:bg-sidebar/40" : "min-w-0 flex-1",
        )}
      >
        <AgentListHeader agent={null} />
        <Skeleton className="mx-2 mt-2 h-9 max-lg:h-11" />
        <div className="grid gap-px px-2 pt-2">
          {[0, 1, 2, 3, 4, 5].map((i) => (
            <Skeleton key={i} className="h-9 max-md:h-14" />
          ))}
        </div>
      </div>
      {wide ? (
        <div className="flex flex-1 items-center justify-center text-muted-foreground">
          <Spinner />
        </div>
      ) : null}
    </div>
  );
}
