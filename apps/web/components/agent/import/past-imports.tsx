"use client";

import type { ImportListItem, ImportStatus } from "@ocw/contracts";
import { History } from "lucide-react";
import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { canUndo, IMPORT_SENTENCES, importDate } from "@/lib/import-model";
import { cn } from "@/lib/utils";
import { importPath } from "../model";
import { SOURCE_CARDS, SourceTile } from "./import-sources";

/** A row's status badge (UI-SPEC § 4.14): words always, the colour only adds to them. */
const STATUS_BADGE: Readonly<
  Record<ImportStatus, { label: string; variant: "outline" | "warning" | "success" | "destructive" }>
> = {
  uploading: { label: "Reading…", variant: "outline" },
  parsing: { label: "Reading…", variant: "outline" },
  ready: { label: "Ready to review", variant: "warning" },
  applied: { label: "Imported", variant: "success" },
  undone: { label: "Undone", variant: "outline" },
  failed: { label: "Failed", variant: "destructive" },
  expired: { label: "Expired", variant: "outline" },
};

const ACTION = "max-lg:h-11 max-sm:flex-1";

/**
 * Past imports for this agent (UI-SPEC § 4.14): on step 1 under the source cards, absent with none (N2). Newest first,
 * the last 20 the API keeps. Ready → Review, Imported → Open + Undo import while it can be undone, Failed → Details
 * (each opens the import by its URL); Undo asks first (`onUndo` opens the dialog).
 */
export function PastImports({
  agentId,
  items,
  now,
  onUndo,
}: {
  agentId: string;
  items: readonly ImportListItem[];
  now: Date;
  onUndo: (item: ImportListItem) => void;
}) {
  if (items.length === 0) return null;
  const rows = [...items].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 20);
  return (
    <section aria-labelledby="import-past" className="grid gap-2">
      <h2 id="import-past" className="flex items-center gap-1.5 font-semibold text-[13px]">
        <History aria-hidden className="size-3.5 text-muted-foreground" />
        {IMPORT_SENTENCES.pastImports}
      </h2>
      <ul aria-label={IMPORT_SENTENCES.pastImports} className="divide-y rounded-xl border bg-card">
        {rows.map((item) => {
          const badge = STATUS_BADGE[item.status];
          const href = importPath(agentId, { source: item.source, id: item.id });
          const reading = item.status === "uploading" || item.status === "parsing";
          return (
            <li
              key={item.id}
              data-testid="import-row"
              data-status={item.status}
              className="flex min-h-14 flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2.5"
            >
              <SourceTile source={item.source} small />
              <div className="grid min-w-0 flex-1 gap-0.5">
                <span className="flex min-w-0 flex-wrap items-center gap-2">
                  <span className="truncate font-medium text-sm">{SOURCE_CARDS[item.source].title}</span>
                  <Badge variant={badge.variant} data-testid="import-row-status">
                    {reading ? <Spinner className="size-3" /> : null}
                    {badge.label}
                  </Badge>
                </span>
                <span className="text-[12px] text-muted-foreground tabular-nums">
                  {IMPORT_SENTENCES.rowMeta(importDate(item.createdAt), item.itemCount)}
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-2 max-sm:w-full">
                {item.status === "ready" ? (
                  <Link
                    href={href}
                    className={cn(buttonVariants({ variant: "outline", size: "sm" }), ACTION)}
                  >
                    {IMPORT_SENTENCES.review}
                  </Link>
                ) : null}
                {item.status === "applied" ? (
                  <Link href={href} className={cn(buttonVariants({ variant: "ghost", size: "sm" }), ACTION)}>
                    {IMPORT_SENTENCES.open}
                  </Link>
                ) : null}
                {canUndo(item, now) ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-testid="import-row-undo"
                    className={ACTION}
                    onClick={() => onUndo(item)}
                  >
                    {IMPORT_SENTENCES.undo}
                  </Button>
                ) : null}
                {item.status === "failed" ? (
                  <Link href={href} className={cn(buttonVariants({ variant: "ghost", size: "sm" }), ACTION)}>
                    {IMPORT_SENTENCES.details}
                  </Link>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
