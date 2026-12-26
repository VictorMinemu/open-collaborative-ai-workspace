"use client";

import type { SkillRowView } from "@ocw/contracts";
import { Archive, FlaskConical, Package, Pin, Plus, Puzzle, ShieldAlert, TriangleAlert } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { OCW_PUBLISHER, scopeKey } from "@/lib/skills-model";
import { cn, relativeTime } from "@/lib/utils";
import { HiddenByLine } from "./hidden-by-line";
import { ScopeChip } from "./scope-chip";
import { SkillBadges } from "./skill-badges";
import { type SkillRequiredBy, SkillStateControl } from "./skill-state-control";
import { SKILLS_COPY } from "./skills-page";

/**
 * One skill in a Skills list (07.27 D-17, S1, S2, N2; UI-SPEC § 1.4, § 4.4, U-35). A link to the skill's page covers
 * the text area (`after:absolute after:inset-0`); the state control and the Hidden by link sit above it. Every word
 * comes from the row view: the server decides the state, the lock, the winner of a name and what the viewer may do;
 * the row only names it. Others' text (title, description, names) renders as text nodes, never as HTML.
 *
 * ≥ 768: title and scope chip · owner · badges on one line, the description under it. Below 768: two lines, the title
 * with an icon-only 44 × 44 state control, then chip · owner · badges folded into named icons; no description.
 */

export interface SkillRowActions {
  onInstall: (row: SkillRowView) => void;
  onChannel: (row: SkillRowView, channel: "stable" | "candidate") => void;
  onPin: (row: SkillRowView) => void;
  onUnpin: (row: SkillRowView) => void;
  onUninstall: (row: SkillRowView) => void;
  /** An open offer's Install and Reject (Shared with me › Offers, § 4.4); without them the offer row keeps Install. */
  onOfferInstall?: (row: SkillRowView) => void;
  onOfferReject?: (row: SkillRowView) => void;
  /** An act on this row is pending ("Installing…"). */
  busy?: (row: SkillRowView) => boolean;
  /** The clock for "{person} shared it {age}" (tests pin it); now by default. */
  now?: number;
}

/** The skill's page: `/skills/<id>`, or `/skills/builtin/<name>` for a built-in skill (no id). */
export function skillHref(row: Pick<SkillRowView, "id" | "name">): string {
  return row.id ? `/skills/${encodeURIComponent(row.id)}` : `/skills/builtin/${encodeURIComponent(row.name)}`;
}

/** The scope as the accessible name says it: "personal", "team Sales", "company", "project Atlas", "built in". */
function scopeSpoken(row: SkillRowView): string {
  const key = scopeKey(row.scope.kind);
  if (key === "team") return row.scope.unitName ? `team ${row.scope.unitName}` : "team";
  if (key === "project") return row.scope.projectName ? `project ${row.scope.projectName}` : "project";
  if (key === "builtin") return "built in";
  if (key === "ocw") return OCW_PUBLISHER;
  return key;
}

/** Whose skill the row says it is (S1): "by you", "by {name}", or "Shared by {name}" for someone's personal skill. */
export function ownerLine(row: SkillRowView, viewerId: string): string | null {
  // A catalog skill has no owner: it names its publisher, OCW (07.45 D-07). Built-in rows name nobody.
  if (!row.owner) return row.scope.kind === "ocw" ? SKILLS_COPY.by(OCW_PUBLISHER) : null;
  if (row.owner.id === viewerId) {
    const shared =
      row.scope.kind === "personal" && row.viewer.maintainer && (row.sharedCount ?? 0) > 0
        ? ` · ${SKILLS_COPY.sharedWith(row.sharedCount ?? 0)}`
        : "";
    return `${SKILLS_COPY.byYou}${shared}`;
  }
  return row.scope.kind === "personal"
    ? SKILLS_COPY.sharedBy(row.owner.name)
    : SKILLS_COPY.by(row.owner.name);
}

function requiredByOf(row: SkillRowView): SkillRequiredBy | null {
  const by = row.viewer.requiredBy;
  if (!by) return null;
  return by.kind === "unit" ? { kind: "unit", name: by.unitName ?? "a team" } : { kind: "company" };
}

