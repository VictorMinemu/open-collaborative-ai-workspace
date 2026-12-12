import {
  AgentChannelSkillRead,
  AgentChannelSkillReadResponse,
  BUILTIN_TOOLS,
  rewriteDeliveredSkillMd,
  SKILL_LIMITS,
  SKILL_READ_FLAGS,
  SKILL_SENTENCES,
  type SkillRefusalCode,
  type TurnToolFlags,
} from "@ocw/contracts";
import { agents, agentToolCalls, agentTurns, type Tx } from "@ocw/db";
import { and, count, eq } from "drizzle-orm";
import type { App, Core } from "../../core";
import { notFound } from "../../lib/errors";
import type { PermissionService } from "../organization";
import type { SandboxdClient } from "../sandbox";
import {
  INTERNAL_SKILL_NAMES,
  listSkillVersionFiles,
  readSkillVersionFile,
  readSkillVersionText,
  recordSkillUse,
  resolveSkillForTurn,
  type SkillsModule,
  skillTextPage,
  systemSkills,
} from "../skills";
import { type CellPrincipal, cellOf } from "./auth";
import { type AgentTurnRow, auditUnknownTurn, claimToolCall, liveTurn } from "./claim";
import { conversationAudience } from "./memory-files";
import type { SandboxBudgets } from "./sandbox";
import type { ToolApprovalGate } from "./tool-calls";

/**
 * Phase 07.26 (D-21, D-22, D-36; AGS4-03): `POST /agent-channel/v1/skills/read` (`ocw_skill_read`), a bot reads one
 * file of a listed system skill (`about-ocw`), the platform's own read-only, server-shipped text. Offered to every bot,
 * personal and team. The body names the turn, the skill and optionally the file (`SKILL.md` by default); the contract
 * refuses anything that is not a relative skill path, so a host path never reaches the decision.
 *
 * Phase 07.27-10 (D-21, D-22, D-33, D-48, D-54; SKL-05): a name that is not a system skill's resolves to a store skill
 * through `resolveSkillForTurn` (the turn subject's effective set: a personal agent's owner's, a team bot's own; kept
 * only when every reader of the conversation may read it, else `skill_not_found`, so existence never leaks). The text
 * file is paged (`offset` / `nextOffset`); `SKILL.md` is delivered through `rewriteDeliveredSkillMd` (no
 * `allowed-tools`, hooks or model keys); `version` is the version's manifest hash. The claim's flags are decided per
 * call (D-48): a version the asker did not author alone, or that came from outside content, answers `untrusted: true`
 * and taints the turn. Each allowed store read writes one `skill_uses` row (surface `bot`, ids only); a system read
 * writes none. Store and system reads share the turn's `SKILL_LIMITS.readsPerTurn`.
 *
 * Order (the 07.24 notices two-transaction pattern):
 * - tx0, user-less: the delivered turn in the cell's organization (RLS hides another organization's; else 404
 *   `unknown_turn`, recorded by `auditUnknownTurn`). The stored turn says which agent reads.
 * - tx1, AS the turn's human: the live turn (stopped or unreadable = 404) → under the turn row lock, this turn's allowed
 *   reads under `SKILL_LIMITS.readsPerTurn` (`skill_turn_limit`) → the skill and file from the loaded set
 *   (`systemSkills().read`: an internal skill, an unknown name and a file the skill does not hold all answer the same
 *   `skill_not_found`, so nothing tells an internal skill exists) → the claim with `SKILL_READ_FLAGS` and `uncapped`
 *   (the text is trusted and changes nothing: the claim neither checks nor counts the turn's budget of 8 and never
 *   taints; this route's own count is the cap) → the text. A claim refused `turn_stopped` (a Stop raced the read) is 404.
 *
 * The route does not consult the stored turn's tool list: every bot turn is offered the tool (D-22) and the outline's
 * refusal codes are only `skill_not_found` and `skill_turn_limit`. Every read and refusal on a live turn is one
 * `agent_tool_calls` row and one `bot.tool_call` audit; refusals answer 200 `{ ok: false, code, sentence }` with the
 * fixed sentence. Ids and codes only in every record and log line: the event id, and the skill's name only when it
 * names a listed skill; never the skill text or a file name the model sent.
 */

const tags = ["agent-channel"];
const bearer = [{ cellToken: [] as string[] }];
const TOOL = BUILTIN_TOOLS.skillRead;
const UNKNOWN_TURN = "No delivered turn of this bot has that id";
const UNKNOWN: unique symbol = Symbol("unknown_turn");

type Answer = AgentChannelSkillReadResponse | typeof UNKNOWN;

