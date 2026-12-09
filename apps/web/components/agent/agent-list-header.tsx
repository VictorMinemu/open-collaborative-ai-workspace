"use client";

import type { PersonalAgent } from "@ocw/contracts";
import { PrincipalAvatar } from "@/components/chat/principal-avatar";
import { Skeleton } from "@/components/ui/skeleton";
import { agentColorVar } from "./model";

/**
 * The list half of the Agent band (UI-SPEC § 1.1, U-1): the agent's avatar with its colour dot and its name, as a plain
 * heading. The switcher (plan 22) turns this into a menu button and adds Search and Mark all as read beside it.
 */
export function AgentListHeader({
  agent,
}: {
  agent: Pick<PersonalAgent, "id" | "name" | "avatarUrl" | "color" | "status"> | null;
}) {
  return (
    <div data-testid="agent-list-header" className="flex h-14 shrink-0 items-center gap-2 border-b px-3">
      {agent ? (
        <>
          <span className="relative shrink-0">
            <PrincipalAvatar
              kind="agent"
              name={agent.name}
              avatarUrl={agent.avatarUrl}
              seed={agent.id}
              className="size-6 text-[13px]"
            />
            <span
              aria-hidden
              className="absolute -right-0.5 -bottom-0.5 size-2 rounded-full ring-2 ring-sidebar"
              style={{ backgroundColor: agentColorVar(agent.color) }}
            />
          </span>
          <h2 className="min-w-0 truncate font-semibold text-[14px] leading-5" data-testid="agent-name">
            {agent.name}
          </h2>
          {agent.status === "disabled" ? (
            <span className="shrink-0 text-[12px] text-muted-foreground">Turned off</span>
          ) : null}
        </>
      ) : (
        <>
          <Skeleton className="size-6 rounded-full" />
          <Skeleton className="h-4 w-24" />
        </>
      )}
    </div>
  );
}
