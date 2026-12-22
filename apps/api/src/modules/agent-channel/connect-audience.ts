import {
  type ConnectAudienceLine,
  type ConnectAudienceWords,
  type ConnectLanguage,
  type ConnectorAccountAudience,
  type ConnectorAccountAudienceView,
  FORMER_MEMBER_NAME,
  FORMER_TEAM_NAME,
} from "@ocw/contracts";
import { agents, orgMembers, orgUnits, type Tx, tenantOf, unitMemberships } from "@ocw/db";
import { and, asc, eq, inArray, isNull, type SQL, sql } from "drizzle-orm";
import { mayConfigureBotAccount } from "../connectors";
import { orgResource, type PermissionService } from "../organization";
import { emptyConnectNames, namedLineOf } from "./connect-view";

/**
 * Phase 07.41 (D-02, R-05, R-06; CC-11, CC-12; T-07.41-13-02): the one name-to-id resolver of the connect path, shared
 * by `ocw_connections` (07.41-13) and `ocw_connect`'s audience station (07.41-18). The model sends words ("Soporte",
 * "Ben Ortega"); this file turns them into a 07.40 `ConnectorAccountAudience` by stable ids, or says which word was
 * ambiguous or unknown. Nothing here decides a right: the caller runs 07.40's audience decision on the result.
 *
 * Every lookup runs in the caller's tenant transaction as the asker, so RLS bounds it to the units and members the
 * asker can read in their own organization (and the organization filter is explicit too): a name of another
 * organization never resolves. Names are compared NFKC-normalised, case-insensitively, inner whitespace collapsed, and
 * exactly (no prefix or fuzzy match). Team words match departments and teams; people words match the display names of
 * the organization's active members.
 */

/** One candidate of an ambiguous word: its stable id (server-side only), its name and what tells it apart. */
export interface AudienceCandidate {
  id: string;
  name: string;
  /** A unit's parent name; a person's first team (alphabetically); null when there is nothing to add. */
  detail: string | null;
}

/** The kinds of names a word can be (07.41-25: `bots`, one bot's fixed account). */
export type AudienceNameKind = "teams" | "people" | "bots";

export type AudienceWordsResolution =
  | { audience: ConnectorAccountAudience }
  | { ambiguous: { kind: AudienceNameKind; word: string; candidates: AudienceCandidate[] } }
  | { unknown: { kind: AudienceNameKind; word: string } };

/** How a word and a name are compared: NFKC, lowercase, inner whitespace collapsed, trimmed. */
export function audienceKeyOf(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
}

/** The same normalisation in SQL, for an exact match on the indexed side. */
const keySql = (
  column:
    | SQL
    | typeof orgUnits.name
    | typeof orgMembers.displayName
    | typeof agents.name
    | typeof agents.username,
) => sql`btrim(regexp_replace(lower(normalize(${column}, NFKC)), '\\s+', ' ', 'g'))`;

const keysArray = (keys: readonly string[]) =>
  sql`array[${sql.join(
    keys.map((k) => sql`${k}`),
    sql`, `,
  )}]::text[]`;

/** The units named as `keys` (departments and teams), with their parent's name. */
async function unitsNamed(tx: Tx, keys: readonly string[]) {
  const { organizationId } = tenantOf(tx);
  const parents = sql`(select p.name from app.org_units p where p.organization_id = ${orgUnits.organizationId} and p.id = ${orgUnits.parentId})`;
  const rows = await tx
    .select({
      id: orgUnits.id,
      name: orgUnits.name,
      key: sql<string>`${keySql(orgUnits.name)}`,
      parent: sql<string | null>`${parents}`,
    })
    .from(orgUnits)
    .where(
      and(
        eq(orgUnits.organizationId, organizationId),
        inArray(orgUnits.kind, ["department", "team"]),
        sql`${keySql(orgUnits.name)} = any(${keysArray(keys)})`,
      ),
    )
    .orderBy(asc(orgUnits.name), asc(orgUnits.id));
  return rows.map((r) => ({ id: r.id, name: r.name, key: r.key, detail: r.parent ?? null }));
}