const refusal = (code: SkillRefusalCode): AgentChannelSkillReadResponse => ({
  ok: false,
  code,
  sentence: SKILL_SENTENCES[code],
});

/**
 * What the read route works with beyond the core (07.27-06): the skills module (07.27-10 reads store skill files with
 * its object storage) and the sandbox deps `registerSandboxRoutes` gets (07.27-29 copies a skill into the bot's sandbox
 * with them).
 */
export type SkillReadDeps = {
  skills: SkillsModule;
  perms: PermissionService;
  toolApproval: ToolApprovalGate;
  sandboxClient: SandboxdClient | null;
  sandboxBudgets?: SandboxBudgets;
};

export function registerSkillRoutes(scope: App, core: Core, deps: SkillReadDeps): void {
  /** The one claim of a read (allowed when `code` is null), recorded and audited; never counted on the budget of 8. */
  const claim = (
    tx: Tx,
    p: {
      cell: CellPrincipal;
      turn: AgentTurnRow;
      metadata: Record<string, unknown>;
      code: SkillRefusalCode | null;
      /** D-48: a store read's flags, decided per call (`untrustedOutput` taints the turn); a system read's are fixed. */
      flags?: TurnToolFlags;
    },
  ) =>
    claimToolCall(tx, core, {
      cell: p.cell,
      turn: p.turn,
      tool: TOOL,
      flags: p.flags ?? SKILL_READ_FLAGS,
      web: false,
      sourceKind: "builtin",
      sourceId: null,
      target: null,
      reason: p.code,
      metadata: p.metadata,
      // D-22: skill reads have their own cap (`SKILL_LIMITS.readsPerTurn`, counted below under the turn row lock). A read
      // is never side-effecting, so the claim neither checks nor counts the budget of 8 (and never refuses on the taint).
      uncapped: true,
    });

  scope.post(
    "/skills/read",
    {
      config: { authz: "cell" as const },
      schema: {
        tags,
        security: bearer,
        body: AgentChannelSkillRead,
        response: { 200: AgentChannelSkillReadResponse },
      },
    },
    async (req): Promise<AgentChannelSkillReadResponse> => {
      const body = req.body;
      const cell = cellOf(req);
      const skills = await systemSkills();
      // Decided once, outside any transaction: the loaded set is immutable.
      const found = skills.read(body.name, body.file);
      const listed = skills.listed().some((s) => s.name === body.name);
      // Ids only: the skill's name only when it is a listed one (an internal or unknown name leaves no trace).
      const metadata: Record<string, unknown> = {
        eventId: body.eventId,
        ...(listed ? { skill: body.name } : {}),
      };
      const unknownTurn = async (tx: Tx): Promise<typeof UNKNOWN> => {
        await auditUnknownTurn(tx, core, { cell, tool: TOOL, reason: "unknown_turn", metadata });
        return UNKNOWN;
      };

      /**
       * 07.27-10: a store skill's file, in tx1 as the turn's human, after the read cap. The name resolves for the turn's
       * subject and audience (else `skill_not_found`); a file the version does not hold, or a binary (a bot reads text
       * only; 07.27-29 copies the rest into its sandbox), is `skill_not_found` too.
       */
      const readStoreSkill = async (
        tx: Tx,
        p: {
          cell: CellPrincipal;
          turn: AgentTurnRow;
          personalOwnerId: string | null;
          notFound: () => Promise<Answer>;
          tooWide: () => Promise<Answer>;
        },
      ): Promise<Answer> => {
        const audience = await conversationAudience(tx, { conversationId: p.turn.conversationId });
        const hit = await resolveSkillForTurn(tx, {
          agentId: p.turn.agentId,
          personalOwnerId: p.personalOwnerId,
          audience,
          name: body.name,
          askerUserId: p.turn.userId,
        });
        // 07.27-29 (D-21): "too wide" only for a skill the turn's human reads; anything else is not found.
        if (hit?.kind === "audience") return p.tooWide();
        if (hit?.kind !== "store") return p.notFound();
        const file = body.file ?? "SKILL.md";
        const files = await listSkillVersionFiles(tx, hit.versionId);
        const entry = files.find((f) => f.path === file);
        if (entry?.kind !== "text") return p.notFound();
        const offset = body.offset ?? 0;
        let page: { text: string; nextOffset?: number } | null;
        if (file === "SKILL.md") {
          // D-54: the delivered SKILL.md (frontmatter rewritten), paged over the delivered text.
          const whole = await readSkillVersionText(tx, { versionId: hit.versionId, path: file });
          page = whole === null ? null : skillTextPage(rewriteDeliveredSkillMd(whole), offset);
        } else {
          const read = await readSkillVersionFile(tx, deps.skills.ctx.storage, {
            versionId: hit.versionId,
            path: file,
            offset,
          });
          page = read?.kind === "text" ? read : null;
        }
        if (!page) return p.notFound();

        const claimed = await claim(tx, {
          cell: p.cell,
          turn: p.turn,
          metadata: { eventId: body.eventId, skillId: hit.skillId },
          code: null,
          flags: { untrustedOutput: hit.untrusted, sideEffecting: false },
        });
        // Stopped after `liveTurn` read it (the claim's own check): the turn is gone for every route.
        if (!claimed.allowed) return UNKNOWN;
        await recordSkillUse(tx, {
          skillId: hit.skillId,
          versionId: hit.versionId,
          surface: "bot",
          userId: p.turn.userId,
          agentId: p.turn.agentId,
          conversationId: p.turn.conversationId,
          workSessionId: null,
        });
        return {
          ok: true,
          name: body.name,
          file,
          version: hit.manifestSha256,
          text: page.text,
          files: files.map((f) => f.path),
          ...(page.nextOffset !== undefined ? { nextOffset: page.nextOffset } : {}),
          untrusted: hit.untrusted,
        };
      };

      // tx0 (no user): the delivered turn, its human and its subject (a personal agent's skills are its owner's, D-22).
      const turnOf = await core.db.withTenant(
        { organizationId: cell.organizationId, userId: null },
        async (
          tx,
        ): Promise<typeof UNKNOWN | { agentId: string; userId: string; personalOwnerId: string | null }> => {
          const [turn] = await tx
            .select({
              agentId: agentTurns.agentId,
              userId: agentTurns.userId,
              scope: agents.scope,
              ownerUserId: agents.ownerUserId,
            })
            .from(agentTurns)
            .innerJoin(agents, eq(agents.id, agentTurns.agentId))
            .where(eq(agentTurns.eventId, body.eventId));
          if (!turn) return unknownTurn(tx);
          return {
            agentId: turn.agentId,
            userId: turn.userId,
            personalOwnerId: turn.scope === "personal" ? turn.ownerUserId : null,
          };
        },
      );
      if (turnOf === UNKNOWN) throw notFound(UNKNOWN_TURN, "unknown_turn");

      // tx1, as the turn's human.
      const out = await core.db.withTenant(
        { organizationId: cell.organizationId, userId: turnOf.userId },
        async (tx): Promise<Answer> => {
          const turn = await liveTurn(tx, core, { eventId: body.eventId, agentId: turnOf.agentId });
          if (!turn) return unknownTurn(tx);
          const base = { cell, turn, metadata };

          // T-0726-12-D: one turn's reads serialise on its row, so the count below is read under the lock and two
          // concurrent reads never both pass the cap. Only allowed reads count (a refusal does not).
          await tx
            .select({ eventId: agentTurns.eventId })
            .from(agentTurns)
            .where(eq(agentTurns.eventId, turn.eventId))
            .for("update");
          const [done] = await tx
            .select({ n: count() })
            .from(agentToolCalls)
            .where(
              and(
                eq(agentToolCalls.eventId, turn.eventId),
                eq(agentToolCalls.tool, TOOL),
                eq(agentToolCalls.decision, "allowed"),
              ),
            );
          if (Number(done?.n ?? 0) >= SKILL_LIMITS.readsPerTurn) {
            await claim(tx, { ...base, code: "skill_turn_limit" });
            return refusal("skill_turn_limit");
          }
          const refuse = async (code: SkillRefusalCode): Promise<Answer> => {
            await claim(tx, { ...base, code });
            return refusal(code);
          };
          const skillNotFound = () => refuse("skill_not_found");
          if (!found.ok) {
            // A system skill's name (listed or internal) never resolves to a store skill (drafts refuse them).
            if (listed || (INTERNAL_SKILL_NAMES as readonly string[]).includes(body.name))
              return skillNotFound();
            return readStoreSkill(tx, {
              cell,
              turn,
              personalOwnerId: turnOf.personalOwnerId,
              notFound: skillNotFound,
              tooWide: () => refuse("skill_audience_too_wide"),
            });
          }

          const claimed = await claim(tx, { ...base, code: null });
          // Stopped after `liveTurn` read it (the claim's own check): the turn is gone for every route.
          if (!claimed.allowed) return UNKNOWN;
          return {
            ok: true,
            name: found.name,
            file: found.file,
            version: found.version,
            text: found.text,
            files: [...found.files],
          };
        },
      );
      if (out === UNKNOWN) throw notFound(UNKNOWN_TURN, "unknown_turn");
      return out;
    },
  );
}
