import { describe, expect, it } from "vitest";
import type { CatalogPack } from "./catalog";
import { type RankableSkill, rankSkillCandidates, searchTokens } from "./catalog-candidates";

/**
 * Phase 07.45-18 (D-24, D-28; SKP-10): the lexical ranker behind `ocw_skill_find`. Pure and deterministic: no model,
 * no embedding, no network. Small in-memory packs and candidates only (never the real catalog's size).
 */

const pack = (
  id: string,
  title: string,
  roles: string[],
  skills: string[],
  description = title,
): CatalogPack => Object.freeze({ id, title, description, roles, skills });

const PACKS: CatalogPack[] = [
  pack(
    "everyday-work",
    "Everyday work",
    ["everyone", "employee", "team member", "manager", "coordinator", "assistant"],
    ["meeting-notes", "email-writing"],
    "Skills for the work almost everyone does every week.",
  ),
  pack(
    "leadership-strategy",
    "Leadership & strategy",
    ["CEO", "founder", "general manager", "director", "executive"],
    ["board-update", "okr-setting"],
    "Plans, goals and updates for the people who run the company.",
  ),
  pack(
    "finance-accounting",
    "Finance & accounting",
    ["CFO", "controller", "accountant", "FP&A analyst", "finance manager", "bookkeeper"],
    ["budget-variance", "cash-flow-forecast"],
    "Budgets, forecasts and the monthly close.",
  ),
  pack(
    "marketing",
    "Marketing",
    ["CMO", "marketing manager", "brand manager"],
    ["marketing-plan", "campaign-brief"],
    "Plans, campaigns and positioning.",
  ),
  pack(
    "people-hr",
    "People & HR",
    ["HR manager", "recruiter", "people partner", "talent acquisition"],
    ["job-description", "interview-kit"],
    "Hiring, onboarding and reviews.",
  ),
  pack(
    "communications-pr",
    "Communications & PR",
    ["communications manager", "PR manager", "press officer"],
    ["press-release"],
    "Announcements and media relations.",
  ),
  pack("seo-web", "SEO & web", ["SEO specialist", "web manager"], ["seo-audit"], "Search visibility."),
];

let n = 0;
function skill(name: string, title: string, description: string): RankableSkill {
  n += 1;
  return {
    skillId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    name,
    title,
    description,
    packs: PACKS.filter((p) => p.skills.includes(name)),
  };
}

const CANDIDATES: RankableSkill[] = [
  skill("meeting-notes", "Meeting notes", "Turns a meeting into notes with decisions and next steps."),
  skill("email-writing", "Email writing", "Writes a clear email for the reader."),
  skill(
    "board-update",
    "Board update",
    "Writes a periodic board or investor update with highlights, metrics, cash and runway.",
  ),
  skill("okr-setting", "OKRs", "Drafts objectives and key results for a cycle."),
  skill("budget-variance", "Budget variance", "Explains the gap between budget and actuals."),
  skill("cash-flow-forecast", "Cash flow forecast", "Forecasts cash for the next weeks."),
  skill("marketing-plan", "Marketing plan", "Builds a marketing plan for a quarter or a year."),
  skill("campaign-brief", "Campaign brief", "Writes the brief of one campaign."),
  skill("job-description", "Job description", "Writes a job description before opening a role."),
  skill("interview-kit", "Interview kit", "Prepares the questions of an interview."),
  skill("press-release", "Press release", "Writes a press release for journalists."),
  skill("seo-audit", "SEO audit", "Audits a site for search visibility."),
];

const names = (r: { skills: { name: string }[] }) => r.skills.map((s) => s.name);
const packIds = (r: { packs: { pack: CatalogPack }[] }) => r.packs.map((p) => p.pack.id);

describe("searchTokens", () => {
  it("lowercases, strips accents, splits on non-alphanumerics and drops stopwords", () => {
    expect(searchTokens("Plan de Comunicación, para la JUNTA!")).toEqual(["plan", "comunicacion", "junta"]);
    expect(searchTokens("I am the CFO")).toEqual(["cfo"]);
    expect(searchTokens("  ")).toEqual([]);
  });
});

describe("rankSkillCandidates (D-24)", () => {
  it('"board update for investors" ranks board-update first', () => {
    const r = rankSkillCandidates({ query: "board update for investors" }, CANDIDATES, PACKS);
    expect(names(r)[0]).toBe("board-update");
  });

  it('a Spanish query "plan de marketing" finds marketing-plan first', () => {
    const r = rankSkillCandidates({ query: "plan de marketing" }, CANDIDATES, PACKS);
    expect(names(r)[0]).toBe("marketing-plan");
  });

  it('roleHint "I run payroll and hiring" ranks the People & HR pack first', () => {
    const r = rankSkillCandidates(
      { query: "what skills fit my job", roleHint: "I run payroll and hiring" },
      CANDIDATES,
      PACKS,
    );
    expect(packIds(r)[0]).toBe("people-hr");
  });

  it('roleHint "I am the CFO" ranks Finance & accounting first, and its skills get the role bonus', () => {
    const r = rankSkillCandidates({ query: "forecast", roleHint: "I am the CFO" }, CANDIDATES, PACKS);
    expect(packIds(r)[0]).toBe("finance-accounting");
    expect(names(r)[0]).toBe("cash-flow-forecast");
  });

  it("synonyms: contable finds the finance pack, posicionamiento the SEO skill, rrhh the people pack", () => {
    expect(packIds(rankSkillCandidates({ query: "soy contable" }, CANDIDATES, PACKS))[0]).toBe(
      "finance-accounting",
    );
    expect(names(rankSkillCandidates({ query: "posicionamiento web" }, CANDIDATES, PACKS))[0]).toBe(
      "seo-audit",
    );
    expect(packIds(rankSkillCandidates({ query: "rrhh" }, CANDIDATES, PACKS))[0]).toBe("people-hr");
  });

  it('"zzz" returns nothing', () => {
    expect(rankSkillCandidates({ query: "zzz" }, CANDIDATES, PACKS)).toEqual({ skills: [], packs: [] });
  });

  it("drops an item below 2 (one description hit only)", () => {
    // "cycle" appears only in okr-setting's description (score 1).
    const r = rankSkillCandidates({ query: "cycle" }, CANDIDATES, PACKS);
    expect(names(r)).toEqual([]);
  });

  it("answers at most five skills", () => {
    const many = Array.from({ length: 8 }, (_, i) => skill(`report-${i}`, `Report ${i}`, "Writes a report."));
    const r = rankSkillCandidates({ query: "report" }, many, PACKS);
    expect(r.skills).toHaveLength(5);
  });

  it("breaks ties by pack order, then by name", () => {
    const tie = [
      { ...skill("zeta-notes", "Notes", "x"), packs: [] },
      { ...skill("alpha-notes", "Notes", "x"), packs: [] },
      { ...skill("omega-notes", "Notes", "x"), packs: [PACKS[3] as CatalogPack] },
      { ...skill("beta-notes", "Notes", "x"), packs: [PACKS[0] as CatalogPack] },
    ];
    const r = rankSkillCandidates({ query: "notes" }, tie, PACKS);
    expect(names(r)).toEqual(["beta-notes", "omega-notes", "alpha-notes", "zeta-notes"]);
  });

  it("is deterministic: the same input gives the same order", () => {
    const a = rankSkillCandidates({ query: "write a press release" }, CANDIDATES, PACKS);
    const b = rankSkillCandidates({ query: "write a press release" }, [...CANDIDATES].reverse(), PACKS);
    expect(names(a)).toEqual(names(b));
    expect(names(a)[0]).toBe("press-release");
  });
});
