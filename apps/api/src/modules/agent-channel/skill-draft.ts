import {
  AgentChannelSkillChange,
  AgentChannelSkillDraft,
  AgentChannelSkillDraftResponse,
  BUILTIN_TOOLS,
  Id,
  SKILL_DRAFT_FLAGS,
  SKILL_SENTENCES,
  type SkillRefusalCode,
} from "@ocw/contracts";
import { agents, agentTurns, skills as skillsTable, type Tx } from "@ocw/db";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { App, Core } from "../../core";
import { notFound } from "../../lib/errors";
import {
  checkSkillDraftLimits,
  INTERNAL_SKILL_NAMES,
  isBinaryDraftText,
  isCatalogSkill,
  isSkillMaintainer,
  ownSkillNamed,
  type PreparedSkillDraft,
  planSkillChange,
  planSkillRewrite,
  prepareSkillDraft,
  replayedSkillDraft,
  type SkillsModule,
  stageSkillDraft,
  systemSkills,
} from "../skills";
import { type CellPrincipal, cellOf } from "./auth";
import { type AgentTurnRow, auditUnknownTurn, claimToolCall, liveTurn } from "./claim";
import { conversationAudience } from "./memory-files";

/**
 * Phase 07.27 (D-11, D-12, D-14, D-28, D-35; SKL-02): `POST /agent-channel/v1/skills/draft` (`ocw_skill_draft`). Any
 * bot drafts a skill for its turn's human, in that conversation: the API validates and scans it, stages one draft owned
 * by that person and posts the platform `skill_draft` card (through a `skill.save` request) that only they can Save,
 * Edit or Discard. The agent never saves a skill (D-14). With `skillId`, the draft is the next version of a personal
 * skill of the human's own that they maintain (D-12).
 *
 * Order (the profile-propose two-transaction shape):
 * - tx0, user-less: the delivered turn in the cell's organization (RLS hides another organization's; else 404
 *   `unknown_turn`, recorded by `auditUnknownTurn`).
 * - tx1, AS the turn's human: the live turn (stopped or unreadable = 404) → the turn's row lock (its taint as it
 *   stands) → the tool on the turn → the full body (`AgentChannelSkillDraft`; any failure, an oversized body or 21
 *   files included, is `skill_invalid`) → a binary text (a NUL character or a program's header) is `skill_invalid` → a
 *   system skill's name (listed or internal) is `skill_name_reserved` → an update of a built-in catalog skill is
 *   `skill_catalog_read_only` (07.45, D-14: nobody changes shipped content) → an update names a personal skill the
 *   human owns and maintains (anything else, an unknown id included, is `skill_not_maintainer`) and carries a changelog
 *   with the skill's own name → the draft as a version (`prepareSkillVersion`; not one = `skill_invalid`) → 07.27-25's limits
 *   under the human's advisory lock (`checkSkillDraftLimits`: one per turn, `skill_draft_turn_limit`; ten per person in
 *   24 hours, `skill_draft_daily_limit`; the identical call again answers the draft it staged, OCW-008) → the claim
 *   (`SKILL_DRAFT_FLAGS`, outside the turn's cap (`MAX_TOOL_CALLS_PER_TURN`) like the cell's gate; after outside content with `outsideContent`,
 *   D-12: allowed, flagged, the person reads every line; any other denial is `skill_draft_unavailable`) →
 *   `stageSkillDraft`. A blocking finding, a name the human
 *   already uses or the personal cap still stage the draft: its card shows why (`state: "blocked"`).
 *
 * Every refusal answers 200 `{ ok: false, code, sentence }` and is one denied claim whose metadata is `{ eventId, code }`
 * only. Ids only in every record and log line: never the name, the description or any text.
 */

const tags = ["agent-channel"];
const bearer = [{ cellToken: [] as string[] }];
const TOOL = BUILTIN_TOOLS.skillDraft;
const UNKNOWN_TURN = "No delivered turn of this bot has that id";
const UNKNOWN: unique symbol = Symbol("unknown_turn");

/**
 * What Fastify checks before the handler: the turn id only. The rest is parsed after the turn's checks, so an oversized
 * or malformed draft answers `skill_invalid` like any refusal (and is recorded).
 */
const DraftEnvelope = z.looseObject({ eventId: AgentChannelSkillDraft.shape.eventId });
type DraftEnvelope = z.infer<typeof DraftEnvelope>;

/** Ids only: the turn, and the skill an update names (when it is an id at all). */
function metadataOf(body: DraftEnvelope): Record<string, unknown> {
  const skillId = Id.safeParse(body.skillId);
  return { eventId: body.eventId, ...(skillId.success ? { skillId: skillId.data } : {}) };
}

type Answer = AgentChannelSkillDraftResponse | typeof UNKNOWN;

