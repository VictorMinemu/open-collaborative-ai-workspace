"use client";

import type { SkillDetailView, SkillHiddenReason } from "@ocw/contracts";
import { BadgeCheck, Lock, TriangleAlert } from "lucide-react";
import Link from "next/link";
import { PrincipalAvatar } from "@/components/chat/principal-avatar";
import { Button } from "@/components/ui/button";
import { hiddenReasonWords } from "@/lib/skills-model";
import { cn } from "@/lib/utils";

/**
 * The strips under the skill page's header (07.27 D-09, D-12, D-18, D-19, D-20, D-33; UI-SPEC § 2.1, § 2.7, § 2.8,
 * § 4.5, § 5.4; U-28, U-29): each only when true (N2), stacked in this order, each a labelled region:
 *
 * 1. **Offer**: "{person} shared this skill with you." with Install and Reject.
 * 2. **Required** (phones only: at ≥ 640 the state control already says it): "Required by {unit} for you. It can't be
 *    removed."
 * 3. **Outside content**: the § 2.7 sentence; maintainers get Mark as reviewed.
 * 4. **Archived**: "Archived. It doesn't load anywhere." with Restore for maintainers.
 * 5. **Hidden**: "Your agents don't use this skill: «{other}» has the same name and wins ({reason})."
 *
 * Names other people wrote (the person, the other skill's title) are text nodes. Every act is a callback.
 */

export const SKILL_STRIPS_COPY = {
  offer: (name: string) => `${name} shared this skill with you.`,
  install: "Install",
  reject: "Reject",
  required: (who: string) => `Required by ${who} for you. It can't be removed.`,
  outside:
    "This version came from outside content. Turns that read it are treated like outside content, and it can't be shared, published or required until a maintainer marks it reviewed.",
  markReviewed: "Mark as reviewed",
  archived: "Archived. It doesn't load anywhere.",
  restore: "Restore",
} as const;

const WARNING =
  "border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-400/25 dark:bg-amber-400/10 dark:text-amber-200";
const STRIP = "flex items-start gap-2 rounded-lg border px-3 py-2 text-[13px] leading-snug";
/** Link-buttons inside a strip: 44 px below 1024. */
const LINK_ACT = "h-auto min-h-6 px-0 text-[13px] max-lg:min-h-11";

export interface SkillStripsProps {
  /** An open offer to the viewer (state `offered`). */
  offer?: { by: { id: string; name: string } } | null;
  /** Who requires it for the viewer. */
  required?: { kind: "org" } | { kind: "unit"; unitName?: string | null } | null;
  /** The version shown carries the outside-content flag. */
  outside?: boolean;
  archived?: boolean;
  /** Another skill with the same name wins (D-20). */
  hiddenBy?: { skillId: string; title: string; reason: SkillHiddenReason; unitName?: string | null } | null;
  /** Mark as reviewed and Restore show only for maintainers. */
  canMaintain: boolean;
  /** An offer answer is pending. */
  offerBusy?: boolean;
  onOfferInstall: () => void;
  onOfferReject: () => void;
  onMarkReviewed: () => void;
  onRestore: () => void;
}

type StripsView = Pick<
  SkillStripsProps,
  "offer" | "required" | "outside" | "archived" | "hiddenBy" | "canMaintain"
>;

/** The strips' facts from the page's answer (the container adds `offerBusy` and the acts). */
export function stripsOf(detail: SkillDetailView): StripsView {
  const { viewer } = detail;
  const by = viewer.requiredBy;
  return {
    offer: detail.offer?.state === "offered" ? { by: detail.offer.by } : null,
    required:
      viewer.state === "required" && by
        ? by.kind === "org"
          ? { kind: "org" }
          : { kind: "unit", unitName: by.unitName ?? null }
        : null,
    outside: detail.outsideContent,
    archived: detail.archived,
    hiddenBy: viewer.hiddenBy ?? null,
    canMaintain: viewer.maintainer,
  };
}

