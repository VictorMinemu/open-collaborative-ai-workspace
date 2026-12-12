"use client";

import type { SkillDiffView, SkillVersionView } from "@ocw/contracts";
import { useState } from "react";
import { CompareBar, defaultComparePair } from "./compare-bar";
import { VersionDiff } from "./version-diff";
import { type VersionActs, type VersionFinding, VersionRow } from "./version-row";

export type { VersionActs, VersionFinding } from "./version-row";

/**
 * The Versions tab (07.27 D-04, D-16, D-26, CD-13; UI-SPEC § 2.6; U-11): the compare bar (hidden with a single
 * version), the diff under it while `compare` is set, and the versions newest first. The container owns the URL
 * (`?compare=`), the diff request, the findings requests and every act (`rows(v)`).
 */

export const VERSIONS_TAB_COPY = {
  list: "Versions",
  single: "Each save makes a new version. You can compare them and roll back here.",
} as const;

export interface VersionsTabProps {
  versions: readonly SkillVersionView[];
  viewerId: string | null;
  now?: number;
  /** The pair in the URL (`?compare=`); null: the bar shows CD-13's default and no diff is open. */
  compare: { from: number; to: number } | null;
  /** The diff of `compare`, once loaded. */
  diff?: SkillDiffView;
  onCompare: (from: number, to: number) => void;
  onCloseCompare: () => void;
  /** What the viewer may do with each version. */
  rows: (v: SkillVersionView) => VersionActs;
  /** A version's findings once loaded (undefined: loading). */
  findingsOf?: (seq: number) => readonly VersionFinding[] | undefined;
  /** A version's findings list opened (the container loads them). */
  onOpenFindings?: (seq: number) => void;
}

export function VersionsTab({
  versions,
  viewerId,
  now,
  compare,
  diff,
  onCompare,
  onCloseCompare,
  rows,
  findingsOf,
  onOpenFindings,
}: VersionsTabProps) {
  const newestFirst = [...versions].sort((a, b) => b.seq - a.seq);
  const fallback = defaultComparePair(versions);
  const [picked, setPicked] = useState<{ from: number; to: number } | null>(null);
  const pair = picked ?? compare ?? fallback;
  const [openFindings, setOpenFindings] = useState<number | null>(null);
  const stable = newestFirst.find((v) => v.labels.includes("stable"));
  const oldest = newestFirst.at(-1)?.seq;

  return (
    <div className="grid gap-4">
      {pair && versions.length > 1 ? (
        <CompareBar
          versions={newestFirst}
          from={pair.from}
          to={pair.to}
          onChange={(from, to) => setPicked({ from, to })}
          onCompare={() => onCompare(pair.from, pair.to)}
        />
      ) : null}
      {compare && diff ? (
        <VersionDiff key={`${diff.from.seq}-${diff.to.seq}`} diff={diff} onClose={onCloseCompare} />
      ) : null}
      <ul aria-label={VERSIONS_TAB_COPY.list} className="divide-y rounded-xl border">
        {newestFirst.map((v) => (
          <VersionRow
            key={v.id}
            v={v}
            viewerId={viewerId}
            now={now}
            isFirst={v.seq === oldest}
            {...rows(v)}
            findingsOpen={openFindings === v.seq}
            findings={findingsOf?.(v.seq)}
            onToggleFindings={() => {
              const opening = openFindings !== v.seq;
              setOpenFindings(opening ? v.seq : null);
              if (opening) onOpenFindings?.(v.seq);
            }}
            onCompareWithStable={stable ? () => onCompare(stable.seq, v.seq) : undefined}
          />
        ))}
      </ul>
      {versions.length === 1 ? (
        <p className="text-[13px] text-muted-foreground">{VERSIONS_TAB_COPY.single}</p>
      ) : null}
    </div>
  );
}
