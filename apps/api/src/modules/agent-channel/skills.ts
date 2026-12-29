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
import { HttpError, notFound } from "../../lib/errors";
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
import { copySkillToSandbox } from "./skill-sandbox";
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
 * writes none.
 *
 * Phase 07.27-29 (D-21, D-31, D-48, D-49): a name the turn's human reads but the conversation's audience refuses answers
 * `skill_audience_too_wide` (anything else unknown stays `skill_not_found`). Only store reads count against
 * `SKILL_LIMITS.readsPerTurn` (every page is one read; system reads stay uncapped): an allowed store read is a ledger row
 * with `target = 'skill_store'` (refusals keep no target), counted under the turn row lock. `toSandbox: true` is side-effecting (the claim refuses a
 * tainted turn, 403 `tainted`, and counts once on the budget of 8, 403 `cap_reached` past it); a turn without the
 * sandbox tool or an API without sandboxd answers `sandbox_unavailable` before the claim. After the read's transaction
 * commits, `copySkillToSandbox` copies the skill (or the one `file`, a binary included) into
 * `/workspace/.skills/<name>/` in one sandbox call, and the answer carries `copied` (its errors are the sandbox tools'
 * own). A system skill ignores `toSandbox`.
 *
 * Order (the 07.24 notices two-transaction pattern):
 * - tx0, user-less: the delivered turn in the cell's organization (RLS hides another organization's; else 404
 *   `unknown_turn`, recorded by `auditUnknownTurn`). The stored turn says which agent reads.
 * - tx1, AS the turn's human: the live turn (stopped or unreadable = 404) → a system skill's file from the loaded set
 *   (uncapped) → else, under the turn row lock, this turn's allowed store reads under `SKILL_LIMITS.readsPerTurn`
 *   (`skill_turn_limit`, decided before the name so it tells nothing about it) → an internal skill, an unknown name and a
 *   file the skill does not hold all answer the same `skill_not_found`, so nothing tells an internal skill exists → the
 *   claim (a system read with `SKILL_READ_FLAGS` and `uncapped`: the text is trusted and changes nothing, so the claim
 *   neither checks nor counts the turn's budget of 8 and never taints) → the text. A claim refused `turn_stopped` (a
 *   Stop raced the read) is 404.
 *
 * The route consults the stored turn's tool list only for `toSandbox` (every bot turn is offered the read, D-22). Every
 * read and refusal on a live turn is one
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
type OkAnswer = Extract<AgentChannelSkillReadResponse, { ok: true }>;
/** What tx1 hands to the copy once it committed (07.27-29). */
type CopyPlan = { skillId: string; versionId: string; file?: string };
/** tx1's outcome: an answer, a copy to make after commit, or a side-effecting claim the turn refused. */
type Outcome = Answer | { answer: OkAnswer; copy: CopyPlan } | { claimRefused: "tainted" | "cap_reached" };

/** Ledger target of a store read: the per-turn cap counts these rows only (system reads stay uncapped). */
const STORE_TARGET = "skill_store";

