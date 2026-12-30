"use client";

import type { OrgUnit, WorkProjectArchived, WorkProjectDetail } from "@ocw/contracts";
import { Archive, ArchiveRestore, ArrowLeft, FolderKanban, Lock, UserPlus, Users } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { type ReactNode, useState } from "react";
import { toast } from "sonner";
import { EmptyState } from "@/components/common/empty-state";
import { ServerUnreachable } from "@/components/common/server-unreachable";
import { AddPeopleDialog } from "@/components/organization/add-people-dialog";
import type { UnitNode } from "@/components/organization/unit-meta";
import { PageHeader } from "@/components/shell/page-header";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { errorMessage, isApiError } from "@/lib/api";
import { useUnitMembers, useUnits } from "@/lib/org-queries";
import { cn } from "@/lib/utils";
import { useRestoreWorkProject, useWorkProject, useWorkProjectsLive } from "@/lib/work-project-queries";
import { type ProjectTab, projectTabOf } from "@/lib/work-zone-routes";
import { useProjects } from "@/lib/workzone-queries";
import { NewTerminalButton } from "../terminal/terminal-items";
import { useWorkZone } from "../work-zone-context";
import { AssignTeamsDialog } from "./assign-teams-dialog";
import { trailText } from "./project-labels";
import { NewSessionAction, newSessionTarget, ProjectSessions } from "./project-sessions";
import { ARCHIVE_COPY, ProjectSettings } from "./project-settings";

/**
 * The no-access page answers outsiders and unknown ids alike (a 404), so it names nobody: naming a lead would reveal
 * that the project exists (U-6, T-07.9-11-01). Everyone who may add people opens the full page instead (D-15).
 */
export const NO_ACCESS_COPY = {
  title: "You're not in this project",
  body: "Ask a project lead to add you.",
  back: "Back to projects",
} as const;

export const PROJECT_ACTIONS_COPY = {
  addPeople: "Add people",
  addTeam: "Add team",
  both: "Add people or teams",
} as const;

export const ARCHIVED_COPY = {
  restore: "Restore",
} as const;

const archivedDate = new Intl.DateTimeFormat("en", { month: "short", day: "numeric", year: "numeric" });

/** "Archived by Lea Park · Dec 1, 2026" (D-17): who and when only. */
export function archivedLine(archived: WorkProjectArchived): string {
  return `Archived by ${archived.byName} · ${archivedDate.format(new Date(archived.at))}`;
}

type AddRights = Pick<WorkProjectDetail["viewerCan"], "members" | "assignTeams">;

/** The phone button's name (UI-SPEC § 5.1): the one action the viewer has, both, or null for none. */
export function addActionsLabel(can: AddRights): string | null {
  if (can.members && can.assignTeams) return PROJECT_ACTIONS_COPY.both;
  if (can.members) return PROJECT_ACTIONS_COPY.addPeople;
  if (can.assignTeams) return PROJECT_ACTIONS_COPY.addTeam;
  return null;
}

/**
 * `/work-zone/projects/<unitId>` (UI-SPEC § 4.2, § 4.3, D-01, D-14): the header (name, trail, New session) and the
 * `Sessions · Settings` tabs. Whoever may open or manage the project gets it from the API; everyone else, and unknown
 * ids, get the same 404, shown as one no-access state (no existence leak, T-07.9-11-01). Losing access while here
 * refetches to that state live. The tab follows `?tab=` (`settings` deep-links; an unknown tab falls back to Sessions)
 * and switching tabs replaces the URL.
 */