export function SkillStrips({
  offer,
  required,
  outside = false,
  archived = false,
  hiddenBy,
  canMaintain,
  offerBusy = false,
  onOfferInstall,
  onOfferReject,
  onMarkReviewed,
  onRestore,
}: SkillStripsProps) {
  const onlyRequired = !!required && !offer && !outside && !archived && !hiddenBy;
  if (!offer && !required && !outside && !archived && !hiddenBy) return null;
  return (
    <div className={cn("grid shrink-0 gap-2 px-4 pt-3 sm:px-6", onlyRequired && "sm:hidden")}>
      {offer ? (
        <div
          role="region"
          aria-label="Offer"
          data-testid="skill-offer-banner"
          className="flex items-center gap-2 rounded-lg border bg-muted/40 px-3 py-2 max-sm:flex-col max-sm:items-stretch"
        >
          <span className="flex min-w-0 flex-1 items-center gap-2 text-[13px]">
            <PrincipalAvatar kind="user" name={offer.by.name} seed={offer.by.id} className="size-5" compact />
            <span className="min-w-0">{SKILL_STRIPS_COPY.offer(offer.by.name)}</span>
          </span>
          <span className="flex shrink-0 gap-2 max-sm:grid max-sm:grid-cols-2">
            <Button
              size="sm"
              data-testid="skill-offer-install"
              aria-busy={offerBusy || undefined}
              disabled={offerBusy}
              onClick={onOfferInstall}
              className="max-lg:h-11"
            >
              {SKILL_STRIPS_COPY.install}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              data-testid="skill-offer-reject"
              disabled={offerBusy}
              onClick={onOfferReject}
              className="max-lg:h-11"
            >
              {SKILL_STRIPS_COPY.reject}
            </Button>
          </span>
        </div>
      ) : null}
      {required ? (
        <div role="region" aria-label="Required" className={cn(STRIP, "bg-muted/40 sm:hidden")}>
          <Lock aria-hidden className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
          <p className="min-w-0">
            {SKILL_STRIPS_COPY.required(
              required.kind === "org" ? "the company" : required.unitName || "a team",
            )}
          </p>
        </div>
      ) : null}
      {outside ? (
        <div
          role="region"
          aria-label="Outside content"
          data-testid="skill-outside-strip"
          className={cn(STRIP, WARNING, "max-sm:grid max-sm:grid-cols-[auto_1fr]")}
        >
          <TriangleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0" />
          <p className="min-w-0 flex-1">{SKILL_STRIPS_COPY.outside}</p>
          {canMaintain ? (
            <Button
              variant="link"
              size="sm"
              data-testid="skill-mark-reviewed"
              onClick={onMarkReviewed}
              className={cn(LINK_ACT, "text-inherit underline max-sm:col-start-2 max-sm:justify-self-start")}
            >
              <BadgeCheck aria-hidden />
              {SKILL_STRIPS_COPY.markReviewed}
            </Button>
          ) : null}
        </div>
      ) : null}
      {archived ? (
        <div
          role="region"
          aria-label="Archived"
          data-testid="skill-archived-strip"
          className={cn(STRIP, "items-center bg-muted/40")}
        >
          <p className="min-w-0 flex-1">{SKILL_STRIPS_COPY.archived}</p>
          {canMaintain ? (
            <Button
              variant="link"
              size="sm"
              data-testid="skill-archived-restore"
              onClick={onRestore}
              className={LINK_ACT}
            >
              {SKILL_STRIPS_COPY.restore}
            </Button>
          ) : null}
        </div>
      ) : null}
      {hiddenBy ? (
        <div
          role="region"
          aria-label="Hidden"
          data-testid="skill-hidden-strip"
          className={cn(STRIP, "bg-muted/40 text-muted-foreground")}
        >
          <p className="min-w-0">
            {"Your agents don't use this skill: «"}
            <Link
              href={`/skills/${encodeURIComponent(hiddenBy.skillId)}`}
              className="text-foreground underline underline-offset-2"
            >
              {hiddenBy.title}
            </Link>
            {`» has the same name and wins (${hiddenReasonWords(hiddenBy.reason, "strip", hiddenBy.unitName)}).`}
          </p>
        </div>
      ) : null}
    </div>
  );
}
