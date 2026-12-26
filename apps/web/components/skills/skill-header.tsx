"use client";

import type { SkillDeleteReason, SkillDetailView } from "@ocw/contracts";
import {
  Archive,
  ArchiveRestore,
  BadgeCheck,
  Copy,
  Download,
  Ellipsis,
  Puzzle,
  RefreshCw,
  Share2,
  Trash2,
} from "lucide-react";
import Link from "next/link";
import { Fragment, useState } from "react";
import { AiChatMenu, AiChatMenuItem, AiChatMenuSeparator } from "@/components/ai-chat/ai-chat-header";
import { PageHeader } from "@/components/shell/page-header";
import { Button } from "@/components/ui/button";
import { useSheetSurface } from "@/components/work-zone/control-surface";
import { OCW_PUBLISHER } from "@/lib/skills-model";
import { ScopeChip } from "./scope-chip";
import { isBuiltinDetail, type SkillPageDetail } from "./skill-page";
import { SkillStateControl, type SkillStateControlProps } from "./skill-state-control";

/**
 * The skill page's header band (07.27 D-04, D-09, D-16, D-17, D-62; UI-SPEC § 2.1, § 2.2, § 2.8; S1, S3, S4): the
 * title (a text node), the caption (scope chip, owner, the version the viewer runs, "updated {age}"), Share for the
 * maintainers of a personal skill, plan 09's `SkillStateControl` and More (Export ZIP, Copy link, Update from source,
 * Mark as reviewed, Archive / Restore, Delete… with its reason as line 2). A built-in skill reads "Built in" and
 * "Always on" and its More holds only Copy link: nothing here changes it.
 *
 * Every act is a callback; which acts render follows the server's flags (`viewer.maintainer`, `acts`), and the server
 * decides each one again.
 */

export const SKILL_HEADER_COPY = {
  share: "Share",
  shareItem: "Share…",
  more: (title: string) => `More for ${title}`,
  export: "Export ZIP",
  copyLink: "Copy link",
  updateFromSource: "Update from source",
  markReviewed: "Mark as reviewed",
  archive: "Archive…",
  restore: "Restore",
  delete: "Delete…",
  updated: (age: string) => `updated ${age}`,
  partOf: "Part of:",
} as const;

/**
 * 07.45 D-20: "Part of: ‹pack›, ‹pack›" under a catalog skill's header, each pack a link to its page. Names come from
 * the detail's `catalog.packs` (the build's catalog), rendered as text.
 */
export function SkillPartOf({ packs }: { packs: ReadonlyArray<{ id: string; title: string }> }) {
  if (packs.length === 0) return null;
  return (
    <p
      data-testid="skill-part-of"
      className="px-4 pb-2 text-muted-foreground text-xs max-sm:pl-3 sm:-mt-1 sm:px-2 sm:pl-[2.6rem]"
    >
      {SKILL_HEADER_COPY.partOf}{" "}
      {packs.map((p, i) => (
        <Fragment key={p.id}>
          {i > 0 ? ", " : null}
          <Link
            href={`/skills/packs/${encodeURIComponent(p.id)}`}
            className="text-foreground underline decoration-foreground/40 underline-offset-2 hover:decoration-foreground max-lg:inline-block max-lg:py-3.5"
          >
            {p.title}
          </Link>
        </Fragment>
      ))}
    </p>
  );
}

/** Why Delete is disabled (§ 2.8). */
export const DELETE_REASON_WORDS: Readonly<Record<SkillDeleteReason, string>> = {
  installed_by_others: "Others have it installed. Archive it instead.",
  scoped: "Team, company and project skills are archived, not deleted.",
};

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** "just now", "5 min ago", "2 h ago", "1 day ago", "3 days ago" (the UI-SPEC meta rows of the skill page). */
export function skillAge(iso: string, now: number): string {
  const ms = Math.max(0, now - new Date(iso).getTime());
  if (Number.isNaN(ms) || ms < MINUTE) return "just now";
  if (ms < HOUR) return `${Math.floor(ms / MINUTE)} min ago`;
  if (ms < DAY) return `${Math.floor(ms / HOUR)} h ago`;
  const days = Math.floor(ms / DAY);
  return `${days} ${days === 1 ? "day" : "days"} ago`;
}

