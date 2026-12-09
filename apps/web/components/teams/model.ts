import type { OrgUnit } from "@ocw/contracts";
import { KIND_META } from "@/components/organization/unit-meta";
import { plural } from "@/lib/session-visibility";

/**
 * Words and grouping of the Teams list (07.22 D-13, UI-SPEC § 3, R7, R13). Pure, so the groups, the zero-one-many
 * rules and every sentence are unit-tested. Everything comes from one `GET /units` answer (already `unit.read`
 * filtered by the API); projects are never listed here, they live in the Work Zone.
 */

export const TEAMS_COPY = {
  title: "Teams",
  description: "Who works with whom, and who leads each team",
  newTeam: "New team",
  search: "Search teams",
  mine: "Your teams",
  all: "All teams",
  noLead: "No lead yet",
  noOwnTeam: "You're not in a team yet. Open a team to see who leads it.",
  emptyTitle: "No teams yet",
  emptyCreator: "Create the first team and add the people who work together.",
  emptyMember: "An admin sets up teams. Once you're added to one, it shows here.",
  loadError: "Couldn't load teams.",
} as const;

/** Search shows above this many teams (UI-SPEC § 3.1). */
export const SEARCH_THRESHOLD = 8;

/** A team or department as a Teams row: the unit and its ancestors' names, root first. */
export type TeamItem = OrgUnit & { kind: "team" | "department"; trail: string[] };

const isTeam = (u: OrgUnit): u is OrgUnit & { kind: "team" | "department" } =>
  u.kind === "team" || u.kind === "department";

const byName = (a: { name: string }, b: { name: string }) =>
  a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true });

/**
 * "Your teams" = direct member or lead (never the subtree, R7); "All teams" = every other team and department the
 * viewer can see. Both alphabetical.
 */
export function groupTeams(units: readonly OrgUnit[]): { mine: TeamItem[]; all: TeamItem[] } {
  const names = new Map(units.map((u) => [u.id, u.name]));
  const mine: TeamItem[] = [];
  const all: TeamItem[] = [];
  for (const u of units) {
    if (!isTeam(u)) continue;
    const trail = u.path
      .slice(0, -1)
      .map((a) => names.get(a))
      .filter((n): n is string => n !== undefined);
    const item: TeamItem = { ...u, trail };
    (u.viewerIsMember || u.viewerIsLead ? mine : all).push(item);
  }
  return { mine: mine.sort(byName), all: all.sort(byName) };
}

/** "Ana Ruiz" · "Ana Ruiz +1" · null (no lead yet). */
export function leadLabel(u: Pick<OrgUnit, "leadCount" | "leadPreview">): string | null {
  if (u.leadCount === 0) return null;
  const first = u.leadPreview?.[0]?.displayName;
  if (!first) return plural(u.leadCount, "lead", "leads");
  return u.leadCount > 1 ? `${first} +${u.leadCount - 1}` : first;
}

/** "0 people" · "1 person" · "{n} people". */
export const peopleLabel = (n: number) => plural(n, "person", "people");

const fold = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim();

/** Accent- and case-insensitive substring match on the team's name. */
export function matchesTeam(query: string, name: string): boolean {
  const q = fold(query);
  return q === "" || fold(name).includes(q);
}

/** "Team · Sales & Marketing" · "Department" (desktop caption). */
export function teamCaption(t: Pick<TeamItem, "kind" | "trail">): string {
  const kind = KIND_META[t.kind].label;
  return t.trail.length > 0 ? `${kind} · ${t.trail.join(" › ")}` : kind;
}

/** "Ana Ruiz leads · 8 people" · "No lead yet · 1 person" (phone caption, § 3.2). */
export function phoneCaption(t: Pick<TeamItem, "leadCount" | "leadPreview" | "memberCount">): string {
  const lead = leadLabel(t);
  return `${lead ? `${lead} leads` : TEAMS_COPY.noLead} · ${peopleLabel(t.memberCount)}`;
}

/** The row link's accessible name: "{team}, {kind}{, in trail}, led by {lead} | no lead yet, {n} people". */
export function teamRowLabel(t: TeamItem): string {
  const lead = leadLabel(t);
  return [
    t.name,
    KIND_META[t.kind].label,
    ...(t.trail.length > 0 ? [`in ${t.trail.join(" › ")}`] : []),
    lead ? `led by ${lead}` : "no lead yet",
    peopleLabel(t.memberCount),
  ].join(", ");
}

/** "1 team" · "{n} teams" (the search live region). */
export const teamsCount = (n: number) => plural(n, "team", "teams");