const refusal = (code: SkillRefusalCode): AgentChannelSkillDraftResponse => ({
  ok: false,
  code,
  sentence: SKILL_SENTENCES[code],
});

export function registerSkillDraftRoutes(scope: App, core: Core, deps: { skills: SkillsModule }): void {
  /** A refusal decided before the claim: recorded and audited, the turn not counted. */
  async function refuse(
    tx: Tx,
    p: {
      cell: CellPrincipal;
      turn: AgentTurnRow;
      eventId: string;
      code: SkillRefusalCode;
      reason?: string;
    },
  ): Promise<AgentChannelSkillDraftResponse> {
    await claimToolCall(tx, core, {
      cell: p.cell,
      turn: p.turn,
      tool: TOOL,
      flags: SKILL_DRAFT_FLAGS,
      web: false,
      sourceKind: "builtin",
      sourceId: null,
      target: null,
      reason: p.reason ?? p.code,
      // Ids and the closed code only (never the skill id the model sent: an unknown one is not echoed back).
      metadata: { eventId: p.eventId, code: p.code },
    });
    return refusal(p.code);
  }

  /**
   * What the call asks for, as a draft: a change or an undo of a skill it names (ADR-0160), a whole draft over an own
   * skill, or a new one.
   */
  async function planOf(
    tx: Tx,
    p: { turn: AgentTurnRow; body: unknown; reserved: ReadonlySet<string> },
  ): Promise<
    { draft: PreparedSkillDraft; skillId: string | null; copy: boolean } | { refused: SkillRefusalCode }
  > {
    const { turn } = p;
    const ctx = deps.skills.ctx;
    const change = AgentChannelSkillChange.safeParse(p.body);
    if (change.success) {
      const input = change.data;
      if ("changes" in input && input.changes.some((c) => isBinaryDraftText(c.text)))
        return { refused: "skill_invalid" };
      const [agent] = await tx
        .select({ scope: agents.scope, ownerUserId: agents.ownerUserId })
        .from(agents)
        .where(eq(agents.id, turn.agentId));
      return planSkillChange(
        tx,
        ctx,
        {
          agentId: turn.agentId,
          personalOwnerId: agent?.scope === "personal" ? agent.ownerUserId : null,
          askerUserId: turn.userId,
          audience: await conversationAudience(tx, { conversationId: turn.conversationId }),
        },
        input,
      );
    }
    const parsed = AgentChannelSkillDraft.safeParse(p.body);
    if (!parsed.success) return { refused: "skill_invalid" };
    const body = parsed.data;
    // D-11: a model sends text only; a NUL character or a program's header is a binary.
    if (isBinaryDraftText(body.body) || (body.files ?? []).some((f) => isBinaryDraftText(f.text))) {
      return { refused: "skill_invalid" };
    }
    if (p.reserved.has(body.name)) return { refused: "skill_name_reserved" };

    // An update (D-12, D-14): a personal skill of the human's own that they maintain, under its own name, with what
    // changed (every version after the first has a changelog). Any other id (a team skill, someone else's, an
    // unknown one) is the same refusal, so no answer tells the model whether an id exists.
    if (body.skillId) {
      const [skill] = await tx
        .select({
          name: skillsTable.name,
          scope: skillsTable.scope,
          ownerUserId: skillsTable.ownerUserId,
          catalogKey: skillsTable.catalogKey,
        })
        .from(skillsTable)
        .where(eq(skillsTable.id, body.skillId))
        .limit(1);
      // 07.45 (D-14): a catalog skill every member reads, so naming it tells the model nothing new.
      if (skill && isCatalogSkill(skill)) return { refused: "skill_catalog_read_only" };
      const maintains =
        skill?.scope === "personal" &&
        skill.ownerUserId === turn.userId &&
        (await isSkillMaintainer(tx, deps.skills.ctx.perms, {
          skillId: body.skillId,
          userId: turn.userId,
        }));
      if (!skill || !maintains) return { refused: "skill_not_maintainer" };
      if (skill.name !== body.name || body.changelog === undefined) {
        return { refused: "skill_invalid" };
      }
    }

    // ADR-0160: the same name with what changed is an update of the person's own skill. The model knows no ids.
    const ownId = body.skillId ?? (body.changelog ? await ownSkillNamed(tx, turn.userId, body.name) : null);
    if (ownId && !body.files) return planSkillRewrite(tx, ctx, ownId, body);
    const draft = await prepareSkillDraft(body);
    return draft ? { draft, skillId: ownId, copy: false } : { refused: "skill_invalid" };
  }

  scope.post(
    "/skills/draft",
    {
      config: { authz: "cell" as const },
      schema: {
        tags,
        security: bearer,
        body: DraftEnvelope,
        response: { 200: AgentChannelSkillDraftResponse },
      },
    },
    async (req): Promise<AgentChannelSkillDraftResponse> => {
      const envelope = req.body;
      const cell = cellOf(req);
      const metadata = metadataOf(envelope);
      const unknownTurn = async (tx: Tx): Promise<typeof UNKNOWN> => {
        await auditUnknownTurn(tx, core, { cell, tool: TOOL, reason: "unknown_turn", metadata });
        return UNKNOWN;
      };
      const system = await systemSkills();
      const reserved = new Set<string>([...system.listed().map((s) => s.name), ...INTERNAL_SKILL_NAMES]);

      // tx0 (no user): the turn and its agent and human.
      const found = await core.db.withTenant(
        { organizationId: cell.organizationId, userId: null },
        async (tx): Promise<typeof UNKNOWN | { agentId: string; userId: string }> => {
          const [turn] = await tx
            .select({ agentId: agentTurns.agentId, userId: agentTurns.userId })
            .from(agentTurns)
            .where(eq(agentTurns.eventId, envelope.eventId));
          if (!turn) return unknownTurn(tx);
          return turn;
        },
      );
      if (found === UNKNOWN) throw notFound(UNKNOWN_TURN, "unknown_turn");

      // tx1, as the turn's human: the draft is theirs.
      const out = await core.db.withTenant(
        { organizationId: cell.organizationId, userId: found.userId },
        async (tx): Promise<Answer> => {
          const turn = await liveTurn(tx, core, { eventId: envelope.eventId, agentId: found.agentId });
          if (!turn) return unknownTurn(tx);
          const base = { cell, turn, eventId: turn.eventId };

          // The turn's taint as it stands, under its row lock (a concurrent call of this turn that read outside content
          // either committed before, and is seen here, or waits until this one commits).
          const [fresh] = await tx
            .select({ tainted: agentTurns.tainted })
            .from(agentTurns)
            .where(eq(agentTurns.eventId, turn.eventId))
            .for("update");
          const tainted = fresh?.tainted === true;

          // Never offered on the HR agent's locked turn: a cell that calls it anyway drafts nothing.
          if (!turn.tools.includes(TOOL))
            return refuse(tx, { ...base, code: "skill_draft_unavailable", reason: "not_in_turn" });

          const planned = await planOf(tx, { turn, body: req.body, reserved });
          if ("refused" in planned) return refuse(tx, { ...base, code: planned.refused });
          const { draft, skillId, copy } = planned;
          // OCW-008: the identical call again (a cell that lost the answer) gets the same draft and card back. Not a
          // second action: nothing is claimed, staged or audited again.
          const replay = await replayedSkillDraft(tx, {
            eventId: turn.eventId,
            askerUserId: turn.userId,
            draft,
            skillId,
          });
          if (replay) {
            req.log.info(
              { agentId: turn.agentId, eventId: turn.eventId, draftId: replay.draftId },
              "skill draft replayed",
            );
            return { ok: true, ...replay, ...(copy ? { copy } : {}) };
          }

          // D-11, D-35: one per turn, ten per person a day, counted under the human's lock (held to commit).
          const limit = await checkSkillDraftLimits(tx, { eventId: turn.eventId, askerUserId: turn.userId });
          if (limit) return refuse(tx, { ...base, code: limit });

          const claimed = await claimToolCall(tx, core, {
            cell,
            turn,
            tool: TOOL,
            flags: SKILL_DRAFT_FLAGS,
            web: false,
            sourceKind: "builtin",
            sourceId: null,
            target: null,
            reason: null,
            // OCW-008: the draft's own cap (one per turn, just checked) replaces the turn's cap, as in the cell.
            ownTurnCap: true,
            metadata,
            // D-12: allowed after outside content (the person reads every line before saving); the audit says so.
            ...(tainted ? { outsideContent: true } : {}),
          });
          if (!claimed.allowed) {
            if (claimed.reason === "turn_stopped") return UNKNOWN;
            // OCW-008: never "already drafted" for a draft that was not (a Work Zone session's output read, D-20).
            return refusal("skill_draft_unavailable");
          }

          const staged = await stageSkillDraft(tx, deps.skills.ctx, {
            eventId: turn.eventId,
            agentId: turn.agentId,
            askerUserId: turn.userId,
            conversationId: turn.conversationId,
            inReplyToMessageId: turn.messageId,
            tainted,
            skillId,
            draft,
          });
          req.log.info(
            { agentId: turn.agentId, eventId: turn.eventId, draftId: staged.draftId, state: staged.state },
            "skill drafted",
          );
          return { ok: true, ...staged, ...(copy ? { copy } : {}) };
        },
      );
      if (out === UNKNOWN) throw notFound(UNKNOWN_TURN, "unknown_turn");
      return out;
    },
  );
}
