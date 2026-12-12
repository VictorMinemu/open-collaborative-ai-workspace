import type { SkillAccessView, SkillFinding, SkillReviewView } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { firstPublishTarget, publishChecksOf, reviewFileTextsOf } from "./skill-publish-checks";

/**
 * 07.27-39 (D-26, D-27; UI-SPEC § 6.1, § 6.3): what the Publish dialog shows for the target the author chose, read
 * from the access view the server answered (who reviews there, whether the name is taken there, the stable version's
 * scan), and the review sheet's file bodies from the review's own details. Pure: the server decides on send.
 */

const SALES = "00000000-0000-4000-8000-000000000001";
const ATLAS = "00000000-0000-4000-8000-000000000002";
const warn: SkillFinding = {
  code: "download_execute",
  severity: "warn",
  path: "scripts/draft.py",
  line: 2,
  count: 1,
};
const block: SkillFinding = { code: "secret", severity: "block", path: "SKILL.md", line: 4, count: 1 };

const access = (over: Partial<SkillAccessView> = {}): SkillAccessView => ({
  scope: { kind: "personal" },
  published: null,
  grants: [],
  rules: [],
  publishTargets: {
    org: true,
    orgReviewers: 1,
    orgSelfOnly: true,
    orgNameTaken: false,
    units: [
      {
        id: SALES,
        name: "Sales",
        kind: "team",
        readable: true,
        reviewers: 3,
        selfOnly: false,
        nameTaken: true,
      },
      {
        id: ATLAS,
        name: "Atlas",
        kind: "project",
        readable: true,
        reviewers: 2,
        selfOnly: false,
        nameTaken: false,
      },
    ],
  },
  enforceTargets: { org: false, units: [] },
  reviewers: 0,
  publishFindings: [warn, block],
  ...over,
});

describe("publish checks for the chosen target (§ 6.1)", () => {
  it("the first target is a team, else the company, else a project (the dialog's own order)", () => {
    expect(firstPublishTarget(access().publishTargets)).toEqual({ kind: "unit", unitId: SALES });
    const noTeams = { ...access().publishTargets, units: access().publishTargets.units.slice(1) };
    expect(firstPublishTarget(noTeams)).toEqual({ kind: "org" });
    expect(firstPublishTarget({ ...noTeams, org: false })).toEqual({ kind: "project", projectId: ATLAS });
    expect(firstPublishTarget({ org: false, units: [] })).toBeNull();
  });

  it("a team: its reviewers, its name clash (the skill's name), the stable version's warnings", () => {
    expect(publishChecksOf(access(), { kind: "unit", unitId: SALES }, "brand-voice")).toEqual({
      reviewers: { count: 3, selfOnly: false },
      nameClash: { target: "Sales", name: "brand-voice" },
      warnings: [warn],
      blocking: 1,
    });
  });

  it("the company: the admins who review, self-review when the viewer is the only one, its own name rule", () => {
    expect(publishChecksOf(access(), { kind: "org" }, "brand-voice")).toMatchObject({
      reviewers: { count: 1, selfOnly: true },
      nameClash: null,
    });
    const taken = access({ publishTargets: { ...access().publishTargets, orgNameTaken: true } });
    expect(publishChecksOf(taken, { kind: "org" }, "brand-voice").nameClash).toEqual({
      target: "The company",
      name: "brand-voice",
    });
  });

  it("a project is found among the targets by its id; nothing known reads as nobody and no clash", () => {
    expect(publishChecksOf(access(), { kind: "project", projectId: ATLAS }, "x")).toMatchObject({
      reviewers: { count: 2, selfOnly: false },
      nameClash: null,
    });
    expect(publishChecksOf(undefined, null, "x")).toEqual({
      reviewers: { count: 0, selfOnly: false },
      nameClash: null,
      warnings: [],
      blocking: 0,
    });
  });
});

describe("the review sheet's file bodies come from the review itself (§ 6.3)", () => {
  it("every text file the details carry, by path; binaries and missing texts are left to the files route", () => {
    const review = {
      details: {
        files: [
          {
            path: "scripts/draft.py",
            kind: "text",
            bytes: 20,
            findings: 1,
            script: true,
            text: "print(1)\n",
          },
          { path: "SKILL.md", kind: "text", bytes: 40, findings: 0, text: "---\nname: a\n---\n" },
          { path: "assets/logo.png", kind: "binary", bytes: 3000, findings: 0 },
          { path: "notes.md", kind: "text", bytes: 10, findings: 0 },
        ],
      },
    } as unknown as SkillReviewView;
    expect(reviewFileTextsOf(review)).toEqual({
      "scripts/draft.py": "print(1)\n",
      "SKILL.md": "---\nname: a\n---\n",
    });
    expect(reviewFileTextsOf(null)).toEqual({});
    expect(reviewFileTextsOf({ details: undefined } as unknown as SkillReviewView)).toEqual({});
  });
});
