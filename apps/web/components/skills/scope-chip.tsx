"use client";

import { Building2, FolderKanban, type LucideIcon, Package, UserRound, UsersRound } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { type AnySkillScope, ownerWords, type SkillScopeKey, scopeKey, scopeWords } from "@/lib/skills-model";
import { cn } from "@/lib/utils";

/**
 * Whose skill it is, said once wherever a skill appears (07.27 S1; UI-SPEC § 1.4): the scope chip ("Team · Sales",
 * "Company", "Project · Atlas", "Built in") and the owner line ("by Ana García", "by you"). Structural props: the
 * caller passes the server's scope (store or menu keys) and names. Built-in skills have no owner.
 */

const SCOPE_ICON: Readonly<Record<SkillScopeKey, LucideIcon>> = {
  personal: UserRound,
  team: UsersRound,
  company: Building2,
  project: FolderKanban,
  builtin: Package,
  // 07.45 (D-20): a catalog skill reads as made by the platform, like the built-in ones.
  ocw: Package,
};

export function ScopeChip({
  scope,
  unitName,
  projectName,
  owner,
  className,
}: {
  scope: AnySkillScope;
  unitName?: string | null;
  projectName?: string | null;
  owner?: { name: string; isViewer: boolean } | null;
  className?: string;
}) {
  const key = scopeKey(scope);
  const Icon = SCOPE_ICON[key];
  const { chip } = scopeWords(scope, { unitName, projectName });
  return (
    <span className={cn("inline-flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5", className)}>
      <Badge variant="outline" data-testid="skill-scope" data-scope={scope} className="max-w-full">
        <Icon aria-hidden />
        {/* The badge is leading-none: the padding keeps descenders inside `truncate`'s clip box (07.27-40). */}
        <span className="truncate py-0.5 -my-0.5">{chip}</span>
      </Badge>
      {owner && key !== "builtin" ? (
        <span className="min-w-0 truncate text-muted-foreground text-xs">{ownerWords(owner)}</span>
      ) : null}
    </span>
  );
}
