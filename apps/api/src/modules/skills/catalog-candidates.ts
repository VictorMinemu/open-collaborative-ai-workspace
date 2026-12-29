import type { Tx } from "@ocw/db";
import { sql } from "drizzle-orm";
import { listableSkillDescriptions } from "./access";
import { type CatalogPack, catalogSkills } from "./catalog";
import { loadViewerFacts, readableSkills } from "./lists";
import { dismissedFor } from "./suggestions";

/**
 * Phase 07.45-18 (D-24, D-26, D-28; SKP-10): who could use which catalog skill, and a lexical ranking of them for
 * `ocw_skill_find`. Everything here runs in the caller's own tenant transaction as the person (`readableSkills` is
 * `app.skill_access`, the effective set and the dismissals are hers), so nothing she cannot read is ever a candidate.
 *
 * The ranking is pure and deterministic: tokens, a fixed English and Spanish synonym table and integer weights. No model
 * call, no embedding, no network (the tool's prohibition). Nothing here logs or audits the query or any text.
 */

// ---------------------------------------------------------------- tokens

const STOPWORDS: ReadonlySet<string> = new Set([
  // English
  "a",
  "an",
  "the",
  "and",
  "or",
  "for",
  "to",
  "of",
  "in",
  "on",
  "at",
  "by",
  "with",
  "from",
  "my",
  "me",
  "i",
  "im",
  "we",
  "our",
  "you",
  "your",
  "is",
  "am",
  "are",
  "be",
  "do",
  "does",
  "can",
  "could",
  "would",
  "should",
  "help",
  "please",
  "need",
  "want",
  "some",
  "any",
  "this",
  "that",
  "these",
  "those",
  "it",
  "its",
  "as",
  "about",
  "how",
  "what",
  "which",
  "who",
  "run",
  "make",
  "get",
  "use",
  "using",
  "skill",
  "skills",
  "fit",
  "job",
  "work",
  "all",
  "every",
  // Spanish
  "de",
  "del",
  "la",
  "las",
  "el",
  "los",
  "un",
  "una",
  "unos",
  "unas",
  "y",
  "o",
  "para",
  "por",
  "con",
  "en",
  "mi",
  "mis",
  "yo",
  "que",
  "como",
  "al",
  "lo",
  "se",
  "su",
  "sus",
  "es",
  "soy",
  "hago",
  "llevo",
  "quiero",
  "necesito",
  "ayuda",
  "ayudame",
  "sobre",
  "trabajo",
]);

/**
 * Role words so common that they would tie every pack ("manager" is in most packs' roles): ignored on the role side
 * (role hits and the role-hint bonus), still matched in titles and descriptions.
 */
const GENERIC_ROLE_WORDS: ReadonlySet<string> = new Set([
  "manager",
  "lead",
  "head",
  "specialist",
  "analyst",
  "officer",
  "partner",
  "generalist",
  "member",
  "team",
  "department",
  "general",
  "senior",
  "junior",
]);

/** A light plural fold, the same on both sides: "investors" → "investor", "nominas" → "nomina"; "press" stays. */
const stem = (t: string) => (t.length > 3 && t.endsWith("s") && !t.endsWith("ss") ? t.slice(0, -1) : t);

/**
 * Every form a raw token is matched by, the same on both sides: its light plural fold and, for a Spanish plural of a
 * word ending in l, n, r or d, the word without "es" too ("reuniones" → "reunion", "proveedores" → "proveedor"), while
 * the "-e" form English needs stays ("milestones" → "milestone"). The first form is the token's stem.
 */
const formsOf = (raw: string) =>
  raw.length >= 6 && /[lnrd]es$/u.test(raw) ? [stem(raw), raw.slice(0, -2)] : [stem(raw)];

/** The raw words of a text: NFKD, accents stripped, lowercase, split on non-alphanumerics, stopwords dropped. */
function rawWords(text: string): string[] {
  const folded = text
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase();
  return folded.split(/[^a-z0-9]+/u).filter((raw) => raw.length >= 2 && !STOPWORDS.has(raw));
}

/** The tokens of a text: its raw words, each folded to its stem. */
export function searchTokens(text: string): string[] {
  return rawWords(text).map(stem);
}

/**
 * The synonym groups (English and Spanish): any member of a group expands a query to every member, so a word in a
 * title, a pack's roles or a description matches whatever the person called it. The words are folded like a query.
 */
