"use client";

import type { SkillUsageView } from "@ocw/contracts";
import { Bot, type LucideIcon, MessagesSquare, SquareTerminal } from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";

/**
 * The Usage tab (07.27 D-16; UI-SPEC § 2.9; U-26): uses per surface over 30 days and install counts. Counts only:
 * the answer carries no person, so nothing here can name one.
 */

export const USAGE_TAB_COPY = {
  caption: "uses in the last 30 days",
  installedBy: (n: number) => `Installed by ${n === 1 ? "1 person" : `${n} people`}`,
  installedOn: (n: number) => `Installed on ${n === 1 ? "1 bot" : `${n} bots`}`,
  requiredFor: (n: number) => `Required for ${n === 1 ? "1 person" : `${n} people`}`,
  footer: "Counts only. Tandem doesn't show who used a skill.",
  empty: "Not used in the last 30 days.",
} as const;

const TILES: ReadonlyArray<{ key: keyof SkillUsageView["uses"]; label: string; icon: LucideIcon }> = [
  { key: "bot", label: "Agents", icon: Bot },
  { key: "work_zone", label: "Work Zone", icon: SquareTerminal },
  { key: "ai_chat", label: "AI chats", icon: MessagesSquare },
];

export function UsageTab({ usage, loading }: { usage: SkillUsageView | undefined; loading: boolean }) {
  if (loading || !usage) {
    return (
      <div data-testid="skill-usage" aria-busy="true" className="grid gap-3 sm:grid-cols-3">
        {TILES.map((t) => (
          <Skeleton key={t.key} className="h-20 rounded-xl" />
        ))}
      </div>
    );
  }
  const unused = TILES.every((t) => usage.uses[t.key] === 0);
  const lines = [
    usage.installedBy > 0 ? USAGE_TAB_COPY.installedBy(usage.installedBy) : null,
    usage.installedOnBots > 0 ? USAGE_TAB_COPY.installedOn(usage.installedOnBots) : null,
    usage.requiredFor > 0 ? USAGE_TAB_COPY.requiredFor(usage.requiredFor) : null,
  ].filter((l): l is string => l !== null);

  return (
    <div data-testid="skill-usage" className="grid gap-4">
      {unused ? (
        <p className="text-[13px] text-muted-foreground">{USAGE_TAB_COPY.empty}</p>
      ) : (
        <ul className="grid gap-3 sm:grid-cols-3">
          {TILES.map(({ key, label, icon: Icon }) => (
            <li key={key} className="grid gap-1 rounded-xl border bg-card p-4">
              <span className="flex items-center gap-1.5 text-muted-foreground text-xs">
                <Icon aria-hidden className="size-4" />
                {label}
              </span>
              <span className="font-semibold text-sm tabular-nums">{usage.uses[key]}</span>
              <span className="text-muted-foreground text-xs">{USAGE_TAB_COPY.caption}</span>
            </li>
          ))}
        </ul>
      )}
      {lines.length > 0 ? (
        <ul className="grid gap-1 text-[13px]">
          {lines.map((l) => (
            <li key={l}>{l}</li>
          ))}
        </ul>
      ) : null}
      <p className="text-muted-foreground text-xs">{USAGE_TAB_COPY.footer}</p>
    </div>
  );
}
