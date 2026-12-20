import { detectSensitive, normalizeGrowthLiteral, parseSkillFrontmatter } from "@ocw/contracts";
import { skills, skillVersions, type Tx } from "@ocw/db";
import { and, eq, sql } from "drizzle-orm";
import { readSkillVersionText, skillAccess } from "../skills";
import type { GrowthAudience } from "./audience";
import {
  type EvidencePack,
  type GrowthRun,
  type GrowthSource,
  growthDigest,
  type Observation,
  saveEvidence,
} from "./evidence";
import type { GrowthDeps } from "./index";
import { distinctSources, recentObservations } from "./patterns";

type Cue = Pick<
  GrowthSource,
  "messageId" | "workPromptId" | "skillId" | "skillVersionId" | "signal" | "text"
>;
export interface SkillSignal {
  id: string;
  skillId: string;
  versionId: string;
  manifestSha256: string;
  body: string;
  sources: string[];
  declinedReplies?: string[];
  prior: Observation[];
}
const keyOf = (s: Cue) =>
  growthDigest(["instruction", s.skillId, s.skillVersionId, normalizeGrowthLiteral(s.text)]);

/** One edit of the same instruction is still one observation. */
export function qualifyingSignals<T extends Cue>(
  possible: readonly T[],
  repeated: ReadonlySet<string> = new Set(),
): T[] {
  const eligible = distinctSources(possible.filter((s) => s.skillId && s.skillVersionId && s.signal));
  const byInstruction = Map.groupBy(
    eligible.filter((s) => s.signal === "instruction"),
    keyOf,
  );
  return eligible.filter(
    (s) =>
      s.signal !== "instruction" || repeated.has(keyOf(s)) || (byInstruction.get(keyOf(s))?.length ?? 0) >= 2,
  );
}

/** Re-check the scope, stable pointer and potential readers. A personal skill
 * shared with a peer cannot carry private feedback into the peer's next use. */
export async function skillTarget(
  tx: Tx,
  run: GrowthRun,
  audience: GrowthAudience,
  skillId: string,
  versionId: string,
  lock: boolean,
) {
  const query = tx
    .select({ skill: skills, version: skillVersions })
    .from(skills)
    .innerJoin(
      skillVersions,
      and(eq(skillVersions.skillId, skills.id), eq(skillVersions.id, skills.stableVersionId)),
    )
    .where(
      and(
        eq(skills.id, skillId),
        eq(skillVersions.id, versionId),
        eq(skills.state, "active"),
        eq(skills.outsideContent, false),
        eq(skillVersions.outsideContent, false),
        sql`${skillVersions.origin}<>'import'`,
      ),
    );
  const [match] = await (lock ? query.for("share", { of: skills }) : query);
  if (!match) return null;
  const { skill, version } = match;
  const access = await skillAccess(tx, { skillId, userId: run.ownerUserId });
  if (audience.scopeId) {
    if (skill.scope !== "unit" || skill.scopeUnitId !== audience.unitId || !access) return null;
  } else if (skill.scope !== "personal" || access !== "owner") return null;
  const further = await tx.execute(sql`select 1 from app.org_members om where om.deactivated_at is null
  and app.skill_access(${skillId},om.user_id) is not null and om.user_id<>all(${`{${audience.readers.join(",")}}`}::uuid[]) limit 1`);
  if (further.rows.length) return null;
  return { skill, version };
}

/** The correction is a separate user-authored message. Its link must refer to
 * the settled untainted use in this conversation, never to nearby bot prose. */
export async function invocationSettled(tx: Tx, run: GrowthRun, s: GrowthSource, lock: boolean) {
  if (s.workPromptId) return true;
  const { rows } = await tx.execute(sql`
  select t.event_id from app.messages m join app.messages i on i.id=m.learning_invocation_id
   join app.skill_uses u on u.message_id=i.id and u.user_id=i.author_id and u.conversation_id=i.conversation_id
   join app.agent_turns t on t.message_id=i.id and t.agent_id=u.agent_id and t.user_id=i.author_id
   where m.id=${s.messageId} and i.author_id=${run.ownerUserId} and i.conversation_id=m.conversation_id
   and m.conversation_id=${s.conversationId} and i.created_at<=m.created_at and i.deleted_at is null and i.edited_at is null
   and u.version_id=${s.skillVersionId} and u.skill_id=${s.skillId}
   and t.conversation_id=m.conversation_id and t.done_at is not null and t.stopped_at is null and not t.tainted
   and t.origin_kind in ('mention','reply_mode') and t.origin_ref is null and not t.member_data
   and not exists(select from app.agent_turns b where b.message_id=i.id and
    (b.tainted or b.done_at is null or b.stopped_at is not null or b.tool_calls>0 or b.attachment_reads>0 or b.sandbox_calls>0 or b.web_calls>0 or b.search_calls>0))
   ${s.scopeId ? sql`` : sql`and t.agent_id=${run.agentId}`}
   ${lock ? sql`for share of i,t` : sql``}`);
  return rows.length === 1;
}

export async function collectGrowthSignals(
  tx: Tx,
  deps: GrowthDeps,
  run: GrowthRun,
  pack: EvidencePack,
  lock = false,
): Promise<SkillSignal[]> {
  if (pack.purpose === "style") return [];
  const possible: GrowthSource[] = [];
  for (const s of pack.sources)
    if (s.signal && s.skillId && s.skillVersionId && (await invocationSettled(tx, run, s, lock)))
      possible.push(s);
  const prior = new Map<string, Observation[]>();
  const repeated = new Set<string>();
  for (const [key, group] of Map.groupBy(
    possible.filter((r) => r.signal === "instruction"),
    keyOf,
  )) {
    if (lock) await saveEvidence(tx, run, pack.purpose, group, key);
    const earlier = (await recentObservations(tx, deps, run, key, null, lock)).filter(
      (o) =>
        o.runId !== run.id &&
        o.scopeId === pack.audience.scopeId &&
        !group.some((s) => (s.messageId ?? s.workPromptId) === (o.messageId ?? o.workPromptId)),
    );
    if (earlier.length) {
      prior.set(key, earlier.slice(0, 1));
      repeated.add(key);
    }
  }
  const eligible = qualifyingSignals(possible, repeated);
  const signals: SkillSignal[] = [];
  for (const [versionId, group] of Map.groupBy(eligible, (r) => r.skillVersionId!)) {
    const skillId = group[0]!.skillId!;
    const target = await skillTarget(tx, run, pack.audience, skillId, versionId, lock);
    if (!target) continue;
    const text = await readSkillVersionText(tx, { versionId, path: "SKILL.md" });
    if (!text || detectSensitive(text).findings.length) continue;
    const parsed = parseSkillFrontmatter(text);
    if (!parsed.ok || !parsed.body.trim()) continue;
    const declinedReplies = group.filter((r) => r.signal === "down").map((r) => r.id);
    signals.push({
      ...(declinedReplies.length ? { declinedReplies } : {}),
      id: `k${signals.length + 1}`,
      skillId,
      versionId,
      manifestSha256: target.version.manifestSha256,
      body: parsed.body,
      sources: group.map((r) => r.id),
      prior: group.flatMap((r) => prior.get(keyOf(r)) ?? []),
    });
    if (signals.length === 20) break;
  }
  return signals;
}