const SYNONYM_GROUPS: readonly (readonly string[])[] = [
  [
    "finance",
    "financial",
    "finanzas",
    "financiero",
    "cfo",
    "accounting",
    "accountant",
    "contable",
    "contabilidad",
    "bookkeeper",
    "bookkeeping",
    "controller",
    "tesoreria",
    "treasury",
  ],
  [
    "people",
    "hr",
    "rrhh",
    "recursos",
    "humanos",
    "personas",
    "recruiter",
    "recruiting",
    "recruitment",
    "reclutamiento",
    "hiring",
    "hire",
    "contratacion",
    "talent",
    "talento",
    "payroll",
    "nomina",
  ],
  ["seo", "search", "posicionamiento", "buscador", "buscadores", "keyword"],
  ["marketing", "mercadotecnia", "cmo", "marca", "brand"],
  ["sales", "ventas", "vendedor", "comercial", "sdr", "bdr", "prospecting", "prospeccion"],
  ["legal", "lawyer", "abogado", "juridico", "counsel", "compliance", "cumplimiento"],
  // Accreditation and certification are compliance, never legal advice; not the English "audit" (an SEO audit).
  [
    "compliance",
    "cumplimiento",
    "acreditacion",
    "accreditation",
    "enac",
    "iso",
    "certificacion",
    "certification",
    "auditoria",
  ],
  ["contract", "contrato"],
  ["support", "soporte", "helpdesk", "atencion"],
  ["customer", "cliente"],
  [
    "operations",
    "operaciones",
    "coo",
    "procurement",
    "compras",
    "purchasing",
    "buyer",
    "pedido",
    "order",
    "purchase",
    // An ERP is the operations' tool here: one mention never brings in the finance pack.
    "erp",
  ],
  ["supplier", "proveedor", "vendor"],
  ["product", "producto"],
  ["engineering", "engineer", "developer", "desarrollador", "programador", "ingenieria", "devops", "sre"],
  ["data", "datos", "analytics", "analitica"],
  ["design", "designer", "diseno", "disenador", "ux"],
  ["project", "proyecto", "pmo"],
  ["assistant", "asistente", "secretary", "secretaria"],
  ["office", "oficina"],
  ["pr", "press", "prensa", "comunicado", "communications", "comunicacion", "comunicaciones"],
  ["media", "medios", "journalist", "periodista"],
  // Not "executive": the catalog's roles use it for an "executive assistant" and an "account executive".
  ["ceo", "founder", "fundador", "director", "directivo", "leadership", "liderazgo"],
  ["strategy", "strategic", "estrategia", "estrategico"],
  ["board", "junta", "consejo"],
  ["investor", "inversor", "inversionista"],
  ["content", "contenido"],
  ["social", "redes", "instagram", "tiktok", "facebook"],
  ["meeting", "reunion", "acta"],
  ["email", "correo", "mail"],
  ["write", "writing", "escribir", "redactar", "redaccion"],
  ["plan", "planning", "planificacion", "planificar"],
  ["report", "informe", "reporte"],
  ["presentation", "presentacion", "slide", "deck"],
  ["summary", "summarize", "resumen", "resumir"],
  ["budget", "presupuesto"],
  ["forecast", "prevision", "proyeccion"],
  ["interview", "entrevista"],
  ["onboarding", "incorporacion", "acogida"],
  ["campaign", "campana"],
  ["release", "lanzamiento", "launch"],
];

/** Each folded group word with its group's words and the group's index ("#3"). */
const SYNONYMS: ReadonlyMap<string, { words: readonly string[]; groups: readonly string[] }> = (() => {
  const map = new Map<string, { words: string[]; groups: string[] }>();
  SYNONYM_GROUPS.forEach((group, i) => {
    const folded = [...new Set(group.flatMap((w) => rawWords(w).flatMap(formsOf)))];
    for (const w of folded) {
      const had = map.get(w) ?? { words: [], groups: [] };
      map.set(w, { words: [...new Set([...had.words, ...folded])], groups: [...had.groups, `#${i}`] });
    }
  });
  return map;
})();

/**
 * One meaning of the person: every token it matches (its forms and their synonym groups), keyed by its synonym groups
 * or, outside any group, by its stem. Words of one group are one meaning ("data and analytics"), and a meaning counts
 * once per field however many of its synonyms the field holds (D-24's weights are per meaning: "marketing" is one role
 * hit on the Marketing pack, not one for each of CMO, marketing and brand).
 */
type Words = ReadonlyMap<string, ReadonlySet<string>>;

