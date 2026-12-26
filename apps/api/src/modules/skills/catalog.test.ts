import { prepareSkillVersion } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { type Catalog, type CatalogPack, type CatalogSkill, catalogSkills } from "./catalog";
import { KNOWN_OCW_TOOLS } from "./drafts";

/**
 * Phase 07.45 (D-03, D-04): the catalog lint. Every skill the build ships must be safe (zero scanner findings of either
 * severity, nothing `detectSensitive` reports, no URL scheme, no root-relative path, no unknown `ocw_` token) and have
 * the D-03 shape (the five sections in order, enough method steps and quality checks, a one-sentence description, a
 * semver, a sane size). The lint answers rule codes only; a failure names the skill and the codes, never file text.
 *
 * The command every content plan runs: `pnpm exec vitest run --project unit apps/api/src/modules/skills/catalog.test.ts`.
 */

type LintCode = string;

/** One skill's broken rules, as codes (empty = shippable). */
function lintCatalogSkill(_skill: CatalogSkill): LintCode[] {
  return [];
}

/** The catalog-wide rules: unique titles; packs of 1-7 unique, existing skills with at least one role. */
function lintCatalog(_catalog: Pick<Catalog, "skills" | "packs">): string[] {
  return [];
}

// ---------------------------------------------------------------- in-memory skills for the bite cases

const FILLER =
  "Use it when the work needs a clear, repeatable result that another person can check without asking again.";

interface SkillParts {
  name?: string;
  description?: string;
  version?: string;
  title?: string;
  sections?: { heading: string; body: string }[];
  /** Extra text appended to the When to use section. */
  extra?: string;
  /** Filler lines in When to use (each about 110 bytes). */
  filler?: number;
  files?: Record<string, string>;
}

const steps = (n: number) =>
  Array.from({ length: n }, (_, i) => `${i + 1}. Do step ${i + 1} with care.`).join("\n");
const checks = (n: number) => Array.from({ length: n }, (_, i) => `- [ ] Check ${i + 1} holds.`).join("\n");

function sectionsOf(parts: SkillParts): { heading: string; body: string }[] {
  const filler = Array.from({ length: parts.filler ?? 20 }, () => `- ${FILLER}`).join("\n");
  return (
    parts.sections ?? [
      { heading: "When to use", body: `${filler}${parts.extra ? `\n\n${parts.extra}` : ""}` },
      { heading: "Inputs to ask for", body: "Ask for the goal and the reader." },
      { heading: "Method", body: steps(5) },
      { heading: "Quality checks", body: checks(5) },
      { heading: "Output format", body: "```markdown\n# ‹Title›\n\n## Summary\n‹Three lines.›\n```" },
    ]
  );
}

function skillMd(parts: SkillParts): string {
  const name = parts.name ?? "sample-skill";
  const body = sectionsOf(parts)
    .map((s) => `## ${s.heading}\n\n${s.body}`)
    .join("\n\n");
  return [
    "---",
    `name: ${name}`,
    `description: ${parts.description ?? "Writes a sample result from a goal and a reader; use it for tests only."}`,
    `version: ${parts.version ?? "1.0.0"}`,
    "---",
    "",
    `# ${parts.title ?? "Sample skill"}`,
    "",
    "Produces a sample result.",
    "",
    body,
    "",
  ].join("\n");
}

/** Builds a skill exactly as the catalog loader does: the store's own `prepareSkillVersion` with its known tools. */
async function skillOf(parts: SkillParts = {}): Promise<CatalogSkill> {
  const files = [
    { path: "SKILL.md", kind: "text" as const, text: skillMd(parts) },
    ...Object.entries(parts.files ?? {}).map(([path, text]) => ({ path, kind: "text" as const, text })),
  ];
  const prepared = await prepareSkillVersion(files, { knownOcwTools: KNOWN_OCW_TOOLS });
  if (!prepared.ok) throw new Error(`test skill refused: ${prepared.reason}`);
  return {
    name: parts.name ?? "sample-skill",
    title: parts.title ?? "Sample skill",
    description: prepared.frontmatter.description,
    semver: prepared.frontmatter.otherKeys.version ?? "",
    manifestSha256: prepared.manifestSha256,
    frontmatter: prepared.frontmatter,
    files: prepared.files,
    findings: prepared.findings,
  };
}

