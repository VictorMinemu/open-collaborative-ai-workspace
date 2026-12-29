"use client";

import type { PersonalRepo, WorkProjectIndex, WorkProjectSummary } from "@ocw/contracts";
import { Archive, ChevronRight, FolderGit2, FolderKanban, Plus, Trash2, UserPlus, Users } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { EmptyState } from "@/components/common/empty-state";
import { ServerUnreachable } from "@/components/common/server-unreachable";
import { KindIcon } from "@/components/organization/unit-meta";
import { PageHeader } from "@/components/shell/page-header";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useWorkProjects, useWorkProjectsLive } from "@/lib/work-project-queries";
import { projectHref } from "@/lib/work-zone-routes";
import { OnlineDot } from "../meta";
import { useWorkZone } from "../work-zone-context";
import { DELETE_COPY, RemoveFolderDialog } from "./delete-dialogs";
import { NewProjectDialog } from "./new-project-dialog";
import { sharedByText, sharedWithText, teamCaption, teamCounts, trailText } from "./project-labels";

export const INDEX_COPY = {
  title: "Projects",
  description: "Team projects you're in, your personal folders and the ones shared with you",
  team: "Team projects",
  personal: "Personal folders",
  personalHint: "Folders on your computers, outside any team project.",
  shared: "Shared with you",
  sharedHint: "Folders on other people's computers. Your sessions run there.",
  emptyTitle: "No team projects yet",
  emptyBody: "Create one for your team: a shared folder where everyone can see and steer sessions.",
  /** Without the right to create (UI-SPEC Copywriting, "No right to create"). */
  emptyBodyNoCreate: "Ask your team lead to add you to a project.",
  personalEmpty: "No personal folders yet.",
  archived: "Archived",
  archivedHint: "Open one to restore it or delete it.",
} as const;

/** `/work-zone/projects` (UI-SPEC § 4.1): the team projects the API lets the viewer open, then their own folders. */
export function ProjectsIndex() {
  const index = useWorkProjects();
  useWorkProjectsLive();
  const { openNewSession, openShareFolder } = useWorkZone();
  const [creating, setCreating] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);
  const canCreate = index.data?.viewerCan.create === true;

  return (
    <div data-testid="projects-index" className="flex min-h-0 flex-1 flex-col">
      <PageHeader
        title={INDEX_COPY.title}
        icon={<FolderKanban />}
        description={INDEX_COPY.description}
        actions={canCreate ? <NewProjectButton onClick={() => setCreating(true)} /> : null}
      />
      <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto">
        {index.isError && !index.data ? (
          <ServerUnreachable
            title="Couldn't load projects."
            onRetry={() => index.refetch()}
            retrying={index.isFetching}
          />
        ) : (
          <ProjectsIndexBody
            data={index.data}
            onNewProject={canCreate ? () => setCreating(true) : undefined}
            onNewSession={openNewSession}
            onShare={openShareFolder}
            onRemove={setRemoving}
          />
        )}
      </div>
      <RemoveFolderDialog projectId={removing} onClose={() => setRemoving(null)} />
      {canCreate ? <NewProjectDialog open={creating} onOpenChange={setCreating} /> : null}
    </div>
  );
}

/** `New project` (outline sm); an icon button of 44 with the same name on phones (UI-SPEC § 4.1). */
export function NewProjectButton({ onClick }: { onClick: () => void }) {
  return (
    <Button
      variant="outline"
      size="sm"
      aria-label="New project"
      data-testid="new-project"
      onClick={onClick}
      className="max-sm:size-11 max-sm:px-0"
    >
      <Plus />
      <span className="max-sm:sr-only">New project</span>
    </Button>
  );
}

