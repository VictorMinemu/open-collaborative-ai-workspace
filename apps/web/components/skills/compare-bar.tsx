"use client";

import type { SkillVersionView } from "@ocw/contracts";
import { GitCompareArrows } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select";
import { versionLabel } from "./version-row";

/**
 * The Versions tab's compare bar (07.27 CD-13; UI-SPEC § 2.6): two version selects and Compare. The default pair is
 * the stable version against the newest candidate; without a candidate, the previous version against the newest.
 */

export const COMPARE_BAR_COPY = {
  compare: "Compare",
  with: "with",
  from: "Compare from",
  to: "Compare to",
} as const;

type Version = Pick<SkillVersionView, "seq" | "version" | "labels">;

/** CD-13's default pair, or null when there is nothing to compare (one version). */
export function defaultComparePair(versions: readonly Version[]): { from: number; to: number } | null {
  if (versions.length < 2) return null;
  const newestFirst = [...versions].sort((a, b) => b.seq - a.seq);
  const stable = newestFirst.find((v) => v.labels.includes("stable"));
  const candidate = newestFirst.find((v) => v.labels.includes("candidate"));
  if (stable && candidate && stable.seq !== candidate.seq) return { from: stable.seq, to: candidate.seq };
  const [newest, previous] = newestFirst;
  return newest && previous ? { from: previous.seq, to: newest.seq } : null;
}

export interface CompareBarProps {
  versions: readonly Version[];
  from: number;
  to: number;
  onChange: (from: number, to: number) => void;
  onCompare: () => void;
}

export function CompareBar({ versions, from, to, onChange, onCompare }: CompareBarProps) {
  const newestFirst = [...versions].sort((a, b) => b.seq - a.seq);
  const items = newestFirst.map((v) => ({ value: String(v.seq), label: versionLabel(v) }));
  const pick = (testId: string, label: string, value: number, set: (seq: number) => void) => (
    <Select items={items} value={String(value)} onValueChange={(v) => v && set(Number(v))}>
      <SelectTrigger aria-label={label} data-testid={testId} className="w-full max-lg:h-11 sm:w-52" />
      <SelectContent>
        {items.map((i) => (
          <SelectItem key={i.value} value={i.value} className="max-lg:min-h-11">
            {i.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
  return (
    <div className="flex flex-col gap-2 rounded-xl border bg-card p-3 sm:flex-row sm:flex-wrap sm:items-center">
      <span aria-hidden className="text-[13px] text-muted-foreground">
        {COMPARE_BAR_COPY.compare}
      </span>
      {pick("skill-compare-from", COMPARE_BAR_COPY.from, from, (seq) => onChange(seq, to))}
      <span aria-hidden className="text-[13px] text-muted-foreground">
        {COMPARE_BAR_COPY.with}
      </span>
      {pick("skill-compare-to", COMPARE_BAR_COPY.to, to, (seq) => onChange(from, seq))}
      <Button
        variant="outline"
        size="sm"
        data-testid="skill-compare"
        onClick={onCompare}
        disabled={from === to}
        className="max-lg:h-11 sm:ml-1"
      >
        <GitCompareArrows aria-hidden />
        {COMPARE_BAR_COPY.compare}
      </Button>
    </div>
  );
}