/** The person's meanings in a text, each expanded with the synonym groups of its forms; `drop` leaves stems out. */
function wordsOf(text: string, drop?: ReadonlySet<string>): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const raw of rawWords(text)) {
    const forms = formsOf(raw);
    if (drop?.has(forms[0] as string)) continue;
    const groups = [...new Set(forms.flatMap((f) => SYNONYMS.get(f)?.groups ?? []))].sort();
    const key = groups.length > 0 ? groups.join(" ") : (forms[0] as string);
    const word = out.get(key) ?? new Set<string>();
    for (const f of forms) {
      word.add(f);
      for (const s of SYNONYMS.get(f)?.words ?? []) word.add(s);
    }
    out.set(key, word);
  }
  return out;
}

/** Every form of every token of a field (a title, a description, a pack's roles). */
const tokenSet = (text: string) => new Set(rawWords(text).flatMap(formsOf));
const roleSet = (text: string) =>
  new Set(
    rawWords(text)
      .filter((raw) => !GENERIC_ROLE_WORDS.has(stem(raw)))
      .flatMap(formsOf),
  );
/** How many of the person's meanings the field holds (each meaning once). */
const hits = (q: Words, field: ReadonlySet<string>) => {
  let n = 0;
  for (const word of q.values()) {
    for (const t of word) {
      if (field.has(t)) {
        n += 1;
        break;
      }
    }
  }
  return n;
};
/**
 * The tie-break: how many of the field's tokens the person's meanings hold (the synonyms a field lists, so the pack
 * whose roles name CFO, controller and accountant leads the one that names a finance manager once, at the same score).
 */
const density = (q: Words, field: ReadonlySet<string>) => {
  let n = 0;
  for (const t of field) if ([...q.values()].some((word) => word.has(t))) n += 1;
  return n;
};

// ---------------------------------------------------------------- ranking

/** A catalog skill the ranker scores: its catalog name, title, description and the packs listing it. */
export interface RankableSkill {
  skillId: string;
  /** The catalog name (`catalog_key`). */
  name: string;
  title: string;
  description: string;
  /** The build packs listing it, in `packs.json` order. */
  packs: readonly CatalogPack[];
}

export interface RankedSkill extends RankableSkill {
  score: number;
}

export interface RankedPack {
  pack: CatalogPack;
  score: number;
}

/** The ranker's answer: at most five skills, and every pack that scores, best first. */
export interface SkillRanking<S extends RankableSkill = RankableSkill> {
  skills: (S & { score: number })[];
  packs: RankedPack[];
}

const MIN_SCORE = 2;
const RESULTS_MAX = 5;

/** What a pack offers to the role side: its title and its roles, generic role words left out. */
const packRoleTokens = (p: CatalogPack) => roleSet(`${p.title} ${p.roles.join(" ")}`);

/**
 * D-24 (RESEARCH "Lexical scoring"): score = 3 × title hits + 2 × pack role hits + 1 × description hits, + 2 when the
 * role hint matches one of the item's pack roles, where a field's hits are the person's meanings it holds (a word or
 * one of its synonyms, each meaning once); items under 2 are dropped; ties go to the denser match (`density`), then to
 * the earlier pack in `packs.json`, then to the name. A skill's title side is its title and its name; its role side is every pack listing
 * it. A pack is scored the same way over its own title, roles and description, against the query and the role hint
 * together. At most five skills; packs are all returned (the caller picks). Pure: the same input, the same answer.
 */
