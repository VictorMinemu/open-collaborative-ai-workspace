"use client";

import type { SkillVersionView } from "@ocw/contracts";
import {
  ArrowUpToLine,
  BadgeCheck,
  Download,
  Ellipsis,
  FolderOpen,
  Gavel,
  GitCompareArrows,
  Lock,
  Pin,
  TriangleAlert,
  Undo2,
} from "lucide-react";
import { useState } from "react";
import { AiChatMenu, AiChatMenuItem } from "@/components/ai-chat/ai-chat-header";
import { UntrustedText } from "@/components/approvals/untrusted-text";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { findingSentence, OCW_PUBLISHER } from "@/lib/skills-model";
import { skillAge } from "./skill-header";

/**
 * One row of the Versions tab (07.27 D-04, D-16, D-26; UI-SPEC § 2.6; U-11): the version in mono, its labels, the
 * changelog (another author's as `UntrustedText`), who made it, when and how, the outside-content and warnings badges
 * (warnings open the version's findings inline), the inline acts the viewer may take (Promote…, Roll back to this,
 * Review; folded into ⋯ below 640) and the ⋯ menu. Every act is a callback; whether the viewer may take it is the
 * container's (the server's `acts` and the version's labels).
 */

export const VERSION_ROW_COPY = {
  labels: {
    stable: "Stable",
    candidate: "Candidate",
    pinned: "Pinned by you",
    required: "Required version",
    in_review: "In review",
    not_approved: "Not approved",
  },
  origin: {
    editor: "the editor",
    agent: "an agent chat",
    import: "an import",
    catalog: "the Tandem catalog",
  },
  firstVersion: "First version",
  outside: "Outside content",
  warnings: (n: number) => (n === 1 ? "1 warning" : `${n} warnings`),
  findings: "Scan findings",
  promote: "Promote…",
  rollback: "Roll back to this",
  review: "Review",
  more: (version: string) => `More for ${version}`,
  viewFiles: "View files",
  compareStable: "Compare with stable",
  download: "Download this version",
  pin: "Pin this version",
  markReviewed: "Mark as reviewed",
} as const;

/** The label a version is named by in selects ("1.3.0 · Stable"); stable wins over candidate, candidate over a pin. */
export function versionLabel(v: Pick<SkillVersionView, "version" | "labels">): string {
  if (v.labels.includes("stable")) return `${v.version} · ${VERSION_ROW_COPY.labels.stable}`;
  if (v.labels.includes("candidate")) return `${v.version} · ${VERSION_ROW_COPY.labels.candidate}`;
  if (v.labels.includes("pinned")) return `${v.version} · ${VERSION_ROW_COPY.labels.pinned}`;
  return v.version;
}

/** A finding as the container passes it: the code, where, and a tool name for the allowed-tools codes. Never a value. */
export interface VersionFinding {
  code: string;
  path: string;
  line?: number | null;
  tool?: string | null;
}

/** "{path}, line {n}: {sentence}" (no line: "{path}: {sentence}"). */
export function findingLine(f: VersionFinding): string {
  const where = f.line ? `${f.path}, line ${f.line}` : f.path;
  return `${where}: ${findingSentence(f.code, { tool: f.tool })}`;
}

/** What the viewer may do with one version, and the callbacks. */
export interface VersionActs {
  canPromote: boolean;
  canRollback: boolean;
  canReview: boolean;
  /** Installed readers, not required. */
  canPin: boolean;
  /** Flagged versions, maintainers. */
  canMarkReviewed: boolean;
  /** Roll back is pending (the button shows it). */
  rollbackBusy?: boolean;
  onPromote: () => void;
  onRollback: () => void;
  onReview: () => void;
  onPin: () => void;
  onMarkReviewed: () => void;
  onViewFiles: () => void;
  onDownload: () => void;
}