/** The active members named as `keys`, with their first team's name (alphabetically) as the detail. */
async function membersNamed(tx: Tx, keys: readonly string[]) {
  const { organizationId } = tenantOf(tx);
  const rows = await tx
    .select({
      id: orgMembers.userId,
      name: orgMembers.displayName,
      key: sql<string>`${keySql(orgMembers.displayName)}`,
    })
    .from(orgMembers)
    .where(
      and(
        eq(orgMembers.organizationId, organizationId),
        isNull(orgMembers.deactivatedAt),
        sql`${keySql(orgMembers.displayName)} = any(${keysArray(keys)})`,
      ),
    )
    .orderBy(asc(orgMembers.displayName), asc(orgMembers.userId));
  const ids = rows.map((r) => r.id);
  const teams = new Map<string, string>();
  if (ids.length > 0) {
    const memberships = await tx
      .select({ userId: unitMemberships.userId, name: orgUnits.name })
      .from(unitMemberships)
      .innerJoin(
        orgUnits,
        and(
          eq(orgUnits.organizationId, unitMemberships.organizationId),
          eq(orgUnits.id, unitMemberships.unitId),
        ),
      )
      .where(and(eq(unitMemberships.organizationId, organizationId), inArray(unitMemberships.userId, ids)))
      .orderBy(asc(orgUnits.name));
    for (const m of memberships) if (!teams.has(m.userId)) teams.set(m.userId, m.name);
  }
  return rows.map((r) => ({ id: r.id, name: r.name, key: r.key, detail: teams.get(r.id) ?? null }));
}

/**
 * 07.41-25 (gap A; LO-07): the live bots of the organization named `key` (by name, or by username with or without its
 * `@`) that the asker may read (`bot.read`, through D-30's own decision: `not_found` is exactly "not readable", so
 * someone else's personal agent never resolves), with the username as the detail. Another organization's bot never
 * matches (explicit organization filter and RLS).
 */
async function botsNamed(tx: Tx, perms: PermissionService, asker: string, key: string) {
  const { organizationId } = tenantOf(tx);
  const bare = key.startsWith("@") ? key.slice(1) : key;
  const rows = await tx
    .select({ id: agents.id, name: agents.name, username: agents.username })
    .from(agents)
    .where(
      and(
        eq(agents.organizationId, organizationId),
        isNull(agents.deletedAt),
        sql`(${keySql(agents.name)} = ${key} or ${keySql(agents.username)} = ${bare})`,
      ),
    )
    .orderBy(asc(agents.name), asc(agents.id));
  const seen: AudienceCandidate[] = [];
  for (const r of rows) {
    if ((await mayConfigureBotAccount(tx, perms, { userId: asker, agentId: r.id })) === "not_found") continue;
    seen.push({ id: r.id, name: r.name, detail: `@${r.username}` });
  }
  return seen;
}

/**
 * The audience the person's words name, by stable ids, among what the asker (the transaction's user) can read:
 * - no words or `me`: the asker alone (`owner`); `company`: the company;
 * - `bot` (07.41-25): one bot the asker may read (`botsNamed`); none = `unknown`, two or more = `ambiguous`;
 * - `teams` / `people`: every word must name exactly one unit or active member. The first word naming none answers
 *   `unknown`; the first naming two or more answers `ambiguous` with its candidates (a choice card asks which). Ids are
 *   de-duplicated and sorted.
 *
 * `opts.picked` (07.41-18, plan 20's resume): the person's answer to an ambiguous word, by the word's key
 * (`audienceKeyOf`) and the stable id they tapped. It settles that word only when the id is still one of the word's
 * own matches in this tenant; otherwise the word reads as unknown (a tapped id never names anything else).
 *
 * `opts.perms` (07.41 review LO-07): the answer never tells the asker more than they may already see. Team words resolve
 * only for an asker who may see the organization's units (`unit.read`), people words only for one who may see its
 * members (`member.read`); otherwise every such word reads as unknown, exactly as a name that names nobody (no
 * candidates, no "exists but not yours"). It is required: a caller that forgets it does not compile, never sees every name.
 */