export function rankSkillCandidates<S extends RankableSkill>(
  input: { query: string; roleHint?: string | undefined },
  candidates: readonly S[],
  packs: readonly CatalogPack[],
): SkillRanking<S> {
  const q = wordsOf(input.query);
  const hint = input.roleHint?.trim()
    ? wordsOf(input.roleHint, GENERIC_ROLE_WORDS)
    : new Map<string, Set<string>>();
  const both: Words = new Map([...q, ...hint]);
  const order = new Map(packs.map((p, i) => [p.id, i]));
  const orderOf = (ps: readonly CatalogPack[]) =>
    Math.min(packs.length, ...ps.map((p) => order.get(p.id) ?? packs.length));
  const hintMatches = (ps: readonly CatalogPack[]) =>
    hint.size > 0 && ps.some((p) => hits(hint, roleSet(p.roles.join(" "))) > 0);

  const skills = candidates
    .map((c) => {
      const title = tokenSet(`${c.title} ${c.name.replace(/-/gu, " ")}`);
      const roles = new Set(c.packs.flatMap((p) => [...packRoleTokens(p)]));
      const description = tokenSet(c.description);
      const score =
        3 * hits(q, title) + 2 * hits(q, roles) + hits(q, description) + (hintMatches(c.packs) ? 2 : 0);
      const dense = 3 * density(q, title) + 2 * density(q, roles) + density(q, description);
      return { ...c, score, dense, order: orderOf(c.packs) };
    })
    .filter((c) => c.score >= MIN_SCORE)
    .sort((a, b) => b.score - a.score || b.dense - a.dense || a.order - b.order || cmp(a.name, b.name))
    .slice(0, RESULTS_MAX)
    .map(({ order: _order, dense: _dense, ...c }) => c as S & { score: number });

  const ranked = packs
    .map((p, i) => {
      const [title, roles, description] = [
        tokenSet(p.title),
        roleSet(p.roles.join(" ")),
        tokenSet(p.description),
      ];
      return {
        pack: p,
        i,
        score:
          3 * hits(both, title) +
          2 * hits(both, roles) +
          hits(both, description) +
          (hintMatches([p]) ? 2 : 0),
        dense: 3 * density(both, title) + 2 * density(both, roles) + density(both, description),
      };
    })
    .filter((p) => p.score >= MIN_SCORE)
    .sort((a, b) => b.score - a.score || b.dense - a.dense || a.i - b.i)
    .map(({ pack, score }) => ({ pack, score }));

  return { skills, packs: ranked };
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

// ---------------------------------------------------------------- candidates

/** A catalog skill the person could be offered. */
export type CatalogCandidate = RankableSkill;

export interface CatalogCandidates {
  /** Active catalog rows she reads, minus her effective set, her dismissals and unlistable descriptions. */
  skills: CatalogCandidate[];
  /**
   * The build packs she could still install something from (not dismissed, at least one readable active row neither in
   * use nor replaced by her own same-name skill: `suggestionStates`' "installed" rule), in `packs.json` order.
   */
  packs: CatalogPack[];
  /** Every build pack, in `packs.json` order (the ranker's tie order). */
  allPacks: readonly CatalogPack[];
  /** Her dismissed pack ids (D-26). */
  dismissedPackKeys: ReadonlySet<string>;
}

/**
 * D-24, D-26: the catalog skills `userId` could be offered, in her own tenant transaction: active catalog rows she
 * reads (`readableSkills`, `catalog_key` set and known to this build), minus every skill in her effective set or her own
 * installs (by id, and by name: a same-name winner of hers makes the catalog one useless), minus the skills she put
 * aside, minus rows whose stable description is not listable on her turn. Before the organization's first sync there
 * are no rows, so nothing.
 */
export async function findCatalogCandidates(tx: Tx, p: { userId: string }): Promise<CatalogCandidates> {
  const catalog = await catalogSkills();
  const rows = (
    await readableSkills(tx, p.userId, sql`s.state = 'active' and s.catalog_key is not null`)
  ).filter((b) => b.catalogKey !== null && catalog.skills.has(b.catalogKey));
  const dismissed = await dismissedFor(tx, p);
  const empty = { allPacks: catalog.packs, dismissedPackKeys: dismissed.packKeys };
  if (rows.length === 0) return { skills: [], packs: [], ...empty };

  const facts = await loadViewerFacts(tx, p.userId);
  const inUse = (id: string) => facts.installs.has(id) || facts.effective.has(id);
  const effectiveNames = new Set([...facts.effective.values()].map((e) => e.name));
  const ownNames = new Set([...facts.effective.values()].filter((e) => !e.catalog).map((e) => e.name));
  const versions = rows.flatMap((b) => (b.stableVersionId ? [b.stableVersionId] : []));
  const listable = await listableSkillDescriptions(tx, { versionIds: versions, userId: p.userId });

  const skills: CatalogCandidate[] = [];
  for (const b of rows) {
    const name = b.catalogKey as string;
    if (inUse(b.id) || effectiveNames.has(b.name) || effectiveNames.has(name)) continue;
    if (dismissed.skillIds.has(b.id)) continue;
    if (!b.stableVersionId || !listable.has(b.stableVersionId)) continue;
    skills.push({
      skillId: b.id,
      name,
      title: b.title || name,
      description: b.description,
      packs: catalog.packsOf(name),
    });
  }

  const room = new Set(
    rows.filter((b) => !inUse(b.id) && !ownNames.has(b.name)).map((b) => b.catalogKey as string),
  );
  const packs = catalog.packs.filter(
    (pk) => !dismissed.packKeys.has(pk.id) && pk.skills.some((name) => room.has(name)),
  );
  return { skills, packs, ...empty };
}
