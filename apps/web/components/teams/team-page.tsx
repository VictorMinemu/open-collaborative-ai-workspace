"use client";

import { INVITABLE_ROLES, type OrgUnit } from "@ocw/contracts";
import { ArrowLeft, ChevronLeft, ChevronRight, Link2, Plus, Users, UsersRound } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useMemo, useState } from "react";
import { EmptyState } from "@/components/common/empty-state";
import { ServerUnreachable } from "@/components/common/server-unreachable";
import { MembersSection, SectionHeader, UnitStats } from "@/components/organization/unit-detail";
import { UnitActionsMenu, UnitDialogsProvider, useUnitDialogs } from "@/components/organization/unit-dialogs";
import {
  buildTree,
  canCreateInside,
  KIND_META,
  KindIcon,
  type UnitNode,
  type UnitTreeModel,
} from "@/components/organization/unit-meta";
import { childKinds } from "@/components/organization/unit-tree";
import { PageHeader } from "@/components/shell/page-header";
import { Button, buttonVariants } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useUnits, useUnitsLive } from "@/lib/org-queries";
import { useCan, usePermissions } from "@/lib/permissions";
import { useMe } from "@/lib/queries";
import { cn } from "@/lib/utils";
import { INVITE_COPY, InviteDialog } from "./invite-dialog";
import { TeamProjectsSection } from "./team-projects-section";

export const TEAM_COPY = {
  back: "Back to Teams",
  goneTitle: "This team isn't here anymore",
  goneBody: "It may have been renamed, moved or deleted.",
  loadError: "Couldn't load this team.",
  subTeams: "Sub-teams",
  newSubTeam: "New sub-team",
} as const;

/**
 * The People description for viewers who can't add people (07.22 P5): the first lead by name, an admin otherwise,
 * plus whom to ask for an invitation when the viewer can't invite either.
 */
export function peopleHint(lead: string | null, canInvite: boolean): string {
  const who = lead ?? "an admin";
  const add = `Ask ${who} to add people.`;
  return canInvite ? add : `${add} Ask ${who} to invite someone new.`;
}

/** The first lead of the unit by name (from the `GET /units` preview), never the viewer themselves. */
export function firstLeadName(unit: Pick<OrgUnit, "leadPreview">, viewerId: string | null): string | null {
  return unit.leadPreview?.find((l) => l.userId !== viewerId)?.displayName ?? null;
}

const isTeamKind = (u: OrgUnit) => u.kind === "team" || u.kind === "department";

/**
 * `/teams/<unitId>` (07.22 D-03, D-13, D-14, UI-SPEC § 4): one team's people, sub-teams and projects, from the same
 * `GET /units` tree as the Teams list, kept live. Every action follows the unit's `viewerCan` and `/me/permissions`;
 * the API decides each one again.
 */
export function TeamPage({ unitId }: { unitId: string }) {
  const units = useUnits();
  useUnitsLive();
  const router = useRouter();
  const list = units.data?.units;
  const tree = useMemo(() => buildTree(list ?? []), [list]);
  // A created team or department opens its page; a project stays in this page's Projects section.
  const onCreated = useCallback(
    (u: OrgUnit) => {
      if (isTeamKind(u)) router.push(`/teams/${u.id}`);
    },
    [router],
  );
  const onMoved = useCallback(() => {}, []);
  const onDeleted = useCallback(
    (u: OrgUnit) => {
      if (u.id === unitId) router.push("/teams");
    },
    [router, unitId],
  );

  return (
    <UnitDialogsProvider tree={tree} onCreated={onCreated} onMoved={onMoved} onDeleted={onDeleted}>
      <TeamPageContent
        unitId={unitId}
        units={list}
        isError={units.isError}
        retrying={units.isFetching}
        onRetry={() => void units.refetch()}
      />
    </UnitDialogsProvider>
  );
}

