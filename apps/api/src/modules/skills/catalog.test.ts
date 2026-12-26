import { detectSensitive, prepareSkillVersion, SkillSemver, StoreSkillName } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import {
  type Catalog,
  type CatalogPack,
  type CatalogSkill,
  catalogSkills,
  SYSTEM_SKILL_NAMES,
} from "./catalog";
import { KNOWN_OCW_TOOLS } from "./drafts";
import { KNOWN_TOOLS, rootPaths, toolNamesIn } from "./drift-rules";

/**
 * Phase 07.45 (D-03, D-04): the catalog lint. Every skill the build ships must be safe (zero scanner findings of either
 * severity, nothing `detectSensitive` reports, no URL scheme, no root-relative path, no unknown `ocw_` token) and have
 * the D-03 shape (the five sections in order, enough method steps and quality checks, a one-sentence description, a
 * semver, a sane size). The lint answers rule codes only; a failure names the skill and the codes, never file text.
 *
 * The command every content plan runs: `pnpm exec vitest run --project unit apps/api/src/modules/skills/catalog.test.ts`.
 */

/** The rule codes, in the order a skill reports them. */
const LINT_CODES = [
  "scan",
  "sensitive",
  "name",
  "frontmatter",
  "title",
  "description",
  "version",
  "size",
  "sections",
  "method_steps",
  "quality_checks",
  "url",
  "root_path",
  "unknown_tool",
] as const;
type LintCode = (typeof LINT_CODES)[number];

/** The D-03 sections, in order; the optional ones may follow Output format, in this order. */
const REQUIRED_SECTIONS = ["When to use", "Inputs to ask for", "Method", "Quality checks", "Output format"];
const OPTIONAL_SECTIONS = ["When to involve a professional", "Reference files"];
const RESERVED_NAMES = new Set<string>(["docs", "tmp", ...SYSTEM_SKILL_NAMES]);
const MIN_STEPS = 5;
const MIN_CHECKS = 5;
const SKILL_MD_MIN_BYTES = 2_000;
const FILE_MAX_BYTES = 12_000;
const TITLE_MAX = 120;
const URL_SCHEME = /https?:\/\/|file:|mailto:/i;
/** Only `name`, `description` and `version` (D-03): the store's optional keys are never set. */
const FRONTMATTER_KEYS = ["version"];

/** The lines of a Markdown text outside fenced blocks (fence lines included in the cut). */
function outsideFences(markdown: string): string[] {
  const out: string[] = [];
  let fence: { char: string; length: number } | null = null;
  for (const line of markdown.split("\n")) {
    const open = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      const marker = open?.[1];
      if (marker && marker[0] === fence.char && marker.length >= fence.length && line.trim() === marker)
        fence = null;
      continue;
    }
    if (open?.[1]) {
      fence = { char: open[1][0] as string, length: open[1].length };
      continue;
    }
    out.push(line);
  }
  return out;
}

/** `##` sections of a `SKILL.md`, in order, with their lines (fenced blocks cut). */
function sectionsIn(markdown: string): { heading: string; lines: string[] }[] {
  const sections: { heading: string; lines: string[] }[] = [];
  for (const line of outsideFences(markdown)) {
    const heading = /^## (.+?)\s*$/.exec(line)?.[1];
    if (heading !== undefined) sections.push({ heading, lines: [] });
    else sections.at(-1)?.lines.push(line);
  }
  return sections;
}

function sectionsInOrder(headings: readonly string[]): boolean {
  if (REQUIRED_SECTIONS.some((h, i) => headings[i] !== h)) return false;
  let next = 0;
  for (const h of headings.slice(REQUIRED_SECTIONS.length)) {
    const at = OPTIONAL_SECTIONS.indexOf(h, next);
    if (at === -1) return false;
    next = at + 1;
  }
  return true;
}

/** One sentence: 20-300 characters, ending with a period, no sentence break inside. */
function oneSentence(description: string): boolean {
  const text = description.trim();
  if (text.length < 20 || text.length > 300 || !text.endsWith(".")) return false;
  return !/[.!?]\s+\p{Lu}/u.test(text.slice(0, -1));
}

