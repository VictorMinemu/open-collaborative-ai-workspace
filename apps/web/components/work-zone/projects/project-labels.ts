import type { WorkProjectSummary } from "@ocw/contracts";
import { plural } from "@/lib/session-visibility";

/**
 * Words of the Work Zone project pages (UI-SPEC § Copywriting "Projects index and project page"). Pure, so the
 * zero-one-many and trail rules are unit-tested.
 */

/** "Engineering › Web" (ancestors root first). */
export const trailText = (trail: readonly string[]) => trail.join(" › ");

/** "No folders" · "1 folder" · "{n} folders" (07.22 D-11: a folder on a computer, never "repository"). */
export function repoCount(n: number): string {
  return n === 0 ? "No folders" : plural(n, "folder", "folders");
}

/** The counts of a team row: "{n} people · {n} folders" (singulars for 1). */
export function teamCounts(p: Pick<WorkProjectSummary, "peopleCount" | "repoCount">): string {
  return `${plural(p.peopleCount, "person", "people")} · ${repoCount(p.repoCount)}`;
}

/** A team row's caption: "{trail} · {n} people · {n} folders" (singulars for 1). */
export function teamCaption(p: Pick<WorkProjectSummary, "trail" | "peopleCount" | "repoCount">): string {
  return [trailText(p.trail), teamCounts(p)].filter(Boolean).join(" · ");
}

// ---------------------------------------------------------------- Settings tab (07.9-13, UI-SPEC § Copy)

/** "8 people" · "1 person". */
export const peopleCount = (n: number) => plural(n, "person", "people");

/** The Access line's title: "{n} people can open this project" (singular for 1; admins only when nobody is in it). */
export function accessTitle(n: number): string {
  if (n === 0) return "Only admins can open this project";
  return `${peopleCount(n)} can open this project`;
}

/** A team row's caption: "Team · 8 people" · "Department · 1 person". */
export function teamRowCaption(team: { kind: "team" | "department"; memberCount: number }): string {
  return `${team.kind === "team" ? "Team" : "Department"} · ${peopleCount(team.memberCount)}`;
}

/** ADR-0127: "Shared by Ana Ruiz", on a folder of someone else's device. */
export const sharedByText = (by: { name: string | null }) => `Shared by ${by.name ?? "a former member"}`;

/** ADR-0127: "Shared with 2", the people and teams on a folder of the viewer's own device; null when nobody. */
export const sharedWithText = (n: number | undefined) => (n ? `Shared with ${n}` : null);

/** Why a folder offers no Share: only the owner of its computer shares it (ADR-0127). */
export const notMineToShareText = (by: { name: string | null }) =>
  by.name
    ? `Only ${by.name} can share it: it's on their computer.`
    : "Only the owner of its computer can share it.";
export const SHARED_BY_PROJECT = "Its team project decides who can use it. Add people there.";
export const NOT_SHAREABLE = "Temporary and removed folders can't be shared. Create a project to share.";