/** The page over the API's answer (`undefined` while loading), so every state renders in a unit test. */
export function TeamPageContent({
  unitId,
  units,
  isError,
  retrying,
  onRetry,
}: {
  unitId: string;
  units: readonly OrgUnit[] | undefined;
  isError: boolean;
  retrying: boolean;
  onRetry: () => void;
}) {
  const tree = useMemo(() => buildTree(units ?? []), [units]);
  if (!units) {
    return isError ? (
      <div data-testid="team-page-error" className="flex min-h-0 flex-1 flex-col">
        <PageHeader title="Teams" icon={<UsersRound />} />
        <ServerUnreachable title={TEAM_COPY.loadError} onRetry={onRetry} retrying={retrying} />
      </div>
    ) : (
      <TeamPageSkeleton />
    );
  }
  const unit = tree.byId.get(unitId);
  // A project id reads like an unknown one: projects live in the Work Zone, never on a team page.
  if (!unit || !isTeamKind(unit)) return <TeamGone />;
  return <TeamView unit={unit} tree={tree} />;
}

function TeamView({ unit, tree }: { unit: UnitNode; tree: UnitTreeModel }) {
  const me = useMe({ enabled: false });
  const canManageUnits = useCan("unit.manage");
  const perms = usePermissions();
  // The Settings › Members rule: invitation.create and a non-empty role ceiling (the API decides each invitation).
  const inviteRoles = perms.data ? INVITABLE_ROLES[perms.data.role] : [];
  const canInvite =
    (perms.data?.permissions.includes("invitation.create") ?? false) && inviteRoles.length > 0;
  const [inviting, setInviting] = useState(false);
  const trail = unit.path
    .slice(0, -1)
    .map((a) => tree.byId.get(a)?.name)
    .filter((n): n is string => n !== undefined);
  const kind = KIND_META[unit.kind].label;
  const subTeams = unit.children.filter(isTeamKind);
  const lead = firstLeadName(unit, me.data?.user.id ?? null);

  return (
    <div data-testid="team-page" data-unit-id={unit.id} className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center border-b pl-1.5 sm:pl-4">
        <Link
          href="/teams"
          aria-label={TEAM_COPY.back}
          data-testid="team-back"
          className="flex size-11 shrink-0 items-center justify-center gap-0.5 rounded-md text-[13px] text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 sm:h-8 sm:w-auto sm:px-1.5"
        >
          <ChevronLeft aria-hidden className="size-5 sm:size-4" />
          <span className="max-sm:sr-only">Teams</span>
        </Link>
        <span aria-hidden className="mx-1 hidden h-5 w-px bg-border sm:block" />
        <PageHeader
          className="min-w-0 flex-1 border-b-0 pl-1.5 sm:pl-2"
          title={<span title={unit.name}>{unit.name}</span>}
          icon={<KindIcon kind={unit.kind} />}
          description={trail.length > 0 ? `${kind} · ${trail.join(" › ")}` : kind}
          actions={
            <>
              {canInvite ? (
                <Button
                  variant="outline"
                  size="sm"
                  data-testid="team-invite"
                  aria-label={INVITE_COPY.title(unit.name)}
                  onClick={() => setInviting(true)}
                  className="max-sm:size-11 max-sm:px-0"
                >
                  <Link2 />
                  <span className="max-sm:sr-only">Invite</span>
                </Button>
              ) : null}
              <UnitActionsMenu
                unit={unit}
                createKinds={childKinds(unit.kind)}
                variant="outline"
                className="max-md:size-11"
              />
            </>
          }
        />
      </div>
      {canInvite ? (
        <InviteDialog unit={unit} roles={inviteRoles} open={inviting} onOpenChange={setInviting} />
      ) : null}
      <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto grid w-full max-w-3xl gap-10 px-4 py-6 sm:px-6">
          <UnitStats unit={unit} insideLabel={TEAM_COPY.subTeams} insideCount={subTeams.length} />
          <MembersSection unit={unit} readOnlyHint={peopleHint(lead, canInvite)} />
          <SubTeamsSection unit={unit} subTeams={subTeams} />
          <TeamProjectsSection unit={unit} />
          {canManageUnits ? (
            <Link
              href={`/settings/organization?unit=${unit.id}`}
              data-testid="team-org-settings"
              className="flex w-fit items-center gap-1 rounded text-[13px] text-muted-foreground outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring/40 max-md:min-h-11"
            >
              Organization settings for {unit.name}
              <ChevronRight aria-hidden className="size-3.5" />
            </Link>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/**
 * Teams and departments inside this one (UI-SPEC § 4.4), each opening its own team page. "New sub-team" follows
 * `canCreateInside` (admins, and leads on the units they lead, D-03). Absent with nothing inside and no right.
 */
function SubTeamsSection({ unit, subTeams }: { unit: UnitNode; subTeams: readonly UnitNode[] }) {
  const dialogs = useUnitDialogs();
  const canCreate = canCreateInside(unit);
  if (subTeams.length === 0 && !canCreate) return null;
  return (
    <section className="grid gap-3" data-testid="team-sub-teams" aria-label={`Sub-teams of ${unit.name}`}>
      <SectionHeader
        title={TEAM_COPY.subTeams}
        count={subTeams.length}
        description={subTeams.length === 0 ? `Nothing inside ${unit.name} yet.` : undefined}
        action={
          canCreate ? (
            <Button
              size="sm"
              variant="outline"
              className="max-md:h-11"
              data-testid="new-sub-team"
              onClick={() => dialogs.open({ type: "create", kind: "team", parent: unit })}
            >
              <Plus /> {TEAM_COPY.newSubTeam}
            </Button>
          ) : null
        }
      />
      {subTeams.length > 0 ? (
        <ul className="divide-y overflow-hidden rounded-xl border bg-card shadow-xs">
          {subTeams.map((c) => (
            <li key={c.id}>
              <Link
                href={`/teams/${c.id}`}
                data-testid="team-sub-team-row"
                data-unit-id={c.id}
                className="flex min-h-12 w-full items-center gap-3 px-4 py-2 outline-none transition-colors hover:bg-accent/50 focus-visible:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:ring-inset"
              >
                <KindIcon kind={c.kind} />
                <span className="min-w-0 flex-1 truncate font-medium text-sm" title={c.name}>
                  {c.name}
                </span>
                <span className="flex items-center gap-1 text-muted-foreground text-xs tabular-nums">
                  <Users aria-hidden className="size-3" />
                  <span className="sr-only">People: </span>
                  {c.memberCount}
                </span>
                <ChevronRight aria-hidden className="size-4 text-muted-foreground" />
              </Link>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

/** Unknown, deleted or a project id (UI-SPEC § 4.8): one state, nothing to tell them apart. */
function TeamGone() {
  return (
    <div data-testid="team-gone" className="flex min-h-0 flex-1 flex-col">
      <PageHeader title="Teams" icon={<UsersRound />} />
      <EmptyState icon={UsersRound} title={TEAM_COPY.goneTitle} description={TEAM_COPY.goneBody}>
        <Link href="/teams" className={cn(buttonVariants({ variant: "outline" }), "max-md:h-11")}>
          <ArrowLeft /> {TEAM_COPY.back}
        </Link>
      </EmptyState>
    </div>
  );
}

/** Header bars and three section placeholders (the project page skeleton pattern). */
function TeamPageSkeleton() {
  return (
    <div data-testid="team-page-loading" aria-busy className="flex min-h-0 flex-1 flex-col">
      <header className="flex min-h-14 shrink-0 items-center gap-3 border-b px-4 py-2.5 sm:px-6">
        <Skeleton className="size-6 rounded-md" />
        <div className="grid gap-1.5">
          <Skeleton className="h-4 w-40" />
          <Skeleton className="h-3 w-28" />
        </div>
      </header>
      <div className="mx-auto grid w-full max-w-3xl gap-10 px-4 py-6 sm:px-6">
        <Skeleton className="h-16 w-full rounded-xl" />
        {[0, 1, 2].map((i) => (
          <div key={i} className="grid gap-3">
            <Skeleton className="h-4 w-24" />
            <Skeleton className="h-24 w-full rounded-xl" />
          </div>
        ))}
      </div>
    </div>
  );
}