/** One skill's broken rules, as codes (empty = shippable). Never returns any of the skill's text. */
function lintCatalogSkill(skill: CatalogSkill): LintCode[] {
  const broken = new Set<LintCode>();
  if (skill.findings.length > 0) broken.add("scan");

  const fm = skill.frontmatter;
  if (
    !StoreSkillName.safeParse(skill.name).success ||
    RESERVED_NAMES.has(skill.name) ||
    fm.name !== skill.name
  ) {
    broken.add("name");
  }
  const otherKeys = Object.keys(fm.otherKeys).sort();
  if (
    fm.license !== undefined ||
    fm.compatibility !== undefined ||
    fm.metadata !== undefined ||
    fm.allowedTools !== undefined ||
    otherKeys.join(",") !== FRONTMATTER_KEYS.join(",")
  ) {
    broken.add("frontmatter");
  }
  const title = skill.title.trim();
  if (title.length < 1 || title.length > TITLE_MAX || title !== skill.title) broken.add("title");
  if (!oneSentence(skill.description)) broken.add("description");
  if (!SkillSemver.safeParse(skill.semver).success) broken.add("version");

  const main = skill.files.find((f) => f.path === "SKILL.md");
  for (const file of skill.files) {
    const bytes = file.bytes.length;
    if (bytes > FILE_MAX_BYTES || (file === main && bytes < SKILL_MD_MIN_BYTES)) broken.add("size");
    const text = file.text;
    if (text === undefined) continue;
    if (detectSensitive(text).findings.length > 0) broken.add("sensitive");
    if (URL_SCHEME.test(text)) broken.add("url");
    if (rootPaths(text).length > 0) broken.add("root_path");
    if (toolNamesIn(text).some((tool) => !KNOWN_TOOLS.has(tool))) broken.add("unknown_tool");
  }

  const sections = sectionsIn(main?.text ?? "");
  if (!sectionsInOrder(sections.map((s) => s.heading))) broken.add("sections");
  const method = sections.find((s) => s.heading === "Method");
  if (method && method.lines.filter((l) => /^\d+\.\s/.test(l)).length < MIN_STEPS) broken.add("method_steps");
  const quality = sections.find((s) => s.heading === "Quality checks");
  if (quality && quality.lines.filter((l) => l.startsWith("- [ ] ")).length < MIN_CHECKS) {
    broken.add("quality_checks");
  }
  return LINT_CODES.filter((code) => broken.has(code));
}

/** The packs whose every skill must say when to involve a professional (D-04; CATALOG §1). */
const PROFESSIONAL_PACKS = new Set(["finance-accounting", "legal-compliance"]);
/** Skills outside those packs that must say it too (the two HR skills of `people-hr`). */
const PROFESSIONAL_SKILLS = new Set(["performance-review", "employee-onboarding"]);
const PROFESSIONAL_SECTION = "When to involve a professional";

/**
 * The catalog-wide rules: unique titles; packs of 1-7 unique, existing skills with at least one role; every skill in at
 * least one pack; the professional section in every finance and legal skill and the two HR skills.
 */