/** What the state control shows, read from the page's answer; the container adds `busy` and the acts. */
export type SkillStateView = Pick<
  SkillStateControlProps,
  | "state"
  | "title"
  | "channel"
  | "version"
  | "candidateVersion"
  | "pinned"
  | "requiredBy"
  | "ruleVersion"
  | "isPersonal"
  | "capReached"
>;

export function stateControlOf(detail: SkillPageDetail): SkillStateView {
  if (isBuiltinDetail(detail)) {
    return {
      state: "builtin",
      title: detail.title,
      channel: "stable",
      version: "",
      candidateVersion: null,
      pinned: null,
      requiredBy: null,
      ruleVersion: null,
      isPersonal: false,
      capReached: false,
    };
  }
  const { viewer } = detail;
  const by = viewer.requiredBy;
  return {
    state: viewer.state,
    title: detail.title,
    channel: viewer.channel,
    version: detail.stable?.version ?? detail.shown.version,
    candidateVersion: detail.candidate?.version ?? null,
    pinned: viewer.pinnedVersion?.version ?? null,
    requiredBy: by
      ? by.kind === "org"
        ? { kind: "company" }
        : { kind: "unit", name: by.unitName ?? "a team" }
      : null,
    // The rule's own version is not part of this answer: the popover then says it follows stable.
    ruleVersion: null,
    isPersonal: detail.scope.kind === "personal",
    capReached: viewer.installReason === "skill_install_cap",
  };
}

export interface SkillHeaderMenu {
  onExport: () => void;
  onCopyLink: () => void;
  /** Imported skills, maintainers (→ `/skills/import?update=<id>`). */
  onUpdateFromSource?: () => void;
  /** Flagged version, maintainers (opens `MarkSkillReviewedDialog`). */
  onMarkReviewed?: () => void;
  onArchive?: () => void;
  onRestore?: () => void;
  onDelete?: () => void;
  /** Overrides the answer's `acts.deleteReason`. */
  deleteReason?: SkillDeleteReason;
}

export interface SkillHeaderProps {
  detail: SkillPageDetail;
  /** The signed-in person: "by you" and who may act. */
  viewerId: string | null;
  /** `stateControlOf(detail)` plus the container's `busy` and acts. */
  stateControl: Omit<SkillStateControlProps, "variant">;
  /** Share (maintainers of a personal skill, § 4.1). */
  onShare?: () => void;
  menu: SkillHeaderMenu;
  now?: number;
}

/** The version the viewer runs (else stable), with "(pinned)" / "(candidate)" when the install says so. */
function runningWords(detail: SkillDetailView): string {
  const { viewer } = detail;
  const running = detail.running ?? detail.stable ?? detail.shown;
  if (viewer.pinnedVersion) return `${viewer.pinnedVersion.version} (pinned)`;
  if (viewer.channel === "candidate" && detail.candidate && running.seq === detail.candidate.seq) {
    return `${running.version} (candidate)`;
  }
  return running.version;
}

