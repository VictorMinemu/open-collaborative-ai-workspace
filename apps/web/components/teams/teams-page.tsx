"use client";

import type { OrgUnit } from "@ocw/contracts";
import { ChevronRight, Plus, Search, UsersRound } from "lucide-react";
import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { EmptyState } from "@/components/common/empty-state";
import { ServerUnreachable } from "@/components/common/server-unreachable";
import { KindIcon } from "@/components/organization/unit-meta";
import { PageHeader } from "@/components/shell/page-header";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { useUnits, useUnitsLive } from "@/lib/org-queries";
import { useCan } from "@/lib/permissions";
import { cn, relativeTime } from "@/lib/utils";
import {
  groupTeams,
  matchesTeam,
  type RecentProject,
  recentProjects,
  SEARCH_THRESHOLD,
  TEAMS_COPY,
  type TeamItem,
  teamsCount,
} from "./model";
import { NewTeamProvider, newTeamTarget, useNewTeam } from "./new-team-dialog";
import { TeamRow } from "./team-row";

/**
 * `/teams` (07.22 D-13, UI-SPEC § 3): every member sees the teams and departments the API lets them read, their own
 * first, with who leads each one and how many people are in it, from one `GET /units` request kept live.
 */
export function TeamsPage() {
  const units = useUnits();
  useUnitsLive();
  const list = units.data?.units ?? NO_UNITS;
  return (
    <NewTeamProvider units={list}>
      <TeamsPageContent
        units={units.data?.units}
        isError={units.isError}
        retrying={units.isFetching}
        onRetry={() => void units.refetch()}
      />
    </NewTeamProvider>
  );
}

const NO_UNITS: readonly OrgUnit[] = [];

function TeamsPageContent({
  units,
  isError,
  retrying,
  onRetry,
}: {
  units: readonly OrgUnit[] | undefined;
  isError: boolean;
  retrying: boolean;
  onRetry: () => void;
}) {
  const canCreateTop = useCan("unit.manage");
  const target = useMemo(() => newTeamTarget(units ?? NO_UNITS, canCreateTop), [units, canCreateTop]);
  const newTeam = useNewTeam(target);
  const [query, setQuery] = useState("");
  const hasTeams = units?.some((u) => u.kind !== "project") ?? false;

  return (
    <div data-testid="teams-page" className="flex min-h-0 min-w-0 flex-1 flex-col">
      <PageHeader
        title={TEAMS_COPY.title}
        icon={<UsersRound />}
        description={TEAMS_COPY.description}
        // The empty organization shows the primary New team in its place.
        actions={newTeam && hasTeams ? <NewTeamButton onClick={newTeam} /> : null}
      />
      <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto">
        <TeamsBody
          units={units}
          isError={isError}
          retrying={retrying}
          onRetry={onRetry}
          canCreate={newTeam !== null}
          onNewTeam={newTeam ?? (() => {})}
          query={query}
          onQueryChange={setQuery}
        />
      </div>
    </div>
  );
}

/** "New team" (outline sm, `Plus`); an icon button of 44 px with the same name below `sm` (the NewProjectButton look). */
export function NewTeamButton({ onClick, primary = false }: { onClick: () => void; primary?: boolean }) {
  if (primary) {
    return (
      <Button data-testid="new-team" onClick={onClick} className="max-md:h-11">
        <Plus />
        {TEAMS_COPY.newTeam}
      </Button>
    );
  }
  return (
    <Button
      variant="outline"
      size="sm"
      aria-label={TEAMS_COPY.newTeam}
      data-testid="new-team"
      onClick={onClick}
      className="max-sm:size-11 max-sm:px-0"
    >
      <Plus />
      <span className="max-sm:sr-only">{TEAMS_COPY.newTeam}</span>
    </Button>
  );
}

/** The page body, pure over the API's answer (`undefined` while loading), so every state renders in a unit test. */
export function TeamsBody({
  units,
  isError,
  retrying,
  onRetry,
  canCreate,
  onNewTeam,
  query,
  onQueryChange,
  now,
}: {
  units: readonly OrgUnit[] | undefined;
  isError: boolean;
  retrying: boolean;
  onRetry: () => void;
  /** The viewer may create a team somewhere (decided from `viewerCan` and `/me/permissions`). */
  canCreate: boolean;
  onNewTeam: () => void;
  query: string;
  onQueryChange: (q: string) => void;
  /** The clock for "New in your teams" (tests pin it); now by default. */
  now?: number;
}) {
  const groups = useMemo(() => groupTeams(units ?? []), [units]);
  const clock = now ?? Date.now();
  const recent = recentProjects(units ?? [], clock);

  if (!units) {
    return isError ? (
      <ServerUnreachable title={TEAMS_COPY.loadError} onRetry={onRetry} retrying={retrying} />
    ) : (
      <TeamsSkeleton />
    );
  }

  const total = groups.mine.length + groups.all.length;
  if (total === 0) {
    return (
      <EmptyState
        icon={UsersRound}
        title={TEAMS_COPY.emptyTitle}
        description={canCreate ? TEAMS_COPY.emptyCreator : TEAMS_COPY.emptyMember}
      >
        {canCreate ? <NewTeamButton primary onClick={onNewTeam} /> : null}
      </EmptyState>
    );
  }

  const searchable = total > SEARCH_THRESHOLD;
  const q = searchable ? query : "";
  const mine = groups.mine.filter((t) => matchesTeam(q, t.name));
  const all = groups.all.filter((t) => matchesTeam(q, t.name));
  const shown = mine.length + all.length;

  return (
    <div className="mx-auto flex w-full max-w-4xl flex-col gap-8 px-4 py-6 sm:px-6">
      {searchable ? (
        <div className="grid gap-1.5">
          <div className="relative w-full md:max-w-sm">
            <Search
              aria-hidden
              className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
            />
            <Input
              type="search"
              data-testid="teams-search"
              aria-label={TEAMS_COPY.search}
              placeholder={TEAMS_COPY.search}
              autoComplete="off"
              value={query}
              onChange={(e) => onQueryChange(e.target.value)}
              className="pl-9 max-md:h-11 max-md:text-base"
            />
          </div>
          <SearchCount count={shown} />
        </div>
      ) : null}

      {recent.length > 0 && !q ? <RecentProjects projects={recent} now={clock} /> : null}

      {q && shown === 0 ? (
        <p className="py-8 text-center text-[13px] text-muted-foreground">No team matches “{q.trim()}”.</p>
      ) : (
        <>
          {groups.mine.length === 0 && !q ? (
            <p className="text-[13px] text-muted-foreground">{TEAMS_COPY.noOwnTeam}</p>
          ) : mine.length > 0 ? (
            <TeamGroup id="teams-mine" testId="team-group-mine" title={TEAMS_COPY.mine} teams={mine} />
          ) : null}
          {all.length > 0 ? (
            <TeamGroup id="teams-all" testId="team-group-all" title={TEAMS_COPY.all} teams={all} />
          ) : null}
        </>
      )}
    </div>
  );
}