function lintCatalog(catalog: Pick<Catalog, "skills" | "packs">): string[] {
  const broken = new Set<string>();
  const inPack = new Set(catalog.packs.flatMap((p) => p.skills));
  const professional = new Set(PROFESSIONAL_SKILLS);
  for (const p of catalog.packs) {
    if (PROFESSIONAL_PACKS.has(p.id)) for (const name of p.skills) professional.add(name);
  }
  for (const skill of catalog.skills.values()) {
    if (!inPack.has(skill.name)) broken.add("skill_no_pack");
    if (professional.has(skill.name)) {
      const main = skill.files.find((f) => f.path === "SKILL.md")?.text ?? "";
      if (!sectionsIn(main).some((s) => s.heading === PROFESSIONAL_SECTION)) {
        broken.add("professional_section");
      }
    }
  }
  const titles = new Set<string>();
  for (const skill of catalog.skills.values()) {
    const key = skill.title.trim().toLowerCase();
    if (titles.has(key)) broken.add("title_duplicate");
    titles.add(key);
  }
  const packIds = new Set<string>();
  for (const p of catalog.packs) {
    if (packIds.has(p.id)) broken.add("pack_id_duplicate");
    packIds.add(p.id);
    const unique = new Set(p.skills);
    if (
      p.skills.length < 1 ||
      p.skills.length > 7 ||
      unique.size !== p.skills.length ||
      p.skills.some((name) => !catalog.skills.has(name))
    ) {
      broken.add("pack_skills");
    }
    if (p.roles.length < 1) broken.add("pack_roles");
  }
  return [...broken];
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

/** CATALOG §1, in display order. */
const CATALOG_PACK_IDS = [
  "everyday-work",
  "leadership-strategy",
  "finance-accounting",
  "marketing",
  "content-social",
  "seo-web",
  "performance-marketing",
  "sales",
  "customer-success-support",
  "people-hr",
  "legal-compliance",
  "operations-procurement",
  "product",
  "engineering-it",
  "data-analytics",
  "design",
  "projects-pmo",
  "executive-assistant-office",
  "communications-pr",
];

/** The six shared memberships of CATALOG §1, each with its packs in display order. */
const SHARED_SKILLS: Record<string, string[]> = {
  "meeting-agenda": ["projects-pmo", "executive-assistant-office"],
  "meeting-notes": ["everyday-work", "executive-assistant-office"],
  "clear-writing": ["everyday-work", "communications-pr"],
  "landing-page-cro": ["seo-web", "performance-marketing"],
  "research-synthesis": ["product", "design"],
  "risk-register": ["operations-procurement", "projects-pmo"],
};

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

  it("ships the 19 packs of CATALOG §1 in order, each of 4 to 7 skills with a role, shared skills in both packs", async () => {
    const catalog = await catalogSkills();
    expect(catalog.packs.map((p) => p.id)).toEqual(CATALOG_PACK_IDS);
    for (const p of catalog.packs) {
      expect(p.skills.length, p.id).toBeGreaterThanOrEqual(4);
      expect(p.skills.length, p.id).toBeLessThanOrEqual(7);
      expect(p.roles.length, p.id).toBeGreaterThanOrEqual(1);
    }
    expect(catalog.packs.reduce((n, p) => n + p.skills.length, 0)).toBe(catalog.skills.size + 6);
    for (const [name, packs] of Object.entries(SHARED_SKILLS)) {
      expect(
        catalog.packsOf(name).map((p) => p.id),
        name,
      ).toEqual(packs);
    }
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
    const known = [...KNOWN_TOOLS].sort()[0] as string;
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
    const both = pack({ skills: [a.name, b.name] });
    expect(lintCatalog({ skills, packs: [both] })).toEqual(["title_duplicate"]);
    const unique = new Map([
      [a.name, a],
      [b.name, { ...b, title: "Other skill" }],
    ]);
    expect(lintCatalog({ skills: unique, packs: [both] })).toEqual([]);
    const bad = (p: Partial<CatalogPack>) =>
      lintCatalog({ skills: unique, packs: [both, pack({ id: "bad", ...p })] });
    expect(bad({ skills: ["missing"] })).toEqual(["pack_skills"]);
    expect(bad({ skills: [a.name, a.name] })).toEqual(["pack_skills"]);
    expect(bad({ skills: Array.from({ length: 8 }, () => a.name) })).toEqual(["pack_skills"]);
    expect(bad({ roles: [] })).toEqual(["pack_roles"]);
  });

  it("a catalog skill in no pack fails the coverage rule", async () => {
    const a = await skillOf();
    const b = { ...(await skillOf()), name: "other-skill", title: "Other skill" };
    const skills = new Map([
      [a.name, a],
      [b.name, b],
    ]);
    expect(lintCatalog({ skills, packs: [pack({})] })).toEqual(["skill_no_pack"]);
    expect(lintCatalog({ skills, packs: [pack({}), pack({ id: "other", skills: [b.name] })] })).toEqual([]);
  });

  it("a finance or legal skill, performance-review or employee-onboarding without the professional section fails", async () => {
    const tail = [
      ...sectionsOf({}),
      { heading: PROFESSIONAL_SECTION, body: "Ask an accountant or a lawyer; rules differ by country." },
    ];
    const bare = await skillOf();
    const withSection = await skillOf({ sections: tail });
    const single = (skill: CatalogSkill, p: CatalogPack) =>
      lintCatalog({ skills: new Map([[skill.name, skill]]), packs: [p] });
    for (const id of ["finance-accounting", "legal-compliance"]) {
      expect(single(bare, pack({ id })), id).toEqual(["professional_section"]);
      expect(single(withSection, pack({ id })), id).toEqual([]);
    }
    for (const name of ["performance-review", "employee-onboarding"]) {
      const hr = { ...bare, name };
      expect(single(hr, pack({ id: "people-hr", skills: [name] })), name).toEqual(["professional_section"]);
      expect(single({ ...withSection, name }, pack({ id: "people-hr", skills: [name] })), name).toEqual([]);
    }
    expect(single(bare, pack({ id: "people-hr" }))).toEqual([]);
    const fenced = sectionsOf({}).map((s) =>
      s.heading === "Output format"
        ? { ...s, body: `\`\`\`markdown\n## ${PROFESSIONAL_SECTION}\n\`\`\`` }
        : s,
    );
    expect(single(await skillOf({ sections: fenced }), pack({ id: "legal-compliance" }))).toEqual([
      "professional_section",
    ]);
  });
});
