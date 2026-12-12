"use client";

import { type ReactNode, useEffect, useRef } from "react";
import { Badge } from "@/components/ui/badge";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type { SkillTabKey } from "@/lib/skills-model";

/**
 * The five tabs of the Skills section (07.27 D-15; UI-SPEC § 1.2, § 1.3): My skills · Shared with me · Team · Company ·
 * Explore, an underline row that scrolls sideways below 768 with the active tab kept in view. The Shared trigger carries
 * the count of open offers (a brand badge, named in the trigger's accessible name) only when there is one (N2). The
 * active tab's content goes in `children` (the tab panel); the URL is the caller's (`?tab=`).
 */

export const SKILLS_TABS = [
  "mine",
  "shared",
  "team",
  "company",
  "explore",
] as const satisfies readonly SkillTabKey[];

export const SKILLS_TAB_LABELS: Readonly<Record<SkillTabKey, string>> = {
  mine: "My skills",
  shared: "Shared with me",
  team: "Team",
  company: "Company",
  explore: "Explore",
};

/** "Shared with me, 2 offers" (the trigger's accessible name while offers are open). */
export function offersLabel(n: number): string {
  return `${SKILLS_TAB_LABELS.shared}, ${n.toLocaleString("en-US")} ${n === 1 ? "offer" : "offers"}`;
}

const isTab = (value: unknown): value is SkillTabKey =>
  typeof value === "string" && (SKILLS_TABS as readonly string[]).includes(value);

export function SkillsTabs({
  value,
  onValueChange,
  offers,
  children,
}: {
  value: SkillTabKey;
  onValueChange: (tab: SkillTabKey) => void;
  /** Open offers (Shared with me); 0 shows no count. */
  offers: number;
  /** The active tab's body. */
  children?: ReactNode;
}) {
  const listRef = useRef<HTMLDivElement>(null);

  // The active tab scrolls into view in the sideways row (phones), never moving the page.
  useEffect(() => {
    const active = listRef.current?.querySelector<HTMLElement>(`[data-testid="skills-tab-${value}"]`);
    active?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [value]);

  return (
    <Tabs
      variant="underline"
      value={value}
      onValueChange={(next) => {
        if (isTab(next) && next !== value) onValueChange(next);
      }}
      data-testid="skills-tabs"
      className="min-h-0 flex-1"
    >
      <TabsList ref={listRef} aria-label="Skills" className="shrink-0 px-2 sm:px-4">
        {SKILLS_TABS.map((tab) => (
          <TabsTrigger
            key={tab}
            value={tab}
            data-testid={`skills-tab-${tab}`}
            aria-label={tab === "shared" && offers > 0 ? offersLabel(offers) : undefined}
          >
            {SKILLS_TAB_LABELS[tab]}
            {tab === "shared" && offers > 0 ? (
              <Badge variant="brand" aria-hidden className="tabular-nums">
                {offers.toLocaleString("en-US")}
              </Badge>
            ) : null}
          </TabsTrigger>
        ))}
      </TabsList>
      {children !== undefined ? (
        <TabsContent value={value} className="scrollbar-thin min-h-0 overflow-y-auto">
          {children}
        </TabsContent>
      ) : null}
    </Tabs>
  );
}
