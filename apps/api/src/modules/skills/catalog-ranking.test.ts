import { beforeAll, describe, expect, it } from "vitest";
import { type Catalog, catalogSkills } from "./catalog";
import { type RankableSkill, rankSkillCandidates } from "./catalog-candidates";

/**
 * The lexical ranker behind `ocw_skill_find` on the catalog this build ships (07.45 D-24), with the words of a real
 * onboarding (2026-12-28: a manufacturing and projects company that tracks projects and orders, mails from Outlook,
 * markets on Instagram). Two defects there: one word of the person counted once per synonym the field held, so a single
 * incidental word outranked the person's job; and Spanish plurals in -es never met their synonym group.
 */

let catalog: Catalog;
let candidates: RankableSkill[];

beforeAll(async () => {
  catalog = await catalogSkills();
  candidates = [...catalog.skills.values()].map((s, i) => ({
    skillId: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
    name: s.name,
    title: s.title,
    description: s.description,
    packs: catalog.packsOf(s.name),
  }));
});

const rank = (query: string, roleHint?: string) =>
  rankSkillCandidates({ query, roleHint }, candidates, catalog.packs);
const names = (query: string) => rank(query).skills.map((s) => s.name);

/** D-24's weights for one word in every field: 3 (title) + 2 (pack roles) + 1 (description). */
const ONE_WORD_MAX = 3 + 2 + 1;

describe("one word of the person counts once per field", () => {
  it.each(["finanzas", "marketing", "operations", "proyectos", "rrhh", "ventas", "legal", "cfo"])(
    '"%s" alone scores no skill or pack above 3 + 2 + 1',
    (word) => {
      const r = rank(word);
      expect(r.skills.length + r.packs.length).toBeGreaterThan(0);
      expect(Math.max(0, ...r.skills.map((s) => s.score))).toBeLessThanOrEqual(ONE_WORD_MAX);
      expect(Math.max(0, ...r.packs.map((p) => p.score))).toBeLessThanOrEqual(ONE_WORD_MAX);
    },
  );

  it("the profile's role hint ranks its own job's pack no lower than a pack named by one incidental word", () => {
    const r = rank(
      "skills for my role",
      "Project lead at a manufacturing company: I keep workers up to date with projects and orders, plan projects, track project risks, and do some operations",
    );
    const at = (id: string) => r.packs.findIndex((p) => p.pack.id === id);
    expect(at("projects-pmo")).toBeGreaterThanOrEqual(0);
    expect(at("projects-pmo")).toBeLessThan(at("operations-procurement"));
  });

  it("a mixed profile query keeps a project skill among the results beside the marketing ones", () => {
    const shown = rank("project management, order tracking, email, Instagram marketing").skills;
    expect(shown.some((s) => s.packs.some((p) => p.id === "projects-pmo"))).toBe(true);
    expect(shown.some((s) => s.packs.some((p) => p.id === "marketing"))).toBe(true);
  });

  it.each([
    ["Dashboard design", "dashboard-design"],
    ["Technical design", "technical-design"],
    ["A/B test design", "ab-test-design"],
    ["Inventory planning", "inventory-planning"],
    ["account executive", "account-research"],
  ])('a skill\'s own words beat a pack that lists many synonyms: "%s" finds %s first', (query, skill) => {
    expect(names(query)[0]).toBe(skill);
  });

  it.each([
    ["Performance marketing", "performance-marketing"],
    ["analytics engineer", "data-analytics"],
    ["brand designer", "design"],
  ])('"%s" ranks the %s pack first', (query, pack) => {
    expect(rank(query).packs[0]?.pack.id).toBe(pack);
  });

  it("two words of one synonym group are one meaning, and the denser field breaks the tie", () => {
    expect(names("Data & analytics")[0]).toBe("data-quality-check");
    expect(rank("Data & analytics").packs[0]?.pack.id).toBe("data-analytics");
  });

  it.each(["CEO", "founder", "director", "soy el CEO"])(
    '"%s" ranks Leadership & strategy first and never the executive assistant pack',
    (query) => {
      const r = rank(query);
      expect(r.packs[0]?.pack.id).toBe("leadership-strategy");
      expect(r.packs.map((p) => p.pack.id)).not.toContain("executive-assistant-office");
    },
  );
});

