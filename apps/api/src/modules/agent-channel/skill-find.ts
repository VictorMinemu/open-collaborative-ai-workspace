import {
  AgentChannelSkillFind,
  AgentChannelSkillFindResponse,
  BUILTIN_TOOLS,
  SKILL_FIND_FLAGS,
  SKILL_FIND_LIMITS,
  SKILL_FIND_REFUSAL_SENTENCES,
  SKILL_FIND_SENTENCES,
  type SkillFindCardOutcome,
  type SkillFindRefusal,
  type SkillFindResult,
  STORE_SKILL_LIMITS,
} from "@ocw/contracts";
import { agentToolCalls, agentTurns, type Tx } from "@ocw/db";
import { and, count, eq, sql } from "drizzle-orm";
import type { App, Core } from "../../core";
import { orgResource, type PermissionService } from "../organization";
import {
  type CatalogCandidates,
  type CatalogPack,
  findCatalogCandidates,
  type RankedSkill,
  rankSkillCandidates,
  type SuggestionRef,
  suggestionStates,
} from "../skills";
import { type CellPrincipal, cellOf } from "./auth";
import { type AgentTurnRow, auditUnknownTurn, claimToolCall, finishToolCall, liveTurn } from "./claim";
import {
  postSkillSuggestionCard,
  type SkillSuggestionDraftItem,
  skillSuggestionPayloadOf,
} from "./skill-suggestion-card";

/**
 * Phase 07.45-18 (D-23, D-24, D-27, D-28, D-32; SKP-10, SKP-12): `POST /agent-channel/v1/skills/find`
 * (`ocw_skill_find`), the cell tool a person's own agent calls to point them to OCW catalog skills, decided as the
 * turn's human in the connector find order:
 *
 * - tx0, user-less: the delivered turn of THIS agent in the cell's organization; none = `not_in_turn`
 *   (`auditUnknownTurn`).
 * - tx1, as the turn's human: the live, non-private turn (`not_in_turn`) → the tool on the turn (`not_offered`; the turn
 *   policy offers it only on a personal agent's private turn for its owner with `skill.use`) → under the bot's advisory
 *   lock `ocw:skill_find:<agentId>`, the allowed finds of this turn under 3 (`find_turn_limit`, recorded as a denied
 *   claim) → the claim (`SKILL_FIND_FLAGS`: it never taints and is allowed after outside content, like connector
 *   find: the answer is the platform's own catalog and the card is the platform's).
 * - tx2, as the human, under her card lock `ocw:skill_find_card:<userId>`: the candidates and the lexical ranking
 *   through the skills module's public index only (`findCatalogCandidates`, `rankSkillCandidates`; no model call, no
 *   embedding, no network), the card's items (a role hint: the best one or two packs plus Everyday work; otherwise the
 *   top three skills; never an item still undecided on an earlier card in this conversation, D-27), the card limits (1
 *   a turn, 10 a day per person, counted from her `skill_suggestion` cards), the card itself
 *   (`postSkillSuggestionCard`, its own transaction, while the lock is held so two calls never both pass a limit), and
 *   the call's completion (`bot.tool_call.completed`, ids and counts only).
 *
 * The tool never installs anything: only the person's decision on the card does. Audits and ledger rows carry ids,
 * counts and codes only: never the query, the role hint or the reason.
 */

const tags = ["agent-channel"];
const bearer = [{ cellToken: [] as string[] }];
const TOOL = BUILTIN_TOOLS.skillFind;
const EVERYDAY_PACK = "everyday-work";
/** The item line when the agent gave none (D-32). */
const DEFAULT_REASON = "This could help with what you asked.";
/** The Everyday work item's line on a role card (D-28). */
const EVERYDAY_REASON = "Everyday tasks such as notes, emails and summaries.";
/** How many of the conversation's latest suggestion cards decide what is still undecided there (D-27). */
const RECENT_CARDS = 20;

const refusal = (code: SkillFindRefusal): AgentChannelSkillFindResponse => ({
  ok: false,
  code,
  sentence: SKILL_FIND_REFUSAL_SENTENCES[code],
});