export async function resolveAudienceWords(
  tx: Tx,
  asker: string,
  words: ConnectAudienceWords | undefined,
  opts: { picked?: Readonly<Record<string, string>>; perms: PermissionService },
): Promise<AudienceWordsResolution> {
  if (tenantOf(tx).userId !== asker) throw new Error("resolveAudienceWords outside the asker's transaction");
  switch (words?.kind) {
    case undefined:
    case "me":
      return { audience: { kind: "owner" } };
    case "company":
      return { audience: { kind: "company" } };
    case "bot": {
      const key = audienceKeyOf(words.name);
      const shown = words.name.normalize("NFKC").trim();
      const all = key.length > 0 ? await botsNamed(tx, opts.perms, asker, key) : [];
      const picked = opts.picked && Object.hasOwn(opts.picked, key) ? opts.picked[key] : undefined;
      const hits = picked === undefined ? all : all.filter((r) => r.id === picked);
      if (hits.length === 0) return { unknown: { kind: "bots", word: shown } };
      if (hits.length > 1) return { ambiguous: { kind: "bots", word: shown, candidates: hits } };
      return { audience: { kind: "bot", agentId: (hits[0] as AudienceCandidate).id } };
    }
    case "teams":
    case "people": {
      const kind = words.kind;
      const keys = [...new Set(words.names.map(audienceKeyOf))].filter((k) => k.length > 0);
      const grain = kind === "teams" ? "unit.read" : "member.read";
      const sees = (await opts.perms.decide(tx, { kind: "user", userId: asker }, grain, orgResource()))
        .allowed;
      const found = !sees ? [] : kind === "teams" ? await unitsNamed(tx, keys) : await membersNamed(tx, keys);
      const ids: string[] = [];
      for (const word of words.names) {
        const key = audienceKeyOf(word);
        const all = found.filter((r) => r.key === key);
        const picked = opts.picked && Object.hasOwn(opts.picked, key) ? opts.picked[key] : undefined;
        const hits = picked === undefined ? all : all.filter((r) => r.id === picked);
        const shown = word.normalize("NFKC").trim();
        if (hits.length === 0) return { unknown: { kind, word: shown } };
        if (hits.length > 1)
          return {
            ambiguous: {
              kind,
              word: shown,
              candidates: hits.map((h) => ({ id: h.id, name: h.name, detail: h.detail })),
            },
          };
        ids.push((hits[0] as { id: string }).id);
      }
      const unique = [...new Set(ids)].sort();
      return kind === "teams"
        ? { audience: { kind: "units", unitIds: unique } }
        : { audience: { kind: "people", userIds: unique } };
    }
  }
}

/**
 * An account's audience as 07.40's "who can use X" shows it to this viewer (`ConnectorAccountAudienceView`: named
 * targets for a manager, the kind alone otherwise) as a connect audience line, through connect-view's one naming rule
 * (`namedLineOf`: alphabetical, "Former team" / "Former member" in the card's language, at most three names). Never an
 * id; no people count (null), since a list answer carries names only.
 */
export function lineOfAccountView(
  view: ConnectorAccountAudienceView,
  language: ConnectLanguage,
): ConnectAudienceLine {
  const names = emptyConnectNames();
  const units = names.units as Map<string, string>;
  const people = names.people as Map<string, string>;
  const bots = names.bots as Map<string, string>;
  let audience: ConnectorAccountAudience;
  switch (view.kind) {
    case "owner":
      audience = { kind: "owner" };
      break;
    case "company":
      audience = { kind: "company" };
      break;
    case "bot":
      audience = { kind: "bot", agentId: view.agentId };
      bots.set(view.agentId, view.name);
      break;
    case "units": {
      // A viewer who may not manage the account sees the kind alone: no names.
      if (!("units" in view) || !view.units) return { kind: "teams", names: [], more: 0, people: null };
      audience = { kind: "units", unitIds: view.units.map((u) => u.id) };
      for (const u of view.units) if (u.name !== FORMER_TEAM_NAME) units.set(u.id, u.name);
      break;
    }
    case "people": {
      if (!("people" in view) || !view.people) return { kind: "people", names: [], more: 0, people: null };
      audience = { kind: "people", userIds: view.people.map((p) => p.id) };
      for (const p of view.people) if (p.name !== FORMER_MEMBER_NAME) people.set(p.id, p.name);
      break;
    }
  }
  return { ...namedLineOf(audience, names, language), people: null };
}