describe("Spanish plurals meet their synonym group", () => {
  it('"notas de reuniones" finds meeting-notes first, like "meeting notes"', () => {
    expect(names("meeting notes")[0]).toBe("meeting-notes");
    expect(names("notas de reuniones")[0]).toBe("meeting-notes");
  });

  it('the singular "notas de la reunión" finds it too', () => {
    expect(names("notas de la reunión")[0]).toBe("meeting-notes");
  });

  it('"presentaciones" finds presentation-outline first', () => {
    expect(names("presentaciones")[0]).toBe("presentation-outline");
  });

  it('"evaluar proveedores" finds vendor-evaluation first', () => {
    expect(names("evaluar proveedores")[0]).toBe("vendor-evaluation");
  });

  it('English plurals still meet their singular: "milestone" finds project-charter, "score" finds vendor-evaluation', () => {
    expect(names("project milestone")).toContain("project-charter");
    expect(names("vendor score")[0]).toBe("vendor-evaluation");
  });
});

describe("the onboarding profile's own vocabulary", () => {
  const packIds = (query: string) => rank(query).packs.map((p) => p.pack.id);
  const opsSkills = () => catalog.pack("operations-procurement")?.skills ?? [];

  it.each(["pedidos", "seguimiento de pedidos", "purchase orders", "orders"])(
    '"%s" ranks Operations & procurement first, with one of its skills first',
    (query) => {
      expect(packIds(query)[0]).toBe("operations-procurement");
      expect(opsSkills()).toContain(names(query)[0]);
    },
  );

  it.each(["ERP", "ERP interno"])(
    '"%s" ranks Operations & procurement first, and one ERP never brings in Finance & accounting',
    (query) => {
      expect(packIds(query)[0]).toBe("operations-procurement");
      expect(packIds(query)).not.toContain("finance-accounting");
    },
  );

  it("a profile of projects, orders and an ERP offers Operations and Projects, never Finance", () => {
    const r = rank(
      "skills for my role",
      "Llevo proyectos y pedidos en una empresa de fabricación, con un ERP interno",
    );
    expect(
      r.packs
        .slice(0, 2)
        .map((p) => p.pack.id)
        .sort(),
    ).toEqual(["operations-procurement", "projects-pmo"]);
    expect(r.packs.map((p) => p.pack.id)).not.toContain("finance-accounting");
  });

  // ADR-0167 added social-account (using the person's own Instagram, Facebook… account), which names those networks
  // in its description: either of the two Content & social skills may come first, and both lead the list.
  it.each(["Instagram", "redes sociales", "social media", "posts de Instagram"])(
    '"%s" ranks Content & social first and its social skills first',
    (query) => {
      expect(packIds(query)[0]).toBe("content-social");
      expect(names(query).slice(0, 2).sort()).toEqual(["social-account", "social-posts"]);
    },
  );

  it('"marketing en Instagram" offers Content & social beside Marketing', () => {
    expect(packIds("marketing en Instagram").slice(0, 2).sort()).toEqual(["content-social", "marketing"]);
  });

  it.each(["acreditación ENAC", "ISO 9001", "auditoría de calidad", "certificación ISO"])(
    '"%s" finds compliance-checklist first in Legal & compliance',
    (query) => {
      expect(names(query)[0]).toBe("compliance-checklist");
      expect(packIds(query)[0]).toBe("legal-compliance");
    },
  );

  it.each([
    ["SEO audit", "seo-audit"],
    ["data quality", "data-quality-check"],
    ["calidad de datos", "data-quality-check"],
    ["Design handoff", "design-handoff"],
    ["Inventory planning", "inventory-planning"],
  ])('the words those meanings share keep their own skill: "%s" finds %s first', (query, skill) => {
    expect(names(query)[0]).toBe(skill);
  });
});