export interface VersionRowProps extends VersionActs {
  v: SkillVersionView;
  /** The signed-in person: their own changelog is a plain text node. */
  viewerId: string | null;
  now?: number;
  /** The oldest version ("First version" when its changelog is empty). */
  isFirst: boolean;
  findingsOpen: boolean;
  /** The version's findings once loaded (undefined: loading). */
  findings?: readonly VersionFinding[];
  onToggleFindings: () => void;
  /** Absent for the stable version (and when there is no stable). */
  onCompareWithStable?: () => void;
}

const LABEL_ORDER = ["stable", "candidate", "pinned", "required", "in_review", "not_approved"] as const;

function LabelBadge({ label }: { label: (typeof LABEL_ORDER)[number] }) {
  const word = VERSION_ROW_COPY.labels[label];
  switch (label) {
    case "stable":
      return <Badge variant="success">{word}</Badge>;
    case "candidate":
      return <Badge variant="brand">{word}</Badge>;
    case "pinned":
      return (
        <Badge variant="outline">
          <Pin aria-hidden className="size-3" />
          {word}
        </Badge>
      );
    case "required":
      return (
        <Badge variant="outline">
          <Lock aria-hidden className="size-3" />
          {word}
        </Badge>
      );
    case "in_review":
      return <Badge variant="warning">{word}</Badge>;
    default:
      return <Badge variant="outline">{word}</Badge>;
  }
}