const clip = (text: string, max: number) => (text.length > max ? text.slice(0, max) : text);

/** The model's view of one ranked skill: its catalog name, title, description and first pack. */
function resultOf(s: RankedSkill): SkillFindResult {
  const title = clip(s.title.trim() || s.name, STORE_SKILL_LIMITS.titleMax);
  const first = s.packs[0];
  return {
    name: s.name,
    title,
    description: clip(s.description.trim() || title, STORE_SKILL_LIMITS.descriptionMax),
    pack: first ? { id: first.id, title: clip(first.title, STORE_SKILL_LIMITS.titleMax) } : null,
  };
}

const keyOf = (ref: SuggestionRef) => (ref.kind === "skill" ? `s:${ref.skillId}` : `p:${ref.packId}`);

/**
 * D-24, D-28: what the card would offer, best first, before the undecided filter (so more than three when available).
 * With a role hint: the best packs she can still install from (Everyday work aside), then Everyday work; without one, or
 * when no pack fits, the ranked skills.
 */
function proposalsOf(
  found: CatalogCandidates,
  ranked: { skills: RankedSkill[]; packs: { pack: CatalogPack; score: number }[] },
  roleHint: string | undefined,
): { role: boolean; packs: SuggestionRef[]; everyday: SuggestionRef | null; skills: SuggestionRef[] } {
  const open = new Set(found.packs.map((p) => p.id));
  const skills = ranked.skills.map((s): SuggestionRef => ({ kind: "skill", skillId: s.skillId }));
  if (!roleHint?.trim()) return { role: false, packs: [], everyday: null, skills };
  const best = ranked.packs.filter((p) => p.pack.id !== EVERYDAY_PACK && open.has(p.pack.id));
  const top = best[0];
  if (!top) return { role: false, packs: [], everyday: null, skills };
  // The second pack only when it is close to the first (at least half its score).
  const picked = best.filter((p, i) => i === 0 || p.score * 2 >= top.score);
  return {
    role: true,
    packs: picked.map((p): SuggestionRef => ({ kind: "pack", packId: p.pack.id })),
    everyday: open.has(EVERYDAY_PACK) ? { kind: "pack", packId: EVERYDAY_PACK } : null,
    skills,
  };
}

/**
 * D-27: the item keys still undecided for her on the conversation's latest suggestion cards she asked for (an item she
 * installed, dismissed or that is gone no longer counts). Read in her transaction (RLS: her own conversations).
 */
async function undecidedKeys(tx: Tx, turn: AgentTurnRow): Promise<Set<string>> {
  const rows = (
    await tx.execute(sql`
      select c.fields
        from app.message_cards c
        join app.messages m on m.id = c.message_id
       where c.conversation_id = ${turn.conversationId}::uuid
         and c.kind = 'skill_suggestion' and c.platform_owned
         and m.deleted_at is null
       order by m.created_at desc, m.id desc
       limit ${RECENT_CARDS}`)
  ).rows as { fields: { label: string; value: string }[] }[];
  const refs: { key: string; ref: SuggestionRef }[] = [];
  for (const r of rows) {
    const payload = skillSuggestionPayloadOf(r.fields ?? []);
    if (!payload || payload.askerId !== turn.userId) continue;
    for (const item of payload.items) {
      const ref: SuggestionRef =
        item.kind === "skill"
          ? { kind: "skill", skillId: item.skillId }
          : { kind: "pack", packId: item.packId };
      refs.push({ key: item.itemKey, ref });
    }
  }
  if (refs.length === 0) return new Set();
  const live = await suggestionStates(tx, { viewerId: turn.userId, items: refs.map((r) => r.ref) });
  const out = new Set<string>();
  refs.forEach((r, i) => {
    if (live.items[i]?.state === "installable") out.add(r.key);
  });
  return out;
}