export function ProjectPage({ unitId, tab: initialTab }: { unitId: string; tab: ProjectTab }) {
  const project = useWorkProject(unitId);
  useWorkProjectsLive();
  const repos = useProjects();
  const { openNewSession } = useWorkZone();
  const router = useRouter();
  const pathname = usePathname();
  const search = useSearchParams();
  const tab = search ? projectTabOf(search.get("tab")) : initialTab;

  // A malformed id (400) reads like an unknown one: the same state, nothing to tell them apart.
  if ([400, 403, 404].some((status) => isApiError(project.error, status))) return <ProjectNoAccess />;
  if (!project.data) {
    if (project.isError) {
      return (
        <>
          <PageHeader title="Projects" icon={<FolderKanban />} />
          <ServerUnreachable
            title="Couldn't load this project."
            onRetry={() => project.refetch()}
            retrying={project.isFetching}
          />
        </>
      );
    }
    return <ProjectPageSkeleton />;
  }

  const p = project.data;
  const newSession = (
    <NewSessionAction
      projectName={p.name}
      target={newSessionTarget(p, repos.data)}
      onStart={openNewSession}
    />
  );
  return (
    <div data-testid="project-page" data-tab={tab} className="flex min-h-0 flex-1 flex-col">
      <PageHeader
        title={<span title={p.name}>{p.name}</span>}
        icon={<FolderKanban />}
        // The tab row right below draws the separator (one line, not two).
        className="border-b-0"
        description={p.trail.length > 0 ? trailText(p.trail) : undefined}
        actions={<ProjectActions project={p} newSession={newSession} />}
      />
      {p.archived ? <ArchivedBanner project={p} archived={p.archived} /> : null}
      <Tabs
        variant="underline"
        value={tab}
        onValueChange={(next) =>
          router.replace(next === "settings" ? `${pathname}?tab=settings` : pathname, { scroll: false })
        }
        className="min-h-0 flex-1"
      >
        <div className="shrink-0 border-b">
          <TabsList
            aria-label={`${p.name} sections`}
            className="mx-auto w-full max-w-4xl border-b-0 px-1 sm:px-3"
          >
            <TabsTrigger value="sessions" data-testid="project-tab-sessions" className="md:min-h-12">
              Sessions
            </TabsTrigger>
            <TabsTrigger value="settings" data-testid="project-tab-settings" className="md:min-h-12">
              Settings
            </TabsTrigger>
          </TabsList>
        </div>
        <TabsContent value="sessions" className="scrollbar-thin overflow-y-auto">
          <div className="mx-auto grid w-full max-w-4xl gap-3 px-4 py-6 sm:px-6">
            <ProjectSessions project={p} onOpenSettings={() => router.replace(`${pathname}?tab=settings`)} />
          </div>
        </TabsContent>
        <TabsContent value="settings" className="scrollbar-thin overflow-y-auto">
          <div className="mx-auto w-full max-w-4xl px-4 py-6 sm:px-6">
            <ProjectSettings project={p} />
          </div>
        </TabsContent>
      </Tabs>
    </div>
  );
}

/** The banner wired to restore (D-17); the detail the API answers replaces the page's, so the banner goes away. */
function ArchivedBanner({
  project,
  archived,
}: {
  project: WorkProjectDetail;
  archived: WorkProjectArchived;
}) {
  const restore = useRestoreWorkProject(project.id);
  return (
    <ProjectArchivedBanner
      archived={archived}
      canRestore={project.viewerCan.archive === true}
      pending={restore.isPending}
      onRestore={() =>
        restore.mutate(undefined, {
          onSuccess: (p) => toast.success(ARCHIVE_COPY.restored(p.name)),
          onError: (err) => toast.error(errorMessage(err)),
        })
      }
    />
  );
}

/**
 * An archived project's page (D-17): who archived it and when, and Restore for whoever may archive. Members read the
 * same line without Restore. The project is out of the lists, so this page is reached by its link.
 */