export function VersionRow({
  v,
  viewerId,
  now,
  isFirst,
  findingsOpen,
  findings,
  onToggleFindings,
  onCompareWithStable,
  ...acts
}: VersionRowProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const stable = v.labels.includes("stable");
  const dataLabel = stable ? "stable" : v.labels.includes("candidate") ? "candidate" : "none";
  const own = viewerId !== null && v.author.user?.id === viewerId;
  const warnings = v.findings.warn;
  const flagged = v.outsideContent && !v.reviewed;
  const listId = `skill-findings-${v.seq}`;
  const age = skillAge(v.createdAt, now ?? Date.now());
  const inline = acts.canPromote || acts.canRollback || acts.canReview;

  const changelog = v.changelog ? (
    own ? (
      <p className="whitespace-pre-wrap break-words text-[13px]">{v.changelog}</p>
    ) : (
      <p className="text-[13px]">
        <UntrustedText text={v.changelog} clampLines={3} />
      </p>
    )
  ) : isFirst ? (
    <p className="text-[13px] text-muted-foreground">{VERSION_ROW_COPY.firstVersion}</p>
  ) : null;

  return (
    <li
      data-testid="skill-version"
      data-seq={v.seq}
      data-label={dataLabel}
      className="grid min-h-14 gap-1 px-4 py-3"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="font-mono font-semibold text-sm">{v.version}</span>
        {LABEL_ORDER.filter((l) => v.labels.includes(l)).map((l) => (
          <LabelBadge key={l} label={l} />
        ))}
        <span className="ml-auto flex shrink-0 items-center gap-1.5">
          {inline ? (
            <span className="flex items-center gap-1.5 max-sm:hidden">
              {acts.canPromote ? (
                <Button
                  variant="outline"
                  size="sm"
                  data-testid="skill-version-promote"
                  onClick={acts.onPromote}
                >
                  <ArrowUpToLine aria-hidden />
                  {VERSION_ROW_COPY.promote}
                </Button>
              ) : null}
              {acts.canRollback ? (
                <Button
                  variant="outline"
                  size="sm"
                  data-testid="skill-version-rollback"
                  onClick={acts.onRollback}
                  disabled={acts.rollbackBusy}
                  aria-busy={acts.rollbackBusy || undefined}
                >
                  <Undo2 aria-hidden />
                  {VERSION_ROW_COPY.rollback}
                </Button>
              ) : null}
              {acts.canReview ? (
                <Button size="sm" data-testid="skill-version-review" onClick={acts.onReview}>
                  <Gavel aria-hidden />
                  {VERSION_ROW_COPY.review}
                </Button>
              ) : null}
            </span>
          ) : null}
          <AiChatMenu
            title={v.version}
            open={menuOpen}
            onOpenChange={setMenuOpen}
            testId="skill-version-menu-surface"
            contentClassName="w-60"
            trigger={
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={VERSION_ROW_COPY.more(v.version)}
                data-testid="skill-version-menu"
                className="max-lg:size-11"
              >
                <Ellipsis aria-hidden />
              </Button>
            }
          >
            <AiChatMenuItem
              testId="skill-version-view-files"
              icon={<FolderOpen />}
              onSelect={acts.onViewFiles}
            >
              {VERSION_ROW_COPY.viewFiles}
            </AiChatMenuItem>
            {!stable && onCompareWithStable ? (
              <AiChatMenuItem
                testId="skill-version-compare-stable"
                icon={<GitCompareArrows />}
                onSelect={onCompareWithStable}
              >
                {VERSION_ROW_COPY.compareStable}
              </AiChatMenuItem>
            ) : null}
            <AiChatMenuItem testId="skill-version-download" icon={<Download />} onSelect={acts.onDownload}>
              {VERSION_ROW_COPY.download}
            </AiChatMenuItem>
            {acts.canPin ? (
              <AiChatMenuItem testId="skill-version-pin" icon={<Pin />} onSelect={acts.onPin}>
                {VERSION_ROW_COPY.pin}
              </AiChatMenuItem>
            ) : null}
            {flagged && acts.canMarkReviewed ? (
              <AiChatMenuItem
                testId="skill-version-mark-reviewed"
                icon={<BadgeCheck />}
                onSelect={acts.onMarkReviewed}
              >
                {VERSION_ROW_COPY.markReviewed}
              </AiChatMenuItem>
            ) : null}
            {acts.canPromote ? (
              <AiChatMenuItem
                testId="skill-version-menu-promote"
                icon={<ArrowUpToLine />}
                onSelect={acts.onPromote}
              >
                {VERSION_ROW_COPY.promote}
              </AiChatMenuItem>
            ) : null}
            {acts.canRollback ? (
              <AiChatMenuItem
                testId="skill-version-menu-rollback"
                icon={<Undo2 />}
                onSelect={acts.onRollback}
              >
                {VERSION_ROW_COPY.rollback}
              </AiChatMenuItem>
            ) : null}
            {acts.canReview ? (
              <AiChatMenuItem testId="skill-version-menu-review" icon={<Gavel />} onSelect={acts.onReview}>
                {VERSION_ROW_COPY.review}
              </AiChatMenuItem>
            ) : null}
          </AiChatMenu>
        </span>
      </div>
      {changelog}
      <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-muted-foreground text-xs">
        {/* A catalog version is authored by nobody: its publisher is OCW (07.45 D-07). */}
        <span>{`${v.author.user?.name ?? OCW_PUBLISHER} · ${age} · from ${VERSION_ROW_COPY.origin[v.origin]}`}</span>
        {flagged ? (
          <Badge variant="warning">
            <TriangleAlert aria-hidden className="size-3" />
            {VERSION_ROW_COPY.outside}
          </Badge>
        ) : null}
        {warnings > 0 ? (
          <Button
            variant="link"
            size="sm"
            data-testid="skill-version-warnings"
            aria-expanded={findingsOpen}
            aria-controls={findingsOpen ? listId : undefined}
            onClick={onToggleFindings}
            className="h-auto min-h-6 gap-1 px-0 text-amber-800 text-xs max-lg:min-h-11 dark:text-amber-300"
          >
            <TriangleAlert aria-hidden className="size-3" />
            {VERSION_ROW_COPY.warnings(warnings)}
          </Button>
        ) : null}
      </div>
      {findingsOpen ? (
        <ul
          id={listId}
          data-testid="skill-findings"
          aria-label={VERSION_ROW_COPY.findings}
          aria-busy={findings ? undefined : true}
          className="grid gap-1 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[13px] text-amber-900 dark:border-amber-400/25 dark:bg-amber-400/10 dark:text-amber-200"
        >
          {(findings ?? []).map((f, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: findings are a static list per version
            <li key={i} className="break-words [overflow-wrap:anywhere]">
              {findingLine(f)}
            </li>
          ))}
        </ul>
      ) : null}
    </li>
  );
}
