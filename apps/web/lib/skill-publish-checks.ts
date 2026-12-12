import type { SkillAccessView, SkillFinding, SkillPublishTarget, SkillReviewView } from "@ocw/contracts";

/**
 * 07.27-39 (D-26, D-27; UI-SPEC § 6.1 Checks and reviewer line, § 6.3 Files): what the Publish dialog shows for the
 * target the author chose, read from the access view the server answered: who may review there (and whether the author
 * is the only one, the self-review line), whether a skill there already has this name, and the stable version's scan
 * as the review will rescan it. The review sheet's file bodies come from the review's own details (a reviewer may not
 * read a personal skill through the files route). Pure: the web decides nothing; the server decides again on send.
 */

type PublishTargets = SkillAccessView["publishTargets"];

/** The first target the Publish dialog offers: a team, else the company, else a project (its own order). */
export function firstPublishTarget(targets: PublishTargets | undefined): SkillPublishTarget | null {
  const team = targets?.units.find((u) => u.kind !== "project");
  if (team) return { kind: "unit", unitId: team.id };
  if (targets?.org) return { kind: "org" };
  const project = targets?.units.find((u) => u.kind === "project");
  return project ? { kind: "project", projectId: project.id } : null;
}

export interface PublishChecksView {
  reviewers: { count: number; selfOnly: boolean };
  /** The chosen target already holds a skill with this name ("{target} already has a skill named …"). */
  nameClash: { target: string; name: string } | null;
  warnings: SkillFinding[];
  blocking: number;
}

/** The checks and reviewer line for `target` (null: none chosen yet, nobody and nothing known). */
export function publishChecksOf(
  access: SkillAccessView | undefined,
  target: SkillPublishTarget | null,
  skillName: string,
): PublishChecksView {
  const findings = access?.publishFindings ?? [];
  const base: PublishChecksView = {
    reviewers: { count: 0, selfOnly: false },
    nameClash: null,
    warnings: findings.filter((f) => f.severity === "warn"),
    blocking: findings.filter((f) => f.severity === "block").length,
  };
  const targets = access?.publishTargets;
  if (!targets || !target) return base;
  if (target.kind === "org") {
    return {
      ...base,
      reviewers: { count: targets.orgReviewers ?? 0, selfOnly: targets.orgSelfOnly ?? false },
      nameClash: targets.orgNameTaken ? { target: "The company", name: skillName } : null,
    };
  }
  const id = target.kind === "unit" ? target.unitId : target.projectId;
  const unit = targets.units.find((u) => u.id === id);
  if (!unit) return base;
  return {
    ...base,
    reviewers: { count: unit.reviewers ?? 0, selfOnly: unit.selfOnly ?? false },
    nameClash: unit.nameTaken ? { target: unit.name, name: skillName } : null,
  };
}

/** The text bodies a review's details carry, by path (binaries, and texts the server left out, are not here). */
export function reviewFileTextsOf(review: SkillReviewView | null | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of review?.details?.files ?? []) {
    if (f.kind === "text" && f.text !== undefined) out[f.path] = f.text;
  }
  return out;
}
