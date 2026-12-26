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

/** The raw tokens of a text: NFKD, accents stripped, lowercase, split on non-alphanumerics, stopwords dropped. */
export function searchTokens(text: string): string[] {
  const folded = text
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase();
  const out: string[] = [];
  for (const raw of folded.split(/[^a-z0-9]+/u)) {
    if (raw.length < 2 || STOPWORDS.has(raw)) continue;
    out.push(stem(raw));
  }
  return out;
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
  ["contract", "contrato"],
  ["support", "soporte", "helpdesk", "atencion"],
  ["customer", "cliente"],
  ["operations", "operaciones", "coo", "procurement", "compras", "purchasing", "buyer"],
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
  ["ceo", "founder", "fundador", "executive", "ejecutivo", "director", "directivo"],
  ["strategy", "strategic", "estrategia", "estrategico"],
  ["board", "junta", "consejo"],
  ["investor", "inversor", "inversionista"],
  ["content", "contenido"],
  ["social", "redes"],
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

const SYNONYMS: ReadonlyMap<string, readonly string[]> = (() => {
  const map = new Map<string, string[]>();
  for (const group of SYNONYM_GROUPS) {
    const folded = [...new Set(group.flatMap((w) => searchTokens(w)))];
    for (const w of folded) map.set(w, [...new Set([...(map.get(w) ?? []), ...folded])]);
  }
  return map;
})();

/** The tokens of a text expanded with every synonym group one of them belongs to. */
function expanded(text: string): Set<string> {
  const out = new Set<string>();
  for (const t of searchTokens(text)) {
    out.add(t);
    for (const s of SYNONYMS.get(t) ?? []) out.add(s);
  }
  return out;
}

const tokenSet = (text: string) => new Set(searchTokens(text));
const roleSet = (text: string) => new Set(searchTokens(text).filter((t) => !GENERIC_ROLE_WORDS.has(t)));
const hits = (q: ReadonlySet<string>, field: ReadonlySet<string>) => {
  let n = 0;
  for (const t of field) if (q.has(t)) n += 1;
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
 * role hint matches one of the item's pack roles; items under 2 are dropped; ties go to the earlier pack in
 * `packs.json`, then to the name. A skill's title side is its title and its name; its role side is every pack listing
 * it. A pack is scored the same way over its own title, roles and description, against the query and the role hint
 * together. At most five skills; packs are all returned (the caller picks). Pure: the same input, the same answer.
 */
export function rankSkillCandidates<S extends RankableSkill>(
  input: { query: string; roleHint?: string | undefined },
  candidates: readonly S[],
  packs: readonly CatalogPack[],
): SkillRanking<S> {
  const q = expanded(input.query);
  const hint = input.roleHint?.trim() ? expanded(input.roleHint) : new Set<string>();
  for (const t of GENERIC_ROLE_WORDS) hint.delete(t);
  const both = new Set([...q, ...hint]);
  const order = new Map(packs.map((p, i) => [p.id, i]));
  const orderOf = (ps: readonly CatalogPack[]) =>
    Math.min(packs.length, ...ps.map((p) => order.get(p.id) ?? packs.length));
  const hintMatches = (ps: readonly CatalogPack[]) =>
    hint.size > 0 && ps.some((p) => hits(hint, roleSet(p.roles.join(" "))) > 0);

  const skills = candidates
    .map((c) => {
      const title = tokenSet(`${c.title} ${c.name.replace(/-/gu, " ")}`);
      const roles = new Set(c.packs.flatMap((p) => [...packRoleTokens(p)]));
      const score =
        3 * hits(q, title) +
        2 * hits(q, roles) +
        hits(q, tokenSet(c.description)) +
        (hintMatches(c.packs) ? 2 : 0);
      return { ...c, score, order: orderOf(c.packs) };
    })
    .filter((c) => c.score >= MIN_SCORE)
    .sort((a, b) => b.score - a.score || a.order - b.order || cmp(a.name, b.name))
    .slice(0, RESULTS_MAX)
    .map(({ order: _order, ...c }) => c as S & { score: number });

  const ranked = packs
    .map((p, i) => ({
      pack: p,
      i,
      score:
        3 * hits(both, tokenSet(p.title)) +
        2 * hits(both, roleSet(p.roles.join(" "))) +
        hits(both, tokenSet(p.description)) +
        (hintMatches([p]) ? 2 : 0),
    }))
    .filter((p) => p.score >= MIN_SCORE)
    .sort((a, b) => b.score - a.score || a.i - b.i)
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