export function ProjectArchivedBanner({
  archived,
  canRestore,
  pending,
  onRestore,
}: {
  archived: WorkProjectArchived;
  canRestore: boolean;
  pending: boolean;
  onRestore: () => void;
}) {
  return (
    <div data-testid="project-archived-banner" className="shrink-0 border-t bg-muted/60">
      <div className="mx-auto flex w-full max-w-4xl flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2 sm:px-6">
        <p className="flex min-w-0 flex-1 basis-48 items-center gap-2 text-muted-foreground text-sm">
          <Archive aria-hidden className="size-4 shrink-0" />
          <span className="min-w-0">{archivedLine(archived)}</span>
        </p>
        {canRestore ? (
          <Button
            variant="outline"
            size="sm"
            data-testid="project-restore"
            disabled={pending}
            className="max-md:h-11"
            onClick={onRestore}
          >
            {pending ? <Spinner /> : <ArchiveRestore />} {ARCHIVED_COPY.restore}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

/**
 * The header's actions wired to their dialogs (D-15): Add people opens the one multi-select dialog on the project's
 * unit (plan 18) with the project sentence, Add team opens `AssignTeamsDialog`. Who sees them is the API's
 * `viewerCan` (the project's creator, its leads, the leads of its team, admins), never a role check here.
 */
function ProjectActions({ project, newSession }: { project: WorkProjectDetail; newSession: ReactNode }) {
  const [adding, setAdding] = useState<"people" | "team" | null>(null);
  return (
    <>
      <ProjectHeaderActions
        project={project}
        onAddPeople={() => setAdding("people")}
        onAddTeam={() => setAdding("team")}
        newSession={
          <>
            {project.archived ? null : <NewTerminalButton where={{ teamProjectId: project.id }} />}
            {newSession}
          </>
        }
      />
      {project.viewerCan.members ? (
        <ProjectAddPeople
          project={project}
          open={adding === "people"}
          onOpenChange={(o) => setAdding(o ? "people" : null)}
        />
      ) : null}
      {project.viewerCan.assignTeams ? (
        <AssignTeamsDialog
          project={project}
          open={adding === "team"}
          onOpenChange={(o) => setAdding(o ? "team" : null)}
        />
      ) : null}
    </>
  );
}

/** The project's unit (from `GET /units`) and its direct members, for the shared Add people dialog. */
function ProjectAddPeople({
  project,
  open,
  onOpenChange,
}: {
  project: Pick<WorkProjectDetail, "id" | "name">;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const units = useUnits();
  const members = useUnitMembers(open ? project.id : null);
  const unit = units.data?.units.find((u) => u.id === project.id);
  if (!unit) return null;
  return (
    <AddPeopleDialog
      open={open}
      onOpenChange={onOpenChange}
      unit={unitNode(unit)}
      existing={(members.data?.members ?? []).map((m) => m.userId)}
      projectNote={project.name}
    />
  );
}

const unitNode = (u: OrgUnit): UnitNode => ({ ...u, children: [], depth: 0 });

/**
 * `[Add people] [Add team] [New session]` at md and up; below md, Add people and Add team fold into one 44 px button
 * (a menu with both rights, else named after the one action) before New session (UI-SPEC § 5.1, tab order).
 */
export function ProjectHeaderActions({
  project,
  onAddPeople,
  onAddTeam,
  newSession,
}: {
  project: Pick<WorkProjectDetail, "viewerCan">;
  onAddPeople: () => void;
  onAddTeam: () => void;
  newSession: ReactNode;
}) {
  const can = project.viewerCan;
  const label = addActionsLabel(can);
  return (
    <>
      {can.members ? (
        <Button
          variant="outline"
          size="sm"
          data-testid="project-add-people"
          className="max-md:hidden"
          onClick={onAddPeople}
        >
          <UserPlus /> {PROJECT_ACTIONS_COPY.addPeople}
        </Button>
      ) : null}
      {can.assignTeams ? (
        <Button
          variant="outline"
          size="sm"
          data-testid="project-add-team"
          className="max-md:hidden"
          onClick={onAddTeam}
        >
          <Users /> {PROJECT_ACTIONS_COPY.addTeam}
        </Button>
      ) : null}
      {label === null ? null : can.members && can.assignTeams ? (
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                variant="outline"
                size="icon"
                aria-label={label}
                data-testid="project-add-menu"
                className="size-11 md:hidden"
              />
            }
          >
            <UserPlus />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem className="max-md:min-h-11" onClick={onAddPeople}>
              <UserPlus /> {PROJECT_ACTIONS_COPY.addPeople}
            </DropdownMenuItem>
            <DropdownMenuItem className="max-md:min-h-11" onClick={onAddTeam}>
              <Users /> {PROJECT_ACTIONS_COPY.addTeam}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : (
        <Button
          variant="outline"
          size="icon"
          aria-label={label}
          data-testid="project-add-menu"
          className="size-11 md:hidden"
          onClick={can.members ? onAddPeople : onAddTeam}
        >
          <UserPlus />
        </Button>
      )}
      {newSession}
    </>
  );
}

/** The one state for "not yours" and "does not exist" (UI-SPEC § States, Project page, No access). */
export function ProjectNoAccess() {
  return (
    <div data-testid="project-no-access" className="flex min-h-0 flex-1 flex-col">
      <PageHeader title="Projects" icon={<FolderKanban />} />
      <EmptyState icon={Lock} title={NO_ACCESS_COPY.title} description={NO_ACCESS_COPY.body}>
        <Link
          href="/work-zone/projects"
          className={cn(buttonVariants({ variant: "outline" }), "max-md:h-11")}
        >
          <ArrowLeft /> {NO_ACCESS_COPY.back}
        </Link>
      </EmptyState>
    </div>
  );
}

function ProjectPageSkeleton() {
  return (
    <div data-testid="project-page-loading" className="flex min-h-0 flex-1 flex-col">
      <header className="flex min-h-14 shrink-0 items-center gap-3 border-b px-4 py-2.5 sm:px-6">
        <Skeleton className="size-5 rounded-md" />
        <div className="grid gap-1.5">
          <Skeleton className="h-4 w-40" />
          <Skeleton className="h-3 w-28" />
        </div>
      </header>
      <div className="mx-auto grid w-full max-w-4xl gap-2 px-4 py-6 sm:px-6">
        {[0, 1, 2].map((i) => (
          <Skeleton key={i} className="h-16 w-full rounded-xl" />
        ))}
      </div>
    </div>
  );
}
