"use client";

import type { SkillRowView } from "@ocw/contracts";
import { Download } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { SKILLS_COPY } from "./skills-page";

/**
 * Export skills… (07.27 D-30; UI-SPEC § 8.6): the current tab's readable skills with checkboxes, "All on this tab",
 * up to 50 at a time, and Download ZIP (disabled with nothing chosen). Built-in skills are not exported. The server
 * decides what each id may export; the dialog only sends the chosen ids.
 */

/** Rows a selection may hold (the export cap). */
export const SKILL_EXPORT_MAX = 50;

/** The rows the dialog lists: each skill once (a skill may sit in two groups), no built-in, at most 50. */
export function exportableRows(rows: readonly SkillRowView[]): SkillRowView[] {
  const seen = new Set<string>();
  const out: SkillRowView[] = [];
  for (const row of rows) {
    if (row.id === null || seen.has(row.id)) continue;
    seen.add(row.id);
    out.push(row);
    if (out.length === SKILL_EXPORT_MAX) break;
  }
  return out;
}

const CHECK = "size-4 shrink-0 accent-primary max-lg:size-5";
const CHECK_ROW =
  "flex min-h-10 cursor-pointer items-center gap-3 px-3 py-2 text-sm hover:bg-accent/50 max-lg:min-h-11";

export function ExportDialog({
  open,
  onOpenChange,
  rows,
  onDownload,
  downloading = false,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The current tab's rows, as listed. */
  rows: readonly SkillRowView[];
  onDownload: (ids: string[]) => void;
  downloading?: boolean;
}) {
  const listed = useMemo(() => exportableRows(rows), [rows]);
  const [chosen, setChosen] = useState<ReadonlySet<string>>(() => new Set());

  // A new opening starts with nothing chosen.
  useEffect(() => {
    if (open) setChosen(new Set());
  }, [open]);

  const all = listed.length > 0 && listed.every((r) => r.id !== null && chosen.has(r.id));
  const some = !all && listed.some((r) => r.id !== null && chosen.has(r.id));
  const ids = listed.flatMap((r) => (r.id !== null && chosen.has(r.id) ? [r.id] : []));
  const none = ids.length === 0;

  const toggle = (id: string, on: boolean) =>
    setChosen((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-testid="skills-export-dialog" className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{SKILLS_COPY.exportTitle}</DialogTitle>
          <DialogDescription className="text-[13px]">
            {SKILLS_COPY.exportLead} <code className="font-mono text-xs">{SKILLS_COPY.exportLeadTool}</code>{" "}
            {SKILLS_COPY.exportLeadEnd}
          </DialogDescription>
        </DialogHeader>

        <div className="grid gap-2">
          <div className="overflow-hidden rounded-lg border">
            <label className={cn(CHECK_ROW, "border-b bg-muted/40 font-medium")}>
              <input
                type="checkbox"
                className={CHECK}
                checked={all}
                aria-checked={some ? "mixed" : all}
                disabled={listed.length === 0 || downloading}
                ref={(el) => {
                  if (el) el.indeterminate = some;
                }}
                onChange={() =>
                  setChosen(all ? new Set() : new Set(listed.flatMap((r) => (r.id !== null ? [r.id] : []))))
                }
              />
              {SKILLS_COPY.exportAll}
            </label>
            <ul className="scrollbar-thin max-h-72 divide-y overflow-y-auto">
              {listed.map((row) => {
                const id = row.id as string;
                return (
                  <li key={id}>
                    <label className={CHECK_ROW}>
                      <input
                        type="checkbox"
                        className={CHECK}
                        checked={chosen.has(id)}
                        disabled={downloading}
                        onChange={(e) => toggle(id, e.currentTarget.checked)}
                      />
                      <span className="min-w-0 flex-1 truncate" title={row.title}>
                        {row.title}
                      </span>
                      <span className="shrink-0 font-mono text-muted-foreground text-xs max-sm:hidden">
                        {row.name}
                      </span>
                    </label>
                  </li>
                );
              })}
            </ul>
          </div>
          <p className="flex flex-wrap justify-between gap-2 text-muted-foreground text-xs">
            <span>{SKILLS_COPY.exportCap}</span>
            <span role="status" className="tabular-nums">
              {SKILLS_COPY.exportSelected(ids.length, listed.length)}
            </span>
          </p>
        </div>

        <DialogFooter>
          <Button
            data-testid="skills-export-download"
            disabled={none || downloading}
            onClick={() => onDownload(ids)}
            className="max-lg:h-11 max-sm:w-full"
          >
            {downloading ? <Spinner /> : <Download aria-hidden />}
            {downloading ? SKILLS_COPY.exportDownloading : SKILLS_COPY.exportDownload}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
