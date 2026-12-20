import {
  type BestMatch,
  type CardHit,
  type FileHit,
  INTERNAL_SEARCH_LIMITS,
  type MemoryHit,
  type SearchMessageHit,
  type SearchOverview,
  type SharedSearchHit,
} from "@ocw/contracts";
import type { ReactNode } from "react";
import { hitPath } from "@/lib/search-model";

export type RankedItem = { key: string; best?: boolean } & (
  | { type: "message"; hit: SearchMessageHit }
  | { type: "card"; hit: CardHit }
  | { type: "file"; hit: FileHit }
  | { type: "shared"; hit: SharedSearchHit }
  | { type: "memory"; hit: MemoryHit }
);

function option({ kind, hit }: BestMatch, best: boolean): RankedItem {
  switch (kind) {
    case "message":
      return { key: `m:${hit.messageId}`, type: kind, hit, best };
    case "card":
      return { key: `card:${hit.id}`, type: kind, hit, best };
    case "file":
      return { key: `file:${hit.source}:${hit.id}`, type: kind, hit, best };
    case "shared":
      return { key: `shared:${hit.ref.itemId}:${hit.ref.generation}`, type: kind, hit, best };
    case "memory":
      return { key: `memory:${hit.scopeId}:${hit.path}`, type: kind, hit, best };
  }
}

/** Only the API ranks hits. Keep one navigable option per result across the ranked and ordinary groups. */
export function rankedItems(data: SearchOverview): RankedItem[] {
  const rows: RankedItem[] = [];
  const seen = new Set<string>();
  const add = (match: BestMatch, best = false) => {
    if (!hitPath(match)) return;
    const row = option(match, best);
    if (seen.has(row.key)) return;
    seen.add(row.key);
    rows.push(row);
  };
  const best = data.bestMatches?.slice(0, INTERNAL_SEARCH_LIMITS.bestMatches) ?? [];
  if (data.meaning || new Set(best.map((m) => m.kind)).size >= 2) {
    for (const match of best) add(match, true);
  }
  const limit = INTERNAL_SEARCH_LIMITS.perSection;
  for (const hit of data.messages.slice(0, limit)) add({ kind: "message", hit });
  for (const hit of data.cards?.slice(0, limit) ?? []) add({ kind: "card", hit });
  for (const hit of data.files?.slice(0, limit) ?? []) add({ kind: "file", hit });
  for (const hit of data.sharedFiles?.slice(0, limit) ?? []) add({ kind: "shared", hit });
  for (const hit of data.memory?.slice(0, limit) ?? []) add({ kind: "memory", hit });
  return rows;
}

export function PaletteGroup({
  title,
  testId,
  children,
}: {
  title: string;
  testId?: string;
  children: ReactNode;
}) {
  return (
    <div role="group" aria-label={title} data-testid={testId} className="pb-1">
      <div className="px-2.5 pt-2 pb-1 font-medium text-[11px] text-muted-foreground uppercase tracking-wide">
        {title}
      </div>
      {children}
    </div>
  );
}

export function BestMatches({ children }: { children: ReactNode }) {
  return (
    <PaletteGroup title="Best matches" testId="search-section-best">
      {children}
    </PaletteGroup>
  );
}