const pack = (p: Partial<CatalogPack>): CatalogPack => ({
  id: "sample-pack",
  title: "Sample pack",
  description: "A sample pack.",
  roles: ["everyone"],
  skills: ["sample-skill"],
  ...p,
});

// ---------------------------------------------------------------- the real catalog

describe("the built-in catalog lint (D-03, D-04)", () => {
  it("every catalog skill in the build passes every rule (catalogSkills)", async () => {
    const catalog = await catalogSkills();
    expect(catalog.skills.size).toBeGreaterThanOrEqual(6);
    const broken: string[] = [];
    for (const skill of catalog.skills.values()) {
      const codes = lintCatalogSkill(skill);
      if (codes.length > 0) broken.push(`${skill.name}: ${codes.join(", ")}`);
    }
    expect(broken, `catalog skills breaking the lint:\n${broken.join("\n")}`).toEqual([]);
  });

  it("the catalog as a whole passes: unique titles, packs of 1-7 unique existing skills with a role", async () => {
    const catalog = await catalogSkills();
    expect(catalog.packs.length).toBeGreaterThanOrEqual(1);
    expect(lintCatalog(catalog)).toEqual([]);
  });

  it("the sample skill the bite cases start from passes, so each bite fires one rule alone", async () => {
    expect(lintCatalogSkill(await skillOf())).toEqual([]);
  });
});

// ---------------------------------------------------------------- each rule bites