/**
 * The row link's accessible name (§ 1.4): "{title}, {scope words}, by {owner}{, installed | , required by X | ,
 * hidden}{, outside content}{, archived}". Built-in rows have no owner.
 */
export function skillRowLabel(row: SkillRowView, viewerId: string): string {
  const parts = [row.title, scopeSpoken(row)];
  if (!row.owner && row.scope.kind === "ocw") parts.push(SKILLS_COPY.by(OCW_PUBLISHER));
  if (row.owner) {
    parts.push(
      row.owner.id === viewerId
        ? SKILLS_COPY.byYou
        : row.scope.kind === "personal"
          ? `shared by ${row.owner.name}`
          : SKILLS_COPY.by(row.owner.name),
    );
  }
  const state = row.viewer.state;
  if (state === "installed") parts.push("installed");
  else if (state === "required") {
    const by = requiredByOf(row);
    parts.push(by?.kind === "unit" ? `required by ${by.name}` : "required by the company");
  } else if (state === "hidden") parts.push("hidden");
  if (row.stable?.outsideContent) parts.push("outside content");
  if (row.archived) parts.push("archived");
  return parts.join(", ");
}

/** Row badges as named icons on phones (the words stay for screen readers; § 1.4 Phone). */
function PhoneBadges({ row, warnings }: { row: SkillRowView; warnings: number }) {
  const pinned = row.viewer.pinnedVersion?.version ?? null;
  const candidate = row.viewer.channel === "candidate" && row.viewer.state === "installed";
  const icons = [
    row.stable?.outsideContent
      ? {
          key: "outside",
          Icon: TriangleAlert,
          label: "Outside content",
          tone: "text-amber-700 dark:text-amber-300",
        }
      : null,
    warnings > 0
      ? {
          key: "warnings",
          Icon: ShieldAlert,
          label: warnings === 1 ? "1 warning" : `${warnings} warnings`,
          tone: "text-amber-700 dark:text-amber-300",
        }
      : null,
    row.archived
      ? { key: "archived", Icon: Archive, label: "Archived", tone: "text-muted-foreground" }
      : null,
    candidate
      ? {
          key: "candidate",
          Icon: FlaskConical,
          label: "Trying new versions",
          tone: "text-brand-soft-foreground",
        }
      : null,
    pinned ? { key: "pinned", Icon: Pin, label: `Pinned ${pinned}`, tone: "text-muted-foreground" } : null,
  ].filter((i) => i !== null);
  if (icons.length === 0) return null;
  return (
    <span className="inline-flex items-center gap-1.5 md:hidden">
      {icons.map(({ key, Icon, label, tone }) => (
        <Icon key={key} role="img" aria-label={label} className={cn("size-3.5 shrink-0", tone)} />
      ))}
    </span>
  );
}

/** An open offer's Install and Reject in place of the state control (§ 4.4, C4: the notice's and banner's acts). */
function OfferControls({ row, actions }: { row: SkillRowView; actions: SkillRowActions }) {
  const busy = actions.busy?.(row) ?? false;
  return (
    <span className="relative z-10 inline-flex items-center gap-1">
      <Button
        size="sm"
        data-testid="skill-offer-install"
        aria-label={SKILLS_COPY.installTitle(row.title)}
        aria-busy={busy || undefined}
        disabled={busy}
        onClick={() => actions.onOfferInstall?.(row)}
        className="max-md:size-11 max-md:px-0"
      >
        {busy ? <Spinner /> : <Plus aria-hidden />}
        <span className="max-md:sr-only">{SKILLS_COPY.install}</span>
      </Button>
      <Button
        variant="ghost"
        size="sm"
        data-testid="skill-offer-reject"
        aria-label={SKILLS_COPY.rejectTitle(row.title)}
        disabled={busy}
        onClick={() => actions.onOfferReject?.(row)}
        className="max-md:h-11"
      >
        {SKILLS_COPY.reject}
      </Button>
    </span>
  );
}