const claimRefusal = {
  tainted: () =>
    new HttpError(403, "tainted", "This turn read untrusted content and can no longer copy into the sandbox"),
  cap_reached: () => new HttpError(403, "cap_reached", "This turn reached its tool call limit"),
} as const;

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
      /** A store read's claim: its ledger row (`target = 'skill_store'`) is what the cap counts when allowed. */
      store?: boolean;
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
      target: p.store ? STORE_TARGET : null,
      reason: p.code,
      metadata: p.metadata,
      // D-22: store reads have their own cap (`SKILL_LIMITS.readsPerTurn`, counted below under the turn row lock). A
      // plain read is never side-effecting, so the claim neither checks nor counts the budget of 8 (and never refuses on
      // the taint); a `toSandbox` read is (D-48), so the claim checks the taint and counts it once on the budget of 8.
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
       * subject and audience (07.27-29: `skill_audience_too_wide` when the human reads it, else `skill_not_found`); a file
       * the version does not hold is `skill_not_found`, and so is a binary unless it is copied (`toSandbox`: a bot reads
       * text only; its answer's text is then empty).
       */
      const readStoreSkill = async (
        tx: Tx,
        p: {
          cell: CellPrincipal;
          turn: AgentTurnRow;
          personalOwnerId: string | null;
          refuse: (code: SkillRefusalCode) => Promise<Answer>;
        },
      ): Promise<Outcome> => {
        const audience = await conversationAudience(tx, { conversationId: p.turn.conversationId });
        const hit = await resolveSkillForTurn(tx, {
          agentId: p.turn.agentId,
          personalOwnerId: p.personalOwnerId,
          audience,
          name: body.name,
          askerUserId: p.turn.userId,
        });
        // 07.27-29 (D-21): "too wide" only for a skill the turn's human reads; anything else is not found.
        if (hit?.kind === "audience") return p.refuse("skill_audience_too_wide");
        if (hit?.kind !== "store") return p.refuse("skill_not_found");
        const toSandbox = body.toSandbox === true;
        const file = body.file ?? "SKILL.md";
        const files = await listSkillVersionFiles(tx, hit.versionId);
        const entry = files.find((f) => f.path === file);
        if (!entry || (entry.kind !== "text" && !toSandbox)) return p.refuse("skill_not_found");
        // D-22: a copy needs the bot's sandbox on this turn and sandboxd behind the API; decided before the claim.
        if (toSandbox && (!p.turn.tools.includes(BUILTIN_TOOLS.sandboxWrite) || !deps.sandboxClient)) {
          return p.refuse("sandbox_unavailable");
        }
        const offset = body.offset ?? 0;
        let page: { text: string; nextOffset?: number } | null;
        if (entry.kind !== "text") {
          page = { text: "" };
        } else if (file === "SKILL.md") {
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
        if (!page) return p.refuse("skill_not_found");

        const claimed = await claim(tx, {
          cell: p.cell,
          turn: p.turn,
          metadata: { eventId: body.eventId, skillId: hit.skillId },
          code: null,
          // D-48: a copy changes the bot's workspace, so it is side-effecting (refused on a tainted turn).
          flags: { untrustedOutput: hit.untrusted, sideEffecting: toSandbox },
          store: true,
        });
        if (!claimed.allowed) {
          if (claimed.reason === "tainted" || claimed.reason === "cap_reached") {
            return { claimRefused: claimed.reason };
          }
          // Stopped after `liveTurn` read it (the claim's own check): the turn is gone for every route.
          return UNKNOWN;
        }
        await recordSkillUse(tx, {
          skillId: hit.skillId,
          versionId: hit.versionId,
          surface: "bot",
          userId: p.turn.userId,
          agentId: p.turn.agentId,
          conversationId: p.turn.conversationId,
          workSessionId: null,
        });
        const answer: OkAnswer = {
          ok: true,
          name: body.name,
          file,
          version: hit.manifestSha256,
          text: page.text,
          files: files.map((f) => f.path),
          ...(page.nextOffset !== undefined ? { nextOffset: page.nextOffset } : {}),
          untrusted: hit.untrusted,
        };
        if (!toSandbox) return answer;
        return {
          answer,
          copy: {
            skillId: hit.skillId,
            versionId: hit.versionId,
            ...(body.file !== undefined ? { file: body.file } : {}),
          },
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
        async (tx): Promise<Outcome> => {
          const turn = await liveTurn(tx, core, { eventId: body.eventId, agentId: turnOf.agentId });
          if (!turn) return unknownTurn(tx);
          const base = { cell, turn, metadata };

          if (found.ok) {
            // A system skill: trusted, server-shipped, uncapped (07.27-29, D-48); `toSandbox` does not apply to it.
            const claimed = await claim(tx, { ...base, code: null });
            // Stopped after `liveTurn` read it (the claim's own check): the turn is gone for every route.
            if (!claimed.allowed) return UNKNOWN;
            return {
              ok: true,
              name: found.name,
              file: found.file,
              version: found.version,
              // A personal agent's own pages, as links it can send (the text says never to guess an id).
              text:
                turnOf.personalOwnerId === null
                  ? found.text
                  : found.text.replaceAll("/agent/<agent-id>/", `/agent/${turn.agentId}/`),
              files: [...found.files],
            };
          }

          // T-0726-12-D: one turn's store reads serialise on its row, so the count below is read under the lock and two
          // concurrent reads never both pass the cap. Only allowed store reads count (a refusal or a system read does not).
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
                eq(agentToolCalls.target, STORE_TARGET),
                eq(agentToolCalls.decision, "allowed"),
              ),
            );
          const refuse = async (code: SkillRefusalCode): Promise<Answer> => {
            // Refusals keep the 07.26 row (no target): an internal name and an unknown one leave the same trace.
            await claim(tx, { ...base, code });
            return refusal(code);
          };
          if (Number(done?.n ?? 0) >= SKILL_LIMITS.readsPerTurn) return refuse("skill_turn_limit");
          // A system skill's name (listed or internal) never resolves to a store skill (drafts refuse them).
          if (listed || (INTERNAL_SKILL_NAMES as readonly string[]).includes(body.name)) {
            return refuse("skill_not_found");
          }
          return readStoreSkill(tx, { cell, turn, personalOwnerId: turnOf.personalOwnerId, refuse });
        },
      );
      if (out === UNKNOWN) throw notFound(UNKNOWN_TURN, "unknown_turn");
      if ("claimRefused" in out) throw claimRefusal[out.claimRefused]();
      if (!("copy" in out)) return out;
      // After tx1 committed (the read is claimed and counted): one sandbox call, decided and audited on its own.
      const copied = await copySkillToSandbox(core, deps, cell, {
        eventId: body.eventId,
        agentId: turnOf.agentId,
        userId: turnOf.userId,
        name: body.name,
        ...out.copy,
      });
      return { ...out.answer, copied };
    },
  );
}