/** "{n} teams" for screen readers, announced 300 ms after typing settles (UI-SPEC Interaction "Teams and team page"). */
function SearchCount({ count }: { count: number }) {
  const [announced, setAnnounced] = useState(count);
  useEffect(() => {
    const t = setTimeout(() => setAnnounced(count), 300);
    return () => clearTimeout(t);
  }, [count]);
  return (
    <p role="status" className="sr-only">
      {teamsCount(announced)}
    </p>
  );
}

function TeamGroup({
  id,
  testId,
  title,
  teams,
}: {
  id: string;
  testId: string;
  title: string;
  teams: readonly TeamItem[];
}) {
  return (
    <section aria-labelledby={id} data-testid={testId} className="grid gap-2">
      <h2 id={id} className="font-semibold text-muted-foreground text-xs uppercase tracking-wider">
        {title}
      </h2>
      <ul className="divide-y rounded-xl border bg-card shadow-xs">
        {teams.map((t) => (
          <li key={t.id}>
            <TeamRow team={t} />
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * "New in your teams" (07.22 D-01): projects created in the last 7 days under units the viewer leads, above Your teams,
 * in the team rows' look (project icon, no avatar stack), each linking to its project page, where Archive lives.
 */
function RecentProjects({ projects, now }: { projects: readonly RecentProject[]; now: number }) {
  return (
    <section
      aria-labelledby="teams-recent"
      data-testid="team-group-recent"
      className="grid grid-cols-[minmax(0,1fr)] gap-2"
    >
      <h2 id="teams-recent" className="font-semibold text-muted-foreground text-xs uppercase tracking-wider">
        {TEAMS_COPY.recent}
      </h2>
      <ul className="divide-y rounded-xl border bg-card shadow-xs">
        {projects.map((p) => (
          <li key={p.id}>
            <RecentProjectRow project={p} now={now} />
          </li>
        ))}
      </ul>
    </section>
  );
}

/** "Spring campaign · Marketing · 2 hours ago" on one line from 768 px; name over "Marketing · 2 hours ago" below. */
function RecentProjectRow({ project, now }: { project: RecentProject; now: number }) {
  const when = relativeTime(project.createdAt, now);
  const label = [
    project.name,
    project.team ? `project in ${project.team}` : "project",
    `created ${when}`,
  ].join(", ");
  return (
    <Link
      href={`/work-zone/projects/${project.id}`}
      data-testid="recent-project-row"
      data-unit-id={project.id}
      aria-label={label}
      className={cn(
        "flex min-h-14 items-center gap-3 px-4 py-3 outline-none transition-colors max-md:min-h-16",
        "hover:bg-accent/50 focus-visible:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:ring-inset",
        "first:rounded-t-xl last:rounded-b-xl",
      )}
    >
      <KindIcon kind="project" size="md" />
      <span className="flex min-w-0 flex-1 flex-col md:flex-row md:items-baseline md:gap-1">
        <span className="truncate font-medium text-sm" title={project.name}>
          {project.name}
        </span>
        <span className="truncate text-muted-foreground text-xs md:text-[13px]">
          <span aria-hidden className="max-md:hidden">
            ·{" "}
          </span>
          {project.team ? `${project.team} · ` : null}
          <time dateTime={project.createdAt}>{when}</time>
        </span>
      </span>
      <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground" />
    </Link>
  );
}

/** Two group labels and one card of four rows (UI-SPEC § 3.3). */
function TeamsSkeleton() {
  return (
    <div
      aria-busy
      data-testid="teams-loading"
      className="mx-auto flex w-full max-w-4xl flex-col gap-8 px-4 py-6 sm:px-6"
    >
      <div className="grid gap-2">
        <Skeleton className="h-3 w-20" />
        <div className="divide-y rounded-xl border bg-card shadow-xs">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="flex min-h-14 items-center gap-3 px-4 py-3 max-md:min-h-16">
              <Skeleton className="size-8 shrink-0 rounded-lg" />
              <div className="grid flex-1 gap-1.5">
                <Skeleton className="h-3 w-2/5" />
                <Skeleton className="h-2.5 w-1/4" />
              </div>
              <Skeleton className="h-6 w-16 rounded-full" />
            </div>
          ))}
        </div>
      </div>
      <Skeleton className="h-3 w-20" />
    </div>
  );
}
