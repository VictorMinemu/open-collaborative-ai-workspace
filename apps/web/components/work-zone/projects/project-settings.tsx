"use client";

import type { OrgUnit, WorkProjectDetail } from "@ocw/contracts";
import { Archive, Info, Trash2 } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { MembersSection, SectionHeader } from "@/components/organization/unit-detail";
import type { UnitNode } from "@/components/organization/unit-meta";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { errorMessage } from "@/lib/api";
import { useUnits, useUnitsLive } from "@/lib/org-queries";
import { useMe } from "@/lib/queries";
import { useArchiveWorkProject, useRestoreWorkProject } from "@/lib/work-project-queries";
import { DELETE_COPY, DeleteProjectDialog } from "./delete-dialogs";
import { ProjectAccessLine } from "./project-access-line";
import { ProjectDefaultSwitch } from "./project-default-switch";
import { NAMING_RULE_COPY, ProjectNamingRule } from "./project-naming-rule";
import { ProjectReposSection } from "./project-repos-section";
import { ProjectTeamsSection } from "./project-teams-section";
import { ListError, ListSkeleton } from "./settings-list";

/**
 * P5 (UI-SPEC § 5.2): read-only viewers are told whom to ask by name (the project's first lead from the API's
 * `leads`), else admins. The no-access page never names anyone (see `NO_ACCESS_COPY`).
 */
export const SETTINGS_COPY = {
  readOnly: (lead: string | null) =>
    lead ? `Only ${lead} and admins change these settings.` : "Only admins change these settings.",
  askPeople: (lead: string | null) => `Ask ${lead ?? "an admin"} to add people.`,
  askTeam: (lead: string | null) => `Ask ${lead ?? "an admin"} to add a team.`,
  newSessions: "New sessions",
  peopleError: "Couldn't load the people in this project.",
} as const;

export const ARCHIVE_COPY = {
  section: "Archive",
  action: "Archive project",
  hint: "Hides it from lists and stops new sessions. Nothing is deleted.",
  archived: (project: string) => `${project} archived`,
  undo: "Undo",
  restored: (project: string) => `${project} restored`,
} as const;

/** Nobody may change anything here: no default, no teams, no people (the API's `viewerCan`, never a role check). */
export const readOnlySettings = (p: Pick<WorkProjectDetail, "viewerCan">) =>
  !p.viewerCan.manage && !p.viewerCan.assignTeams && !p.viewerCan.members;

/** The project's first lead by name (the API's `leads`, ordered by name), never the viewer themselves; null = none. */
export function projectLeadName(
  project: Pick<WorkProjectDetail, "leads">,
  viewerId: string | null,
): string | null {
  return project.leads?.find((l) => l.userId !== viewerId)?.displayName ?? null;
}

/**
 * The project page's Settings tab (UI-SPEC § 4.3, D-03, D-10, D-14), in order: Access, New sessions, Session names
 * (07.13.1.1 D-08), People, Teams, Repositories. Every action renders from the API's `viewerCan`; read-only viewers see the same facts without
 * actions and one line saying who changes them. Managers outside the project (D-14) get the complete tab.
 */
export function ProjectSettings({ project }: { project: WorkProjectDetail }) {
  useUnitsLive();
  const viewerId = useMe({ enabled: false }).data?.user.id ?? null;
  const lead = projectLeadName(project, viewerId);
  return (
    <ProjectSettingsLayout
      project={project}
      viewerId={viewerId}
      people={<ProjectPeople unitId={project.id} readOnlyHint={SETTINGS_COPY.askPeople(lead)} />}
      teams={<ProjectTeamsSection project={project} readOnlyHint={SETTINGS_COPY.askTeam(lead)} />}
      repos={<ProjectReposSection project={project} />}
      defaultSwitch={<ProjectDefaultSwitch project={project} />}
      namingRule={<ProjectNamingRule project={project} />}
      archive={
        <>
          <ProjectArchiveSection project={project} />
          <ProjectDeleteSection project={project} />
        </>
      }
    />
  );
}

/** The tab's layout over its sections, so its order and the read-only line render in a unit test. */
export function ProjectSettingsLayout({
  project,
  viewerId = null,
  defaultSwitch,
  namingRule,
  people,
  teams,
  repos,
  archive,
}: {
  project: WorkProjectDetail;
  /** The signed-in viewer, so the read-only line never names them. */
  viewerId?: string | null;
  defaultSwitch: React.ReactNode;
  /** The naming rule field; shown only when the API sent `namingRule` (absent = an older API, 07.13.1.1 D-08). */
  namingRule?: React.ReactNode;
  people: React.ReactNode;
  teams: React.ReactNode;
  repos: React.ReactNode;
  /** Archive (D-17) and Delete (ADR-0132), last; each renders nothing for viewers who may not. */
  archive?: React.ReactNode;
}) {
  return (
    <div data-testid="project-settings" className="grid w-full max-w-3xl gap-10">
      <div className="grid gap-3">
        {readOnlySettings(project) ? (
          <p
            data-testid="project-settings-readonly"
            className="flex items-center gap-2 text-muted-foreground text-xs"
          >
            <Info aria-hidden className="size-3.5 shrink-0" />
            {SETTINGS_COPY.readOnly(projectLeadName(project, viewerId))}
          </p>
        ) : null}
        <ProjectAccessLine project={project} />
      </div>
      <section className="grid gap-3" aria-label={SETTINGS_COPY.newSessions}>
        <SectionHeader title={SETTINGS_COPY.newSessions} />
        {defaultSwitch}
      </section>
      {project.namingRule !== undefined && namingRule ? (
        <section className="grid gap-3" aria-label={NAMING_RULE_COPY.section}>
          <SectionHeader title={NAMING_RULE_COPY.section} />
          {namingRule}
        </section>
      ) : null}
      {people}
      {teams}
      {repos}
      {archive}
    </div>
  );
}