export function SkillHeader({ detail, viewerId, stateControl, onShare, menu, now }: SkillHeaderProps) {
  const [open, setOpen] = useState(false);
  const narrow = useSheetSurface();
  const title = detail.title;
  const builtin = isBuiltinDetail(detail);
  // A catalog skill (07.45 D-20) is published by OCW: no Share or Delete, Archive and Restore stay with maintainers.
  const catalog = !builtin && detail.scope.kind === "ocw";
  const maintainer = !builtin && detail.viewer.maintainer;
  const canShare =
    !builtin && maintainer && detail.acts.share && detail.scope.kind === "personal" && !!onShare;

  const caption = builtin ? (
    <ScopeChip scope="builtin" />
  ) : (
    <span className="inline-flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
      <ScopeChip
        scope={detail.scope.kind}
        unitName={detail.scope.unitName}
        projectName={detail.scope.projectName}
        owner={
          detail.owner
            ? { name: detail.owner.name, isViewer: detail.owner.id === viewerId }
            : { name: OCW_PUBLISHER, isViewer: false }
        }
      />
      <span aria-hidden>·</span>
      <span className="font-mono">{runningWords(detail)}</span>
      <span aria-hidden>·</span>
      <span>{SKILL_HEADER_COPY.updated(skillAge(detail.updatedAt, now ?? Date.now()))}</span>
    </span>
  );

  const deleteReason = builtin
    ? undefined
    : (menu.deleteReason ??
      detail.acts.deleteReason ??
      (detail.scope.kind === "personal" ? "installed_by_others" : "scoped"));
  const archiveItem = !builtin && detail.acts.archive && !detail.archived && menu.onArchive;
  const restoreItem = !builtin && detail.acts.archive && detail.archived && menu.onRestore;
  const deleteItem = maintainer && !catalog && menu.onDelete;
  const deleteDisabled = !builtin && !detail.acts.delete;
  const partOf = catalog ? (detail.catalog?.packs ?? []) : [];

  const band = (
    <PageHeader
      // Phones: the title block takes the whole first row and the state control and More move to a second row, so the
      // title and its caption are never squeezed into a narrow column beside them.
      className="min-w-0 flex-1 border-b-0 pl-1.5 max-sm:flex-wrap max-sm:gap-y-1.5 max-sm:[&>div:first-child]:basis-full max-sm:[&>div:last-child]:ml-auto sm:pl-2"
      title={<span title={title}>{title}</span>}
      icon={<Puzzle />}
      description={caption}
      actions={
        <>
          {canShare ? (
            <Button
              variant="outline"
              size="sm"
              data-testid="skill-share"
              onClick={onShare}
              className="max-sm:hidden max-lg:h-11"
            >
              <Share2 aria-hidden />
              {SKILL_HEADER_COPY.share}
            </Button>
          ) : null}
          <SkillStateControl {...stateControl} variant="page" />
          <AiChatMenu
            title={title}
            open={open}
            onOpenChange={setOpen}
            testId="skill-more-surface"
            contentClassName="w-64"
            trigger={
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={SKILL_HEADER_COPY.more(title)}
                data-testid="skill-more"
                className="max-lg:size-11"
              >
                <Ellipsis aria-hidden />
              </Button>
            }
          >
            {canShare && narrow && onShare ? (
              <AiChatMenuItem testId="skill-more-share" icon={<Share2 />} onSelect={onShare}>
                {SKILL_HEADER_COPY.shareItem}
              </AiChatMenuItem>
            ) : null}
            {builtin ? null : (
              <AiChatMenuItem testId="skill-more-export" icon={<Download />} onSelect={menu.onExport}>
                {SKILL_HEADER_COPY.export}
              </AiChatMenuItem>
            )}
            <AiChatMenuItem testId="skill-more-copy-link" icon={<Copy />} onSelect={menu.onCopyLink}>
              {SKILL_HEADER_COPY.copyLink}
            </AiChatMenuItem>
            {!builtin && !catalog && maintainer && detail.facts.source && menu.onUpdateFromSource ? (
              <AiChatMenuItem
                testId="skill-more-update-source"
                icon={<RefreshCw />}
                onSelect={menu.onUpdateFromSource}
              >
                {SKILL_HEADER_COPY.updateFromSource}
              </AiChatMenuItem>
            ) : null}
            {!builtin && maintainer && detail.outsideContent && menu.onMarkReviewed ? (
              <AiChatMenuItem
                testId="skill-more-mark-reviewed"
                icon={<BadgeCheck />}
                onSelect={menu.onMarkReviewed}
              >
                {SKILL_HEADER_COPY.markReviewed}
              </AiChatMenuItem>
            ) : null}
            {archiveItem || restoreItem || deleteItem ? <AiChatMenuSeparator /> : null}
            {archiveItem ? (
              <AiChatMenuItem testId="skill-more-archive" icon={<Archive />} onSelect={archiveItem}>
                {SKILL_HEADER_COPY.archive}
              </AiChatMenuItem>
            ) : null}
            {restoreItem ? (
              <AiChatMenuItem testId="skill-more-restore" icon={<ArchiveRestore />} onSelect={restoreItem}>
                {SKILL_HEADER_COPY.restore}
              </AiChatMenuItem>
            ) : null}
            {deleteItem ? (
              <AiChatMenuItem
                testId="skill-more-delete"
                icon={<Trash2 />}
                variant={deleteDisabled ? "default" : "destructive"}
                disabled={deleteDisabled}
                description={deleteDisabled && deleteReason ? DELETE_REASON_WORDS[deleteReason] : null}
                onSelect={deleteItem}
              >
                {SKILL_HEADER_COPY.delete}
              </AiChatMenuItem>
            ) : null}
          </AiChatMenu>
        </>
      }
    />
  );
  // A non-catalog skill keeps the header exactly as it was.
  if (partOf.length === 0) return band;
  return (
    <div className="flex min-w-0 flex-1 flex-col">
      {band}
      <SkillPartOf packs={partOf} />
    </div>
  );
}
