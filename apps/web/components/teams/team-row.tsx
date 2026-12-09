import { ChevronRight, Crown } from "lucide-react";
import Link from "next/link";
import { KindIcon } from "@/components/organization/unit-meta";
import { cn } from "@/lib/utils";
import { AvatarStack } from "./avatar-stack";
import {
  leadLabel,
  peopleLabel,
  phoneCaption,
  TEAMS_COPY,
  type TeamItem,
  teamCaption,
  teamRowLabel,
} from "./model";

/**
 * One team on `/teams` (UI-SPEC § 3.1-3.2): a link to its page. From 768 px a four-column grid (name and caption, lead,
 * people, chevron); below, two lines with the lead folded into the caption ("{lead} leads · {n} people"), two avatars
 * and the chevron. The link's accessible name carries everything, including the trail dropped on phones.
 */
export function TeamRow({ team }: { team: TeamItem }) {
  const lead = leadLabel(team);
  const people = team.memberPreview ?? [];
  return (
    <Link
      href={`/teams/${team.id}`}
      data-testid="team-row"
      data-unit-id={team.id}
      aria-label={teamRowLabel(team)}
      className={cn(
        "grid min-h-14 grid-cols-[minmax(0,1fr)_auto] items-center gap-3 px-4 py-3 outline-none transition-colors max-md:min-h-16",
        "md:grid-cols-[minmax(0,1fr)_12rem_10rem_1rem] md:gap-4",
        "hover:bg-accent/50 focus-visible:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:ring-inset",
        "first:rounded-t-xl last:rounded-b-xl",
      )}
    >
      <span className="flex min-w-0 items-center gap-3">
        <KindIcon kind={team.kind} size="md" />
        <span className="grid min-w-0">
          <span className="truncate font-medium text-sm" title={team.name}>
            {team.name}
          </span>
          <span className="truncate text-muted-foreground text-xs max-md:hidden" title={teamCaption(team)}>
            {teamCaption(team)}
          </span>
          <span className="truncate text-muted-foreground text-xs md:hidden" title={phoneCaption(team)}>
            {phoneCaption(team)}
          </span>
        </span>
      </span>

      <span className="flex min-w-0 items-center gap-1.5 max-md:hidden">
        {lead ? (
          <>
            <Crown aria-hidden className="size-3 shrink-0 text-muted-foreground" />
            <span className="truncate text-[13px]" title={lead}>
              {lead}
            </span>
          </>
        ) : (
          <span className="truncate text-[13px] text-muted-foreground">{TEAMS_COPY.noLead}</span>
        )}
      </span>

      <span className="flex min-w-0 items-center justify-end gap-2 md:justify-start">
        <AvatarStack people={people} total={team.memberCount} max={3} className="max-md:hidden" />
        <AvatarStack people={people} total={team.memberCount} max={2} className="md:hidden" />
        <span className="truncate text-muted-foreground text-xs tabular-nums max-md:hidden">
          {peopleLabel(team.memberCount)}
        </span>
        <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground md:hidden" />
      </span>

      <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground max-md:hidden" />
    </Link>
  );
}