/**
 * D-17: archive the project. Reversible (the page then shows Restore), so it needs no confirmation; the toast offers
 * Undo, which restores it. The API decides both again (`work_project.manage` on the project).
 */
function ProjectArchiveSection({ project }: { project: WorkProjectDetail }) {
  const archive = useArchiveWorkProject(project.id);
  const restore = useRestoreWorkProject(project.id);
  return (
    <ProjectArchiveBody
      project={project}
      pending={archive.isPending}
      onArchive={() =>
        archive.mutate(undefined, {
          onSuccess: (p) =>
            toast.success(ARCHIVE_COPY.archived(p.name), {
              action: {
                label: ARCHIVE_COPY.undo,
                onClick: () =>
                  restore.mutate(undefined, {
                    onSuccess: (r) => toast.success(ARCHIVE_COPY.restored(r.name)),
                    onError: (err) => toast.error(errorMessage(err)),
                  }),
              },
            }),
          onError: (err) => toast.error(errorMessage(err)),
        })
      }
    />
  );
}

/** The Archive section over its inputs: only with `viewerCan.archive` and while the project is active. */
export function ProjectArchiveBody({
  project,
  pending,
  onArchive,
}: {
  project: Pick<WorkProjectDetail, "viewerCan" | "archived">;
  pending: boolean;
  onArchive: () => void;
}) {
  if (project.viewerCan.archive !== true || project.archived) return null;
  return (
    <section className="grid gap-3" aria-label={ARCHIVE_COPY.section}>
      <SectionHeader title={ARCHIVE_COPY.section} />
      <div className="flex flex-wrap items-center gap-x-4 gap-y-3 rounded-xl border bg-card px-4 py-3 shadow-xs">
        <p className="min-w-0 flex-1 basis-56 text-muted-foreground text-sm">{ARCHIVE_COPY.hint}</p>
        <Button
          variant="outline"
          size="sm"
          data-testid="project-archive"
          disabled={pending}
          className="max-md:h-11 max-sm:w-full"
          onClick={onArchive}
        >
          {pending ? <Spinner /> : <Archive />} {ARCHIVE_COPY.action}
        </Button>
      </div>
    </section>
  );
}

/** Delete project (ADR-0132), after Archive and also on an archived project; only with `viewerCan.delete`. */
export function ProjectDeleteSection({
  project,
}: {
  project: Pick<WorkProjectDetail, "id" | "name" | "repos" | "viewerCan">;
}) {
  const [confirming, setConfirming] = useState(false);
  if (project.viewerCan.delete !== true) return null;
  return (
    <section className="grid gap-3" aria-label={DELETE_COPY.section}>
      <SectionHeader title={DELETE_COPY.section} />
      <div className="flex flex-wrap items-center gap-x-4 gap-y-3 rounded-xl border bg-card px-4 py-3 shadow-xs">
        <p className="min-w-0 flex-1 basis-56 text-muted-foreground text-sm">{DELETE_COPY.hint}</p>
        <Button
          variant="destructive"
          size="sm"
          data-testid="project-delete"
          className="max-md:h-11 max-sm:w-full"
          onClick={() => setConfirming(true)}
        >
          <Trash2 /> {DELETE_COPY.action}
        </Button>
      </div>
      <DeleteProjectDialog project={project} open={confirming} onClose={() => setConfirming(false)} />
    </section>
  );
}

/** The project's direct members: the existing `MembersSection` of Settings › Organization, on the project's unit. */
function ProjectPeople({ unitId, readOnlyHint }: { unitId: string; readOnlyHint: string }) {
  const units = useUnits();
  const unit = units.data?.units.find((u) => u.id === unitId);
  if (unit) return <MembersSection unit={unitNode(unit)} readOnlyHint={readOnlyHint} />;
  if (units.isError) {
    return (
      <section className="grid gap-3" aria-label="People">
        <SectionHeader title="People" />
        <ListError
          message={errorMessage(units.error) || SETTINGS_COPY.peopleError}
          onRetry={() => units.refetch()}
          retrying={units.isFetching}
        />
      </section>
    );
  }
  if (units.isPending) {
    return (
      <section className="grid gap-3" aria-label="People">
        <SectionHeader title="People" />
        <ListSkeleton />
      </section>
    );
  }
  // The org tree does not list it (deleted meanwhile): the page itself goes to its no-access state on the next read.
  return null;
}

const unitNode = (u: OrgUnit): UnitNode => ({ ...u, children: [], depth: 0 });
