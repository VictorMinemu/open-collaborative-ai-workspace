"use client";

import type { OrgUnit } from "@ocw/contracts";
import { useRouter } from "next/navigation";
import { type ReactNode, useCallback, useMemo } from "react";
import {
  createKindChoices,
  type ParentChoices,
  UnitDialogsProvider,
  useUnitDialogs,
} from "@/components/organization/unit-dialogs";
import { buildTree, canCreateInside } from "@/components/organization/unit-meta";

/** What "New team" opens: the provider's create dialog with a parent picker (07.22 R8). Null = the viewer can't create. */
export interface NewTeamTarget {
  kind: "team" | "department";
  parent: OrgUnit | null;
  parentChoices: ParentChoices;
}

const byName = (a: OrgUnit, b: OrgUnit) =>
  a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true });

/**
 * Where "New team" may create, from the API's answers only (D-03, R8): the units whose `viewerCan` allows creating
 * inside (`canCreateInside`), plus the top level for holders of org-level `unit.manage`. The preselected parent is a
 * unit the viewer leads, else the first unit by name, else the top level; the kind is a team wherever a team fits.
 */
export function newTeamTarget(units: readonly OrgUnit[], canCreateTop: boolean): NewTeamTarget | null {
  const choices = units.filter(canCreateInside).sort(byName);
  if (choices.length === 0 && !canCreateTop) return null;
  const parent = choices.find((u) => u.viewerIsLead) ?? choices[0] ?? null;
  const kinds = createKindChoices(parent);
  return {
    kind: kinds.includes("team") ? "team" : "department",
    parent,
    parentChoices: { units: choices, topLevel: canCreateTop },
  };
}

/**
 * Mounts the one `UnitDialogsProvider` of the Teams page (the same dialogs as Settings › Organization, no second
 * implementation). A created team opens its page.
 */
export function NewTeamProvider({ units, children }: { units: readonly OrgUnit[]; children: ReactNode }) {
  const router = useRouter();
  const tree = useMemo(() => buildTree(units), [units]);
  const onCreated = useCallback((unit: OrgUnit) => router.push(`/teams/${unit.id}`), [router]);
  const noop = useCallback(() => {}, []);
  return (
    <UnitDialogsProvider tree={tree} onCreated={onCreated} onMoved={noop} onDeleted={noop}>
      {children}
    </UnitDialogsProvider>
  );
}

/** Opens the create dialog for `target` (inside a `NewTeamProvider`). */
export function useNewTeam(target: NewTeamTarget | null): (() => void) | null {
  const dialogs = useUnitDialogs();
  return useMemo(
    () => (target ? () => dialogs.open({ type: "create", ...target }) : null),
    [dialogs, target],
  );
}
