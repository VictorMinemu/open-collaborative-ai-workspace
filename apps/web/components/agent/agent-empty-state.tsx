"use client";

import { useQueryClient } from "@tanstack/react-query";
import { BotMessageSquare, Lock } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { EmptyState } from "@/components/common/empty-state";
import { Button, buttonVariants } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { agentKeys } from "@/lib/agent-queries";
import { ApiRequestError } from "@/lib/api";
import { useCreatePersonalBot } from "@/lib/bots-queries";
import { usePermissions } from "@/lib/permissions";
import { queryKeys } from "@/lib/queries";
import { cn } from "@/lib/utils";
import { AgentListHeader } from "./agent-list-header";
import { agentChatPath, agentEmptyCase, type CreateRefusal, createRefusal } from "./model";
import { FogBackground } from "./onboarding/fog-background";
import type { HeroStatus } from "./onboarding/onboarding-hero";
import type { Say } from "./today/language";
import { Today } from "./today/today";

/**
 * Where the create call stands, as the hero shows it: in flight, unreachable (no network), any other failure, or idle.
 * A refused create (the cap, a 403) is not a status: it switches the case instead (`createRefusal`).
 */
export function createStatus({ pending, error }: { pending: boolean; error: unknown }): HeroStatus {
  if (pending) return "creating";
  if (!error) return "idle";
  return error instanceof ApiRequestError && error.isNetwork ? "offline" : "failed";
}

/**
 * The section with no personal agent (D-01, UI-SPEC § 1.1, § 1.4): the Agent pane becomes a fog stage, with the hero
 * fog drifting behind Today, and Today renders the onboarding hero from the data it gets here (the case, the create's
 * status and one `start`), every word in the person's own language. One tap creates the agent with the existing
 * `createPersonalBot` and opens its chat, where the interview starts. The case comes from the organization's cap, the
 * resolver's `bot.create_personal` and the create call's answer; the API decides and audits every create again. The fog
 * stops on its current frame for the cap, denied and off cases.
 */
export function AgentHome({ max, wide }: { max: number; wide: boolean }) {
  const qc = useQueryClient();
  const router = useRouter();
  const perms = usePermissions();
  const create = useCreatePersonalBot();
  const [refused, setRefused] = useState<CreateRefusal | null>(null);
  const [error, setError] = useState<unknown>(null);
  // IN-03: one create in flight at a time. A ref, not `create.isPending`: the typed path's confirmation calls a `start`
  // from an older render, whose mutation state is stale.
  const inFlight = useRef(false);

  if (perms.isPending) return <SectionSkeleton wide={wide} />;
  // A failed permissions fetch counts as allowed (P-08): the create call is decided by the API anyway.
  const permitted = perms.isError || (perms.data?.permissions.includes("bot.create_personal") ?? false);
  const which = agentEmptyCase({ max, permitted, refused });
  const status = createStatus({ pending: create.isPending, error });

  const run = (say: Say) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setError(null);
    create.mutate(
      {},
      {
        onSettled: () => {
          inFlight.current = false;
        },
        onSuccess: async (res) => {
          // The section resolves the new agent from the list: refresh it before opening its first chat.
          await Promise.all([
            qc.refetchQueries({ queryKey: agentKeys.personal }),
            qc.invalidateQueries({ queryKey: queryKeys.me }),
          ]);
          toast.success(
            say(
              `${res.agent.name} está listo. Empezamos en el chat.`,
              `${res.agent.name} is ready. Let's start in the chat.`,
            ),
          );
          router.push(agentChatPath(res.agent.id, res.dmId));
        },
        onError: (err) => {
          const why = createRefusal(err);
          if (why) setRefused(why);
          else setError(err);
        },
      },
    );
  };

  return (
    <div
      data-testid="agent-empty"
      data-case={which}
      data-fog-stage=""
      className="relative isolate flex min-w-0 flex-1 flex-col overflow-hidden"
    >
      <FogBackground
        variant="hero"
        motion={which === "create" ? "on" : "off"}
        className="absolute inset-0 -z-10"
      />
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        <Today noAgent={{ case: which, status, start: run, refused: refused !== null }} />
      </div>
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
          Back to My Alter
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