/** D-24: her suggestion cards in this turn and in the last 24 hours (cards posted by any of her turns). */
async function cardCounts(tx: Tx, turn: AgentTurnRow): Promise<{ inTurn: number; inDay: number }> {
  const [row] = (
    await tx.execute(sql`
      select count(*) filter (where m.turn_event_id = ${turn.eventId}::uuid)::int as in_turn,
             count(*) filter (where m.created_at > now() - interval '24 hours')::int as in_day
        from app.message_cards c
        join app.messages m on m.id = c.message_id
        join app.agent_turns t on t.event_id = m.turn_event_id
       where c.kind = 'skill_suggestion' and c.platform_owned and t.user_id = ${turn.userId}::uuid`)
  ).rows as { in_turn: number; in_day: number }[];
  return { inTurn: Number(row?.in_turn ?? 0), inDay: Number(row?.in_day ?? 0) };
}

export function registerSkillFindRoutes(scope: App, core: Core, deps: { perms: PermissionService }): void {
  const { perms } = deps;
  /** A refusal decided on a live turn, before the claim: recorded and audited, the turn not counted. */
  async function refuse(
    tx: Tx,
    p: { cell: CellPrincipal; turn: AgentTurnRow; metadata: Record<string, unknown>; code: SkillFindRefusal },
  ): Promise<AgentChannelSkillFindResponse> {
    await claimToolCall(tx, core, {
      cell: p.cell,
      turn: p.turn,
      tool: TOOL,
      flags: SKILL_FIND_FLAGS,
      web: false,
      sourceKind: "builtin",
      sourceId: null,
      target: null,
      reason: p.code,
      metadata: p.metadata,
    });
    return refusal(p.code);
  }

  scope.post(
    "/skills/find",
    {
      config: { authz: "cell" as const },
      schema: {
        tags,
        security: bearer,
        body: AgentChannelSkillFind,
        response: { 200: AgentChannelSkillFindResponse },
      },
    },
    async (req): Promise<AgentChannelSkillFindResponse> => {
      const body = req.body;
      const cell = cellOf(req);
      // Ids only: never the query, the role hint or the reason.
      const metadata: Record<string, unknown> = { eventId: body.eventId };
      const notInTurn = async (tx: Tx): Promise<AgentChannelSkillFindResponse> => {
        await auditUnknownTurn(tx, core, { cell, tool: TOOL, reason: "not_in_turn", metadata });
        return refusal("not_in_turn");
      };

      // tx0 (no user): the turn of this agent and its human.
      const found = await core.db.withTenant(
        { organizationId: cell.organizationId, userId: null },
        async (tx): Promise<AgentChannelSkillFindResponse | { userId: string }> => {
          const [turn] = await tx
            .select({ agentId: agentTurns.agentId, userId: agentTurns.userId })
            .from(agentTurns)
            .where(eq(agentTurns.eventId, body.eventId));
          if (!turn || turn.agentId !== body.agentId) return notInTurn(tx);
          return { userId: turn.userId };
        },
      );
      if (!("userId" in found)) return found;
      const ctx = { organizationId: cell.organizationId, userId: found.userId };

      // tx1, as the turn's human: the live turn, the tool, the per-turn cap and the claim.
      const claimed = await core.db.withTenant(
        ctx,
        async (tx): Promise<AgentChannelSkillFindResponse | { turn: AgentTurnRow; callId: string }> => {
          const turn = await liveTurn(tx, core, body);
          if (!turn || turn.privateKind) return notInTurn(tx);
          const base = { cell, turn, metadata };
          if (!turn.tools.includes(TOOL)) return refuse(tx, { ...base, code: "not_offered" });
          // IN-01: the human's `skill.use`, decided again now (the turn gate decided it once, at turn start).
          const human = { kind: "user" as const, userId: turn.userId };
          if (!(await perms.decide(tx, human, "skill.use", orgResource())).allowed) {
            return refuse(tx, { ...base, code: "not_offered" });
          }

          // T-07.45-18-02: one bot's finds serialise here, so the count below is read under it.
          await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`ocw:skill_find:${turn.agentId}`}))`);
          const [inTurn] = await tx
            .select({ n: count() })
            .from(agentToolCalls)
            .where(
              and(
                eq(agentToolCalls.agentId, turn.agentId),
                eq(agentToolCalls.tool, TOOL),
                eq(agentToolCalls.decision, "allowed"),
                eq(agentToolCalls.eventId, turn.eventId),
              ),
            );
          if (Number(inTurn?.n ?? 0) >= SKILL_FIND_LIMITS.perTurn) {
            return refuse(tx, { ...base, code: "find_turn_limit" });
          }

          // Allowed after outside content (the catalog is the platform's own); the audit says when the turn was tainted.
          const [fresh] = await tx
            .select({ tainted: agentTurns.tainted })
            .from(agentTurns)
            .where(eq(agentTurns.eventId, turn.eventId))
            .for("update");
          const claim = await claimToolCall(tx, core, {
            cell,
            turn,
            tool: TOOL,
            flags: SKILL_FIND_FLAGS,
            web: false,
            sourceKind: "builtin",
            sourceId: null,
            target: null,
            reason: null,
            metadata,
            ...(fresh?.tainted === true ? { outsideContent: true } : {}),
          });
          if (!claim.allowed) return refusal("not_in_turn");
          return { turn, callId: claim.callId };
        },
      );
      if (!("turn" in claimed)) return claimed;
      const { turn, callId } = claimed;
      const started = Date.now();

      // tx2, as the human, under her card lock: search, rank, decide and post at most one card, finish the call.
      try {
        return await core.db.withTenant(ctx, async (tx): Promise<AgentChannelSkillFindResponse> => {
          await tx.execute(
            sql`select pg_advisory_xact_lock(hashtext(${`ocw:skill_find_card:${turn.userId}`}))`,
          );
          const candidates = await findCatalogCandidates(tx, { userId: turn.userId });
          const ranked = rankSkillCandidates(
            { query: body.query, roleHint: body.roleHint },
            candidates.skills,
            candidates.allPacks,
          );
          const results = ranked.skills.map(resultOf);
          const proposal = proposalsOf(candidates, ranked, body.roleHint);
          const anything = proposal.packs.length > 0 || proposal.skills.length > 0;

          let card: SkillFindCardOutcome = "none";
          let items: SkillSuggestionDraftItem[] = [];
          if (anything) {
            const undecided = await undecidedKeys(tx, turn);
            const fresh = (refs: SuggestionRef[]) => refs.filter((r) => !undecided.has(keyOf(r)));
            const reason = body.reason?.trim() || DEFAULT_REASON;
            if (proposal.role) {
              const packs = fresh(proposal.packs).slice(0, SKILL_FIND_LIMITS.cardItems - 1);
              const everyday = proposal.everyday ? fresh([proposal.everyday]) : [];
              items = [
                ...packs.map((r) => ({ ...r, reason })),
                ...everyday.map((r) => ({ ...r, reason: EVERYDAY_REASON })),
              ];
            } else {
              items = fresh(proposal.skills)
                .slice(0, SKILL_FIND_LIMITS.cardItems)
                .map((r) => ({ ...r, reason }));
            }
          }
          if (items.length > 0) {
            const counts = await cardCounts(tx, turn);
            if (
              counts.inTurn >= SKILL_FIND_LIMITS.cardsPerTurn ||
              counts.inDay >= SKILL_FIND_LIMITS.cardsPerDay
            ) {
              card = "limit";
            } else {
              const posted = await postSkillSuggestionCard(core, cell.organizationId, turn, {
                query: body.query,
                items,
              });
              card = posted ? "posted" : "none";
            }
          }

          await finishToolCall(tx, core, {
            cell,
            callId,
            status: "ok",
            durationMs: Date.now() - started,
            metadata: {
              eventId: turn.eventId,
              results: results.length,
              items: card === "posted" ? items.length : 0,
              card,
              roleHint: !!body.roleHint?.trim(),
            },
          });
          return { ok: true, results, card, sentence: SKILL_FIND_SENTENCES[card] };
        });
      } catch (err) {
        req.log.warn(
          { eventId: turn.eventId, code: (err as { code?: string })?.code ?? "error" },
          "skill find failed",
        );
        await core.db
          .withTenant(ctx, (tx) =>
            finishToolCall(tx, core, {
              cell,
              callId,
              status: "error",
              durationMs: Date.now() - started,
              metadata: { eventId: turn.eventId },
            }),
          )
          .catch(() => {});
        return refusal("service_unavailable");
      }
    },
  );
}
