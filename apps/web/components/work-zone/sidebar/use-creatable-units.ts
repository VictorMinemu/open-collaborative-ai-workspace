"use client";

import type { WorkProjectParent } from "@ocw/contracts";
import { useMemo } from "react";
import { useWorkProjectParents, useWorkProjects } from "@/lib/work-project-queries";

/**
 * Where the viewer may create a team project, by department (Phase 07.10-05, D-07, UI-SPEC § 2, R3, R6; 07.22 D-01).
 * Read only from `GET /work-projects/parents` (the resolver's `work_project.create`: any member in the units they
 * belong to, admins anywhere); `POST /work-projects/creations` decides again. The section "+" shows where `canCreateIn`
 * says so and opens New project on `defaultParentFor`.
 */
export interface CreatableUnits {
  /** Some unit the viewer may create in sits in the department `sectionKey` (or is it). */
  canCreateIn(sectionKey: string): boolean;
  /**
   * The viewer's own team in the department (the deepest unit they are a member of, R7, as the dialog preselects), else
   * the department itself when they may create there, else the first unit inside it (the API's order).
   */
  defaultParentFor(sectionKey: string): string | undefined;
}

type CreatableParent = Pick<WorkProjectParent, "id" | "topId"> &
  Partial<Pick<WorkProjectParent, "trail" | "viewerIsMember">>;

export function creatableUnits(parents: readonly CreatableParent[] | undefined): CreatableUnits {
  const byTop = new Map<string, CreatableParent[]>();
  for (const p of parents ?? []) byTop.set(p.topId, [...(byTop.get(p.topId) ?? []), p]);
  const pick = (inside: readonly CreatableParent[]): string | undefined => {
    let own: CreatableParent | undefined;
    for (const p of inside) {
      if (p.viewerIsMember === true && (!own || (p.trail?.length ?? 0) > (own.trail?.length ?? 0))) own = p;
    }
    return (own ?? inside.find((p) => p.id === p.topId) ?? inside[0])?.id;
  };
  return {
    canCreateIn: (key) => byTop.has(key),
    defaultParentFor: (key) => pick(byTop.get(key) ?? []),
  };
}

/** One parents request, and only when the index says the viewer may create somewhere (PD-12). */
export function useCreatableUnits(): CreatableUnits {
  const index = useWorkProjects();
  const parents = useWorkProjectParents(index.data?.viewerCan.create === true);
  return useMemo(() => creatableUnits(parents.data), [parents.data]);
}