describe("each catalog lint rule bites", () => {
  it("an HTML comment is a scanner warning, and any scanner finding fails", async () => {
    const skill = await skillOf({ extra: "<!-- a note for the author -->" });
    expect(skill.findings.map((f) => f.code)).toContain("html_comment");
    expect(lintCatalogSkill(skill)).toEqual(["scan"]);
  });

  it("a URL scheme fails", async () => {
    expect(lintCatalogSkill(await skillOf({ extra: "See https://example.org/guide for more." }))).toEqual([
      "url",
    ]);
    expect(lintCatalogSkill(await skillOf({ extra: "Read file:notes.txt first." }))).toEqual(["url"]);
  });

  it("a slash-prefixed code span or link fails", async () => {
    expect(lintCatalogSkill(await skillOf({ extra: "Check `/robots.txt` first." }))).toEqual(["root_path"]);
    expect(lintCatalogSkill(await skillOf({ extra: "Open [the page](/settings) first." }))).toEqual([
      "root_path",
    ]);
  });

  it("an ocw_ token outside the known tools fails; a known one passes", async () => {
    expect(lintCatalogSkill(await skillOf({ extra: "Call ocw_make_coffee when done." }))).toEqual([
      "unknown_tool",
    ]);
    const known = KNOWN_OCW_TOOLS[0] as string;
    expect(lintCatalogSkill(await skillOf({ extra: `Call ${known} when done.` }))).toEqual([]);
  });

  it("a missing Method section fails the section rule", async () => {
    const sections = sectionsOf({}).filter((s) => s.heading !== "Method");
    expect(lintCatalogSkill(await skillOf({ sections }))).toEqual(["sections"]);
  });

  it("sections out of order, or an unknown section, fail; the optional ones only after Output format", async () => {
    const base = sectionsOf({});
    const swapped = [base[0], base[2], base[1], base[3], base[4]] as typeof base;
    expect(lintCatalogSkill(await skillOf({ sections: swapped }))).toEqual(["sections"]);
    const unknown = [...base, { heading: "Examples", body: "An example." }];
    expect(lintCatalogSkill(await skillOf({ sections: unknown }))).toEqual(["sections"]);
    const early = [base[0], { heading: "Reference files", body: "None." }, ...base.slice(1)] as typeof base;
    expect(lintCatalogSkill(await skillOf({ sections: early }))).toEqual(["sections"]);
    const tail = [
      ...base,
      { heading: "When to involve a professional", body: "Ask an accountant; rules differ by country." },
      { heading: "Reference files", body: "None yet." },
    ];
    expect(lintCatalogSkill(await skillOf({ sections: tail }))).toEqual([]);
  });

  it("a heading inside a fenced block is not a section", async () => {
    const base = sectionsOf({});
    const fenced = base.map((s) =>
      s.heading === "Output format" ? { ...s, body: "```markdown\n## Method\n## Anything\n```" } : s,
    );
    expect(lintCatalogSkill(await skillOf({ sections: fenced }))).toEqual([]);
  });

  it("fewer than five Method steps fails", async () => {
    const sections = sectionsOf({}).map((s) => (s.heading === "Method" ? { ...s, body: steps(4) } : s));
    expect(lintCatalogSkill(await skillOf({ sections }))).toEqual(["method_steps"]);
  });

  it("three Quality checks fail", async () => {
    const sections = sectionsOf({}).map((s) =>
      s.heading === "Quality checks" ? { ...s, body: checks(3) } : s,
    );
    expect(lintCatalogSkill(await skillOf({ sections }))).toEqual(["quality_checks"]);
  });

  it("a 900-byte SKILL.md fails, and so does one over 12,000 bytes or a reference file over 12,000 bytes", async () => {
    const thin = await skillOf({ filler: 3 });
    const size = thin.files.find((f) => f.path === "SKILL.md")?.bytes.length ?? 0;
    expect(size).toBeGreaterThan(800);
    expect(size).toBeLessThan(1000);
    expect(lintCatalogSkill(thin)).toEqual(["size"]);
    expect(lintCatalogSkill(await skillOf({ filler: 115 }))).toEqual(["size"]);
    const big = Array.from({ length: 120 }, () => FILLER).join("\n");
    expect(lintCatalogSkill(await skillOf({ files: { "checklist.md": big } }))).toEqual(["size"]);
  });

  it("a realistic email address fails detectSensitive", async () => {
    const skill = await skillOf({ extra: "Send it to marta.lopez@acme-industrial.com when ready." });
    expect(skill.findings).toEqual([]);
    expect(lintCatalogSkill(skill)).toEqual(["sensitive"]);
  });

  it("a description that is not one sentence of 20 to 300 characters ending with a period fails", async () => {
    expect(lintCatalogSkill(await skillOf({ description: "Too short." }))).toEqual(["description"]);
    expect(lintCatalogSkill(await skillOf({ description: "Writes a sample result for tests only" }))).toEqual(
      ["description"],
    );
    expect(
      lintCatalogSkill(
        await skillOf({ description: "Writes a sample result. Use it for tests only, nothing else." }),
      ),
    ).toEqual(["description"]);
  });

  it("a version that is not a semver fails", async () => {
    expect(lintCatalogSkill(await skillOf({ version: "1.0" }))).toEqual(["version"]);
  });

  it("a title that is empty or over 120 characters fails", async () => {
    expect(lintCatalogSkill(await skillOf({ title: "x".repeat(121) }))).toEqual(["title"]);
  });

  it("a system skill's name, docs, tmp or a name the store refuses fails", async () => {
    for (const name of ["ocw-memory", "docs", "tmp", "bad--name"]) {
      expect(lintCatalogSkill({ ...(await skillOf()), name }), name).toEqual(["name"]);
    }
  });

  it("the catalog rules bite: a duplicate title, a pack of a missing or repeated skill, eight skills, no role", async () => {
    const a = await skillOf();
    const b = { ...(await skillOf()), name: "other-skill" };
    const skills = new Map([
      [a.name, a],
      [b.name, b],
    ]);
    expect(lintCatalog({ skills, packs: [pack({})] })).toEqual(["title_duplicate"]);
    const unique = new Map([
      [a.name, a],
      [b.name, { ...b, title: "Other skill" }],
    ]);
    expect(lintCatalog({ skills: unique, packs: [pack({})] })).toEqual([]);
    expect(lintCatalog({ skills: unique, packs: [pack({ skills: ["missing"] })] })).toEqual(["pack_skills"]);
    expect(lintCatalog({ skills: unique, packs: [pack({ skills: [a.name, a.name] })] })).toEqual([
      "pack_skills",
    ]);
    expect(
      lintCatalog({ skills: unique, packs: [pack({ skills: Array.from({ length: 8 }, () => a.name) })] }),
    ).toEqual(["pack_skills"]);
    expect(lintCatalog({ skills: unique, packs: [pack({ roles: [] })] })).toEqual(["pack_roles"]);
  });
});
