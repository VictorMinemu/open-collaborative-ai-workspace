import { detectSensitive, GROWTH_LIMITS } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { sql } from "drizzle-orm";
import { inboundRooted } from "../agent-channel";
import { cleanLearningChat, verifiedInvocation } from "../chat";
import { messageVersion } from "../search";
import { type GrowthAudience, growthConversations } from "./audience";
import type { GrowthRun, GrowthSource } from "./evidence";
import type { GrowthDeps } from "./index";
import { currentDownReplies } from "./reaction-feedback";

interface MessageCandidate extends Record<string, unknown> {
  id: string;
  conversation_id: string;
  kind: string;
  revision: number;
  observed_at: Date;
  learning_feedback: "correction" | "instruction" | null;
  learning_invocation_id: string | null;
}

/** The person typed these words themselves, with nothing of anybody else attached. */
export const typedByPerson = sql`m.author_kind='user' and m.status='sent' and m.deleted_at is null
 and m.learning_input='typed' and m.quoted_message_id is null and m.client_kind in ('web','desktop') and m.session_id is not null
 and m.origin_kind is null and m.origin_ref is null and m.turn_event_id is null
 and m.thread_id is null and m.invoked_skill is null and m.answers_question_id is null and m.system_event is null
 and not exists (select from app.attachments a where a.message_id=m.id)
 and not exists (select from app.message_file_refs f where f.message_id=m.id)
 and not exists (select from app.message_context_refs r where r.message_id=m.id and r.organization_id=m.organization_id)
 and not exists (select from app.message_cards p where p.message_id=m.id)`;

/** The turn that created a message and the turns it started are different facts.
 * User-route authorship excludes all originating events. An unsettled or distrusted
 * triggered turn is enough to exclude the input even if another turn completed. */
const trusted = sql`${typedByPerson}
 and not exists(select from app.agent_turns t where t.organization_id=m.organization_id and t.message_id=m.id
  and (t.user_id<>m.author_id or t.conversation_id<>m.conversation_id or t.done_at is null or t.stopped_at is not null
   or t.tainted or t.tool_calls>0 or t.web_calls>0 or t.search_calls>0 or t.sandbox_calls>0 or t.attachment_reads>0
   or t.member_data or t.session_output_read or t.origin_kind not in ('mention','reply_mode') or t.origin_ref is not null
   or t.chain_id is not null or t.task_id is not null))
 and not exists(select from app.automation_runs r where r.anchor_message_id=m.id)
 and not exists(select from app.automations a where a.run_log_message_id=m.id)`;

export async function loadChatEvidence(
  tx: Tx,
  deps: GrowthDeps,
  run: GrowthRun,
  audience: GrowthAudience,
  includeSkills: boolean,
  ids?: string[],
  lock = false,
) {
  const userId = run.ownerUserId;
  const allowed = await growthConversations(tx, deps, run, audience);
  if (!allowed.length || !run.windowStart || !run.windowEnd) return [];
  const ratings =
    includeSkills && !audience.scopeId ? await currentDownReplies(tx, deps.reactions, run, lock) : null;
  // Page over metadata only, so rejected, over-budget and untrusted observations never become prompt text.
  const result: GrowthSource[] = [];
  const eligible = new Map<string, boolean>();
  let bytes = 0;
  for (let page = 0; page < 10 && result.length < GROWTH_LIMITS.messages; page++) {
    const { rows } = await tx.execute<MessageCandidate>(sql`
   select m.id,m.conversation_id,c.kind,${messageVersion} as revision,coalesce(m.edited_at,m.created_at) as observed_at,
    m.learning_invocation_id,m.learning_feedback
   from app.messages m join app.conversations c on c.id=m.conversation_id
   where m.author_id=${userId} and m.conversation_id=any(${`{${allowed.join(",")}}`}::uuid[]) and c.archived_at is null
    and c.layout='text' and ${trusted}
    and coalesce(m.edited_at,m.created_at)>=${run.windowStart} and coalesce(m.edited_at,m.created_at)<${run.windowEnd}
    and octet_length(m.body)<=${GROWTH_LIMITS.inputBytes}
    ${ids ? sql`and m.id=any(${`{${ids.join(",")}}`}::uuid[])` : sql``}
   order by observed_at desc,m.id desc limit 100 offset ${page * 100}`);
    for (const m of rows) {
      if (result.length === GROWTH_LIMITS.messages) break;
      const conversationId = m.conversation_id;
      if (!eligible.has(conversationId))
        eligible.set(
          conversationId,
          await cleanLearningChat(tx, { id: conversationId, kind: m.kind }, userId),
        );
      if (!eligible.get(conversationId) || (await inboundRooted(tx, m.id))) continue;
      if (lock)
        await tx.execute(sql`select event_id from app.agent_turns where message_id=${m.id} for share`);
      const body = await tx.execute<{ body: string }>(sql`select m.body from app.messages m where m.id=${m.id}
     and m.author_id=${userId} and m.conversation_id=${conversationId} and ${messageVersion}=${m.revision} and ${trusted}
     ${lock ? sql`for share of m` : sql``}`);
      const text = body.rows[0]?.body;
      if (!text?.trim() || /^\s*[>/]/mu.test(text) || detectSensitive(text).findings.length) continue;
      const size = Buffer.byteLength(JSON.stringify(text)) + 30;
      if (bytes + size > GROWTH_LIMITS.inputBytes - 2048) continue;
      const invocation =
        includeSkills && m.learning_feedback && m.learning_invocation_id
          ? await verifiedInvocation(tx, { userId, conversationId, messageId: m.learning_invocation_id })
          : null;
      const rating = invocation?.agentId === run.agentId ? ratings?.get(m.id) : undefined;
      result.push({
        id: `s${result.length + 1}`,
        text,
        observedAt: new Date(m.observed_at).toISOString(),
        messageId: m.id,
        workPromptId: null,
        conversationId,
        revision: m.revision,
        scopeId: audience.scopeId,
        signal: rating ? "down" : invocation ? (m.revision > 1 ? "edit" : m.learning_feedback) : null,
        skillId: invocation?.skillId ?? null,
        skillVersionId: invocation?.versionId ?? null,
        reactionId: rating?.messageId ?? null,
        reactedAt: rating?.reactedAt ?? null,
        sourceDigest: "",
      });
      bytes += size;
    }
    if (rows.length < 100 || ids) break;
  }
  return result;
}
