import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  type PreparedSkillFile,
  prepareSkillVersion,
  type SkillFinding,
  type SkillFrontmatter,
  SkillSemver,
  StoreSkillName,
} from "@ocw/contracts";
import { z } from "zod";
import { KNOWN_OCW_TOOLS } from "./drafts";
import { DEFAULT_SKILL_FILE_BYTES, INTERNAL_SKILL_NAMES, loadSkillFolders } from "./loader";

/**
 * Phase 07.45 (D-01, D-02, D-03, D-09): the built-in skill catalog shipped in the API build, beside this file:
 * `catalog/packs.json` (the packs, in display order) and `catalog/skills/<name>/` (one Agent Skills folder per skill,
 * validated by the same bounded folder loader as the system skills). Packs are never stored (D-09): their metadata comes
 * from here, joined to each organization's catalog rows by `catalog_key`.
 *
 * Loaded once per process (`catalogSkills()`); `buildApp` awaits it at start, so a broken catalog stops the API at boot
 * instead of failing a sync later. A refusal names the folder or the pack and the reason, never any text.
 */

/** One catalog skill as the sync stores it: the store's own prepared files, frontmatter and manifest hash. */
export interface CatalogSkill {
  name: string;
  /** The `SKILL.md` first heading (1-120 characters). */
  title: string;
  description: string;
  semver: string;
  /** `skill_versions.manifest_sha256` of this build's content (the store's hash, D-31 compares like with like). */
  manifestSha256: string;
  frontmatter: SkillFrontmatter;
  files: readonly PreparedSkillFile[];
  findings: readonly SkillFinding[];
}

const PackId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "a pack id such as everyday-work");

const PackSchema = z.strictObject({
  id: PackId,
  title: z.string().min(1).max(120),
  description: z.string().min(1).max(300),
  roles: z.array(z.string().min(1).max(60)).min(1).max(20),
  skills: z.array(z.string().min(1).max(64)).min(1).max(7),
});
export type CatalogPack = Readonly<z.infer<typeof PackSchema>>;

const PacksSchema = z.array(PackSchema).max(100);

export interface Catalog {
  /** sha256 over the sorted `name:manifestSha256` lines and the `packs.json` bytes: this build's catalog identity. */
  buildHash: string;
  /** By name, sorted. */
  skills: ReadonlyMap<string, CatalogSkill>;
  /** In `packs.json` order. */
  packs: readonly CatalogPack[];
  pack(id: string): CatalogPack | undefined;
  /** The packs listing `name`, in `packs.json` order. */
  packsOf(name: string): readonly CatalogPack[];
}

export interface LoadCatalogOptions {
  /** The folder holding one sub-folder per catalog skill. */
  skillsDir: URL | string;
  /** The `packs.json` file. */
  packsFile: URL | string;
  /** Names a catalog skill may not take (the system skills'). */
  reservedNames: readonly string[];
}

class CatalogLoadError extends Error {
  constructor(what: string, reason: string) {
    super(`catalog ${what}: ${reason}`);
    this.name = "CatalogLoadError";
  }
}

/** The system skills' names: a catalog skill never shadows one (D-02). */
export const SYSTEM_SKILL_NAMES = ["about-ocw", "ocw-memory", ...INTERNAL_SKILL_NAMES] as const;

const TITLE_MAX = 120;

/** The first non-empty body line must be `# <Title>` (1-120 characters); that heading is the skill's title. */
function titleOf(name: string, body: string): string {
  const first = body.split("\n").find((line) => line.trim().length > 0) ?? "";
  const match = /^# (.+)$/u.exec(first.trimEnd());
  const title = match?.[1]?.trim() ?? "";
  if (title.length < 1 || title.length > TITLE_MAX) {
    throw new CatalogLoadError(
      `skill ${name}`,
      `SKILL.md must start with a "# " title of 1 to ${TITLE_MAX} characters`,
    );
  }
  return title;
}