/** The index body, pure over the API's answer (`undefined` while loading), so every state renders in a unit test. */
export function ProjectsIndexBody({
  data,
  onNewProject,
  onNewSession,
  onShare,
  onRemove,
}: {
  data: WorkProjectIndex | undefined;
  onNewProject?: (() => void) | undefined;
  onNewSession: (projectId: string) => void;
  onShare?: ((projectId: string) => void) | undefined;
  onRemove?: ((projectId: string) => void) | undefined;
}) {
  const archived = data?.archivedProjects ?? [];
  const mine = data?.personalRepos.filter((r) => !r.sharedBy) ?? [];
  const shared = data?.personalRepos.filter((r) => r.sharedBy) ?? [];
  return (
    <div data-testid="projects-index-body" className="mx-auto grid w-full max-w-4xl gap-8 px-4 py-6 sm:px-6">
      <section className="grid gap-2" aria-labelledby="team-projects-heading">
        <h2 id="team-projects-heading" className="font-semibold text-sm">
          {INDEX_COPY.team}
        </h2>
        {!data ? (
          <RowSkeletons height="h-16" />
        ) : data.teamProjects.length === 0 ? (
          <EmptyState
            icon={FolderKanban}
            title={INDEX_COPY.emptyTitle}
            description={onNewProject ? INDEX_COPY.emptyBody : INDEX_COPY.emptyBodyNoCreate}
            className="rounded-xl border border-dashed py-10"
          >
            {onNewProject ? (
              <Button variant="outline" size="sm" className="max-md:h-11" onClick={onNewProject}>
                <Plus /> New project
              </Button>
            ) : null}
          </EmptyState>
        ) : (
          <ul className="divide-y overflow-hidden rounded-xl border bg-card shadow-xs">
            {data.teamProjects.map((p) => (
              <li key={p.id}>
                <TeamProjectRow project={p} />
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="grid gap-2" aria-labelledby="personal-projects-heading">
        <div>
          <h2 id="personal-projects-heading" className="font-semibold text-sm">
            {INDEX_COPY.personal}
          </h2>
          <p className="text-muted-foreground text-xs">{INDEX_COPY.personalHint}</p>
        </div>
        {!data ? (
          <RowSkeletons height="h-14" />
        ) : mine.length === 0 ? (
          <p className="rounded-xl border border-dashed px-4 py-6 text-center text-muted-foreground text-sm">
            {INDEX_COPY.personalEmpty}
          </p>
        ) : (
          <ul className="divide-y overflow-hidden rounded-xl border bg-card shadow-xs">
            {mine.map((r) => (
              <li key={r.projectId}>
                <PersonalRepoRow
                  repo={r}
                  onNewSession={() => onNewSession(r.projectId)}
                  onShare={onShare && r.sharedWith !== undefined ? () => onShare(r.projectId) : undefined}
                  onRemove={onRemove && r.sharedWith !== undefined ? () => onRemove(r.projectId) : undefined}
                />
              </li>
            ))}
          </ul>
        )}
      </section>

      {shared.length > 0 ? (
        <section className="grid gap-2" aria-labelledby="shared-folders-heading" data-testid="shared-folders">
          <div>
            <h2 id="shared-folders-heading" className="font-semibold text-sm">
              {INDEX_COPY.shared}
            </h2>
            <p className="text-muted-foreground text-xs">{INDEX_COPY.sharedHint}</p>
          </div>
          <ul className="divide-y overflow-hidden rounded-xl border bg-card shadow-xs">
            {shared.map((r) => (
              <li key={r.projectId}>
                <PersonalRepoRow repo={r} onNewSession={() => onNewSession(r.projectId)} />
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {archived.length > 0 ? (
        <section
          className="grid gap-2"
          aria-labelledby="archived-projects-heading"
          data-testid="archived-projects"
        >
          <div>
            <h2 id="archived-projects-heading" className="font-semibold text-sm">
              {INDEX_COPY.archived}
            </h2>
            <p className="text-muted-foreground text-xs">{INDEX_COPY.archivedHint}</p>
          </div>
          <ul className="divide-y overflow-hidden rounded-xl border bg-card shadow-xs">
            {archived.map((p) => (
              <li key={p.id}>
                <ArchivedProjectRow project={p} />
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}

/** An archived project the viewer may restore or delete (ADR-0132): a link to its settings, where both are. */
function ArchivedProjectRow({
  project,
}: {
  project: NonNullable<WorkProjectIndex["archivedProjects"]>[number];
}) {
  return (
    <Link
      href={projectHref(project.id, "settings")}
      data-testid={`archived-row-${project.id}`}
      title={project.name}
      className="group flex min-h-14 items-center gap-3 px-4 py-2 outline-none transition-colors hover:bg-accent/40 focus-visible:bg-accent/40 focus-visible:ring-[3px] focus-visible:ring-ring/40 focus-visible:ring-inset"
    >
      <span
        aria-hidden
        className="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground"
      >
        <Archive className="size-4" />
      </span>
      <span className="grid min-w-0 flex-1">
        <span className="truncate font-semibold text-sm">{project.name}</span>
        <span className="truncate text-muted-foreground text-xs">{trailText(project.trail)}</span>
      </span>
      <ChevronRight
        aria-hidden
        className="size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5"
      />
    </Link>
  );
}

function RowSkeletons({ height }: { height: string }) {
  return (
    <div className="grid gap-2">
      <Skeleton className={`${height} w-full rounded-xl`} />
      <Skeleton className={`${height} w-full rounded-xl`} />
    </div>
  );
}

/** A team project: a link to its page, the name truncating with the full name in `title` (long-text rule). */
export function TeamProjectRow({ project }: { project: WorkProjectSummary }) {
  const caption = teamCaption(project);
  return (
    <Link
      href={projectHref(project.id)}
      data-testid={`project-row-${project.id}`}
      title={project.name}
      className="group flex h-16 items-center gap-3 px-4 outline-none transition-colors hover:bg-accent/40 focus-visible:bg-accent/40 focus-visible:ring-[3px] focus-visible:ring-ring/40 focus-visible:ring-inset"
    >
      <KindIcon kind="project" size="md" />
      <span className="grid min-w-0 flex-1">
        <span className="truncate font-semibold text-sm">{project.name}</span>
        {/* The trail truncates first, so the counts stay readable at 390 (long-text rule). */}
        <span className="flex min-w-0 text-muted-foreground text-xs" title={caption}>
          {project.trail.length > 0 ? (
            <>
              <span className="truncate">{trailText(project.trail)}</span>
              <span className="shrink-0 whitespace-pre">{" · "}</span>
            </>
          ) : null}
          <span className="shrink-0">{teamCounts(project)}</span>
        </span>
      </span>
      <ChevronRight
        aria-hidden
        className="size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5"
      />
    </Link>
  );
}

/** A personal folder with `New session` on it (the shared new-session dialog, that folder preselected). */
export function PersonalRepoRow({
  repo,
  onNewSession,
  onShare,
  onRemove,
}: {
  repo: PersonalRepo;
  onNewSession: () => void;
  /** Only on a folder of the viewer's own device (ADR-0127). */
  onShare?: (() => void) | undefined;
  /** Only on a folder of the viewer's own device (ADR-0132). */
  onRemove?: (() => void) | undefined;
}) {
  const people = repo.sharedBy ? sharedByText(repo.sharedBy) : sharedWithText(repo.sharedWith);
  return (
    <div
      data-testid={`personal-row-${repo.projectId}`}
      className="flex min-h-14 items-center gap-3 px-4 py-2"
    >
      <span
        aria-hidden
        className="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground"
      >
        <FolderGit2 className="size-4" />
      </span>
      <span className="grid min-w-0 flex-1">
        <span className="truncate font-semibold text-sm" title={repo.name}>
          {repo.name}
        </span>
        <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground text-xs max-sm:flex-wrap">
          <span className="truncate" title={repo.deviceName}>
            {repo.deviceName}
          </span>
          <span aria-hidden className="inline-flex">
            <OnlineDot online={repo.deviceOnline} className="size-1.5" />
          </span>
          <span className="shrink-0">{repo.deviceOnline ? "Online" : "Offline"}</span>
          {people ? (
            <span className="flex min-w-0 items-center gap-1 max-sm:basis-full" data-testid="folder-sharing">
              <Users aria-hidden className="size-3 shrink-0" />
              <span className="truncate" title={people}>
                {people}
              </span>
            </span>
          ) : null}
        </span>
      </span>
      {onShare ? (
        <Button
          variant="ghost"
          size="sm"
          className="shrink-0 max-md:size-11 max-md:px-0"
          aria-label={`Share ${repo.name}`}
          data-testid="share-folder"
          onClick={onShare}
        >
          <UserPlus /> <span className="max-md:sr-only">Share</span>
        </Button>
      ) : null}
      <Button
        variant="ghost"
        size="sm"
        className="shrink-0 max-md:size-11 max-md:px-0"
        aria-label={`New session in ${repo.name}`}
        onClick={onNewSession}
      >
        <Plus /> <span className="max-md:sr-only">New session</span>
      </Button>
      {onRemove ? (
        <Button
          variant="ghost"
          size="icon-sm"
          className="shrink-0 text-muted-foreground max-md:size-11"
          aria-label={`Remove ${repo.name} from Tandem`}
          title={DELETE_COPY.removeAction}
          data-testid="remove-folder"
          onClick={onRemove}
        >
          <Trash2 />
        </Button>
      ) : null}
    </div>
  );
}
