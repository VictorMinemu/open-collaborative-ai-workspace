"use client";

import type { SkillGrantLevel, SkillGrantView } from "@ocw/contracts";
import { X } from "lucide-react";
import { PrincipalAvatar } from "@/components/chat/principal-avatar";
import { KindIcon } from "@/components/organization/unit-meta";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select";

/**
 * One grant of a personal skill (07.27 D-18; UI-SPEC § 2.10, § 4.1): who (a person's avatar or the unit's icon), the
 * level (a select for the owner; editors read it), the offer's state or a team's install count, and Remove (owner
 * only). Used by the Access tab and the Share dialog's "Already shared" list. Names are text nodes.
 */

export const GRANT_ROW_COPY = {
  levels: { use: "Can use", edit: "Can edit" } satisfies Record<SkillGrantLevel, string>,
  level: (name: string) => `Access for ${name}`,
  offered: "Offered",
  installed: "Installed",
  rejected: "Rejected",
  teamInstalled: (i: number, m: number) => `${i} of ${m} installed`,
  remove: (name: string) => `Stop sharing with ${name}`,
} as const;

const LEVEL_ITEMS = (["use", "edit"] as const).map((value) => ({
  value,
  label: GRANT_ROW_COPY.levels[value],
}));

export interface GrantRowProps {
  grant: SkillGrantView;
  /** The skill's owner changes levels and removes grants. */
  isOwner: boolean;
  onLevel: (level: SkillGrantLevel) => void;
  onRemove: () => void;
}

function StateBadge({ grant }: { grant: SkillGrantView }) {
  if (grant.kind === "unit") {
    return <Badge variant="outline">{GRANT_ROW_COPY.teamInstalled(grant.installed, grant.members)}</Badge>;
  }
  if (grant.offer === "installed") return <Badge variant="success">{GRANT_ROW_COPY.installed}</Badge>;
  if (grant.offer === "offered") return <Badge variant="outline">{GRANT_ROW_COPY.offered}</Badge>;
  if (grant.offer === "rejected") return <Badge variant="outline">{GRANT_ROW_COPY.rejected}</Badge>;
  return null;
}

export function GrantRow({ grant, isOwner, onLevel, onRemove }: GrantRowProps) {
  const name = grant.grantee.name;
  const state = grant.kind === "unit" ? "unit" : (grant.offer ?? "none");
  return (
    <li
      data-testid="skill-grant"
      data-kind={grant.kind}
      data-state={state}
      className="flex min-h-12 min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5 px-3 py-2"
    >
      <span className="flex min-w-0 flex-1 items-center gap-2">
        {grant.kind === "unit" ? (
          <KindIcon kind={grant.grantee.unitKind} className="size-7 shrink-0" />
        ) : (
          <PrincipalAvatar kind="user" name={name} seed={grant.grantee.id} className="size-7 shrink-0" />
        )}
        <span className="min-w-0 truncate font-medium text-[13px]">{name}</span>
      </span>
      <span className="flex shrink-0 items-center gap-2">
        <StateBadge grant={grant} />
        {isOwner ? (
          <Select
            items={LEVEL_ITEMS}
            value={grant.level}
            onValueChange={(v) => {
              if (v === "use" || v === "edit") onLevel(v);
            }}
          >
            <SelectTrigger aria-label={GRANT_ROW_COPY.level(name)} className="h-8 w-28 max-lg:h-11" />
            <SelectContent>
              {LEVEL_ITEMS.map((i) => (
                <SelectItem key={i.value} value={i.value} className="max-lg:min-h-11">
                  {i.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : (
          <span className="text-[13px] text-muted-foreground">{GRANT_ROW_COPY.levels[grant.level]}</span>
        )}
        {isOwner ? (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={GRANT_ROW_COPY.remove(name)}
            data-testid="skill-grant-remove"
            onClick={onRemove}
            className="max-lg:size-11"
          >
            <X aria-hidden />
          </Button>
        ) : null}
      </span>
    </li>
  );
}