async function loadSkills(
  dir: URL | string,
  reserved: ReadonlySet<string>,
): Promise<Map<string, CatalogSkill>> {
  const folders = await loadSkillFolders({ dir, maxFileBytes: DEFAULT_SKILL_FILE_BYTES, kind: "catalog" });
  const skills = new Map<string, CatalogSkill>();
  for (const folder of folders) {
    const what = `skill ${folder.name}`;
    if (!StoreSkillName.safeParse(folder.name).success) {
      throw new CatalogLoadError(what, "the name is not a valid store skill name");
    }
    if (reserved.has(folder.name)) throw new CatalogLoadError(what, "the name is a system skill's");
    const semver = folder.frontmatter.version;
    if (semver === undefined || !SkillSemver.safeParse(semver).success) {
      throw new CatalogLoadError(what, "the frontmatter version must be major.minor.patch");
    }
    const prepared = await prepareSkillVersion(
      folder.files.map((f) => ({ path: f.name, kind: "text" as const, text: f.text })),
      { knownOcwTools: KNOWN_OCW_TOOLS },
    );
    if (!prepared.ok) throw new CatalogLoadError(what, `the store refuses it (${prepared.reason})`);
    if (prepared.blocked) {
      const codes = [...new Set(prepared.findings.filter((f) => f.severity === "block").map((f) => f.code))];
      throw new CatalogLoadError(what, `the scan blocks it (${codes.join(", ")})`);
    }
    skills.set(
      folder.name,
      Object.freeze({
        name: folder.name,
        title: titleOf(folder.name, prepared.body),
        description: folder.frontmatter.description,
        semver,
        manifestSha256: prepared.manifestSha256,
        frontmatter: prepared.frontmatter,
        files: Object.freeze(prepared.files),
        findings: Object.freeze(prepared.findings),
      }),
    );
  }
  return skills;
}

function parsePacks(bytes: Buffer, skills: ReadonlyMap<string, CatalogSkill>): CatalogPack[] {
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new CatalogLoadError("packs.json", "it is not valid JSON");
  }
  const parsed = PacksSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue ? issue.path.join(".") : "";
    throw new CatalogLoadError("packs.json", `it fails the pack schema${where ? ` at ${where}` : ""}`);
  }
  const ids = new Set<string>();
  for (const pack of parsed.data) {
    if (ids.has(pack.id)) throw new CatalogLoadError(`pack ${pack.id}`, "the id is used twice");
    ids.add(pack.id);
    const listed = new Set<string>();
    for (const name of pack.skills) {
      if (listed.has(name)) throw new CatalogLoadError(`pack ${pack.id}`, `${name} is listed twice`);
      listed.add(name);
      if (!skills.has(name)) throw new CatalogLoadError(`pack ${pack.id}`, `${name} is not a catalog skill`);
    }
  }
  return parsed.data.map((pack) =>
    Object.freeze({
      ...pack,
      roles: Object.freeze([...pack.roles]),
      skills: Object.freeze([...pack.skills]),
    }),
  ) as CatalogPack[];
}

/**
 * Loads and validates a catalog: every folder through the bounded loader, then the store's own `prepareSkillVersion`
 * (with the store's known tools), refusing a blocking finding; then `packs.json` against the strict schema, refusing
 * duplicate ids, a skill listed twice and a pack naming a missing skill. A skill in no pack is not an error here.
 */
export async function loadCatalog(options: LoadCatalogOptions): Promise<Catalog> {
  const skills = await loadSkills(options.skillsDir, new Set(options.reservedNames));
  let packsBytes: Buffer;
  try {
    packsBytes = await readFile(options.packsFile);
  } catch (cause) {
    throw new Error("catalog packs.json: the file cannot be read", { cause });
  }
  const packs = parsePacks(packsBytes, skills);

  const hash = createHash("sha256");
  for (const name of [...skills.keys()].sort()) hash.update(`${name}:${skills.get(name)?.manifestSha256}\n`);
  hash.update(packsBytes);
  const buildHash = hash.digest("hex");

  const byId = new Map(packs.map((p) => [p.id, p]));
  const memberships = new Map<string, CatalogPack[]>();
  for (const pack of packs) {
    for (const name of pack.skills) memberships.set(name, [...(memberships.get(name) ?? []), pack]);
  }
  return Object.freeze({
    buildHash,
    skills,
    packs: Object.freeze(packs),
    pack: (id: string) => byId.get(id),
    packsOf: (name: string) => memberships.get(name) ?? [],
  });
}

let loading: Promise<Catalog> | undefined;

/**
 * The shipped catalog, loaded once per process; a rejected load is not kept, so the next call retries (the
 * `systemSkills()` rule). `buildApp` awaits it once at start (D-01).
 */
export function catalogSkills(): Promise<Catalog> {
  if (!loading) {
    const pending = loadCatalog({
      skillsDir: new URL("./catalog/skills/", import.meta.url),
      packsFile: new URL("./catalog/packs.json", import.meta.url),
      reservedNames: SYSTEM_SKILL_NAMES,
    });
    loading = pending;
    pending.catch(() => {
      if (loading === pending) loading = undefined;
    });
  }
  return loading;
}
