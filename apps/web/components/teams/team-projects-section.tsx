"use client";

import { ChevronRight, FolderKanban, FolderPlus, Users } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { SectionHeader } from "@/components/organization/unit-detail";
import type { UnitNode } from "@/components/organization/unit-meta";
import { useGrain } from "@/components/shell/module-gate";
import { Button } from "@/components/ui/button";
import { NewProjectDialog } from "@/components/work-zone/projects/new-project-dialog";
import { useWorkProjectParents } from "@/lib/work-project-queries";
import { projectHref } from "@/lib/work-zone-routes";

/**
 * A team's projects on its page (07.22 D-01, UI-SPEC § 4.5): the `project` children of the unit from the same
 * `GET /units` tree, alphabetical, each opening its Work Zone page (which decides access). "New project" shows when the
 * unit is among the viewer's `GET /work-projects/parents`; the API decides the create again. Absent when the Work Zone
 * is off for the viewer.
 */
export function TeamProjectsSection({ unit }: { unit: UnitNode }) {
  const workZone = useGrain("work_session.read");
  const on = workZone !== "off";
  const parents = useWorkProjectParents(on);
  const [creating, setCreating] = useState(false);
  if (!on) return null;

  const projects = unit.children
    .filter((c) => c.kind === "project")
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true }));
  const canCreate = parents.data?.some((p) => p.id === unit.id) ?? false;

  return (
    <section className="grid gap-3" data-testid="team-projects" aria-label={`Projects in ${unit.name}`}>
      <SectionHeader
        title="Projects"
        count={projects.length}
        description={projects.length === 0 ? `No projects in ${unit.name} yet.` : undefined}
        action={
          canCreate ? (
            <Button
              size="sm"
              variant="outline"
              className="max-md:h-11"
              data-testid="team-new-project"
              onClick={() => setCreating(true)}
            >
              <FolderPlus /> New project
            </Button>
          ) : null
        }
      />
      {projects.length > 0 ? (
        <ul className="divide-y overflow-hidden rounded-xl border bg-card shadow-xs">
          {projects.map((p) => (
            <li key={p.id}>
              <Link
                href={projectHref(p.id)}
                data-testid="team-project-row"
                data-unit-id={p.id}
                className="flex min-h-12 w-full items-center gap-3 px-4 py-2 outline-none transition-colors hover:bg-accent/50 focus-visible:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:ring-inset"
              >
                <FolderKanban aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate font-medium text-sm" title={p.name}>
                  {p.name}
                </span>
                <span className="flex items-center gap-1 text-muted-foreground text-xs tabular-nums">
                  <Users aria-hidden className="size-3" />
                  <span className="sr-only">People: </span>
                  {p.memberCount}
                </span>
                <ChevronRight aria-hidden className="size-4 text-muted-foreground" />
              </Link>
            </li>
          ))}
        </ul>
      ) : null}
      {canCreate ? (
        <NewProjectDialog open={creating} onOpenChange={setCreating} defaultParentId={unit.id} />
      ) : null}
    </section>
  );
}
