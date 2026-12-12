import {
  parseSkillFrontmatter,
  rewriteDeliveredSkillMd,
  TURN_INVOKED_SKILL_BYTES,
  type TurnToolFlags,
  tokenizeAllowedTools,
} from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import {
  effectiveSkillsForAgent,
  effectiveSkillsForUser,
  INTERNAL_SKILL_NAMES,
  readSkillVersionText,
  resolveSkillForTurn,
  systemSkills,
  type TurnSkillAudience,
} from "../skills";

/**
 * Phase 07.27-30 (D-21, D-25, D-31, D-33, D-55; SKL-07): a person's `/name` in a bot conversation. The name resolves for
 * the turn's subject and the conversation's readers exactly as `ocw_skill_read` resolves it (system → mandatory →
 * installed, the audience rule): `used` carries the delivered `SKILL.md` (frontmatter rewritten, D-54) for the turn's
 * `invoked_skill` block, the `ocw_*` tokens of its `allowed-tools` (the only ones that narrow a turn, D-55) and whether
 * its text is untrusted for the asker (D-33, D-48: the turn then starts tainted); `refused` is a skill of the subject's
 * effective set that not every reader may read; `unknown` is anything else. Everything goes through the skills module's
 * helper layer in the caller's transaction (the person's own lens).
 */

/** The last line of an invoked `SKILL.md` cut at `TURN_INVOKED_SKILL_BYTES`: the rest stays behind the read tool. */
export const INVOKED_SKILL_CUT_LINE = "Read the rest with ocw_skill_read.";

export type Invocation =
  | {
      state: "used";
      /** Null for a system skill (it has no store row). */
      skillId: string | null;
      versionId: string | null;
      name: string;
      /** The store version's manifest hash, or the system skill's `version`. */
      version: string;
      /** The delivered `SKILL.md`, at most `TURN_INVOKED_SKILL_BYTES` UTF-8 bytes. */
      text: string;
      /** The `ocw_*` tokens of `allowed-tools`; null when it names none (nothing narrows). */
      allowedOcwTools: string[] | null;
      untrusted: boolean;
    }
  | { state: "refused" | "unknown"; name: string };

/** The `ocw_*` tokens of a `SKILL.md`'s `allowed-tools` (spaces and commas, D-55), or null when there are none. */
function ocwTokensOf(skillMd: string): string[] | null {
  const parsed = parseSkillFrontmatter(skillMd);
  if (!parsed.ok) return null;
  const tokens = tokenizeAllowedTools(parsed.frontmatter.allowedTools).filter((t) => t.startsWith("ocw_"));
  return tokens.length > 0 ? [...new Set(tokens)] : null;
}

/**
 * `text` within `TURN_INVOKED_SKILL_BYTES` UTF-8 bytes: unchanged when it fits, else cut on a character boundary with
 * `INVOKED_SKILL_CUT_LINE` as its last line (the whole result still fits).
 */
export function fitInvokedSkillText(text: string): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= TURN_INVOKED_SKILL_BYTES) return text;
  const tail = `\n\n${INVOKED_SKILL_CUT_LINE}`;
  let end = TURN_INVOKED_SKILL_BYTES - Buffer.byteLength(tail, "utf8");
  // Never split a character: step back over UTF-8 continuation bytes.
  while (end > 0 && ((buf[end] as number) & 0xc0) === 0x80) end--;
  return `${buf.subarray(0, end).toString("utf8")}${tail}`;
}

/**
 * Resolves the invoked `name` for one delivered bot (see the file comment). `personalOwnerId` is the owner of a
 * personal agent (its skills are hers, D-22), null for a team bot; `audience` is the conversation's readers.
 */
export async function resolveInvocation(
  tx: Tx,
  p: {
    name: string;
    agentId: string;
    personalOwnerId: string | null;
    askerUserId: string;
    audience: TurnSkillAudience;
  },
): Promise<Invocation> {
  const unknown = { state: "unknown" as const, name: p.name };
  const system = await systemSkills();
  const shipped = system.read(p.name);
  if (shipped.ok) {
    return {
      state: "used",
      skillId: null,
      versionId: null,
      name: p.name,
      version: shipped.version,
      text: fitInvokedSkillText(rewriteDeliveredSkillMd(shipped.text)),
      allowedOcwTools: ocwTokensOf(shipped.text),
      untrusted: false,
    };
  }
  const hit = await resolveSkillForTurn(tx, {
    agentId: p.agentId,
    personalOwnerId: p.personalOwnerId,
    askerUserId: p.askerUserId,
    audience: p.audience,
    name: p.name,
  });
  if (hit?.kind === "store") {
    const stored = await readSkillVersionText(tx, { versionId: hit.versionId, path: "SKILL.md" });
    if (stored === null) return unknown;
    return {
      state: "used",
      skillId: hit.skillId,
      versionId: hit.versionId,
      name: p.name,
      version: hit.manifestSha256,
      text: fitInvokedSkillText(rewriteDeliveredSkillMd(stored)),
      allowedOcwTools: ocwTokensOf(stored),
      untrusted: hit.untrusted,
    };
  }
  // Not usable here: a skill of the subject's effective set (a winner, never a reserved name) is refused by the audience
  // rule; anything else is unknown (the person typed a name this bot does not have).
  const reserved = new Set<string>([...system.listed().map((s) => s.name), ...INTERNAL_SKILL_NAMES]);
  const effective = p.personalOwnerId
    ? await effectiveSkillsForUser(tx, { userId: p.personalOwnerId })
    : await effectiveSkillsForAgent(tx, p.agentId);
  const known = effective.some((e) => e.name === p.name && e.hiddenBy === null && !reserved.has(e.name));
  return known ? { state: "refused", name: p.name } : unknown;
}

/**
 * D-55: a turn's tools narrowed by an invoked skill's `allowed-tools`: a tool stays only when `allowed` names it or it is
 * in the platform reserve; `allowed` null (no `ocw_*` token) keeps the turn as it is. Never adds a tool: a token the
 * turn did not offer stays out. Order and flags of the kept tools are unchanged.
 */
export function narrowByAllowedTools(
  tools: readonly string[],
  flags: Readonly<Record<string, TurnToolFlags>>,
  allowed: readonly string[] | null,
  reserved: ReadonlySet<string>,
): { tools: string[]; toolFlags: Record<string, TurnToolFlags> } {
  if (allowed === null) return { tools: [...tools], toolFlags: { ...flags } };
  const names = new Set(allowed);
  const kept = tools.filter((t) => names.has(t) || reserved.has(t));
  const toolFlags: Record<string, TurnToolFlags> = {};
  for (const t of kept) {
    const f = flags[t];
    if (f) toolFlags[t] = f;
  }
  return { tools: kept, toolFlags };
}
