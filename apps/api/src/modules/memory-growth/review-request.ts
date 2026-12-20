import { detectSensitive, GrowthReviewOutput, GrowthStyle } from "@ocw/contracts";
import { memoryGrowthSuggestions, type Tx } from "@ocw/db";
import { and, eq } from "drizzle-orm";
import { buildModelMessages, type GrowthBuildInput, type GrowthReviewInput } from "../ai-chat";
import { createConversationAccess, privateReviewChat } from "../chat";
import type { GrowthRecipe } from "./claims";
import {
  type EvidencePack,
  type GrowthRun,
  growthDigest,
  liveGrowthRun,
  loadGrowthEvidence,
  type ReviewPass,
} from "./evidence";
import type { GrowthDeps } from "./index";
import { type JournalBase, journalBase } from "./journal";
import { collectGrowthSignals, type SkillSignal } from "./signals";
import { styleWatermark } from "./style-eligibility";

export type ReviewInput = Extract<GrowthBuildInput, { purpose: "memory_review" }>;
export interface ReviewData {
  pack: EvidencePack;
  input: ReviewInput;
  journal: JournalBase | null;
  conversationId: string | null;
  signals: SkillSignal[];
}

/** Select complete observations. Drop tail anchors before dropping recent writing.
 * The builder checks the real UTF-8 prompt, including its instructions and JSON encoding. */
function fitRequest(pack: EvidencePack, input: ReviewInput) {
  while (input.sources.length) {
    try {
      buildModelMessages(input);
      return true;
    } catch {
      if (input.stage !== "style") {
        const t = input.targets.findLast((t) => t.entries.length);
        if (t) {
          t.entries.splice(Math.floor(t.entries.length / 2));
          const target = pack.targets.find((r) => r.id === t.id)!;
          target.entries = target.entries.slice(0, t.entries.length);
          continue;
        }
        if (input.skills.length) return false;
      }
      input.sources.pop();
      pack.sources.pop();
    }
  }
  return false;
}
export function reviewRecipe(stage: ReviewPass): GrowthRecipe<ReviewData> {
  return {
    kind: stage,
    async prepare(tx: Tx, deps: GrowthDeps, run: GrowthRun, lock: boolean) {
      const live = await liveGrowthRun(tx, deps, run, stage);
      if (!live) return null;
      const pack = await loadGrowthEvidence(tx, deps, run, stage, { lock });
      if (!pack || (stage === "style" && !(await styleWatermark(tx, run, pack.sources)))) return null;
      const scopeId = pack.audience.scopeId;
      const conversationId =
        stage !== "shared" && (stage === "style" || live.settings.skills || live.settings.patterns)
          ? await privateReviewChat(tx, createConversationAccess(deps.core), run, lock)
          : null;
      if (
        !conversationId &&
        (stage === "style" || stage === "completion" || (stage === "private" && !live.settings.memory))
      )
        return null;
      // Version-bind the append without sending a single byte of the log to the model.
      const journal =
        stage === "private" && pack.targets.length
          ? await journalBase(tx, deps, run, pack.targets[0]!.scopeId, lock)
          : null;
      if (stage === "private" && pack.targets.length && !journal) return null;
      // Each run has one evaluation pair. A private candidate already awaiting
      // that pair cannot cause private evidence to enter the team request.
      const g = memoryGrowthSuggestions;
      const occupied =
        stage === "shared" &&
        live.settings.skills &&
        (
          await tx
            .select({ id: g.id })
            .from(g)
            .where(and(eq(g.runId, run.id), eq(g.action, "improvement")))
            .limit(1)
        ).length > 0;
      const signals =
        live.settings.skills && !occupied && stage !== "style" && (stage === "shared" || !!conversationId)
          ? await collectGrowthSignals(tx, deps, run, pack, lock)
          : [];
      const skills: GrowthReviewInput["skills"] = signals.map(({ id, body, sources, declinedReplies }) => ({
        ...(declinedReplies ? { declinedReplies } : {}),
        id,
        scopeId,
        body,
        sources,
      }));
      if (
        stage === "completion" ||
        (stage === "private" && !live.settings.patterns && !live.settings.memory)
      ) {
        const eligible = new Set(skills.flatMap((k) => k.sources));
        pack.sources = pack.sources.filter((s) => eligible.has(s.id));
      }
      const sources = pack.sources.map(({ id, text }) => ({ id, text, scopeId }));
      const input: ReviewInput =
        stage === "style"
          ? { purpose: "memory_review", stage, sources }
          : {
              purpose: "memory_review",
              stage,
              scopeId,
              sources,
              skills,
              memory: pack.targets.length > 0,
              patterns: stage === "private" && live.settings.patterns && !!conversationId,
              targets: pack.targets.map(({ id, kind, entries }) => ({
                id,
                scopeId,
                kind,
                entries: entries.map(({ id, text }) => ({ id, text })),
              })),
            };
      if (input.stage !== "style" && !(input.memory || input.patterns || input.skills.length)) return null;
      if (!fitRequest(pack, input)) return null;
      return {
        data: { pack, input, signals, journal, conversationId },
        digest: growthDigest([pack.digest, journal, conversationId]),
        inputs: [input],
      };
    },
  };
}

export function reviewAnswer(input: ReviewInput, text: string): GrowthStyle | GrowthReviewOutput | null {
  try {
    const body: unknown = JSON.parse(text);
    const ids = new Set(input.sources.map((r) => r.id));
    const supported = (sources: string[]) => sources.every((id) => ids.has(id));
    if (input.stage === "style") {
      const style = GrowthStyle.parse(body);
      return supported(style.sources) && !detectSensitive(style.howToTalkToYou).findings.length
        ? style
        : null;
    }
    const parsed = GrowthReviewOutput({
      kind: input.stage,
      memory: input.memory,
      patterns: input.patterns,
      skills: input.skills.length > 0,
    }).parse(body);
    if (
      parsed.operations?.some(
        (op) =>
          !supported(op.sources) ||
          (op.op === "add"
            ? !input.targets.some((t) => t.id === op.target)
            : !input.targets.some((t) => t.entries.some((e) => e.id === op.entry))),
      ) ||
      parsed.patterns?.some((p) => !supported(p.sources))
    )
      return null;
    const suggestion = parsed.suggestion;
    if (suggestion?.action === "improvement") {
      const allowed = input.skills.find((k) => k.id === suggestion.skill);
      if (!allowed || suggestion.sources.some((id) => !allowed.sources.includes(id))) return null;
    }
    if (detectSensitive(text).findings.length) return null;
    return parsed;
  } catch {
    return null;
  }
}