export function SkillRow({
  row,
  viewerId,
  actions,
  hiddenLine,
}: {
  row: SkillRowView;
  viewerId: string;
  actions: SkillRowActions;
  /** 07.45 D-19: the line in place of "Hidden by «…»" (the pack page's "Replaced by your company's skill «…»"). */
  hiddenLine?: ReactNode;
}) {
  const v = row.viewer;
  const builtin = row.scope.kind === "builtin";
  const owner = ownerLine(row, viewerId);
  // Scan warnings are for maintainers (and reviewers, in the review sheet), never shown to readers (U-29).
  const warnings = v.maintainer ? (row.stable?.warnings ?? 0) : 0;
  const offerOpen = row.offer?.state === "offered" && !!actions.onOfferInstall && !!actions.onOfferReject;
  const Tile = builtin ? Package : Puzzle;

  return (
    <li
      data-testid="skill-row"
      data-skill-id={row.id ?? ""}
      data-scope={row.scope.kind}
      data-state={v.state}
      className={cn(
        "relative grid min-h-14 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-3 px-4 py-3 transition-colors max-md:min-h-16",
        "hover:bg-accent/50 first:rounded-t-xl last:rounded-b-xl",
      )}
    >
      <span aria-hidden className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted">
        <Tile className="size-4 text-muted-foreground" />
      </span>

      <div className="grid min-w-0 gap-0.5">
        <div className="flex min-w-0 flex-col gap-x-3 gap-y-0.5 md:flex-row md:flex-wrap md:items-center">
          <Link
            href={skillHref(row)}
            aria-label={skillRowLabel(row, viewerId)}
            title={row.title}
            className={cn(
              "min-w-0 truncate font-medium text-sm outline-none md:max-w-[60%]",
              "after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-ring/40 focus-visible:after:ring-inset",
            )}
          >
            {row.title}
          </Link>
          <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-muted-foreground text-xs">
            <ScopeChip
              scope={row.scope.kind}
              unitName={row.scope.unitName ?? null}
              projectName={row.scope.projectName ?? null}
            />
            {owner ? <span className="min-w-0 truncate">{owner}</span> : null}
            <SkillBadges
              className="max-md:hidden"
              outside={row.stable?.outsideContent ?? false}
              warnings={warnings}
              archived={row.archived}
              hidden={v.state === "hidden"}
              followsCandidates={v.channel === "candidate" && v.state === "installed"}
              pinnedVersion={v.pinnedVersion?.version ?? null}
            />
            <PhoneBadges row={row} warnings={warnings} />
          </span>
        </div>
        {row.description ? (
          <p className="truncate text-muted-foreground text-xs max-md:hidden" title={row.description}>
            {row.description}
          </p>
        ) : null}
        {hiddenLine && v.hiddenBy ? (
          hiddenLine
        ) : v.hiddenBy ? (
          <HiddenByLine
            winner={{ id: v.hiddenBy.skillId, title: v.hiddenBy.title }}
            reason={v.hiddenBy.reason}
            // The unit whose rule requires the winner, when the row view names it ("required by Sales").
            unitName={v.hiddenBy.unitName ?? null}
          />
        ) : null}
        {offerOpen && row.offer ? (
          <p className="text-muted-foreground text-xs">
            {SKILLS_COPY.sharedIt(row.offer.by.name, relativeTime(row.offer.at, actions.now ?? Date.now()))}
          </p>
        ) : row.offer?.state === "rejected" ? (
          <p className="text-muted-foreground text-xs">{SKILLS_COPY.rejected}</p>
        ) : null}
      </div>

      <span className="relative z-10 flex shrink-0 items-center justify-end">
        {offerOpen ? (
          <OfferControls row={row} actions={actions} />
        ) : (
          <SkillStateControl
            state={v.state}
            title={row.title}
            channel={v.channel}
            version={row.stable?.version ?? ""}
            candidateVersion={null}
            pinned={v.pinnedVersion?.version ?? null}
            requiredBy={requiredByOf(row)}
            ruleVersion={null}
            isPersonal={row.scope.kind === "personal"}
            capReached={!v.canInstall && v.installReason === "skill_install_cap"}
            busy={actions.busy?.(row) ?? false}
            variant="row"
            onInstall={() => actions.onInstall(row)}
            onChannel={(channel) => actions.onChannel(row, channel)}
            onPin={() => actions.onPin(row)}
            onUnpin={() => actions.onUnpin(row)}
            onUninstall={() => actions.onUninstall(row)}
          />
        )}
      </span>
    </li>
  );
}
