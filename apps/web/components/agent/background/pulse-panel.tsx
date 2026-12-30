"use client";
import { Activity, ChevronRight } from "lucide-react";
import Link from "next/link";
import { hasMyPulse, useMyPulse } from "@/lib/my-pulse-queries";
import { pulsePath } from "../model";
import { PulseSettings } from "./pulse-settings";

/** Pulse beside follow-ups and jobs: the way to its own page, or the earlier checks where the company has not turned it on. */
export function PulsePanel({ agentId, agentName }: { agentId: string; agentName: string }) {
  const { data, isPending } = useMyPulse(agentId);
  if (isPending) return null;
  if (!hasMyPulse(data)) return <PulseSettings agentId={agentId} agentName={agentName} />;
  return (
    <Link
      href={pulsePath(agentId)}
      data-testid="pulse-link"
      className="mt-6 flex min-h-14 items-center gap-3 rounded-xl border px-4 py-3 text-sm outline-none transition-colors hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/40"
    >
      <Activity aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1">
        <span className="block font-medium">Pulse</span>
        <span className="block text-muted-foreground text-xs">
          {agentName} writes to you when something is worth it. See when, and what it has on its mind.
        </span>
      </span>
      <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground" />
    </Link>
  );
}
