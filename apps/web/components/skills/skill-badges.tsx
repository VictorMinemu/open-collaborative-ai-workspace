"use client";

import { FlaskConical, Pin, ShieldAlert, TriangleAlert } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

/**
 * A skill's badges, each only when true (07.27 U-29, N2; UI-SPEC § 1.4): Outside content (the stable version is flagged),
 * "{n} warnings" (scan warnings; the caller passes them only to maintainers and reviewers), Archived, Hidden, Trying new
 * versions (the viewer follows candidates) and Pinned {version}. Nothing at all when every flag is false: a clean scan
 * never shows.
 */
export function SkillBadges({
  outside,
  warnings,
  archived,
  hidden,
  followsCandidates,
  pinnedVersion,
  className,
}: {
  outside: boolean;
  warnings: number;
  archived: boolean;
  hidden: boolean;
  followsCandidates: boolean;
  pinnedVersion: string | null;
  className?: string;
}) {
  if (!outside && warnings <= 0 && !archived && !hidden && !followsCandidates && !pinnedVersion) return null;
  return (
    <span className={cn("inline-flex flex-wrap items-center gap-1", className)}>
      {outside ? (
        <Badge variant="warning">
          <TriangleAlert aria-hidden />
          Outside content
        </Badge>
      ) : null}
      {warnings > 0 ? (
        <Badge variant="warning">
          <ShieldAlert aria-hidden />
          {warnings === 1 ? "1 warning" : `${warnings} warnings`}
        </Badge>
      ) : null}
      {archived ? <Badge variant="outline">Archived</Badge> : null}
      {hidden ? <Badge variant="outline">Hidden</Badge> : null}
      {followsCandidates ? (
        <Badge variant="brand">
          <FlaskConical aria-hidden />
          Trying new versions
        </Badge>
      ) : null}
      {pinnedVersion ? (
        <Badge variant="outline">
          <Pin aria-hidden />
          {`Pinned ${pinnedVersion}`}
        </Badge>
      ) : null}
    </span>
  );
}
